import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { money, round2 } from '../../common/utils/money';
import { RequestContext } from '../../common/types/request-context';
import { KitchenService } from '../kitchen/kitchen.service';
import { CustomersService } from '../customers/customers.service';
import { OrdersService } from '../orders/orders.service';
import { withCourierDue } from '../orders/courier-due';
import { TablesService } from '../tables/tables.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { CloseAsDebtDto, DebtQueryDto, RepayDebtDto } from './dto/debt.dto';

const TERMINAL_STATUSES = ['CLOSED', 'CANCELLED'];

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
          ...(like ? { OR: [{ username: like }, { phone: { contains: term } }] } : {}),
        },
        orderBy: { username: 'asc' },
        take: 30,
        select: { id: true, username: true, phone: true },
      }),
    ]);
    return {
      customers: customers.map((c) => ({ id: c.id, name: c.fullName, phone: c.phone })),
      staff: staff.map((u) => ({ id: u.id, name: u.username ?? u.phone, phone: u.phone })),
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
    // cafe nothing for it.
    const cafeShare =
      order.orderType === 'DELIVERY'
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
    const closed = withCourierDue(
      await this.prisma.order.findUniqueOrThrow({ where: { id: order.id } }),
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
        ...(query.debtorKind ? { debtorKind: query.debtorKind } : {}),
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
    const open = debts.filter((d) => d.closedAt === null);
    return {
      totalOwed: round2(
        open.reduce((sum, d) => sum.add(d.amount).sub(d.repaidAmount), new Prisma.Decimal(0)),
      ).toFixed(2),
      debts: debts.map((d) => this.shape(d, payments.filter((p) => p.debtId === d.id))),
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

  private async resolveDebtor(
    ctx: RequestContext,
    dto: CloseAsDebtDto,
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
    const payments = await this.prisma.debtPayment.findMany({
      where: { debtId: id },
      orderBy: { createdAt: 'asc' },
    });
    return this.shape(debt, payments);
  }

  private shape(
    d: Prisma.DebtGetPayload<object>,
    payments: Prisma.DebtPaymentGetPayload<object>[],
  ) {
    return {
      id: d.id,
      orderId: d.orderId,
      orderNumber: d.orderNumber,
      debtorKind: d.debtorKind,
      debtorId: d.debtorId,
      debtorName: d.debtorName,
      debtorPhone: d.debtorPhone,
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
    };
  }
}
