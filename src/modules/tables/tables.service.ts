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

@Injectable()
export class TablesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeGateway,
  ) {}

  // ---------------------------------------------------------------------
  // Halls
  // ---------------------------------------------------------------------

  listHalls(ctx: RequestContext) {
    return this.prisma.hall.findMany({ where: { branchId: ctx.branchId } });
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
      include: { waiterAssignments: true },
    });
    return tables.map((t) => this.toTableResponse(t));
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

  // ---------------------------------------------------------------------
  // Waiter assignment
  // ---------------------------------------------------------------------

  async assignWaiter(ctx: RequestContext, tableId: string, waiterId: string) {
    await this.findOwnedTable(tableId, ctx.branchId);

    const waiterRole = await this.prisma.userRole.findFirst({
      where: {
        userId: waiterId,
        branchId: ctx.branchId,
        isActive: true,
        role: { name: 'WAITER' },
      },
    });
    if (!waiterRole) {
      httpFail(400, 'Target user does not hold a WAITER role at this branch');
    }

    const existing = await this.prisma.waiterTableAssignment.findUnique({
      where: { tableId_waiterId: { tableId, waiterId } },
    });
    if (existing) {
      httpFail(409, 'Waiter is already assigned to this table');
    }

    await this.prisma.waiterTableAssignment.create({
      data: { tableId, waiterId, assignedBy: ctx.userId },
    });

    const table = await this.prisma.diningTable.findUniqueOrThrow({
      where: { id: tableId },
      include: { waiterAssignments: true },
    });
    return this.toTableResponse(table);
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

  async resolveTableCall(
    ctx: RequestContext,
    id: string,
    status: 'ACKNOWLEDGED' | 'RESOLVED',
  ) {
    const existing = await this.prisma.tableCall.findUnique({ where: { id } });
    if (!existing || existing.branchId !== ctx.branchId) {
      throw new NotFoundException('Call not found');
    }

    const call = await this.prisma.tableCall.update({
      where: { id },
      data:
        status === 'RESOLVED'
          ? { status, resolvedBy: ctx.userId, resolvedAt: new Date() }
          : { status },
    });
    return { ...call, assignedWaiterIds: [] as string[] };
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
        include: { waiterAssignments: true },
      }),
    ]);

    const tablesByHall = new Map<string, ReturnType<typeof this.toTableResponse>[]>();
    for (const table of tables) {
      const response = this.toTableResponse(table);
      if (!tablesByHall.has(table.hallId)) tablesByHall.set(table.hallId, []);
      tablesByHall.get(table.hallId)!.push(response);
    }

    return {
      halls: halls.map((hall) => ({ ...hall, tables: tablesByHall.get(hall.id) ?? [] })),
    };
  }

  // ---------------------------------------------------------------------
  // Shared helpers
  // ---------------------------------------------------------------------

  private toTableResponse(
    table: { waiterAssignments: { waiterId: string }[] } & Record<string, unknown>,
  ) {
    const { waiterAssignments, hall, ...rest } = table as any;
    return { ...rest, assignedWaiterIds: waiterAssignments.map((a: any) => a.waiterId) };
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
}
