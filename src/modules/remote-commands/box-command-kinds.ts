/**
 * Команды кабинета боксу: какие бывают и что в них лежит
 * (docs/ONLINE-ORDER-COMMANDS.md).
 *
 * Этот файл одинаков в обоих репозиториях — облако проверяет им то, что
 * кабинет прислал, бокс — то, что получил. Поменял здесь — поменяй там.
 *
 * Проверка неглубокая и только по форме: есть ли заказ, строка ли причина.
 * Правила дела (можно ли ещё отменить, свободен ли стол, есть ли у человека
 * право) проверяет бокс своим обычным кодом — он хозяин заказа.
 */

export const BOX_COMMAND_KINDS = [
  'order.cancel',
  'item.cancel',
  'item.restore',
  'order.services',
  'order.move_table',
  'order.print_bill',
  'order.close_debt',
  'order.close_write_off',
  'payment.void',
  'review.mark',
] as const;

export type BoxCommandKind = (typeof BOX_COMMAND_KINDS)[number];

export const ITEM_CANCEL_REASONS = [
  'GUEST_CHANGED_MIND',
  'TOO_SLOW',
  'WRONG_ITEM',
  'QUALITY',
  'OUT_OF_STOCK',
  'OTHER',
] as const;

export const REVIEW_STATUSES = ['CHECKED', 'QUESTION'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

/** Право, которое бокс спрашивает у человека, прежде чем исполнить команду. */
export const BOX_COMMAND_PERMISSION: Record<BoxCommandKind, string[]> = {
  'order.cancel': ['orders.cancel'],
  'item.cancel': ['orders.cancel'],
  'item.restore': ['orders.cancel'],
  // Как у кассы: услуги ставит тот, кто ведёт заказ, или админ с «По закупочной».
  'order.services': ['orders.create', 'orders.cost_price'],
  'order.move_table': ['orders.create'],
  'order.print_bill': ['orders.create'],
  'order.close_debt': ['orders.debt'],
  'order.close_write_off': ['payments.capture'],
  'payment.void': ['payments.void'],
  // «На проверке» видит тот, кто видит отчёты, — администратор и владелец.
  'review.mark': ['reports.view'],
};

export interface CheckedCommand {
  kind: BoxCommandKind;
  /** Заказ, о котором команда; у review.mark его может не быть. */
  orderId: string | null;
  payload: Record<string, unknown>;
}

export class BoxCommandShapeError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuid(p: Record<string, unknown>, key: string, required = true): string | undefined {
  const v = p[key];
  if (v == null || v === '') {
    if (required) throw new BoxCommandShapeError(`${key} is required`);
    return undefined;
  }
  if (typeof v !== 'string' || !UUID.test(v)) throw new BoxCommandShapeError(`${key} must be a uuid`);
  return v.toLowerCase();
}

function text(p: Record<string, unknown>, key: string, opts: { min?: number; max: number; required?: boolean }): string | undefined {
  const v = p[key];
  if (v == null || (typeof v === 'string' && v.trim() === '')) {
    if (opts.required) throw new BoxCommandShapeError(`${key} is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw new BoxCommandShapeError(`${key} must be text`);
  const s = v.trim();
  if (s.length < (opts.min ?? (opts.required ? 1 : 0))) throw new BoxCommandShapeError(`${key} is too short`);
  if (s.length > opts.max) throw new BoxCommandShapeError(`${key} is longer than ${opts.max}`);
  return s;
}

function oneOf<T extends string>(p: Record<string, unknown>, key: string, values: readonly T[], required = true): T | undefined {
  const v = p[key];
  if (v == null) {
    if (required) throw new BoxCommandShapeError(`${key} is required`);
    return undefined;
  }
  if (typeof v !== 'string' || !values.includes(v as T)) throw new BoxCommandShapeError(`${key} must be one of ${values.join(', ')}`);
  return v as T;
}

function bool(p: Record<string, unknown>, key: string): boolean {
  const v = p[key];
  if (typeof v !== 'boolean') throw new BoxCommandShapeError(`${key} must be true or false`);
  return v;
}

/** Только известные ключи, без лишнего: бокс получит ровно это. */
function clean(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

/**
 * Проверить форму команды и вернуть её в чистом виде.
 * Бросает {@link BoxCommandShapeError} с понятной причиной.
 */
export function checkBoxCommand(kind: unknown, raw: unknown): CheckedCommand {
  if (typeof kind !== 'string' || !(BOX_COMMAND_KINDS as readonly string[]).includes(kind)) {
    throw new BoxCommandShapeError(`unknown command ${String(kind)}`);
  }
  const p = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const k = kind as BoxCommandKind;
  switch (k) {
    case 'order.cancel': {
      const orderId = uuid(p, 'orderId')!;
      return { kind: k, orderId, payload: { orderId, reason: text(p, 'reason', { max: 250, required: true }) } };
    }
    case 'item.cancel': {
      const orderId = uuid(p, 'orderId')!;
      return {
        kind: k,
        orderId,
        payload: clean({
          orderId,
          itemId: uuid(p, 'itemId'),
          chargeGuest: bool(p, 'chargeGuest'),
          reason: oneOf(p, 'reason', ITEM_CANCEL_REASONS, false),
          note: text(p, 'note', { max: 250 }),
        }),
      };
    }
    case 'item.restore': {
      const orderId = uuid(p, 'orderId')!;
      return { kind: k, orderId, payload: { orderId, itemId: uuid(p, 'itemId') } };
    }
    case 'order.services': {
      const orderId = uuid(p, 'orderId')!;
      const ids = p.serviceChargeIds;
      if (!Array.isArray(ids) || ids.length > 50) throw new BoxCommandShapeError('serviceChargeIds must be a list of at most 50');
      const list = ids.map((_, i) => uuid({ v: ids[i] }, 'v')!);
      return { kind: k, orderId, payload: clean({ orderId, serviceChargeIds: [...new Set(list)], note: text(p, 'note', { max: 400 }) }) };
    }
    case 'order.move_table': {
      const orderId = uuid(p, 'orderId')!;
      return {
        kind: k,
        orderId,
        payload: clean({ orderId, tableId: uuid(p, 'tableId'), overrideBookingHold: p.overrideBookingHold === true ? true : undefined }),
      };
    }
    case 'order.print_bill': {
      const orderId = uuid(p, 'orderId')!;
      return { kind: k, orderId, payload: { orderId } };
    }
    case 'order.close_debt': {
      const orderId = uuid(p, 'orderId')!;
      const debtorKind = oneOf(p, 'debtorKind', ['CUSTOMER', 'STAFF'] as const)!;
      const debtorId = uuid(p, 'debtorId', false);
      if (!debtorId) throw new BoxCommandShapeError('debtorId is required');
      return { kind: k, orderId, payload: clean({ orderId, debtorKind, debtorId, note: text(p, 'note', { max: 250 }) }) };
    }
    case 'order.close_write_off': {
      const orderId = uuid(p, 'orderId')!;
      return { kind: k, orderId, payload: { orderId, writeOffReason: text(p, 'writeOffReason', { min: 3, max: 250, required: true }) } };
    }
    case 'payment.void': {
      const orderId = uuid(p, 'orderId')!;
      return { kind: k, orderId, payload: { orderId, paymentId: uuid(p, 'paymentId') } };
    }
    case 'review.mark': {
      const key = text(p, 'key', { max: 120, required: true })!;
      if (!/^[a-z-]+:[0-9a-f-]{36}$/i.test(key)) throw new BoxCommandShapeError('key is not a review item');
      const orderId = uuid(p, 'orderId', false) ?? null;
      return {
        kind: k,
        orderId,
        payload: clean({
          key,
          status: oneOf(p, 'status', REVIEW_STATUSES),
          note: text(p, 'note', { max: 400 }),
          orderId: orderId ?? undefined,
          orderNumber: typeof p.orderNumber === 'number' && Number.isInteger(p.orderNumber) ? p.orderNumber : undefined,
        }),
      };
    }
  }
}
