import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { RequestContext } from '../../common/types/request-context';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { CreateHallDto } from './dto/create-hall.dto';
import { UpdateHallDto } from './dto/update-hall.dto';
import { CreateTableDto } from './dto/create-table.dto';
import { UpdateTableDto } from './dto/update-table.dto';
import { TableQueryDto } from './dto/table-query.dto';
import { TableCallQueryDto } from './dto/table-call-query.dto';
import { SetTableStatusDto, TableStatusValue } from './dto/set-table-status.dto';
import { ZERO } from '../../common/utils/money';
import { Prisma } from '@prisma/client';

const ACTIVE_ORDER_STATUSES_EXCLUDED = ['CLOSED', 'CANCELLED'] as const;

/// Splits a name into digit and non-digit runs so "Table 2" sorts before
/// "Table 10". A plain string sort puts 10 first, which is exactly the
/// numbering complaint. Non-numeric runs compare case- and accent-insensitively
/// so mixed names ("Bar 2", "Терраса 3") still land somewhere sensible.
const NAME_CHUNKS = /(\d+|\D+)/g;

export function compareNatural(a: string, b: string): number {
  const left = a.match(NAME_CHUNKS) ?? [];
  const right = b.match(NAME_CHUNKS) ?? [];
  const shared = Math.min(left.length, right.length);

  for (let i = 0; i < shared; i++) {
    const l = left[i];
    const r = right[i];
    const bothNumeric = /^\d/.test(l) && /^\d/.test(r);
    const cmp = bothNumeric
      ? Number(l) - Number(r)
      : l.localeCompare(r, undefined, { sensitivity: 'base' });
    if (cmp !== 0) return cmp;
  }
  return left.length - right.length;
}

/// Postgres returns rows in whatever order the heap holds them when a query has
/// no ORDER BY, and an UPDATE physically moves the row — which is why the floor
/// plan reshuffled every time a table's status changed. Every list below goes
/// through here, and ties break on id so the order is stable request to request.
export function sortByName<T extends { id: string; name: string }>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) => compareNatural(a.name, b.name) || a.id.localeCompare(b.id),
  );
}


/// Every order a table still owes something on. Counting only PENDING told
/// the floor which tables needed a waiter but not which ones had a live bill,
/// which is what a cashier picking a table needs to see.
const LIVE_ORDERS_FOR_TABLE = {
  where: { orderStatus: { notIn: ['CLOSED', 'CANCELLED'] } },
  select: { id: true, orderStatus: true, total: true },
} satisfies Prisma.DiningTable$ordersArgs;

@Injectable()
export class TablesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeGateway,
  ) {}

  // ---------------------------------------------------------------------
  // Halls
  // ---------------------------------------------------------------------

  async listHalls(ctx: RequestContext) {
    return sortByName(await this.prisma.hall.findMany({ where: { branchId: ctx.branchId } }));
  }

  createHall(ctx: RequestContext, dto: CreateHallDto) {
    return this.prisma.hall.create({ data: { branchId: ctx.branchId, ...dto } });
  }

  async updateHall(ctx: RequestContext, id: string, dto: UpdateHallDto) {
    await this.findOwnedHall(id, ctx.branchId);
    return this.prisma.hall.update({ where: { id }, data: dto });
  }

  /// Hard delete — halls aren't part of order/payment history, so none of
  /// the snapshot-immutability rules that apply to menu/orders apply here.
  async deleteHall(ctx: RequestContext, id: string) {
    await this.findOwnedHall(id, ctx.branchId);
    return this.prisma.hall.delete({ where: { id } });
  }

  // ---------------------------------------------------------------------
  // Tables
  // ---------------------------------------------------------------------

  async listTables(ctx: RequestContext, query: TableQueryDto) {
    const tables = await this.prisma.diningTable.findMany({
      where: {
        hall: { branchId: ctx.branchId },
        ...(query.hallId ? { hallId: query.hallId } : {}),
        ...(query.waiterId ? { waiterAssignments: { some: { waiterId: query.waiterId } } } : {}),
      },
      include: {
        // Only so a hall's tables stay contiguous when every hall is listed at
        // once; toTableResponse drops `hall` from the payload again.
        hall: { select: { name: true } },
        waiterAssignments: true,
        orders: LIVE_ORDERS_FOR_TABLE,
        tableCalls: {
          where: { status: 'PENDING' },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            id: true,
            tableId: true,
            branchId: true,
            status: true,
            resolvedBy: true,
            resolvedAt: true,
            createdAt: true,
          },
        },
      },
    });
    return tables
      .sort(
        (a, b) =>
          compareNatural(a.hall.name, b.hall.name) ||
          compareNatural(a.name, b.name) ||
          a.id.localeCompare(b.id),
      )
      .map((t) => this.toTableResponse(t));
  }

  async createTable(ctx: RequestContext, dto: CreateTableDto) {
    const hall = await this.findOwnedHall(dto.hallId, ctx.branchId);
    if (dto.parentTableId) {
      await this.requireTableInBranch(dto.parentTableId, ctx.branchId);
    }
    const table = await this.prisma.diningTable.create({
      data: {
        hallId: hall.id,
        name: dto.name,
        parentTableId: dto.parentTableId,
        maxPeople: dto.maxPeople,
      },
      include: { waiterAssignments: true },
    });
    return this.toTableResponse(table);
  }

  async updateTable(ctx: RequestContext, id: string, dto: UpdateTableDto) {
    await this.findOwnedTable(id, ctx.branchId);
    if (dto.parentTableId) {
      await this.requireTableInBranch(dto.parentTableId, ctx.branchId);
    }
    const table = await this.prisma.diningTable.update({
      where: { id },
      data: dto,
      include: { waiterAssignments: true },
    });
    return this.toTableResponse(table);
  }

  async deleteTable(ctx: RequestContext, id: string) {
    await this.findOwnedTable(id, ctx.branchId);
    return this.prisma.diningTable.delete({ where: { id } });
  }

  /// Manual floor status. Waiters may only change tables they are assigned to;
  /// BRANCH_ADMIN / CASHIER (and anyone else with tables.set_status who isn't
  /// a WAITER) can change any table in the branch.
  async setTableStatus(ctx: RequestContext, id: string, dto: SetTableStatusDto) {
    await this.findOwnedTable(id, ctx.branchId);
    await this.assertWaiterAssignedOrDeskStaff(ctx, id);

    const table = await this.prisma.diningTable.update({
      where: { id },
      data: { status: dto.status },
      include: {
        waiterAssignments: true,
        orders: LIVE_ORDERS_FOR_TABLE,
        tableCalls: {
          where: { status: 'PENDING' },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            id: true,
            tableId: true,
            branchId: true,
            status: true,
            resolvedBy: true,
            resolvedAt: true,
            createdAt: true,
          },
        },
      },
    });
    this.realtime.notifyTableStatus(id, dto.status);
    return this.toTableResponse(table);
  }

  /// Called from order create — a live order means the table is in use.
  async markOccupied(tableId: string | null | undefined): Promise<void> {
    if (!tableId) return;
    await this.prisma.diningTable.update({
      where: { id: tableId },
      data: { status: 'OCCUPIED' satisfies TableStatusValue },
    });
    this.realtime.notifyTableStatus(tableId, 'OCCUPIED');
  }

  /// Called after cancel/close — update the table only when no live order remains.
  async releaseIfNoActiveOrders(
    tableId: string | null | undefined,
    status: 'FREE' = 'FREE',
  ): Promise<void> {
    if (!tableId) return;
    const active = await this.prisma.order.count({
      where: {
        tableId,
        orderStatus: { notIn: [...ACTIVE_ORDER_STATUSES_EXCLUDED] },
      },
    });
    if (active === 0) {
      await this.prisma.diningTable.update({
        where: { id: tableId },
        data: { status: status satisfies TableStatusValue },
      });
      this.realtime.notifyTableStatus(tableId, status);
    }
  }

  // ---------------------------------------------------------------------
  // Waiter assignment
  // ---------------------------------------------------------------------

  async assignWaiters(ctx: RequestContext, tableId: string, waiterIds: string[]) {
    await this.findOwnedTable(tableId, ctx.branchId);
    if (waiterIds.length) {
      await this.requireWaitersAtBranch(ctx.branchId, waiterIds);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.waiterTableAssignment.deleteMany({ where: { tableId } });
      if (waiterIds.length) {
        await tx.waiterTableAssignment.createMany({
          data: waiterIds.map((waiterId) => ({
            tableId,
            waiterId,
            assignedBy: ctx.userId,
          })),
        });
      }
    });

    const table = await this.prisma.diningTable.findUniqueOrThrow({
      where: { id: tableId },
      include: { waiterAssignments: true },
    });
    return this.toTableResponse(table);
  }

  async assignTablesToWaiter(ctx: RequestContext, waiterId: string, tableIds: string[]) {
    await this.requireWaitersAtBranch(ctx.branchId, [waiterId]);
    for (const tableId of tableIds) {
      await this.findOwnedTable(tableId, ctx.branchId);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.waiterTableAssignment.deleteMany({ where: { waiterId } });
      if (tableIds.length) {
        await tx.waiterTableAssignment.createMany({
          data: tableIds.map((tableId) => ({
            tableId,
            waiterId,
            assignedBy: ctx.userId,
          })),
        });
      }
    });

    if (tableIds.length === 0) {
      return [];
    }

    const tables = await this.prisma.diningTable.findMany({
      where: { id: { in: tableIds } },
      include: { waiterAssignments: true },
    });
    return tables.map((t) => this.toTableResponse(t));
  }

  async unassignWaiter(ctx: RequestContext, tableId: string, waiterId: string) {
    await this.findOwnedTable(tableId, ctx.branchId);
    const assignment = await this.prisma.waiterTableAssignment.findUnique({
      where: { tableId_waiterId: { tableId, waiterId } },
    });
    if (!assignment) {
      throw new NotFoundException('Assignment not found');
    }
    await this.prisma.waiterTableAssignment.delete({ where: { id: assignment.id } });
    return { unassigned: true };
  }

  private async requireWaitersAtBranch(branchId: string, waiterIds: string[]) {
    const roles = await this.prisma.userRole.findMany({
      where: {
        userId: { in: waiterIds },
        branchId,
        isActive: true,
        role: { name: 'WAITER' },
      },
      select: { userId: true },
    });
    const ok = new Set(roles.map((r) => r.userId));
    const missing = waiterIds.filter((id) => !ok.has(id));
    if (missing.length) {
      httpFail(400, `User(s) do not hold a WAITER role at this branch: ${missing.join(', ')}`);
    }
  }

  // ---------------------------------------------------------------------
  // Table calls — createTableCall has no caller identity at all (see
  // public-tables.controller.ts): branchId is derived from tableId's own
  // hall, never accepted from the client.
  // ---------------------------------------------------------------------

  async createTableCall(tableId: string) {
    const table = await this.prisma.diningTable.findUnique({
      where: { id: tableId },
      include: { hall: true, waiterAssignments: true },
    });
    if (!table) {
      throw new NotFoundException('Table not found');
    }
    const branchId = table.hall.branchId;
    const assignedWaiterIds = table.waiterAssignments.map((a) => a.waiterId);

    const existing = await this.prisma.tableCall.findFirst({
      where: { tableId, status: 'PENDING' },
    });
    const call = existing ?? (await this.prisma.tableCall.create({ data: { tableId, branchId } }));

    const response = { ...call, assignedWaiterIds };
    this.realtime.notifyWaiters(assignedWaiterIds, { type: 'TABLE_CALL_CREATED', call: response });
    return response;
  }

  async resolveTableCall(ctx: RequestContext, id: string) {
    const existing = await this.prisma.tableCall.findUnique({
      where: { id },
      include: { table: { include: { waiterAssignments: true } } },
    });
    if (!existing || existing.branchId !== ctx.branchId) {
      throw new NotFoundException('Call not found');
    }
    if (existing.status === 'RESOLVED') {
      httpFail(400, 'Call is already resolved');
    }

    const call = await this.prisma.tableCall.update({
      where: { id },
      data: { status: 'RESOLVED', resolvedBy: ctx.userId, resolvedAt: new Date() },
    });

    const assignedWaiterIds = existing.table.waiterAssignments.map((a) => a.waiterId);
    const response = { ...call, assignedWaiterIds };
    this.realtime.notifyWaiters(assignedWaiterIds, {
      type: 'TABLE_CALL_RESOLVED',
      call: response,
    });
    return response;
  }

  async listTableCalls(ctx: RequestContext, query: TableCallQueryDto) {
    const calls = await this.prisma.tableCall.findMany({
      where: {
        branchId: ctx.branchId,
        ...(query.status ? { status: query.status } : {}),
        ...(query.waiterId
          ? { table: { waiterAssignments: { some: { waiterId: query.waiterId } } } }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
    return calls.map((c) => ({ ...c, assignedWaiterIds: [] as string[] }));
  }

  // ---------------------------------------------------------------------
  // Floor plan
  // ---------------------------------------------------------------------

  /// Nested for the floor-plan UI, same pattern as menu.catalog: halls carry
  /// their own tables, each with assignedWaiterIds — instead of two flat,
  /// parallel arrays the client had to join itself. The flat admin list
  /// endpoints above (listHalls/listTables) are unchanged, same split as
  /// menu's flat CRUD lists vs. its nested catalog.
  async getFloorPlan(ctx: RequestContext) {
    const [halls, tables] = await Promise.all([
      this.prisma.hall.findMany({ where: { branchId: ctx.branchId, isActive: true } }),
      this.prisma.diningTable.findMany({
        where: { hall: { branchId: ctx.branchId, isActive: true } },
        include: {
          waiterAssignments: true,
          orders: LIVE_ORDERS_FOR_TABLE,
          tableCalls: {
            where: { status: 'PENDING' },
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: {
              id: true,
              tableId: true,
              branchId: true,
              status: true,
              resolvedBy: true,
              resolvedAt: true,
              createdAt: true,
            },
          },
        },
      }),
    ]);

    const tablesByHall = new Map<string, ReturnType<typeof this.toTableResponse>[]>();
    for (const table of sortByName(tables)) {
      const response = this.toTableResponse(table);
      if (!tablesByHall.has(table.hallId)) tablesByHall.set(table.hallId, []);
      tablesByHall.get(table.hallId)!.push(response);
    }

    return {
      halls: sortByName(halls).map((hall) => ({
        ...hall,
        tables: tablesByHall.get(hall.id) ?? [],
      })),
    };
  }

  // ---------------------------------------------------------------------
  // Shared helpers
  // ---------------------------------------------------------------------

  private toTableResponse(
    table: {
      waiterAssignments: { waiterId: string }[];
      orders?: { id: string; orderStatus: string; total: unknown }[];
      tableCalls?: {
        id: string;
        tableId: string;
        branchId: string;
        status: string;
        resolvedBy: string | null;
        resolvedAt: Date | null;
        createdAt: Date;
      }[];
    } & Record<string, unknown>,
  ) {
    const { waiterAssignments, orders, tableCalls, hall, ...rest } = table as any;
    const live = (orders ?? []) as { orderStatus: string; total: unknown }[];
    return {
      ...rest,
      assignedWaiterIds: waiterAssignments.map((a: any) => a.waiterId),
      // Unchanged meaning: how many orders are still waiting to be accepted.
      pendingOrdersCount: live.filter((o) => o.orderStatus === 'PENDING').length,
      openOrdersCount: live.length,
      dueTotal: live
        .reduce((sum, o) => sum.add(o.total as never), ZERO)
        .toFixed(2),
      activeTableCall: tableCalls?.[0] ?? null,
    };
  }

  private async findOwnedHall(id: string, branchId: string) {
    const hall = await this.prisma.hall.findUnique({ where: { id } });
    if (!hall || hall.branchId !== branchId) {
      throw new NotFoundException('Hall not found');
    }
    return hall;
  }

  private async findOwnedTable(id: string, branchId: string) {
    const table = await this.prisma.diningTable.findUnique({
      where: { id },
      include: { hall: true },
    });
    if (!table || table.hall.branchId !== branchId) {
      throw new NotFoundException('Table not found');
    }
    return table;
  }

  private async requireTableInBranch(id: string, branchId: string) {
    const table = await this.prisma.diningTable.findUnique({
      where: { id },
      include: { hall: true },
    });
    if (!table || table.hall.branchId !== branchId) {
      httpFail(400, `parentTableId ${id} does not belong to this branch`);
    }
  }

  private async assertWaiterAssignedOrDeskStaff(
    ctx: RequestContext,
    tableId: string,
  ): Promise<void> {
    const role = await this.prisma.role.findUnique({ where: { id: ctx.roleId } });
    if (role?.name !== 'WAITER') return;

    const assignment = await this.prisma.waiterTableAssignment.findUnique({
      where: { tableId_waiterId: { tableId, waiterId: ctx.userId } },
    });
    if (!assignment) {
      httpFail(403, 'You are not assigned to this table');
    }
  }
}
