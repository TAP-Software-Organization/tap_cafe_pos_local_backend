import { HttpException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PrismaService } from '../../common/prisma/prisma.service';
import { LocalBranchService } from '../../common/local-branch/local-branch.service';
import { hasPermission } from '../../common/guards/permission.guard';
import type { RequestContext } from '../../common/types/request-context';
import { OrdersService } from '../orders/orders.service';
import { PaymentsService } from '../payments/payments.service';
import { DebtsService } from '../payments/debts.service';
import { OrderJournalService } from '../order-journal/order-journal.service';
import { SettleItemCancelDto } from '../orders/dto/cancel-item.dto';
import { CancelOrderDto as CancelWholeOrderDto } from '../orders/dto/cancel-order.dto';
import { SetServiceChargesDto } from '../orders/dto/order-service-charge.dto';
import { MoveOrderDto } from '../orders/dto/move-order.dto';
import { CloseAsDebtDto } from '../payments/dto/debt.dto';
import { CloseOrderDto } from '../payments/dto/close-order.dto';
import { BOX_COMMAND_PERMISSION, BoxCommandShapeError, checkBoxCommand, type BoxCommandKind } from './box-command-kinds';
import { REVIEW_ACTIONS } from './review-queue';

/** Команда, как её отдаёт облако (GET /sync/commands). */
export interface RemoteCommand {
  id: string;
  kind: string;
  orderId: string | null;
  payload: unknown;
  actorUserId: string;
  actorName?: string | null;
  createdAt?: string;
}

/** Чем кончилось — уходит в облако как есть. */
export interface CommandOutcome {
  ok: boolean;
  result?: Record<string, unknown>;
  errorCode?: string;
  error?: string;
}

/** Строка журнала, в которой бокс помнит исполненную команду: id = id команды. */
export const COMMAND_EVENT = 'cabinet.command';

/** Откуда действие — так журнал и подписывает: «Кабинет». */
export const CABINET_DEVICE = 'cabinet';

class CommandRefused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Исполняет команду кабинета обычным кодом кассы (docs/ONLINE-ORDER-COMMANDS.md
 * в облачном репозитории).
 *
 * Бокс — хозяин заказа, поэтому здесь нет своей логики заказа: те же DTO с теми
 * же проверками, те же права у того же человека (роли синхронизированы), тот
 * же сервис и тот же журнал — с админом кабинета как автором и «Кабинет» как
 * местом. Результат в облако приезжает обычным синком; облаку отвечаем только
 * «сделано» или «отказ и почему».
 *
 * Исполненная команда записывается строкой журнала с id команды. Повторно
 * выданная (облако не дождалось ответа) не исполняется второй раз: бокс
 * возвращает записанный ответ.
 */
@Injectable()
export class RemoteCommandExecutor {
  private readonly log = new Logger(RemoteCommandExecutor.name);
  /** Команды, которые исполняются прямо сейчас — повтор в это время ждёт. */
  private readonly running = new Map<string, Promise<CommandOutcome>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly local: LocalBranchService,
    private readonly orders: OrdersService,
    private readonly payments: PaymentsService,
    private readonly debts: DebtsService,
    private readonly journal: OrderJournalService,
  ) {}

  run(cmd: RemoteCommand): Promise<CommandOutcome> {
    const busy = this.running.get(cmd.id);
    if (busy) return busy;
    const p = this.runOnce(cmd).finally(() => this.running.delete(cmd.id));
    this.running.set(cmd.id, p);
    return p;
  }

  private async runOnce(cmd: RemoteCommand): Promise<CommandOutcome> {
    const done = await this.prisma.orderEvent.findUnique({ where: { id: cmd.id } }).catch(() => null);
    if (done && done.action === COMMAND_EVENT) {
      const d = (done.details ?? {}) as Record<string, any>;
      return { ok: d.ok === true, result: d.result ?? undefined, errorCode: d.errorCode ?? undefined, error: d.error ?? undefined };
    }

    let outcome: CommandOutcome;
    let ctx: RequestContext | null = null;
    let kind: BoxCommandKind | null = null;
    let orderRef: { id: string; orderNumber: number | null } | null = null;
    try {
      const checked = checkBoxCommand(cmd.kind, cmd.payload);
      kind = checked.kind;
      ctx = await this.actorContext(cmd.actorUserId);
      await this.assertAllowed(ctx, checked.kind);
      if (checked.orderId) {
        const o = await this.prisma.order.findFirst({ where: { id: checked.orderId, branchId: ctx.branchId }, select: { id: true, orderNumber: true } });
        if (!o && checked.kind !== 'review.mark') throw new CommandRefused('NOT_FOUND', 'Order not found on the box');
        orderRef = o;
      }
      const result = await this.execute(ctx, checked.kind, checked.payload as Record<string, any>);
      outcome = { ok: true, result };
    } catch (e) {
      outcome = this.failure(e);
      if (!(e instanceof CommandRefused) && !(e instanceof HttpException) && !(e instanceof BoxCommandShapeError)) {
        this.log.warn(`command ${cmd.id} (${cmd.kind}) failed: ${(e as Error)?.message ?? e}`);
      }
    }

    await this.remember(cmd, kind, ctx, orderRef, outcome);
    return outcome;
  }

  private failure(e: unknown): CommandOutcome {
    if (e instanceof CommandRefused) return { ok: false, errorCode: e.code, error: e.message };
    if (e instanceof BoxCommandShapeError) return { ok: false, errorCode: 'BAD_COMMAND', error: e.message };
    if (e instanceof HttpException) {
      const status = e.getStatus();
      const body = e.getResponse() as any;
      const message = Array.isArray(body?.message) ? body.message.join('; ') : typeof body === 'string' ? body : body?.message ?? e.message;
      const code = status === 404 ? 'NOT_FOUND' : status === 403 ? 'FORBIDDEN' : status === 409 ? 'CONFLICT' : 'REFUSED';
      return { ok: false, errorCode: code, error: String(message).slice(0, 1000) };
    }
    return { ok: false, errorCode: 'BOX_ERROR', error: String((e as Error)?.message ?? e).slice(0, 1000) };
  }

  /** Записать исполненное — строкой журнала с id команды (повтор её найдёт). */
  private async remember(
    cmd: RemoteCommand,
    kind: string | null,
    ctx: RequestContext | null,
    order: { id: string; orderNumber: number | null } | null,
    outcome: CommandOutcome,
  ): Promise<void> {
    try {
      const base = ctx ?? (await this.local.context());
      await this.prisma.orderEvent.create({
        data: {
          id: cmd.id,
          branchId: base.branchId,
          orderId: order?.id ?? null,
          orderNumber: order?.orderNumber ?? null,
          action: COMMAND_EVENT,
          actorUserId: ctx?.userId ?? null,
          actorName: (cmd.actorName ?? null)?.slice(0, 120) ?? null,
          device: CABINET_DEVICE,
          details: {
            kind: kind ?? cmd.kind,
            ok: outcome.ok,
            ...(outcome.result ? { result: outcome.result } : {}),
            ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
            ...(outcome.error ? { error: outcome.error } : {}),
          } as Prisma.InputJsonValue,
        },
      });
    } catch (e) {
      // Уже записана (гонка двух выдач) — не беда: ответ тот же.
      this.log.warn(`command ${cmd.id}: not remembered: ${(e as Error).message}`);
    }
  }

  /** Админ кабинета как сотрудник этого бокса: его роль здесь и «Кабинет». */
  private async actorContext(userId: string): Promise<RequestContext> {
    const base = await this.local.context();
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, isActive: true } });
    if (!user) throw new CommandRefused('ACTOR_NOT_ON_BOX', 'This login has not reached the box yet — try again in a minute');
    if (!user.isActive) throw new CommandRefused('FORBIDDEN', 'This login is switched off');
    const role = await this.prisma.userRole.findFirst({
      where: {
        userId,
        isActive: true,
        role: { isActive: true },
        OR: [{ branchId: base.branchId }, { branchId: null, tenantId: base.tenantId }],
      },
      orderBy: { createdAt: 'asc' },
      select: { roleId: true },
    });
    if (!role) throw new CommandRefused('FORBIDDEN', 'This login has no role in this branch');
    return { userId, tenantId: base.tenantId, branchId: base.branchId, roleId: role.roleId, device: CABINET_DEVICE };
  }

  /** Как PermissionGuard кассы: хватает любого из прав маршрута. */
  private async assertAllowed(ctx: RequestContext, kind: BoxCommandKind): Promise<void> {
    for (const p of BOX_COMMAND_PERMISSION[kind]) {
      if (await hasPermission(this.prisma, ctx, p)) return;
    }
    throw new CommandRefused('FORBIDDEN', `No permission: ${BOX_COMMAND_PERMISSION[kind].join(' or ')}`);
  }

  private async dto<T extends object>(cls: new () => T, plain: Record<string, unknown>): Promise<T> {
    const obj = plainToInstance(cls, plain);
    const errors = await validate(obj, { whitelist: true, forbidNonWhitelisted: false });
    if (errors.length) {
      const why = errors.flatMap((e) => Object.values(e.constraints ?? {})).join('; ');
      throw new CommandRefused('BAD_COMMAND', why || 'invalid command');
    }
    return obj;
  }

  private summary(o: any): Record<string, unknown> {
    if (!o || typeof o !== 'object') return {};
    return {
      ...(o.id ? { orderId: o.id } : {}),
      ...(o.orderStatus ? { orderStatus: String(o.orderStatus) } : {}),
      ...(o.total != null ? { total: Number(o.total) } : {}),
      ...(o.amountPaid != null ? { amountPaid: Number(o.amountPaid) } : {}),
    };
  }

  private async execute(ctx: RequestContext, kind: BoxCommandKind, p: Record<string, any>): Promise<Record<string, unknown>> {
    switch (kind) {
      case 'order.cancel': {
        const dto = await this.dto(CancelWholeOrderDto, { reason: p.reason });
        return this.summary(await this.orders.cancelOrder(ctx, p.orderId, dto));
      }
      case 'item.cancel': {
        const dto = await this.dto(SettleItemCancelDto, { chargeGuest: p.chargeGuest, reason: p.reason, note: p.note });
        return this.summary(await this.orders.settleItemCancel(ctx, p.orderId, p.itemId, dto));
      }
      case 'item.restore':
        return this.summary(await this.orders.rejectItemCancel(ctx, p.orderId, p.itemId));
      case 'order.services': {
        const dto = await this.dto(SetServiceChargesDto, { serviceChargeIds: p.serviceChargeIds, note: p.note });
        return this.summary(await this.orders.setServiceCharges(ctx, p.orderId, dto));
      }
      case 'order.move_table': {
        const dto = await this.dto(MoveOrderDto, { tableId: p.tableId, overrideBookingHold: p.overrideBookingHold });
        return this.summary(await this.orders.moveToTable(ctx, p.orderId, dto));
      }
      case 'order.print_bill':
        await this.orders.requestBill(ctx, p.orderId, {});
        return { orderId: p.orderId, printed: true };
      case 'order.close_debt': {
        const dto = await this.dto(CloseAsDebtDto, { debtorKind: p.debtorKind, debtorId: p.debtorId, note: p.note });
        return this.summary(await this.debts.closeAsDebt(ctx, p.orderId, dto));
      }
      case 'order.close_write_off': {
        const dto = await this.dto(CloseOrderDto, { writeOffReason: p.writeOffReason });
        return this.summary(await this.payments.closeOrder(ctx, p.orderId, dto));
      }
      case 'payment.void': {
        const pay = await this.prisma.orderPayment.findFirst({ where: { id: p.paymentId, orderId: p.orderId, branchId: ctx.branchId }, select: { id: true } });
        if (!pay) throw new CommandRefused('NOT_FOUND', 'Payment not found on this order');
        await this.payments.voidPayment(ctx, p.paymentId);
        return { orderId: p.orderId, paymentId: p.paymentId, voided: true };
      }
      case 'review.mark':
        await this.markReview(ctx, p as { key: string; status: 'CHECKED' | 'QUESTION'; note?: string; orderId?: string; orderNumber?: number });
        return { key: p.key, status: p.status };
    }
  }

  /** Отметка «Проверено» / «Вопрос» — строка журнала, синком уедет в облако. */
  async markReview(ctx: RequestContext, p: { key: string; status: 'CHECKED' | 'QUESTION'; note?: string; orderId?: string; orderNumber?: number }): Promise<void> {
    const order = p.orderId
      ? await this.prisma.order.findFirst({ where: { id: p.orderId, branchId: ctx.branchId }, select: { id: true, orderNumber: true } })
      : null;
    await this.journal.record(this.prisma, ctx, {
      action: p.status === 'QUESTION' ? REVIEW_ACTIONS.QUESTION : REVIEW_ACTIONS.CHECKED,
      order,
      details: {
        key: p.key,
        ...(p.note ? { note: p.note } : {}),
        ...(!order && p.orderNumber != null ? { orderNumber: p.orderNumber } : {}),
      },
    });
  }
}
