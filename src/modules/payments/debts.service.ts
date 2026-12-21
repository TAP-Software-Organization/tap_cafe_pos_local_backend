import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { money, round2 } from '../../common/utils/money';
import { RequestContext } from '../../common/types/request-context';
import { KitchenService } from '../kitchen/kitchen.service';
import { CustomersService } from '../customers/customers.service';
import { OrdersService } from '../orders/orders.service';
import { orderFeeToCafe, withCourierDue } from '../orders/courier-due';
import { TablesService } from '../tables/tables.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { OrderJournalService } from '../order-journal/order-journal.service';
import { roleNamesOf, staffRoleSelect, staffRolesByUser, staffRoleWhere } from '../../common/staff-roles';
import {
  CloseAsDebtDto,
  DebtQueryDto,
  NewDebtorCustomerDto,
  RepayDebtDto,
  TransferDebtDto,
  UnlinkDebtDto,
} from './dto/debt.dto';

const TERMINAL_STATUSES = ['CLOSED', 'CANCELLED'];

/// Who a debt is put on: an existing customer or staff user, or a new guest.
type DebtorChoice = {
  debtorKind: 'CUSTOMER' | 'STAFF';
  debtorId?: string;
  newCustomer?: NewDebtorCustomerDto;
};

/// The debtor as the journal remembers it: null — nobody (unlinked).
type DebtorRef = { kind: string; id: string; name: string; phone: string | null } | null;

/// Journal actions of a debt (order_events, on the debt's order).
export const DEBT_ACTIONS = {
  TRANSFERRED: 'debt.transferred',
  LINKED: 'debt.linked',
  UNLINKED: 'debt.unlinked',
} as const;

/// «В долг»: a bill closed with no money taken, owed by a customer or one of
/// the staff, and paid back later — cash or card, in whatever shift is open
/// then.
///
/// The order itself closes exactly as a paid one does (stock comes off, the
/// table frees up), but `paidAt` stays null and `amountPaid` stays what was
/// actually taken: the money is in `debts` until it comes in. A repayment is
/// never an `order_payments` row — the order's shift is long closed by then,
/// and the drawer that takes the cash is today's — so it is a `debt_payments`
/// row carrying today's shift.
@Injectable()
export class DebtsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tables: TablesService,
    private readonly orders: OrdersService,
    private readonly stock: StockLedgerService,
    private readonly kitchen: KitchenService,
    private readonly customers: CustomersService,
    private readonly journal: OrderJournalService,
  ) {}

  /// Customers of this branch and its staff, for the till's debtor picker.
  async debtors(ctx: RequestContext, q?: string) {
    const term = q?.trim();
    const like = term ? { contains: term, mode: 'insensitive' as const } : undefined;
    const [customers, staff] = await Promise.all([
      this.prisma.customer.findMany({
        where: {
          branchId: ctx.branchId,
          ...(like ? { OR: [{ fullName: like }, { phone: { contains: term } }] } : {}),
        },
        orderBy: { fullName: 'asc' },
        take: 30,
        select: { id: true, fullName: true, phone: true },
      }),
      this.prisma.user.findMany({
        where: {
          isActive: true,
          isPlatformUser: false,
          userRoles: {
            some: {
              isActive: true,
              OR: [{ branchId: ctx.branchId }, { branchId: null, tenantId: ctx.tenantId }],
            },
          },
          // По имени, телефону и роли: «waiter» / «branch admin» — код
          // роли; русское «официант» касса ищет у себя по переводу.
          ...(like
            ? {
                OR: [
                  { username: like },
                  { phone: { contains: term } },
                  {
                    userRoles: {
                      some: {
                        ...staffRoleWhere(ctx.branchId),
                        role: { name: { contains: term!.replace(/\s+/g, '_'), mode: 'insensitive' as const } },
                      },
                    },
                  },
                ],
              }
            : {}),
        },
        orderBy: { username: 'asc' },
        take: 30,
        select: { id: true, username: true, phone: true, userRoles: staffRoleSelect(ctx.branchId) },
      }),
    ]);
    return {
      customers: customers.map((c) => ({ id: c.id, name: c.fullName, phone: c.phone })),
      // roles — коды ролей (WAITER…), необязательное поле с 1.1.28.
      staff: staff.map((u) => ({ id: u.id, name: u.username ?? u.phone, phone: u.phone, roles: roleNamesOf(u.userRoles) })),
    };
  }

  async closeAsDebt(ctx: RequestContext, orderId: string, dto: CloseAsDebtDto) {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order || order.branchId !== ctx.branchId) throw new NotFoundException('Order not found');
    if (TERMINAL_STATUSES.includes(order.orderStatus)) {
      httpFail(400, 'Order is already closed or cancelled');
    }
    // A delivery can go on a tab too (Rasul, 8 Dec 2026): the guest owes the
    // cafe the bill without the delivery fee — the fee is the courier's, the
    // same split as courierDue — and once on the tab the courier owes the
    // cafe nothing for it. Where the fee is the cafe's (the order's
    // delivery_fee_to_cafe, else its branch's — 12 Dec 2026) the whole total
    // is owed.
    const feeToCafe = await orderFeeToCafe(this.prisma, order);
    const cafeShare =
      order.orderType === 'DELIVERY' && !feeToCafe
        ? money(order.total).sub(order.deliveryFee ?? 0)
        : money(order.total);
    const owed = round2(cafeShare.sub(order.amountPaid));
    if (owed.lte(0)) httpFail(400, 'This bill is paid in full — there is nothing to owe');

    const debtor = await this.resolveDebtor(ctx, dto);

    let debtId = '';
    await this.prisma.$transaction(
      async (tx) => {
        const created = await tx.debt.create({
          data: {
            branchId: ctx.branchId,
            orderId: order.id,
            orderNumber: order.orderNumber,
            debtorKind: dto.debtorKind,
            debtorId: debtor.id,
            debtorName: debtor.name.slice(0, 120),
            debtorPhone: debtor.phone?.slice(0, 20) ?? null,
            amount: owed,
            note: dto.note?.trim() || null,
            createdBy: ctx.userId ?? null,
          },
        });
        debtId = created.id;
        await tx.order.update({
          where: { id: order.id },
          data: { orderStatus: 'CLOSED', closedAt: new Date() },
        });
        // Eaten is eaten: a bill on a tab takes the food off the shelf the
        // same as a paid one (card #112).
        await this.stock.deductForOrder(tx, order.id);
        // Счёт в долг закрыт так же, как оплаченный: готовое на кухне
        // передано, его там некому держать.
        await this.kitchen.handOverSettledItems(order.id, tx);
        // И гость тот же: в справочник он попадает по закрытию счёта, а не
        // по тому, деньгами его закрыли или записью в долг.
        await this.customers.rememberFromOrder(tx, ctx.branchId, order);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    await this.tables.releaseIfNoActiveOrders(order.tableId);
    await this.orders.closeIfGuestsSettled(ctx, order.id);
    const closed = withCourierDue(
      await this.prisma.order.findUniqueOrThrow({ where: { id: order.id } }),
      feeToCafe,
    );
    await this.orders.notifyOrderChanged(closed, 'ORDER_UPDATED', closed);
    return { order: closed, debt: await this.findOwned(debtId, ctx.branchId) };
  }

  async list(ctx: RequestContext, query: DebtQueryDto) {
    const status = query.status ?? 'open';
    const term = query.q?.trim();
    const debts = await this.prisma.debt.findMany({
      where: {
        branchId: ctx.branchId,
        ...(status === 'open' ? { closedAt: null } : status === 'closed' ? { closedAt: { not: null } } : {}),
        // An unlinked debt keeps the kind it had, but it is nobody's: it
        // shows under «без привязки» (NONE), not under guests or staff.
        ...(query.debtorKind === 'NONE'
          ? { debtorId: null }
          : query.debtorKind
            ? { debtorKind: query.debtorKind, debtorId: { not: null } }
            : {}),
        ...(term
          ? {
              OR: [
                { debtorName: { contains: term, mode: 'insensitive' } },
                { debtorPhone: { contains: term } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const payments = debts.length
      ? await this.prisma.debtPayment.findMany({
          where: { debtId: { in: debts.map((d) => d.id) } },
          orderBy: { createdAt: 'asc' },
        })
      : [];
    const [history, roles] = await Promise.all([this.historyOf(debts), this.debtorRoles(ctx.branchId, debts)]);
    const open = debts.filter((d) => d.closedAt === null);
    return {
      totalOwed: round2(
        open.reduce((sum, d) => sum.add(d.amount).sub(d.repaidAmount), new Prisma.Decimal(0)),
      ).toFixed(2),
      debts: debts.map((d) =>
        this.shape(
          d,
          payments.filter((p) => p.debtId === d.id),
          history.get(d.id) ?? [],
          roles,
        ),
      ),
    };
  }

  async get(ctx: RequestContext, id: string) {
    return this.findOwned(id, ctx.branchId);
  }

  async repay(ctx: RequestContext, id: string, dto: RepayDebtDto) {
    const shift = await this.prisma.shift.findFirst({
      where: { branchId: ctx.branchId, status: 'OPEN' },
      select: { id: true },
    });
    if (!shift) httpFail(400, 'No open shift to record this payment against');

    await this.prisma.$transaction(
      async (tx) => {
        const debt = await tx.debt.findUnique({ where: { id } });
        if (!debt || debt.branchId !== ctx.branchId) throw new NotFoundException('Debt not found');
        const left = round2(money(debt.amount).sub(debt.repaidAmount));
        if (left.lte(0)) httpFail(400, 'This debt is already paid off');
        if (money(dto.amount).gt(left)) {
          httpFail(400, `Payment exceeds the ${left.toFixed(2)} still owed`);
        }
        await tx.debtPayment.create({
          data: {
            branchId: ctx.branchId,
            debtId: debt.id,
            shiftId: shift!.id,
            type: dto.type,
            amount: dto.amount,
            createdBy: ctx.userId ?? null,
          },
        });
        const repaid = round2(money(debt.repaidAmount).add(dto.amount));
        await tx.debt.update({
          where: { id: debt.id },
          data: {
            repaidAmount: repaid,
            closedAt: repaid.gte(debt.amount) ? new Date() : null,
          },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    return this.findOwned(id, ctx.branchId);
  }

  /// Put what is still owed on someone else — guest or staff, either way —
  /// or on someone at all if the debt was unlinked. Payments already taken
  /// stay on the debt and in its history; the new debtor owes the rest.
  async transfer(ctx: RequestContext, id: string, dto: TransferDebtDto) {
    const reason = dto.reason.trim();
    // Checked before the new debtor is looked up (or written into the book).
    await this.openDebt(ctx, id);
    const debtor = await this.resolveDebtor(ctx, dto);

    await this.prisma.$transaction(
      async (tx) => {
        const debt = await this.openDebt(ctx, id, tx);
        if (debt.debtorId === debtor.id && debt.debtorKind === dto.debtorKind) {
          httpFail(400, 'The debt is already on this person');
        }
        const from = this.debtorRef(debt);
        const to: DebtorRef = {
          kind: dto.debtorKind,
          id: debtor.id,
          name: debtor.name.slice(0, 120),
          phone: debtor.phone?.slice(0, 20) ?? null,
        };
        await tx.debt.update({
          where: { id: debt.id },
          data: { debtorKind: to.kind, debtorId: to.id, debtorName: to.name, debtorPhone: to.phone },
        });
        await this.journal.record(tx, ctx, {
          action: from ? DEBT_ACTIONS.TRANSFERRED : DEBT_ACTIONS.LINKED,
          order: { id: debt.orderId, orderNumber: debt.orderNumber },
          amount: round2(money(debt.amount).sub(debt.repaidAmount)),
          details: this.journalDetails(debt, from, to, reason),
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    return this.findOwned(id, ctx.branchId);
  }

  /// Take the debt off its person: it stays the order's debt, owed by
  /// nobody yet — it can be put on someone later or paid off as it is.
  ///
  /// No schema change (SYNC-CONTRACT): `debtor_id` is already nullable, so
  /// «nobody» is `debtor_id = null` with an empty name. `debtor_kind` keeps
  /// its last value — it is NOT NULL and CHECKed to CUSTOMER | STAFF on both
  /// sides, and an older till only shows it as an icon.
  async unlink(ctx: RequestContext, id: string, dto: UnlinkDebtDto) {
    const reason = dto.reason.trim();
    await this.prisma.$transaction(
      async (tx) => {
        const debt = await this.openDebt(ctx, id, tx);
        const from = this.debtorRef(debt);
        if (!from) httpFail(400, 'The debt is not on anybody already');
        await tx.debt.update({
          where: { id: debt.id },
          data: { debtorId: null, debtorName: '', debtorPhone: null },
        });
        await this.journal.record(tx, ctx, {
          action: DEBT_ACTIONS.UNLINKED,
          order: { id: debt.orderId, orderNumber: debt.orderNumber },
          amount: round2(money(debt.amount).sub(debt.repaidAmount)),
          details: this.journalDetails(debt, from, null, reason),
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    return this.findOwned(id, ctx.branchId);
  }

  /// A debt of this branch that still has something owed on it.
  private async openDebt(
    ctx: RequestContext,
    id: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const debt = await db.debt.findUnique({ where: { id } });
    if (!debt || debt.branchId !== ctx.branchId) throw new NotFoundException('Debt not found');
    if (debt.closedAt || money(debt.amount).sub(debt.repaidAmount).lte(0)) {
      httpFail(400, 'This debt is already paid off');
    }
    return debt;
  }

  private debtorRef(d: Prisma.DebtGetPayload<object>): DebtorRef {
    return d.debtorId
      ? { kind: d.debtorKind, id: d.debtorId, name: d.debtorName, phone: d.debtorPhone }
      : null;
  }

  private journalDetails(
    d: Prisma.DebtGetPayload<object>,
    from: DebtorRef,
    to: DebtorRef,
    reason: string,
  ): Record<string, unknown> {
    // from/to are plain names (— for nobody), so a journal that does not
    // know debts yet still reads «Мерген → Waiter · причина: …»; the whole
    // debtor is in fromDebtor/toDebtor.
    return {
      debtId: d.id,
      from: from?.name || '—',
      to: to?.name || '—',
      fromDebtor: from,
      toDebtor: to,
      reason,
      amount: money(d.amount).toFixed(2),
      repaid: money(d.repaidAmount).toFixed(2),
      remaining: round2(money(d.amount).sub(d.repaidAmount)).toFixed(2),
    };
  }

  /// Transfers and unlinks of these debts, oldest first — one query.
  private async historyOf(debts: Prisma.DebtGetPayload<object>[]) {
    const byDebt = new Map<string, ReturnType<DebtsService['historyRow']>[]>();
    if (!debts.length) return byDebt;
    const ids = new Set(debts.map((d) => d.id));
    const rows = await this.prisma.orderEvent.findMany({
      where: {
        branchId: debts[0].branchId,
        orderId: { in: debts.map((d) => d.orderId) },
        action: { in: Object.values(DEBT_ACTIONS) },
      },
      orderBy: { occurredAt: 'asc' },
    });
    for (const r of rows) {
      const det = (r.details ?? {}) as Record<string, unknown>;
      const debtId = typeof det.debtId === 'string' ? det.debtId : null;
      if (!debtId || !ids.has(debtId)) continue;
      const list = byDebt.get(debtId) ?? [];
      list.push(this.historyRow(r));
      byDebt.set(debtId, list);
    }
    return byDebt;
  }

  private historyRow(r: Prisma.OrderEventGetPayload<object>) {
    const det = (r.details ?? {}) as Record<string, unknown>;
    return {
      action: r.action,
      at: r.occurredAt,
      actorName: r.actorName,
      device: r.device,
      from: (det.fromDebtor ?? null) as DebtorRef,
      to: (det.toDebtor ?? null) as DebtorRef,
      reason: typeof det.reason === 'string' ? det.reason : null,
      remaining: typeof det.remaining === 'string' ? det.remaining : null,
    };
  }

  private async resolveDebtor(
    ctx: RequestContext,
    dto: DebtorChoice,
  ): Promise<{ id: string; name: string; phone: string | null }> {
    if (dto.debtorKind === 'STAFF') {
      const user = await this.prisma.user.findFirst({
        where: {
          id: dto.debtorId,
          userRoles: {
            some: { OR: [{ branchId: ctx.branchId }, { branchId: null, tenantId: ctx.tenantId }] },
          },
        },
        select: { id: true, username: true, phone: true },
      });
      if (!user) throw new NotFoundException('Staff member not found');
      return { id: user.id, name: user.username ?? user.phone, phone: user.phone };
    }

    if (dto.debtorId) {
      const customer = await this.prisma.customer.findFirst({
        where: { id: dto.debtorId, branchId: ctx.branchId },
        select: { id: true, fullName: true, phone: true },
      });
      if (!customer) throw new NotFoundException('Customer not found');
      return { id: customer.id, name: customer.fullName, phone: customer.phone };
    }

    const fresh = dto.newCustomer;
    if (!fresh) httpFail(400, 'Choose who owes this bill');
    const phone = fresh!.phone?.replace(/[^0-9+]/g, '') || null;
    // A guest already in the book under this phone is the same guest.
    const existing = phone
      ? await this.prisma.customer.findFirst({ where: { branchId: ctx.branchId, phone } })
      : null;
    const customer =
      existing ??
      (await this.prisma.customer.create({
        data: { branchId: ctx.branchId, fullName: fresh!.fullName.trim(), phone },
      }));
    return { id: customer.id, name: customer.fullName, phone: customer.phone };
  }

  private async findOwned(id: string, branchId: string) {
    const debt = await this.prisma.debt.findUnique({ where: { id } });
    if (!debt || debt.branchId !== branchId) throw new NotFoundException('Debt not found');
    const [payments, history, roles] = await Promise.all([
      this.prisma.debtPayment.findMany({
        where: { debtId: id },
        orderBy: { createdAt: 'asc' },
      }),
      this.historyOf([debt]),
      this.debtorRoles(branchId, [debt]),
    ]);
    return this.shape(debt, payments, history.get(id) ?? [], roles);
  }

  /** Роли сотрудников, на которых записаны долги, — одним запросом. */
  private debtorRoles(branchId: string, debts: Prisma.DebtGetPayload<object>[]) {
    const ids = debts.filter((d) => d.debtorKind === 'STAFF' && d.debtorId).map((d) => d.debtorId);
    return staffRolesByUser(this.prisma, branchId, ids);
  }

  private shape(
    d: Prisma.DebtGetPayload<object>,
    payments: Prisma.DebtPaymentGetPayload<object>[],
    history: ReturnType<DebtsService['historyRow']>[] = [],
    roles: Map<string, string[]> = new Map(),
  ) {
    return {
      id: d.id,
      orderId: d.orderId,
      orderNumber: d.orderNumber,
      /// false — unlinked: the order's debt, owed by nobody yet.
      linked: d.debtorId != null,
      debtorKind: d.debtorKind,
      debtorId: d.debtorId,
      debtorName: d.debtorName,
      debtorPhone: d.debtorPhone,
      /// Роли сотрудника-должника (коды); у гостя и отвязанного долга пусто.
      debtorRoles: d.debtorKind === 'STAFF' && d.debtorId ? (roles.get(d.debtorId) ?? []) : [],
      amount: money(d.amount).toFixed(2),
      repaidAmount: money(d.repaidAmount).toFixed(2),
      remaining: round2(money(d.amount).sub(d.repaidAmount)).toFixed(2),
      note: d.note,
      createdBy: d.createdBy,
      createdAt: d.createdAt,
      closedAt: d.closedAt,
      payments: payments.map((p) => ({
        id: p.id,
        type: p.type,
        amount: money(p.amount).toFixed(2),
        shiftId: p.shiftId,
        createdBy: p.createdBy,
        createdAt: p.createdAt,
      })),
      /// Transfers, unlinks and re-links: who, when, from whom to whom, why.
      history,
    };
  }
}
