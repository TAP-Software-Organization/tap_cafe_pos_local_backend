import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RequestContext } from '../../common/types/request-context';
import { OrderJournalQueryDto } from './dto/order-journal-query.dto';

/**
 * Что произошло. Строка, а не enum: новое действие — это новая строка здесь,
 * без миграции, и облако примет её как есть.
 */
export type OrderEventAction =
  | 'order.created'
  | 'order.items_added'
  | 'order.item_removed'
  | 'order.item_changed'
  | 'order.sent_to_kitchen'
  | 'order.accepted'
  | 'order.pending_accepted'
  | 'order.pending_rejected'
  // Непринятые блюда перенесены в другой счёт того же стола (17 дек 2026).
  | 'order.pending_moved'
  | 'order.bill_printed'
  | 'order.bill_reprinted'
  | 'order.closed'
  | 'order.written_off'
  | 'order.cancelled'
  | 'order.served'
  | 'order.moved'
  | 'order.type_changed'
  // Заказ без стола влит в другой того же вида (на обоих: from / into).
  | 'order.merged'
  | 'order.details_changed'
  | 'order.service_added'
  | 'order.service_removed'
  | 'order.services_set'
  | 'order.booking_fee'
  | 'item.cancel_requested'
  | 'item.cancelled'
  | 'item.cancel_rejected'
  | 'payment.captured'
  | 'payment.voided'
  | 'payment.refunded'
  | 'courier.assigned'
  | 'courier.unassigned'
  | 'courier.delivered'
  | 'courier.returned_money'
  | 'reservation.confirmed'
  | 'reservation.seated'
  | 'reservation.cancelled'
  | 'reservation.no_show'
  | 'tables.joined'
  | 'tables.split'
  | 'shift.opened'
  | 'shift.closed'
  // Деньги из кассы не за заказ (фаза 2 бухгалтерии) и их сторно.
  | 'cash.movement'
  | 'cash.reversed'
  // Перевод между кассами и решение по нему (11 дек 2026).
  | 'cash.transfer'
  | 'cash.transfer_decided'
  // Долг перенесён на другого, отвязан от человека, привязан заново
  // (details: debtId, from/to — имена, fromDebtor/toDebtor, reason, remaining).
  | 'debt.transferred'
  | 'debt.unlinked'
  | 'debt.linked'
  // Время стола (13 дек 2026, бильярд): старт, пауза, возобновление,
  // перенос игры на другой стол, продление оплаченного времени и закрытие
  // сеанса. Пауза и правка времени по деньгам — та же ручная скидка,
  // поэтому каждая попадает сюда и видна в «На проверке».
  | 'table_time.started'
  | 'table_time.paused'
  | 'table_time.resumed'
  | 'table_time.moved'
  | 'table_time.extended'
  | 'table_time.stopped'
  // Игра перенесена на другой счёт, партия записана на игрока, отметка
  // отменена, уходящий гость рассчитан отдельно (15 дек 2026).
  | 'table_time.rebilled'
  | 'table_time.round'
  | 'table_time.round_undone'
  | 'table_time.guest_settled'
  // «На проверке»: админ отметил пункт (ключ пункта в details.key).
  | 'review.checked'
  | 'review.question';

export interface OrderEventInput {
  action: OrderEventAction;
  /// Заказ, о котором речь. У событий смены и столов его нет.
  order?: { id: string; orderNumber?: number | null } | null;
  amount?: Prisma.Decimal | number | string | null;
  details?: Record<string, unknown>;
  /// Для действий без сотрудника (гость с QR, таймер): филиал и источник.
  branchId?: string;
  device?: string;
}

/** Клиент Prisma или транзакция — журнал пишется тем же, чем действие. */
type Db = Prisma.TransactionClient | PrismaService;

/**
 * Журнал действий: кто принял оплату, кто закрыл, кто отменил.
 *
 * Вызывается в той же транзакции, что и само действие: откатилось действие —
 * нет и строки, а строка без действия невозможна. Пишется только там, где
 * действие сделал человек на этом боксе; строки, пришедшие синком, журнал
 * не пишут — их записал тот, кто их сделал.
 */
@Injectable()
export class OrderJournalService {
  private readonly logger = new Logger(OrderJournalService.name);

  constructor(private readonly prisma: PrismaService) {}

  async record(db: Db, ctx: RequestContext | null, ev: OrderEventInput): Promise<void> {
    const branchId = ctx?.branchId ?? ev.branchId;
    if (!branchId) return;
    const actor = ctx ? await this.actor(db, ctx) : { name: null, role: null };
    await db.orderEvent.create({
      data: {
        id: randomUUID(),
        branchId,
        orderId: ev.order?.id ?? null,
        orderNumber: ev.order?.orderNumber ?? null,
        action: ev.action,
        actorUserId: ctx?.userId ?? null,
        actorName: actor.name,
        actorRole: actor.role,
        device: ev.device ?? ctx?.device ?? null,
        amount: ev.amount == null ? null : new Prisma.Decimal(ev.amount.toString()),
        details: (ev.details ?? {}) as Prisma.InputJsonValue,
      },
    });
  }

  /**
   * Запись вне транзакции, для действий, которые сами её не открывают: журнал
   * не должен ронять уже сделанное действие, поэтому ошибка только в лог.
   */
  async recordAfter(ctx: RequestContext | null, ev: OrderEventInput): Promise<void> {
    try {
      await this.record(this.prisma, ctx, ev);
    } catch (e) {
      this.logger.warn(`order event ${ev.action} not written: ${(e as Error).message}`);
    }
  }

  private async actor(db: Db, ctx: RequestContext) {
    const [user, role] = await Promise.all([
      ctx.userId
        ? db.user.findUnique({ where: { id: ctx.userId }, select: { username: true, phone: true } })
        : null,
      ctx.roleId ? db.role.findUnique({ where: { id: ctx.roleId }, select: { name: true } }) : null,
    ]);
    return {
      name: (user?.username || user?.phone || null)?.slice(0, 120) ?? null,
      role: role?.name?.slice(0, 120) ?? null,
    };
  }

  async list(ctx: RequestContext, q: OrderJournalQueryDto) {
    const where: Prisma.OrderEventWhereInput = { branchId: ctx.branchId };
    if (q.from || q.to) {
      where.occurredAt = {
        ...(q.from ? { gte: new Date(q.from) } : {}),
        ...(q.to ? { lt: new Date(q.to) } : {}),
      };
    }
    if (q.userId) where.actorUserId = q.userId;
    if (q.action) where.action = { startsWith: q.action };
    if (q.orderNumber != null) where.orderNumber = q.orderNumber;
    if (q.orderId) where.orderId = q.orderId;
    const take = Math.min(q.limit ?? 200, 1000);
    const rows = await this.prisma.orderEvent.findMany({
      where,
      orderBy: { occurredAt: 'desc' },
      take,
    });
    return rows.map((r) => ({ ...r, amount: r.amount == null ? null : Number(r.amount) }));
  }
}
