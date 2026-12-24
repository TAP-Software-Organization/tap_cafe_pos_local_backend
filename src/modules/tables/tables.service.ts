import { ModuleRef } from '@nestjs/core';
import { OrderJournalService } from '../order-journal/order-journal.service';
import type { TablePrice, TableTimer } from '../table-time/table-time.service';
import { Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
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
import { JoinTablesDto, SplitTablesDto } from './dto/join-tables.dto';
import { ZERO } from '../../common/utils/money';
import { Prisma } from '@prisma/client';
import { comparePlaces, inPlaceOrder, keepBoxFloor, nextPlace, placesFor, shownHalls, shownTables } from './floor-lists';
import { SyncEngineService } from '../sync/sync-engine.service';


/// A booking standing in the way of seating anyone else at a table.
export interface BookingHold {
  id: string;
  reservedFor: Date;
  customerName: string;
  tableName: string;
}

/// The booking a table card draws: what this table is spoken for by right
/// now, seated parties included.
///
/// Carried on the table rather than stored on it, because a booking only
/// holds a table for its own window — an evening booking must not paint the
/// table red all afternoon, and a stored flag would have to be unset by
/// somebody.
export interface TableBooking {
  id: string;
  reservedFor: Date;
  durationMinutes: number;
  guestName: string;
  guestsCount: number;
  /// The party has been sat down. The table is theirs either way; this is
  /// what tells "they are here" from "we are holding it for them".
  seated: boolean;
}

/// How long before a booking a table stops taking anyone else.
///
/// Two hours by default: a party that sits down further out than that will
/// have eaten and gone, and holding the table all afternoon for an evening
/// booking is how a full room looks empty.
const HOLD_MINUTES = Number(process.env.TABLE_HOLD_BEFORE_BOOKING_MINUTES ?? 120);

const ACTIVE_ORDER_STATUSES_EXCLUDED = ['CLOSED', 'CANCELLED'] as const;

/// Every order a table still owes something on. Counting only PENDING told
/// the floor which tables needed a waiter but not which ones had a live bill,
/// which is what a cashier picking a table needs to see.
/// The tables sitting with this one. Names and seats, because that is what a
/// card says: "Table 3 + 2" and how many people fit once they are pushed
/// together.
const JOINED_TABLES = {
  select: { id: true, name: true, maxPeople: true },
  orderBy: { name: 'asc' as const },
} satisfies Prisma.DiningTable$childTablesArgs;

const LIVE_ORDERS_FOR_TABLE = {
  where: { orderStatus: { notIn: ['CLOSED', 'CANCELLED'] } },
  select: {
    id: true,
    orderStatus: true,
    total: true,
    /// Хоть одна строка, которую персонал ещё не принял. `lockedAt` ставится
    /// в момент принятия, так что null — это «гость заказал, никто не брал».
    /// Больше одной знать незачем: карточке нужен флаг, а не счёт.
    items: {
      where: { lockedAt: null, cancelledAt: null },
      select: { id: true },
      take: 1,
    },
  },
} satisfies Prisma.DiningTable$ordersArgs;

@Injectable()
export class TablesService implements OnModuleInit {
  private readonly logger = new Logger(TablesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeGateway,
    private readonly journal: OrderJournalService,
    private readonly moduleRef: ModuleRef,
    private readonly sync: SyncEngineService,
  ) {}

  onModuleInit(): void {
    // Занят ли стол и с кем он сдвинут, решает бокс: строка из облака этого
    // не перебивает (keepBoxFloor).
    this.sync.guardApply('tables', keepBoxFloor);
  }

  // ---------------------------------------------------------------------
  // Halls
  // ---------------------------------------------------------------------

  async listHalls(ctx: RequestContext) {
    const playing = await this.playingTableIds(ctx.branchId);
    return inPlaceOrder(
      await this.prisma.hall.findMany({
        where: { branchId: ctx.branchId, ...shownHalls(playing) },
      }),
    );
  }

  async createHall(ctx: RequestContext, dto: CreateHallDto) {
    const halls = await this.prisma.hall.findMany({
      where: { branchId: ctx.branchId, deletedAt: null },
      select: { sortOrder: true },
    });
    return this.prisma.hall.create({
      data: { branchId: ctx.branchId, ...dto, sortOrder: nextPlace(halls) },
    });
  }

  async updateHall(ctx: RequestContext, id: string, dto: UpdateHallDto) {
    await this.findOwnedHall(id, ctx.branchId);
    return this.prisma.hall.update({ where: { id }, data: dto });
  }

  /// Расставить залы. Названные встают в этом порядке, остальные — после них.
  async reorderHalls(ctx: RequestContext, ids: string[]) {
    const halls = await this.prisma.hall.findMany({
      where: { branchId: ctx.branchId, deletedAt: null },
      select: { id: true, name: true, sortOrder: true },
    });
    const moves = placesFor(halls, ids);
    await this.prisma.$transaction(
      moves.map((m) =>
        this.prisma.hall.update({ where: { id: m.id }, data: { sortOrder: m.sortOrder } }),
      ),
    );
    return this.listHalls(ctx);
  }

  /// Удалить зал — вместе с его столами.
  ///
  /// Строки остаются в базе с отметкой `deletedAt`: на столы ссылаются старые
  /// заказы, брони и отчёты, а настоящее удаление каскадом обнуляло у них
  /// стол. Для человека зала больше нет ни в одном списке.
  ///
  /// `isActive: false` — для тех, кто отметки ещё не знает: старое приложение
  /// и старый бокс прячут выключенный зал сами.
  async deleteHall(ctx: RequestContext, id: string) {
    const hall = await this.prisma.hall.findUnique({ where: { id } });
    if (!hall || hall.branchId !== ctx.branchId) throw new NotFoundException('Hall not found');
    // Повтор запроса после обрыва связи: зал уже удалён, и это не ошибка.
    if (hall.deletedAt) return hall;

    const tables = await this.prisma.diningTable.findMany({
      where: { hallId: id, deletedAt: null },
      select: { id: true, name: true, parentTableId: true },
    });
    await this.assertNothingOn(tables);
    return this.prisma.$transaction(async (tx) => {
      await this.retireTables(tx, tables.map((t) => t.id));
      return tx.hall.update({ where: { id }, data: { deletedAt: new Date(), isActive: false } });
    });
  }

  // ---------------------------------------------------------------------
  // Tables
  // ---------------------------------------------------------------------

  async listTables(ctx: RequestContext, query: TableQueryDto) {
    const playing = await this.playingTableIds(ctx.branchId);
    const tables = await this.prisma.diningTable.findMany({
      where: {
        AND: [{ hall: { branchId: ctx.branchId } }, shownTables(playing)],
        ...(query.hallId ? { hallId: query.hallId } : {}),
        ...(query.waiterId ? { waiterAssignments: { some: { waiterId: query.waiterId } } } : {}),
      },
      include: {
        // Only so a hall's tables stay contiguous when every hall is listed at
        // once; toTableResponse drops `hall` from the payload again.
        hall: { select: { id: true, name: true, sortOrder: true } },
        waiterAssignments: true,
        childTables: JOINED_TABLES,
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
    const bookings = await this.bookingsByTable(tables.map((t) => t.id));
    const [timers, prices] = await Promise.all([
      this.timersByTable(ctx.branchId),
      this.pricesByTable(ctx.branchId),
    ]);
    return tables
      .sort(
        (a, b) =>
          (a.hallId === b.hallId ? 0 : comparePlaces(a.hall, b.hall)) || comparePlaces(a, b),
      )
      .map((t) =>
        this.toTableResponse(
          t,
          bookings.get(t.id) ?? null,
          timers.get(t.id) ?? null,
          prices.get(t.id) ?? null,
        ),
      );
  }

  async createTable(ctx: RequestContext, dto: CreateTableDto) {
    const hall = await this.findOwnedHall(dto.hallId, ctx.branchId);
    if (dto.parentTableId) {
      await this.requireTableInBranch(dto.parentTableId, ctx.branchId);
    }
    const siblings = await this.prisma.diningTable.findMany({
      where: { hallId: hall.id, deletedAt: null },
      select: { sortOrder: true },
    });
    const table = await this.prisma.diningTable.create({
      data: {
        sortOrder: nextPlace(siblings),
        hallId: hall.id,
        name: dto.name,
        parentTableId: dto.parentTableId,
        maxPeople: dto.maxPeople,
        timeOnly: dto.timeOnly ?? false,
      },
      include: { waiterAssignments: true, childTables: JOINED_TABLES },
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
      include: { waiterAssignments: true, childTables: JOINED_TABLES },
    });
    return this.toTableResponse(table);
  }

  /// Расставить столы одного зала. Названные встают в этом порядке, остальные
  /// столы зала — после них.
  async reorderTables(ctx: RequestContext, hallId: string, ids: string[]) {
    await this.findOwnedHall(hallId, ctx.branchId);
    const tables = await this.prisma.diningTable.findMany({
      where: { hallId, deletedAt: null },
      select: { id: true, name: true, sortOrder: true },
    });
    const moves = placesFor(tables, ids);
    await this.prisma.$transaction(
      moves.map((m) =>
        this.prisma.diningTable.update({ where: { id: m.id }, data: { sortOrder: m.sortOrder } }),
      ),
    );
    return this.listTables(ctx, { hallId });
  }

  /// Удалить стол. Строка остаётся с отметкой `deletedAt` — см. [deleteHall].
  async deleteTable(ctx: RequestContext, id: string) {
    const table = await this.prisma.diningTable.findUnique({
      where: { id },
      include: { hall: { select: { branchId: true } } },
    });
    if (!table || table.hall.branchId !== ctx.branchId) {
      throw new NotFoundException('Table not found');
    }
    if (!table.deletedAt) {
      await this.assertNothingOn([table]);
      await this.prisma.$transaction((tx) => this.retireTables(tx, [id]));
    }
    return this.prisma.diningTable.findUniqueOrThrow({ where: { id } });
  }

  /// Столы, на которых сейчас что-то держится, не удаляют — и говорят почему.
  ///
  /// Живой счёт спрятался бы вместе со столом, игра осталась бы без «Стоп», а
  /// гость с бронью пришёл бы к столу, которого нет. У сдвинутых столов счёт
  /// лежит на головном, поэтому смотрим и на него.
  private async assertNothingOn(
    tables: readonly { id: string; name: string; parentTableId: string | null }[],
  ): Promise<void> {
    if (tables.length === 0) return;
    const names = new Map(tables.map((t) => [t.id, t.name]));
    for (const t of tables) {
      if (t.parentTableId && !names.has(t.parentTableId)) names.set(t.parentTableId, t.name);
    }
    const ids = [...names.keys()];

    const order = await this.prisma.order.findFirst({
      where: { tableId: { in: ids }, orderStatus: { notIn: [...ACTIVE_ORDER_STATUSES_EXCLUDED] } },
      select: { tableId: true },
    });
    if (order) {
      httpFail(409, `На столе «${names.get(order.tableId!)}» открыт заказ — сначала закройте его или перенесите на другой стол`);
    }
    const game = await this.prisma.tableSession.findFirst({
      where: { tableId: { in: ids }, status: { not: 'CLOSED' } },
      select: { tableId: true },
    });
    if (game) {
      httpFail(409, `За столом «${names.get(game.tableId)}» ещё идёт время — сначала остановите его`);
    }
    // Брони — только у самих удаляемых столов: головной остаётся в зале.
    const bookings = await this.prisma.reservation.findMany({
      where: {
        tableId: { in: tables.map((t) => t.id) },
        status: { in: ['PENDING', 'CONFIRMED', 'SEATED'] },
        reservedFor: { gte: new Date(Date.now() - 10 * 60 * 60_000) },
      },
      orderBy: { reservedFor: 'asc' },
      select: { tableId: true, reservedFor: true, durationMinutes: true },
    });
    const booking = bookings.find(
      (r) => r.reservedFor.getTime() + r.durationMinutes * 60_000 > Date.now(),
    );
    if (booking) {
      httpFail(409, `На стол «${names.get(booking.tableId!)}» есть бронь — сначала пересадите гостя или отмените её`);
    }
  }

  /// Убрать столы из зала: отметка, и всё, что держалось на столе сейчас.
  /// Сдвинутые с ним столы снова сами по себе, официанты за ним не числятся,
  /// вызовы, на которые никто не ответил, сняты.
  private async retireTables(tx: Prisma.TransactionClient, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await tx.diningTable.updateMany({
      where: { parentTableId: { in: ids }, id: { notIn: ids } },
      data: { parentTableId: null, status: 'FREE' satisfies TableStatusValue },
    });
    await tx.waiterTableAssignment.deleteMany({ where: { tableId: { in: ids } } });
    await tx.tableCall.deleteMany({
      where: { tableId: { in: ids }, status: { in: ['PENDING', 'ACKNOWLEDGED'] } },
    });
    await tx.diningTable.updateMany({
      where: { id: { in: ids } },
      data: { deletedAt: new Date(), parentTableId: null, status: 'FREE' satisfies TableStatusValue },
    });
  }

  /// Удалён ли стол — и на нём ничего не держится. Удалённый в кабинете стол,
  /// за которым у бокса ещё сидят, работает, пока счёт не закроют.
  async isGone(tableId: string): Promise<boolean> {
    const table = await this.prisma.diningTable.findUnique({
      where: { id: tableId },
      select: {
        deletedAt: true,
        hall: { select: { deletedAt: true } },
        orders: { ...LIVE_ORDERS_FOR_TABLE, select: { id: true }, take: 1 },
      },
    });
    if (!table) return true;
    return !!(table.deletedAt || table.hall.deletedAt) && table.orders.length === 0;
  }

  /// Столы, за которыми сейчас идёт время. Обычно пусто: время продают не все.
  private async playingTableIds(branchId: string): Promise<string[]> {
    const sessions = await this.prisma.tableSession.findMany({
      where: { branchId, status: { not: 'CLOSED' } },
      select: { tableId: true },
    });
    return sessions.map((s) => s.tableId);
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
        childTables: JOINED_TABLES,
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
    // This one answers a card that is about to redraw itself from the reply,
    // so it carries the booking rather than the null the other single-table
    // paths return.
    const bookings = await this.bookingsByTable([id]);
    return this.toTableResponse(table, bookings.get(id) ?? null);
  }

  // ---------------------------------------------------------------------
  // Joining tables
  // ---------------------------------------------------------------------

  /// Push tables together for one party — a banquet sat across four tables is
  /// one bill, not four.
  ///
  /// The joined tables point at the head through `parentTableId`, which every
  /// screen already understands: a floor plan draws the head and leaves the
  /// rest out, and an order opened at any of them lands on the head's bill.
  /// Nothing is copied and nothing is renamed, so taking the party apart puts
  /// the room back exactly as it was.
  async joinTables(ctx: RequestContext, headId: string, dto: JoinTablesDto) {
    const head = await this.findOwnedTable(headId, ctx.branchId);
    if (head.parentTableId) {
      httpFail(400, `"${head.name}" is itself joined to another table`);
    }

    const ids = [...new Set(dto.tableIds)].filter((id) => id !== headId);
    if (ids.length === 0) {
      httpFail(400, 'Name at least one other table to join');
    }

    for (const id of ids) {
      const table = await this.findOwnedTable(id, ctx.branchId);
      if (table.parentTableId === headId) continue;
      if (table.hallId !== head.hallId) {
        httpFail(400, `"${table.name}" is in another hall`);
      }
      if (table.parentTableId) {
        httpFail(400, `"${table.name}" is already joined to another table`);
      }
      const carries = await this.prisma.diningTable.count({
        where: { parentTableId: id },
      });
      if (carries > 0) {
        httpFail(400, `"${table.name}" already has tables joined to it`);
      }
    }

    // Rasul, 11 Dec 2026: busy and booked tables join too. A live bill at a
    // table that joins moves to the head as a bill of its own — beside the
    // head's, never into it — so nobody's money is mixed with anybody's and
    // the cashier still settles each party apart. Done before the join: a
    // move refuses a target that is itself joined, and the head never is.
    const live = await this.prisma.order.findMany({
      where: {
        tableId: { in: ids },
        orderStatus: { notIn: [...ACTIVE_ORDER_STATUSES_EXCLUDED] },
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    if (live.length > 0) {
      // Loaded here, not at the top: orders.service imports this file, and a
      // static import both ways leaves one of the two undefined at boot.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { OrdersService } = require('../orders/orders.service') as typeof import('../orders/orders.service');
      const orders = this.moduleRef.get(OrdersService, { strict: false });
      for (const order of live) {
        await orders.moveToTable(ctx, order.id, { tableId: headId }, { joining: true });
      }
    }
    // The head may have been free a moment ago; with a bill moved onto it the
    // party is sitting, and the joined tables take that state below.
    const headNow = live.length > 0 ? await this.findOwnedTable(headId, ctx.branchId) : head;

    await this.prisma.diningTable.updateMany({
      where: { id: { in: ids } },
      // A joined table takes the head's state: the party is sitting at all of
      // them, whatever the floor plan said a minute ago.
      data: { parentTableId: headId, status: headNow.status },
    });
    for (const id of ids) this.realtime.notifyTableStatus(id, headNow.status);
    this.realtime.notifyTableStatus(headId, headNow.status);
    await this.journal.recordAfter(ctx, {
      action: 'tables.joined',
      details: { head: head.name, headId, tableIds: ids, movedOrders: live.length },
    });

    return this.tableWithJoined(headId);
  }

  /// Pull the party apart again — all of it, or the tables named.
  ///
  /// The tables that leave go back to FREE: whatever bill the party ran was
  /// the head's, so there is nothing left owing at the ones that stood up.
  async splitTables(ctx: RequestContext, headId: string, dto: SplitTablesDto) {
    await this.findOwnedTable(headId, ctx.branchId);

    const joined = await this.prisma.diningTable.findMany({
      where: { parentTableId: headId },
      select: { id: true },
    });
    const wanted = dto.tableIds?.length
      ? joined.filter((t) => dto.tableIds!.includes(t.id))
      : joined;
    if (wanted.length === 0) {
      httpFail(400, 'None of those tables are joined to this one');
    }

    await this.releaseJoined(wanted.map((t) => t.id));
    await this.journal.recordAfter(ctx, {
      action: 'tables.split',
      details: { headId, tableIds: wanted.map((t) => t.id) },
    });
    return this.tableWithJoined(headId);
  }

  /// The head table, with the tables sitting with it.
  private async tableWithJoined(headId: string) {
    const table = await this.prisma.diningTable.findUniqueOrThrow({
      where: { id: headId },
      include: {
        waiterAssignments: true,
        childTables: JOINED_TABLES,
        orders: LIVE_ORDERS_FOR_TABLE,
      },
    });
    return this.toTableResponse(table);
  }

  /// Detach tables and set them free, announcing each one.
  private async releaseJoined(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.prisma.diningTable.updateMany({
      where: { id: { in: ids } },
      data: { parentTableId: null, status: 'FREE' satisfies TableStatusValue },
    });
    for (const id of ids) this.realtime.notifyTableStatus(id, 'FREE');
  }

  /// The booking that holds this table right now, if any.
  ///
  /// A table is held from [HOLD_MINUTES] before the booking until the booking's
  /// own window runs out. Outside that it takes walk-ins like any other table:
  /// an evening booking should not cost the cafe its lunch.
  ///
  /// Returns the hold rather than throwing, because seating anyway is allowed —
  /// the waiter can see the guests and the room, and the till is told after the
  /// fact rather than standing in the way.
  /// The booking this table is sitting on right now, seated guests included.
  ///
  /// Wider than [bookingHold], which answers "is this table spoken for" and
  /// so counts only bookings nobody has been seated under yet. The guest who
  /// booked is seated through the bookings panel, which marks the reservation
  /// SEATED — and that is exactly the guest a table fee is for, so the status
  /// belongs here and not there.
  async bookingCovering(
    tableId: string,
  ): Promise<{ id: string; reservedFor: Date; durationMinutes: number } | null> {
    const now = Date.now();
    const candidates = await this.prisma.reservation.findMany({
      where: {
        tableId,
        status: { in: ['PENDING', 'CONFIRMED', 'SEATED'] },
        reservedFor: {
          gte: new Date(now - 10 * 60 * 60_000),
          lte: new Date(now + HOLD_MINUTES * 60_000),
        },
      },
      orderBy: { reservedFor: 'asc' },
      select: { id: true, reservedFor: true, durationMinutes: true },
    });

    for (const r of candidates) {
      const from = r.reservedFor.getTime() - HOLD_MINUTES * 60_000;
      const to = r.reservedFor.getTime() + r.durationMinutes * 60_000;
      if (now >= from && now <= to) return r;
    }
    return null;
  }

  /// What each of [tableIds] is booked for right now, for the table cards.
  ///
  /// The same window as [bookingCovering] — open from [HOLD_MINUTES] before
  /// the booking until its own time runs out, seated parties included — but
  /// answered for a whole floor in one query, because a floor plan asking per
  /// table is a query per table on every refresh.
  async bookingsByTable(tableIds: string[]): Promise<Map<string, TableBooking>> {
    const found = new Map<string, TableBooking>();
    if (!tableIds.length) return found;

    const now = Date.now();
    const candidates = await this.prisma.reservation.findMany({
      where: {
        tableId: { in: tableIds },
        status: { in: ['PENDING', 'CONFIRMED', 'SEATED'] },
        reservedFor: {
          gte: new Date(now - 10 * 60 * 60_000),
          lte: new Date(now + HOLD_MINUTES * 60_000),
        },
      },
      orderBy: { reservedFor: 'asc' },
      select: {
        id: true,
        tableId: true,
        reservedFor: true,
        durationMinutes: true,
        customerNameSnapshot: true,
        guestsCount: true,
        status: true,
      },
    });

    for (const booking of candidates) {
      // Earliest first, so the first one covering now is the one the table is
      // sitting on; a second booking later the same evening waits its turn.
      if (!booking.tableId || found.has(booking.tableId)) continue;
      const from = booking.reservedFor.getTime() - HOLD_MINUTES * 60_000;
      const to =
        booking.reservedFor.getTime() + booking.durationMinutes * 60_000;
      if (now < from || now > to) continue;
      found.set(booking.tableId, {
        id: booking.id,
        reservedFor: booking.reservedFor,
        durationMinutes: booking.durationMinutes,
        guestName: booking.customerNameSnapshot,
        guestsCount: booking.guestsCount,
        seated: booking.status === 'SEATED',
      });
    }
    return found;
  }

  async bookingHold(tableId: string): Promise<BookingHold | null> {
    const now = Date.now();
    const table = await this.prisma.diningTable.findUnique({
      where: { id: tableId },
      select: { id: true, name: true },
    });
    if (!table) return null;

    // Everything that could be in the way: the window opens HOLD_MINUTES early
    // and closes at reservedFor + durationMinutes, and the far end cannot be
    // filtered in the query, so the candidates are narrowed by time and the
    // exact overlap is settled here.
    const candidates = await this.prisma.reservation.findMany({
      where: {
        tableId,
        status: { in: ['PENDING', 'CONFIRMED'] },
        reservedFor: {
          gte: new Date(now - 10 * 60 * 60_000),
          lte: new Date(now + HOLD_MINUTES * 60_000),
        },
      },
      orderBy: { reservedFor: 'asc' },
      select: {
        id: true,
        reservedFor: true,
        durationMinutes: true,
        customerNameSnapshot: true,
      },
    });

    for (const booking of candidates) {
      const from = booking.reservedFor.getTime() - HOLD_MINUTES * 60_000;
      const to =
        booking.reservedFor.getTime() + booking.durationMinutes * 60_000;
      if (now >= from && now <= to) {
        return {
          id: booking.id,
          reservedFor: booking.reservedFor,
          customerName: booking.customerNameSnapshot,
          tableName: table.name,
        };
      }
    }
    return null;
  }

  /// Called from order create — a live order means the table is in use.
  async markOccupied(tableId: string | null | undefined): Promise<void> {
    if (!tableId) return;
    // The tables joined to it are where the same party is sitting, so they
    // fill up and empty together.
    await this.prisma.diningTable.updateMany({
      where: { OR: [{ id: tableId }, { parentTableId: tableId }] },
      data: { status: 'OCCUPIED' satisfies TableStatusValue },
    });
    this.realtime.notifyTableStatus(tableId, 'OCCUPIED');
    const joined = await this.prisma.diningTable.findMany({
      where: { parentTableId: tableId },
      select: { id: true },
    });
    for (const table of joined) {
      this.realtime.notifyTableStatus(table.id, 'OCCUPIED');
    }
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
    // На столе играют, а счёт — у стола, где едят: стол занят игрой.
    const playing =
      active === 0
        ? await this.prisma.tableSession.count({
            where: { tableId, status: { not: 'CLOSED' } },
          })
        : 0;
    if (active === 0 && playing === 0) {
      await this.prisma.diningTable.update({
        where: { id: tableId },
        data: { status: status satisfies TableStatusValue },
      });
      this.realtime.notifyTableStatus(tableId, status);
      // The banquet is paid for, so the party is over: the tables go back to
      // being their own. Left joined, tomorrow's floor plan would open in
      // last night's seating and nobody would remember why.
      const joined = await this.prisma.diningTable.findMany({
        where: { parentTableId: tableId },
        select: { id: true },
      });
      await this.releaseJoined(joined.map((t) => t.id));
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
    if (!table || (await this.isGone(tableId))) {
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

  /// The guest takes the call back.
  ///
  /// Only a call nobody has picked up yet: once a waiter has acknowledged it
  /// they are already walking over, and a tablet quietly deleting the reason
  /// would send them to a table that has forgotten asking. Then the honest
  /// answer is "someone is on the way", not an error.
  ///
  /// A withdrawn call is deleted rather than marked: it is a request for
  /// someone's attention, and a request taken back before anyone saw it did
  /// not happen. Nothing reports on table calls, and the row would only ever
  /// be noise in a count of how often guests needed help.
  async cancelTableCall(tableId: string) {
    const call = await this.prisma.tableCall.findFirst({
      where: { tableId, status: { in: ['PENDING', 'ACKNOWLEDGED'] } },
      include: { table: { include: { waiterAssignments: true } } },
      orderBy: { createdAt: 'desc' },
    });
    if (!call) return { cancelled: false, reason: 'NONE' as const };
    if (call.status === 'ACKNOWLEDGED') {
      return { cancelled: false, reason: 'ON_THE_WAY' as const };
    }

    await this.prisma.tableCall.delete({ where: { id: call.id } });
    const assignedWaiterIds = call.table.waiterAssignments.map((a) => a.waiterId);
    this.realtime.notifyWaiters(assignedWaiterIds, {
      type: 'TABLE_CALL_CANCELLED',
      call: { id: call.id, tableId, assignedWaiterIds },
    });
    return { cancelled: true, reason: null };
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
    const playing = await this.playingTableIds(ctx.branchId);
    // Удалённый зал ещё и выключен, поэтому «включён» и «удалён, но на столе
    // живой счёт» — два разных случая.
    const hallOnPlan: Prisma.HallWhereInput = {
      OR: [{ isActive: true }, { deletedAt: { not: null } }],
      AND: [shownHalls(playing)],
    };
    const [halls, tables] = await Promise.all([
      this.prisma.hall.findMany({ where: { branchId: ctx.branchId, ...hallOnPlan } }),
      this.prisma.diningTable.findMany({
        where: {
          AND: [{ hall: { branchId: ctx.branchId, ...hallOnPlan } }, shownTables(playing)],
        },
        include: {
          waiterAssignments: true,
          childTables: JOINED_TABLES,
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

    const bookings = await this.bookingsByTable(tables.map((t) => t.id));
    const [timers, prices] = await Promise.all([
      this.timersByTable(ctx.branchId),
      this.pricesByTable(ctx.branchId),
    ]);

    const tablesByHall = new Map<string, ReturnType<typeof this.toTableResponse>[]>();
    for (const table of inPlaceOrder(tables)) {
      const response = this.toTableResponse(
        table,
        bookings.get(table.id) ?? null,
        timers.get(table.id) ?? null,
        prices.get(table.id) ?? null,
      );
      if (!tablesByHall.has(table.hallId)) tablesByHall.set(table.hallId, []);
      tablesByHall.get(table.hallId)!.push(response);
    }

    return {
      halls: inPlaceOrder(halls).map((hall) => ({
        ...hall,
        tables: tablesByHall.get(hall.id) ?? [],
      })),
    };
  }

  // ---------------------------------------------------------------------
  // Shared helpers
  // ---------------------------------------------------------------------

  /**
   * Идущие сеансы времени по столам, или пустая карта.
   *
   * Через moduleRef, как и заказы ниже: модуль времени стола сам зависит от
   * этого сервиса, а Nest по кругу такое не соберёт. Кафе, где время не
   * продают, платит за это один запрос и ничего больше.
   *
   * Если модуль времени в сборке вообще не поднят, счётчиков просто нет —
   * план зала от этого не падает.
   */
  /**
   * Цена часа столов — тем же путём и с той же осторожностью, что счётчики.
   *
   * Без неё план зала не знает, какой стол продаётся часами, и предложить
   * «Старт» на свободном столе ему нечем.
   */
  private async pricesByTable(branchId: string): Promise<Map<string, TablePrice>> {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { TableTimeService } = require('../table-time/table-time.service') as typeof import('../table-time/table-time.service');
      const service = this.moduleRef.get(TableTimeService, { strict: false });
      return await service.priceByTable(branchId);
    } catch (e) {
      this.logger.warn(`table prices unavailable: ${(e as Error)?.message ?? e}`);
      return new Map();
    }
  }

  private async timersByTable(branchId: string): Promise<Map<string, TableTimer>> {
    try {
      // Как с заказами выше: модуль времени стола импортирует этот файл, и
      // статический импорт в обе стороны оставил бы один из двух пустым.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { TableTimeService } = require('../table-time/table-time.service') as typeof import('../table-time/table-time.service');
      const service = this.moduleRef.get(TableTimeService, { strict: false });
      return await service.timersByTable(branchId);
    } catch (e) {
      // План зала открывают, чтобы посадить гостя и найти счёт. Если
      // счётчик почему-то не сложился, зал всё равно должен нарисоваться —
      // но молча это глотать нельзя, иначе часы просто «иногда не идут».
      this.logger.warn(`table timers unavailable: ${(e as Error)?.message ?? e}`);
      return new Map();
    }
  }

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
    booking: TableBooking | null = null,
    timer: TableTimer | null = null,
    price: TablePrice | null = null,
  ) {
    const {
      waiterAssignments,
      orders,
      tableCalls,
      hall,
      childTables,
      ...rest
    } = table as any;
    const joined = (childTables ?? []) as {
      id: string;
      name: string;
      maxPeople: number;
    }[];
    const live = (orders ?? []) as {
      orderStatus: string;
      total: unknown;
      items?: { id: string }[];
    }[];
    return {
      ...rest,
      assignedWaiterIds: waiterAssignments.map((a: any) => a.waiterId),
      // The party's other tables, and what the whole party seats. A client
      // that knows nothing about joining still reads `maxPeople` and gets the
      // head table's own seats, which is what it got before.
      joinedTables: joined,
      seats: joined.reduce(
        (total, t) => total + t.maxPeople,
        (rest.maxPeople as number) ?? 0,
      ),
      // Сколько заказов стола ждут официанта.
      //
      // Считался только статус PENDING — заказ, который целиком никто не
      // принял. Но гость, который доел и захотел чай с тортом, ничего нового
      // не создаёт: его строки ложатся в тот же заказ, а тот давно
      // SENT_TO_KITCHEN. Карточка стола показывала ноль, официант ничего не
      // видел, и дозаказ находился только если открыть стол руками — то
      // есть не находился. Пуш о нём приходит один раз, и официанту,
      // который был в этот момент занят или не в сети, не доставался вовсе.
      //
      // Непринятая строка — это и есть работа, ждущая официанта, в каком бы
      // статусе ни был заказ вокруг неё.
      pendingOrdersCount: live.filter(
        (o) => o.orderStatus === 'PENDING' || (o.items?.length ?? 0) > 0,
      ).length,
      openOrdersCount: live.length,
      dueTotal: live
        .reduce((sum, o) => sum.add(o.total as never), ZERO)
        .toFixed(2),
      activeTableCall: tableCalls?.[0] ?? null,
      // Null on the paths that answer about one table after a change — the
      // same way `activeTableCall` is null there. The surfaces that draw a
      // floor look it up and pass it in.
      booking,
      // Счётчик времени стола, если на нём идёт игра. Null на тех же путях,
      // что и booking, и у всякого кафе, которое время не продаёт.
      timer,
      // Продаётся ли этот стол часами и почём — на сейчас. План зала рисует
      // по этому «Старт» на свободном столе; без цены начать игру оттуда
      // нечем. Null на тех же путях, что booking и timer: после правки стола
      // план перечитывается целиком, и карточка получает цену обратно.
      sellsTime: !!price,
      pricePerHour: price?.pricePerHour ?? null,
      tariffName: price?.tariffName ?? null,
    };
  }

  private async findOwnedHall(id: string, branchId: string) {
    const hall = await this.prisma.hall.findUnique({ where: { id } });
    if (!hall || hall.branchId !== branchId || hall.deletedAt) {
      throw new NotFoundException('Hall not found');
    }
    return hall;
  }

  private async findOwnedTable(id: string, branchId: string) {
    const table = await this.prisma.diningTable.findUnique({
      where: { id },
      include: { hall: true },
    });
    if (!table || table.hall.branchId !== branchId || (await this.isGone(id))) {
      throw new NotFoundException('Table not found');
    }
    return table;
  }

  private async requireTableInBranch(id: string, branchId: string) {
    const table = await this.prisma.diningTable.findUnique({
      where: { id },
      include: { hall: true },
    });
    if (!table || table.hall.branchId !== branchId || (await this.isGone(id))) {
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
