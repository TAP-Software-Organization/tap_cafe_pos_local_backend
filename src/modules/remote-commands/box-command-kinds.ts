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
  // Бокс 1.1.23 (9 дек 2026, «как на кассе»): заказ целиком из кабинета.
  'order.create',
  'order.add_items',
  'item.update',
  'item.remove',
  'item.served',
  'order.send_to_kitchen',
  'order.accept',
  'order.accept_items',
  'order.reject_items',
  'order.served',
  'order.details',
  'order.change_type',
  'order.merge',
  'order.split',
  'order.assign_courier',
  'order.unassign_courier',
  'order.delivered',
  'payment.capture',
  // Бокс 1.1.24 (9 дек 2026, «в кабинете всё, что на кассе»): деньги ящика,
  // смена, возвраты, бронь, долги, столы.
  'cash.create',
  'cash.reverse',
  'shift.open',
  'shift.close',
  'payment.refund',
  'order.courier_returned',
  'order.booking_fee',
  'order.close',
  'debt.repay',
  'table.join',
  'table.split',
  // Бокс 1.1.27 (9 дек 2026): долг — на другого человека или ни на кого.
  'debt.transfer',
  'debt.unlink',
  // Бокс 1.1.35 (11 дек 2026): переводы между кассами.
  'cash.transfer',
  'cash.transfer_accept',
  'cash.transfer_reject',
  'cash.transfer_cancel',
] as const;

export type BoxCommandKind = (typeof BOX_COMMAND_KINDS)[number];

/**
 * С какой версии бокс знает вид команды. Старый бокс незнакомую команду
 * отвергает («unknown command»), поэтому облако такую ему не ставит и не
 * выдаёт: кабинет говорит «обновите бокс». Нет в списке — знают все боксы,
 * которые вообще спрашивают команды (1.1.15+).
 */
export const NEW_TILL_KINDS_SINCE = '1.1.23';
/** Бокс 1.1.24: деньги ящика, смена, возвраты — всё остальное, что делает касса. */
export const ALL_TILL_KINDS_SINCE = '1.1.24';
/** Бокс 1.1.27: перенести долг на другого, отвязать долг от человека. */
export const DEBT_TRANSFER_SINCE = '1.1.27';
/** Бокс 1.1.35: кассы филиала и переводы между ними. */
export const CASH_DESKS_SINCE = '1.1.35';
/**
 * Бокс 1.1.39: кому идёт доставка — на заказе (deliveryFeeToCafe в
 * order.create / order.details). Старый бокс поле отверг бы (whitelist), так
 * что команда с ним ему не ставится; без поля — как раньше.
 */
export const ORDER_FEE_TYPE_SINCE = '1.1.39';
export const BOX_COMMAND_SINCE: Partial<Record<BoxCommandKind, string>> = {
  'order.create': NEW_TILL_KINDS_SINCE,
  'order.add_items': NEW_TILL_KINDS_SINCE,
  'item.update': NEW_TILL_KINDS_SINCE,
  'item.remove': NEW_TILL_KINDS_SINCE,
  'item.served': NEW_TILL_KINDS_SINCE,
  'order.send_to_kitchen': NEW_TILL_KINDS_SINCE,
  'order.accept': NEW_TILL_KINDS_SINCE,
  'order.accept_items': NEW_TILL_KINDS_SINCE,
  'order.reject_items': NEW_TILL_KINDS_SINCE,
  'order.served': NEW_TILL_KINDS_SINCE,
  'order.details': NEW_TILL_KINDS_SINCE,
  'order.change_type': NEW_TILL_KINDS_SINCE,
  'order.merge': NEW_TILL_KINDS_SINCE,
  'order.split': NEW_TILL_KINDS_SINCE,
  'order.assign_courier': NEW_TILL_KINDS_SINCE,
  'order.unassign_courier': NEW_TILL_KINDS_SINCE,
  'order.delivered': NEW_TILL_KINDS_SINCE,
  'payment.capture': NEW_TILL_KINDS_SINCE,
  'cash.create': ALL_TILL_KINDS_SINCE,
  'cash.reverse': ALL_TILL_KINDS_SINCE,
  'shift.open': ALL_TILL_KINDS_SINCE,
  'shift.close': ALL_TILL_KINDS_SINCE,
  'payment.refund': ALL_TILL_KINDS_SINCE,
  'order.courier_returned': ALL_TILL_KINDS_SINCE,
  'order.booking_fee': ALL_TILL_KINDS_SINCE,
  'order.close': ALL_TILL_KINDS_SINCE,
  'debt.repay': ALL_TILL_KINDS_SINCE,
  'table.join': ALL_TILL_KINDS_SINCE,
  'table.split': ALL_TILL_KINDS_SINCE,
  'debt.transfer': DEBT_TRANSFER_SINCE,
  'debt.unlink': DEBT_TRANSFER_SINCE,
  'cash.transfer': CASH_DESKS_SINCE,
  'cash.transfer_accept': CASH_DESKS_SINCE,
  'cash.transfer_reject': CASH_DESKS_SINCE,
  'cash.transfer_cancel': CASH_DESKS_SINCE,
};

/** `have` >= `need` по MAJOR.MINOR.PATCH; пусто или не версия — нет. */
export function versionAtLeast(have: string | null | undefined, need: string): boolean {
  const parse = (v: string) => /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(v.trim());
  const h = have ? parse(have) : null;
  const n = parse(need);
  if (!h || !n) return false;
  for (let i = 1; i <= 3; i++) {
    const a = Number(h[i] ?? 0);
    const b = Number(n[i] ?? 0);
    if (a !== b) return a > b;
  }
  return true;
}

/**
 * Какая версия бокса нужна этой команде. Счёт на часть строк
 * (`order.print_bill` с `lines`) старый бокс напечатал бы целиком — ему не шлём.
 */
export function commandMinVersion(cmd: { kind: string; payload?: Record<string, unknown> | null }): string | null {
  if ((cmd.kind === 'order.create' || cmd.kind === 'order.details') && typeof cmd.payload?.deliveryFeeToCafe === 'boolean') {
    return ORDER_FEE_TYPE_SINCE;
  }
  const since = BOX_COMMAND_SINCE[cmd.kind as BoxCommandKind];
  if (since) return since;
  if (cmd.kind === 'order.print_bill' && Array.isArray(cmd.payload?.lines)) return NEW_TILL_KINDS_SINCE;
  return null;
}

/** Знает ли бокс этой версии эту команду. */
export function boxKnowsCommand(appVersion: string | null | undefined, cmd: { kind: string; payload?: Record<string, unknown> | null }): boolean {
  const need = commandMinVersion(cmd);
  return need == null || versionAtLeast(appVersion, need);
}

/** Виды, которые знает бокс этой версии, — кабинет прячет остальные кнопки. */
export function kindsForBox(appVersion: string | null | undefined): BoxCommandKind[] {
  return BOX_COMMAND_KINDS.filter((k) => boxKnowsCommand(appVersion, { kind: k }));
}

/** Команды, которым нужна открытая смена на кассе (как у кассы). */
export const NEEDS_OPEN_SHIFT: ReadonlySet<BoxCommandKind> = new Set([
  'order.create',
  'payment.capture',
  'order.split',
  // Деньги ящика и возвраты пишутся в открытую смену — как у кассы.
  'cash.create',
  'cash.reverse',
  'payment.refund',
  'order.courier_returned',
  'debt.repay',
]);

/** Виды деньги ящика (CHECK cash_movements_type_check — одинаков в обеих базах). */
export const CASH_KINDS = ['EXPENSE', 'SALARY_ADVANCE', 'CASH_IN', 'CASH_OUT'] as const;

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
  // Как маршруты кассы (orders.controller, payments.controller, couriers.controller).
  'order.create': ['orders.create'],
  'order.add_items': ['orders.create'],
  'item.update': ['orders.create'],
  'item.remove': ['orders.create'],
  'item.served': ['orders.create'],
  'order.send_to_kitchen': ['orders.create'],
  'order.accept': ['orders.create'],
  'order.accept_items': ['orders.create'],
  'order.reject_items': ['orders.create'],
  'order.served': ['orders.create'],
  'order.details': ['orders.create'],
  'order.change_type': ['orders.create'],
  'order.merge': ['orders.create'],
  'order.split': ['orders.create'],
  'order.assign_courier': ['delivery.assign'],
  'order.unassign_courier': ['delivery.assign'],
  'order.delivered': ['payments.capture', 'delivery.assign'],
  'payment.capture': ['payments.capture'],
  // 1.1.24 — права маршрутов кассы: cash-movements, shifts, payments, debts, tables.
  'cash.create': ['accounting.till_cash'],
  'cash.reverse': ['accounting.till_cash'],
  'shift.open': ['shifts.open'],
  'shift.close': ['shifts.close'],
  'payment.refund': ['payments.refund'],
  // «Еда вернулась» / «Клиент не взял»: любое из трёх (COURIER_RETURN_PERMISSIONS).
  'order.courier_returned': ['payments.capture', 'payments.void', 'payments.refund'],
  'order.booking_fee': ['orders.create'],
  'order.close': ['payments.capture'],
  'debt.repay': ['payments.capture'],
  'table.join': ['tables.set_status'],
  'table.split': ['tables.set_status'],
  // Кто должен — то же решение, что «в долг» (debts.controller кассы).
  'debt.transfer': ['orders.debt'],
  'debt.unlink': ['orders.debt'],
  'cash.transfer': ['accounting.till_cash'],
  'cash.transfer_accept': ['accounting.till_cash'],
  'cash.transfer_reject': ['accounting.till_cash'],
  'cash.transfer_cancel': ['accounting.till_cash'],
};

export interface CheckedCommand {
  kind: BoxCommandKind;
  /** Заказ, о котором команда; у review.mark и денег ящика его нет. */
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

function int(p: Record<string, unknown>, key: string, opts: { min: number; max: number; required?: boolean }): number | undefined {
  const v = p[key];
  if (v == null) {
    if (opts.required) throw new BoxCommandShapeError(`${key} is required`);
    return undefined;
  }
  if (typeof v !== 'number' || !Number.isInteger(v) || v < opts.min || v > opts.max) {
    throw new BoxCommandShapeError(`${key} must be a whole number ${opts.min}…${opts.max}`);
  }
  return v;
}

function amount(p: Record<string, unknown>, key: string, opts: { min: number; max: number; required?: boolean }): number | undefined {
  const v = p[key];
  if (v == null) {
    if (opts.required) throw new BoxCommandShapeError(`${key} is required`);
    return undefined;
  }
  if (typeof v !== 'number' || !Number.isFinite(v) || v < opts.min || v > opts.max) {
    throw new BoxCommandShapeError(`${key} must be a sum ${opts.min}…${opts.max}`);
  }
  return Math.round(v * 100) / 100;
}

function uuids(v: unknown, key: string, max: number): string[] | undefined {
  if (v == null) return undefined;
  if (!Array.isArray(v) || v.length > max) throw new BoxCommandShapeError(`${key} must be a list of at most ${max}`);
  return [...new Set(v.map((x) => uuid({ v: x }, 'v')!))];
}

function obj(v: unknown, key: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new BoxCommandShapeError(`${key} must be an object`);
  return v as Record<string, unknown>;
}

/** Выбор в слотах комбо (ComboSlotSelectionDto, через picks). */
function comboSlots(v: unknown): Record<string, unknown>[] | undefined {
  if (v == null) return undefined;
  if (!Array.isArray(v) || v.length > 20) throw new BoxCommandShapeError('comboSlotSelections must be a list of at most 20');
  return v.map((x) => {
    const s = obj(x, 'comboSlotSelection');
    const picks = s.picks;
    if (!Array.isArray(picks) || picks.length < 1 || picks.length > 20) throw new BoxCommandShapeError('picks must be a list of 1…20');
    return {
      comboSlotId: uuid(s, 'comboSlotId'),
      picks: picks.map((y) => {
        const k = obj(y, 'pick');
        return clean({ dishId: uuid(k, 'dishId'), extraIds: uuids(k.extraIds, 'extraIds', 50) });
      }),
    };
  });
}

/** Строка заказа так, как её берёт касса (AddItemDto). */
function orderLine(raw: unknown): Record<string, unknown> {
  const p = obj(raw, 'item');
  const itemType = oneOf(p, 'itemType', ['DISH', 'COMBO'] as const)!;
  return clean({
    itemType,
    dishId: itemType === 'DISH' ? uuid(p, 'dishId') : undefined,
    comboId: itemType === 'COMBO' ? uuid(p, 'comboId') : undefined,
    quantity: int(p, 'quantity', { min: 1, max: 999 }),
    note: text(p, 'note', { max: 500 }),
    variantId: itemType === 'DISH' ? uuid(p, 'variantId', false) : undefined,
    extraIds: itemType === 'DISH' ? uuids(p.extraIds, 'extraIds', 50) : undefined,
    comboSlotSelections: itemType === 'COMBO' ? comboSlots(p.comboSlotSelections) : undefined,
  });
}

function orderLines(v: unknown): Record<string, unknown>[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > 100) throw new BoxCommandShapeError('items must be a list of 1…100');
  return v.map(orderLine);
}

/** Строки с количеством — счёт на часть и разделение заказа. */
function lineCounts(v: unknown, key: string, required: boolean): { itemId: string; quantity: number }[] | undefined {
  if (v == null) {
    if (required) throw new BoxCommandShapeError(`${key} is required`);
    return undefined;
  }
  if (!Array.isArray(v) || v.length < 1 || v.length > 200) throw new BoxCommandShapeError(`${key} must be a list of 1…200`);
  return v.map((x) => {
    const l = obj(x, key);
    return { itemId: uuid(l, 'itemId')!, quantity: int(l, 'quantity', { min: 1, max: 999, required: true })! };
  });
}

/** Время «ко скольки» — ISO со сдвигом, или null («как можно скорее»). */
function when(p: Record<string, unknown>, key: string): string | null | undefined {
  if (!(key in p)) return undefined;
  const v = p[key];
  if (v === null) return null;
  if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) throw new BoxCommandShapeError(`${key} must be a date-time`);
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
      // lines — счёт на часть стола (бокс 1.1.23); без них — весь счёт.
      return { kind: k, orderId, payload: clean({ orderId, lines: lineCounts(p.lines, 'lines', false) }) };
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
    case 'order.create': {
      const orderType = oneOf(p, 'orderType', ['DINE_IN', 'TAKEAWAY', 'DELIVERY', 'STAFF'] as const)!;
      const tableId = uuid(p, 'tableId', false);
      if (orderType === 'DINE_IN' && !tableId) throw new BoxCommandShapeError('tableId is required for a hall order');
      const deliveryAddress = text(p, 'deliveryAddress', { max: 255 });
      if (orderType === 'DELIVERY' && !deliveryAddress) throw new BoxCommandShapeError('deliveryAddress is required for a delivery');
      return {
        kind: k,
        orderId: null,
        payload: clean({
          orderType,
          tableId: orderType === 'DINE_IN' ? tableId : undefined,
          guestsCount: int(p, 'guestsCount', { min: 1, max: 1000 }),
          customerName: text(p, 'customerName', { max: 50 }),
          customerPhone: text(p, 'customerPhone', { max: 20 }),
          deliveryAddress: orderType === 'DELIVERY' ? deliveryAddress : undefined,
          deliveryFee: orderType === 'DELIVERY' ? amount(p, 'deliveryFee', { min: 0, max: 10000 }) : undefined,
          // Кому идёт доставка; нет поля — бокс берёт настройку филиала.
          deliveryFeeToCafe: orderType === 'DELIVERY' && p.deliveryFeeToCafe != null ? bool(p, 'deliveryFeeToCafe') : undefined,
          note: text(p, 'note', { max: 500 }),
          scheduledFor: when(p, 'scheduledFor') ?? undefined,
          overrideBookingHold: p.overrideBookingHold === true ? true : undefined,
          items: orderLines(p.items),
        }),
      };
    }
    case 'order.add_items': {
      const orderId = uuid(p, 'orderId')!;
      return { kind: k, orderId, payload: { orderId, items: orderLines(p.items) } };
    }
    case 'item.update': {
      const orderId = uuid(p, 'orderId')!;
      const payload = clean({
        orderId,
        itemId: uuid(p, 'itemId'),
        quantity: int(p, 'quantity', { min: 1, max: 999 }),
        note: typeof p.note === 'string' ? (text(p, 'note', { max: 500 }) ?? '') : undefined,
        variantId: uuid(p, 'variantId', false),
        extraIds: uuids(p.extraIds, 'extraIds', 50),
        comboSlotSelections: comboSlots(p.comboSlotSelections),
      });
      if (Object.keys(payload).length <= 2) throw new BoxCommandShapeError('nothing to change');
      return { kind: k, orderId, payload };
    }
    case 'item.remove': {
      const orderId = uuid(p, 'orderId')!;
      return { kind: k, orderId, payload: { orderId, itemId: uuid(p, 'itemId') } };
    }
    case 'item.served': {
      const orderId = uuid(p, 'orderId')!;
      return { kind: k, orderId, payload: { orderId, itemId: uuid(p, 'itemId'), served: bool(p, 'served') } };
    }
    case 'order.send_to_kitchen':
    case 'order.accept':
    case 'order.accept_items':
    case 'order.served':
    case 'order.unassign_courier':
    case 'order.delivered': {
      const orderId = uuid(p, 'orderId')!;
      return { kind: k, orderId, payload: { orderId } };
    }
    case 'order.reject_items': {
      const orderId = uuid(p, 'orderId')!;
      return { kind: k, orderId, payload: clean({ orderId, itemIds: uuids(p.itemIds, 'itemIds', 200) }) };
    }
    case 'order.details': {
      const orderId = uuid(p, 'orderId')!;
      // Пустая строка — «сотри», как у кассы; поля нет — не трогать.
      const str = (key: string, max: number) => (typeof p[key] === 'string' ? (text(p, key, { max }) ?? '') : undefined);
      const fee = 'deliveryFee' in p ? (p.deliveryFee === null ? null : amount(p, 'deliveryFee', { min: 0, max: 10000 })) : undefined;
      const payload = clean({
        orderId,
        customerName: str('customerName', 50),
        customerPhone: str('customerPhone', 20),
        deliveryAddress: str('deliveryAddress', 250),
        deliveryFee: fee,
        // Кому идёт доставка этого заказа (12 дек 2026); нет поля — не трогать.
        deliveryFeeToCafe: p.deliveryFeeToCafe != null ? bool(p, 'deliveryFeeToCafe') : undefined,
        note: str('note', 500),
        scheduledFor: when(p, 'scheduledFor'),
      });
      if (Object.keys(payload).length <= 1) throw new BoxCommandShapeError('nothing to change');
      return { kind: k, orderId, payload };
    }
    case 'order.change_type': {
      const orderId = uuid(p, 'orderId')!;
      return {
        kind: k,
        orderId,
        payload: clean({ orderId, orderType: oneOf(p, 'orderType', ['TAKEAWAY', 'DELIVERY', 'STAFF'] as const), deliveryAddress: text(p, 'deliveryAddress', { max: 250 }) }),
      };
    }
    case 'order.merge': {
      const orderId = uuid(p, 'orderId')!;
      const targetOrderId = uuid(p, 'targetOrderId')!;
      if (targetOrderId === orderId) throw new BoxCommandShapeError('an order cannot go into itself');
      return { kind: k, orderId, payload: { orderId, targetOrderId } };
    }
    case 'order.split': {
      const orderId = uuid(p, 'orderId')!;
      return { kind: k, orderId, payload: clean({ orderId, lines: lineCounts(p.lines, 'lines', true), tableId: uuid(p, 'tableId', false) }) };
    }
    case 'order.assign_courier': {
      const orderId = uuid(p, 'orderId')!;
      return { kind: k, orderId, payload: { orderId, courierId: uuid(p, 'courierId') } };
    }
    case 'payment.capture': {
      const orderId = uuid(p, 'orderId')!;
      const type = oneOf(p, 'type', ['CASH', 'CARD'] as const)!;
      const sum = amount(p, 'amount', { min: 0.01, max: 99_999_999, required: true })!;
      const givenAmount = type === 'CASH' ? amount(p, 'givenAmount', { min: 0, max: 99_999_999 }) : undefined;
      if (givenAmount != null && givenAmount < sum) throw new BoxCommandShapeError('givenAmount is less than amount');
      const lastFour = type === 'CARD' ? text(p, 'cardLastFour', { max: 4 }) : undefined;
      if (lastFour && !/^\d{1,4}$/.test(lastFour)) throw new BoxCommandShapeError('cardLastFour must be digits');
      return { kind: k, orderId, payload: clean({ orderId, type, amount: sum, givenAmount, cardLastFour: lastFour }) };
    }
    // ----- бокс 1.1.24 -----
    case 'cash.create': {
      const type = oneOf(p, 'type', CASH_KINDS)!;
      const staffId = uuid(p, 'staffId', false);
      if (type === 'SALARY_ADVANCE' && !staffId) throw new BoxCommandShapeError('an advance names who gets it (staffId)');
      return {
        kind: k,
        orderId: null,
        payload: clean({
          type,
          amount: amount(p, 'amount', { min: 0.01, max: 99_999_999, required: true }),
          comment: text(p, 'comment', { max: 500, required: true }),
          categoryId: type === 'EXPENSE' ? uuid(p, 'categoryId', false) : undefined,
          staffId,
          // Из кассы, не из ящика (бокс 1.1.35); старый бокс ключ не знает.
          cashDeskId: uuid(p, 'cashDeskId', false),
        }),
      };
    }
    case 'cash.transfer': {
      const fromDeskId = uuid(p, 'fromDeskId', false);
      const toDeskId = uuid(p, 'toDeskId', false);
      if (!fromDeskId && !toDeskId) throw new BoxCommandShapeError('a transfer goes to or from a cash desk');
      if (fromDeskId && fromDeskId === toDeskId) throw new BoxCommandShapeError('a transfer goes somewhere else');
      return {
        kind: k,
        orderId: null,
        payload: clean({
          fromDeskId,
          toDeskId,
          amount: amount(p, 'amount', { min: 0.01, max: 99_999_999, required: true }),
          comment: text(p, 'comment', { max: 500 }),
        }),
      };
    }
    case 'cash.transfer_accept':
    case 'cash.transfer_reject':
    case 'cash.transfer_cancel':
      return { kind: k, orderId: null, payload: clean({ transferId: uuid(p, 'transferId'), comment: text(p, 'comment', { max: 500 }) }) };
    case 'cash.reverse':
      return { kind: k, orderId: null, payload: { movementId: uuid(p, 'movementId'), comment: text(p, 'comment', { max: 500, required: true }) } };
    case 'shift.open':
      return { kind: k, orderId: null, payload: { openingCash: amount(p, 'openingCash', { min: 0, max: 99_999_999, required: true }) } };
    case 'shift.close':
      return {
        kind: k,
        orderId: null,
        payload: clean({
          closingCash: amount(p, 'closingCash', { min: 0, max: 99_999_999, required: true }),
          countedCard: amount(p, 'countedCard', { min: 0, max: 99_999_999 }),
          notes: text(p, 'notes', { max: 500 }),
        }),
      };
    case 'payment.refund': {
      const orderId = uuid(p, 'orderId')!;
      return {
        kind: k,
        orderId,
        payload: clean({
          orderId,
          paymentId: uuid(p, 'paymentId'),
          amount: amount(p, 'amount', { min: 0.01, max: 99_999_999 }),
          reason: text(p, 'reason', { max: 250, required: true }),
        }),
      };
    }
    case 'order.courier_returned': {
      const orderId = uuid(p, 'orderId')!;
      return {
        kind: k,
        orderId,
        payload: clean({ orderId, cancel: p.cancel === undefined ? undefined : bool(p, 'cancel'), notTaken: p.notTaken === true ? true : undefined }),
      };
    }
    case 'order.booking_fee': {
      const orderId = uuid(p, 'orderId')!;
      return { kind: k, orderId, payload: { orderId, bookingFee: amount(p, 'bookingFee', { min: 0, max: 99_999_999, required: true }) } };
    }
    case 'order.close': {
      const orderId = uuid(p, 'orderId')!;
      return { kind: k, orderId, payload: { orderId } };
    }
    case 'debt.repay':
      return {
        kind: k,
        orderId: null,
        payload: {
          debtId: uuid(p, 'debtId'),
          type: oneOf(p, 'type', ['CASH', 'CARD'] as const),
          amount: amount(p, 'amount', { min: 0.01, max: 99_999_999, required: true }),
        },
      };
    case 'debt.transfer':
      // Только тот, кто уже есть в справочнике: нового гостя кабинет не заводит.
      return {
        kind: k,
        orderId: null,
        payload: {
          debtId: uuid(p, 'debtId'),
          debtorKind: oneOf(p, 'debtorKind', ['CUSTOMER', 'STAFF'] as const),
          debtorId: uuid(p, 'debtorId'),
          reason: text(p, 'reason', { max: 250, required: true }),
        },
      };
    case 'debt.unlink':
      return { kind: k, orderId: null, payload: { debtId: uuid(p, 'debtId'), reason: text(p, 'reason', { max: 250, required: true }) } };
    case 'table.join': {
      const tableId = uuid(p, 'tableId')!;
      const tableIds = uuids(p.tableIds, 'tableIds', 16);
      if (!tableIds?.length) throw new BoxCommandShapeError('tableIds must name at least one table');
      if (tableIds.includes(tableId)) throw new BoxCommandShapeError('a table cannot be joined to itself');
      return { kind: k, orderId: null, payload: { tableId, tableIds } };
    }
    case 'table.split':
      return { kind: k, orderId: null, payload: clean({ tableId: uuid(p, 'tableId'), tableIds: uuids(p.tableIds, 'tableIds', 16) }) };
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
