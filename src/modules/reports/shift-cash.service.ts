import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ShiftReportService } from '../shifts/shift-report.service';
import { PrismaService } from '../../common/prisma/prisma.service';

import { paymentsNetOfFee, periodOut, type Period } from './sales-reports.service';

/**
 * «Касса за день / смену» — сверка реальных денег с системными (Rasul,
 * 8 Dec 2026: «если плюсы и минусы не нашлись, тогда фиксируем прибыль как на
 * кассе, то есть реальные деньги»).
 *
 * По каждой смене, простыми строками:
 *   система   — что касса записала: наличные, карта, прочее (оплаты − возвраты
 *               + погашенные долги), всего;
 *   ожидалось — наличные в ящике (открытие + наличные системы + внесения −
 *               расходы − авансы − изъятия, как бокс считает при закрытии) и
 *               итог терминала;
 *   пересчитано — что ввёл кассир при закрытии (closing_cash, counted_card);
 *   разница   — пересчитано − ожидалось: минус — недостача, плюс — излишек;
 *   объяснено — что админ потом нашёл (shift_reconciliations): забытая оплата,
 *               не тот способ, не записанный расход, ошибка пересчёта;
 *   не объяснено — остальное.
 *
 * ПРАВИЛО. Необъяснённая разница фиксируется как реальные деньги сразу при
 * закрытии смены — без ожидания проверки — и остаётся редактируемой:
 * объяснение переносит часть её в «объяснено», сторно объяснения возвращает
 * обратно. Реальные деньги смены = система + необъяснённая разница. Прибыль
 * («Бухгалтерия → Прибыль») показывает её своей строкой «Недостача / излишек
 * по кассе». Объяснённая часть в реальные деньги не идёт: то, что нашли, уже
 * записано там, где ему место (оплата — в своей смене, расход — в расходах).
 *
 * Деньги — как их видит ящик: оплаты за вычетом доли доставки, которую
 * оставляют себе курьеры (12 дек 2026: касса сходится с кабинетом) — то же
 * правило, что tillPayments в «Отчётах» (`paymentsNetOfFee`): доставка
 * снимается с последней оплаты заказа и не больше, чем заплачено сверх еды.
 * Снятое отдаётся отдельно: deliveryFeesCash / deliveryFeesCard /
 * deliveryFeesOther («Доставка — курьерам»). Заказ, чья доставка идёт
 * ресторану (orders.delivery_fee_to_cafe, NULL — настройка филиала), ничего
 * не снимает.
 * Возвраты — в смене, из ящика которой они ушли (по времени,
 * как shift-drawer.service.ts на боксе). Смена без сохранённой сверки
 * (закрыта старым боксом) получает ожидаемое, посчитанное здесь, и разницу по
 * наличным из closing_cash; разницы по карте у неё нет.
 *
 * Порт облачного apps/gateway/src/modules/cafe/shift-cash.service.ts — тот же
 * SQL и тот же JSON, чтобы касса показала его без интернета. Меняешь одну —
 * меняй другую. Объяснять разницу можно только в кабинете (облако): здесь
 * объяснения только читаются, они приходят синком (shift_reconciliations).
 */

/** Kinds of explanation (CHECK shift_reconciliations_kind_check, identical on the box). */
export const EXPLANATION_KINDS = ['LATE_PAYMENT', 'WRONG_METHOD', 'UNRECORDED_EXPENSE', 'COUNT_ERROR', 'OTHER'] as const;
export type ExplanationKind = (typeof EXPLANATION_KINDS)[number];
export const RECON_METHODS = ['CASH', 'CARD'] as const;
export type ReconMethod = (typeof RECON_METHODS)[number];

/** The rule, as the report states it to whoever reads the JSON. */
export const RECONCILIATION_RULE =
  'Unexplained difference is fixed as real money at shift close: real money = system money + unexplained difference. ' +
  'An explanation moves part of the difference to «explained»; a reversal moves it back.';

const MAX_SHIFTS_IN_REPORT = 400;
const D = (v: Prisma.Decimal.Value | null | undefined) => new Prisma.Decimal(v ?? 0);
const f2 = (v: Prisma.Decimal) => v.toFixed(2);

type Db = Pick<PrismaService, '$queryRaw'>;

type ShiftRow = {
  id: string;
  status: string;
  openedAt: Date;
  closedAt: Date | null;
  openingCash: string;
  closingCash: string | null;
  expectedCash: string | null;
  expectedCard: string | null;
  countedCard: string | null;
  cashDifference: string | null;
  cardDifference: string | null;
  openedBy: string | null;
  openedByName: string | null;
  closedBy: string | null;
  closedByName: string | null;
  day: string;
};
type Sum = { shiftId: string; type: string; amount: string };
type PaymentSum = Sum & { fee: string };
type ExplanationRow = {
  id: string;
  shiftId: string;
  method: string;
  kind: string;
  amount: string;
  comment: string;
  linkId: string | null;
  reversalOf: string | null;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: Date;
};

/** Money figures of one shift or of a sum of shifts. */
export interface CashFigures {
  openingCash: string;
  /** Captured payments less the delivery fee couriers keep. */
  payments: { cash: string; card: string; other: string };
  /** The delivery fee taken off the payments: it went to the couriers, not into the drawer. */
  deliveryFeesCash: string;
  deliveryFeesCard: string;
  deliveryFeesOther: string;
  refunds: { cash: string; card: string; other: string };
  debtsRepaid: { cash: string; card: string };
  system: { cash: string; card: string; other: string; total: string };
  till: { cashIn: string; expenses: string; advances: string; cashOut: string };
  expected: { cash: string; card: string };
  counted: { cash: string | null; card: string | null };
  difference: { cash: string | null; card: string | null; total: string };
  explained: { cash: string; card: string; total: string };
  unexplained: { cash: string; card: string; total: string };
  realMoney: string;
}

@Injectable()
export class ShiftCashService {
  constructor(
    private readonly prisma: PrismaService,
    /// Продажи смены считает та же служба, что печатает бумагу при закрытии:
    /// экран и лента обязаны показывать одно и то же (Расул, 21 дек 2026).
    private readonly reports: ShiftReportService,
  ) {}

  /** The shifts that opened in the period, or the ones named «по сменам», with their money. */
  async report(branchId: string, p: Period) {
    const shifts = await this.shiftRows(this.prisma, branchId, p);
    const [figures, sales] = await Promise.all([
      shiftFigures(this.prisma, shifts),
      // Что продали: блюда, время столов, обслуживание, скидки, отмены — те
      // же строки, что выходят на ленте при закрытии смены.
      this.reports.salesFor(
        shifts.map((s) => ({ id: s.id, branchId, openedAt: s.openedAt, closedAt: s.closedAt }) as never),
      ),
    ]);
    const rows = shifts.map((s) => ({
      ...head(s),
      ...figures.get(s.id)!.money,
      sales: sales.get(s.id)!,
      explanations: figures.get(s.id)!.explanations,
    }));

    // Day totals: a shift counts on the working day it opened on.
    const days = new Map<string, typeof rows>();
    for (const r of rows) days.set(r.day, [...(days.get(r.day) ?? []), r]);
    return {
      period: periodOut(p),
      currency: 'TMT',
      rule: RECONCILIATION_RULE,
      shifts: rows,
      days: [...days.entries()].map(([day, list]) => ({ day, shifts: list.length, ...addUp(list) })),
      totals: { shifts: rows.length, ...addUp(rows) },
    };
  }

  /** Shifts of the branch that opened in the period, newest first — for the «по сменам» picker. */
  async shiftList(branchId: string, p: Period, limit = 200) {
    const take = Math.min(Math.max(Math.trunc(limit) || 200, 1), 500);
    const rows = await this.prisma.$queryRaw<ShiftRow[]>`
      ${shiftSelect(p)}
      WHERE s.branch_id = ${branchId}::uuid AND s.opened_at >= ${p.start} AND s.opened_at < ${p.end}
      ORDER BY s.opened_at DESC LIMIT ${take}`;
    return {
      period: periodOut(p),
      shifts: rows.map((s) => ({
        ...head(s),
        countedCash: s.closingCash == null ? null : f2(D(s.closingCash)),
        cashDifference: s.cashDifference == null ? null : f2(D(s.cashDifference)),
        cardDifference: s.cardDifference == null ? null : f2(D(s.cardDifference)),
      })),
    };
  }

  // ------------------------------------------------------------------ SQL

  private async shiftRows(db: Db, branchId: string, p: Period | null, only?: string[]): Promise<ShiftRow[]> {
    const ids = only ?? p?.shifts?.map((s) => s.id);
    if (ids) {
      return db.$queryRaw<ShiftRow[]>`
        ${shiftSelect(p)}
        WHERE s.branch_id = ${branchId}::uuid AND s.id = ANY(${ids}::uuid[])
        ORDER BY s.opened_at`;
    }
    return db.$queryRaw<ShiftRow[]>`
      ${shiftSelect(p)}
      WHERE s.branch_id = ${branchId}::uuid AND s.opened_at >= ${p!.start} AND s.opened_at < ${p!.end}
      ORDER BY s.opened_at LIMIT ${MAX_SHIFTS_IN_REPORT}`;
  }
}

/**
 * Every figure of every shift: five grouped queries for all of them, never one
 * per shift.
 */
export async function shiftFigures(db: Db, shifts: ShiftRow[]) {
  const out = new Map<string, { money: CashFigures; explanations: ReturnType<typeof explanationOut>[] }>();
  if (!shifts.length) return out;
  const ids = shifts.map((s) => s.id);
  const [payments, refunds, debts, moves, explanations] = await Promise.all([
    // Net of the delivery fee couriers keep, by the rule «Отчёты» use.
    db.$queryRaw<PaymentSum[]>`
      WITH ${paymentsNetOfFee(Prisma.sql`
        SELECT op.* FROM order_payments op
        WHERE op.shift_id = ANY(${ids}::uuid[]) AND op.status = 'CAPTURED' AND op.refund_of IS NULL`)}
      SELECT pn.shift_id::text AS "shiftId", pn.type::text AS type,
             SUM(pn.net)::text AS amount, SUM(pn.fee_cut)::text AS fee
      FROM pn
      GROUP BY 1, 2`,
    // Refunds leave the drawer that is open when they are given, whatever
    // shift the payment was booked on.
    db.$queryRaw<Sum[]>`
      SELECT s.id::text AS "shiftId", op.type::text AS type, SUM(op.amount)::text AS amount
      FROM shifts s
      JOIN order_payments op ON op.branch_id = s.branch_id
        AND op.status = 'REFUNDED' AND op.refund_of IS NOT NULL
        AND COALESCE(op.refunded_at, op.created_at) >= s.opened_at
        AND COALESCE(op.refunded_at, op.created_at) <= COALESCE(s.closed_at, now())
      WHERE s.id = ANY(${ids}::uuid[])
      GROUP BY 1, 2`,
    db.$queryRaw<Sum[]>`
      SELECT dp.shift_id::text AS "shiftId", dp.type AS type, SUM(dp.amount)::text AS amount
      FROM debt_payments dp
      WHERE dp.shift_id = ANY(${ids}::uuid[])
      GROUP BY 1, 2`,
    db.$queryRaw<Sum[]>`
      SELECT m.shift_id::text AS "shiftId", m.type AS type, SUM(m.amount)::text AS amount
      FROM cash_movements m
      WHERE m.shift_id = ANY(${ids}::uuid[])
      GROUP BY 1, 2`,
    db.$queryRaw<ExplanationRow[]>`
      SELECT r.id::text AS id, r.shift_id::text AS "shiftId", r.method, r.kind, r.amount::text AS amount,
             r.comment, r.link_id::text AS "linkId", r.reversal_of::text AS "reversalOf",
             r.created_by::text AS "createdBy", COALESCE(u.username, u.phone) AS "createdByName", r.created_at AS "createdAt"
      FROM shift_reconciliations r
      LEFT JOIN users u ON u.id = r.created_by
      WHERE r.shift_id = ANY(${ids}::uuid[])
      ORDER BY r.created_at`,
  ]);
  const pick = (rows: Sum[], id: string, type: string) => D(rows.find((r) => r.shiftId === id && r.type === type)?.amount);
  const others = (rows: Sum[], id: string) =>
    rows.filter((r) => r.shiftId === id && r.type !== 'CASH' && r.type !== 'CARD').reduce((a, r) => a.add(D(r.amount)), D(0));
  const fees = payments.map((r) => ({ shiftId: r.shiftId, type: r.type, amount: r.fee }));

  for (const s of shifts) {
    const id = s.id;
    const pay = { cash: pick(payments, id, 'CASH'), card: pick(payments, id, 'CARD'), other: others(payments, id) };
    const fee = { cash: pick(fees, id, 'CASH'), card: pick(fees, id, 'CARD'), other: others(fees, id) };
    const ref = { cash: pick(refunds, id, 'CASH'), card: pick(refunds, id, 'CARD'), other: others(refunds, id) };
    const debt = { cash: pick(debts, id, 'CASH'), card: pick(debts, id, 'CARD') };
    const till = {
      cashIn: pick(moves, id, 'CASH_IN'),
      expenses: pick(moves, id, 'EXPENSE'),
      advances: pick(moves, id, 'SALARY_ADVANCE'),
      cashOut: pick(moves, id, 'CASH_OUT'),
    };
    const sys = {
      cash: pay.cash.sub(ref.cash).add(debt.cash),
      card: pay.card.sub(ref.card).add(debt.card),
      other: pay.other.sub(ref.other),
    };
    const opening = D(s.openingCash);
    const liveCash = opening.add(sys.cash).add(till.cashIn).sub(till.expenses).sub(till.advances).sub(till.cashOut);
    // What the box saw at close wins: it is what the cashier was shown.
    const expectedCash = s.expectedCash != null ? D(s.expectedCash) : liveCash;
    const expectedCard = s.expectedCard != null ? D(s.expectedCard) : sys.card;
    const closed = s.status === 'CLOSED';
    const countedCash = closed && s.closingCash != null ? D(s.closingCash) : null;
    const countedCard = closed && s.countedCard != null ? D(s.countedCard) : null;
    const diffCash = s.cashDifference != null ? D(s.cashDifference) : countedCash ? countedCash.sub(expectedCash) : null;
    const diffCard = s.cardDifference != null ? D(s.cardDifference) : countedCard ? countedCard.sub(expectedCard) : null;

    const mine = explanations.filter((e) => e.shiftId === id);
    const reversed = new Set(mine.filter((e) => e.reversalOf).map((e) => e.reversalOf!));
    const explainedBy = (m: string) => mine.filter((e) => e.method === m).reduce((a, e) => a.add(D(e.amount)), D(0));
    const expCash = explainedBy('CASH');
    const expCard = explainedBy('CARD');
    // No difference recorded — nothing unexplained (and nothing to explain).
    const unCash = diffCash ? diffCash.sub(expCash) : D(0);
    const unCard = diffCard ? diffCard.sub(expCard) : D(0);
    const sysTotal = sys.cash.add(sys.card).add(sys.other);

    out.set(id, {
      money: {
        openingCash: f2(opening),
        payments: { cash: f2(pay.cash), card: f2(pay.card), other: f2(pay.other) },
        deliveryFeesCash: f2(fee.cash),
        deliveryFeesCard: f2(fee.card),
        deliveryFeesOther: f2(fee.other),
        refunds: { cash: f2(ref.cash), card: f2(ref.card), other: f2(ref.other) },
        debtsRepaid: { cash: f2(debt.cash), card: f2(debt.card) },
        system: { cash: f2(sys.cash), card: f2(sys.card), other: f2(sys.other), total: f2(sysTotal) },
        till: { cashIn: f2(till.cashIn), expenses: f2(till.expenses), advances: f2(till.advances), cashOut: f2(till.cashOut) },
        expected: { cash: f2(expectedCash), card: f2(expectedCard) },
        counted: { cash: countedCash ? f2(countedCash) : null, card: countedCard ? f2(countedCard) : null },
        difference: {
          cash: diffCash ? f2(diffCash) : null,
          card: diffCard ? f2(diffCard) : null,
          total: f2((diffCash ?? D(0)).add(diffCard ?? D(0))),
        },
        explained: { cash: f2(expCash), card: f2(expCard), total: f2(expCash.add(expCard)) },
        unexplained: { cash: f2(unCash), card: f2(unCard), total: f2(unCash.add(unCard)) },
        realMoney: f2(sysTotal.add(unCash).add(unCard)),
      },
      explanations: mine.map((e) => explanationOut(e, reversed)),
    });
  }
  return out;
}

/** The shift columns every query reads, with the working day it opened on. */
function shiftSelect(p: Period | null): Prisma.Sql {
  const tz = p?.tz ?? 'Asia/Ashgabat';
  const cut = p?.dayStart ?? 0;
  return Prisma.sql`
    SELECT s.id::text AS id, s.status::text AS status, s.opened_at AS "openedAt", s.closed_at AS "closedAt",
           s.opening_cash::text AS "openingCash", s.closing_cash::text AS "closingCash",
           s.expected_cash::text AS "expectedCash", s.expected_card::text AS "expectedCard",
           s.counted_card::text AS "countedCard",
           s.cash_difference::text AS "cashDifference", s.card_difference::text AS "cardDifference",
           s.opened_by::text AS "openedBy", COALESCE(uo.username, uo.phone) AS "openedByName",
           s.closed_by::text AS "closedBy", COALESCE(uc.username, uc.phone) AS "closedByName",
           to_char(((s.opened_at AT TIME ZONE ${tz}) - make_interval(mins => ${cut}::int))::date, 'YYYY-MM-DD') AS day
    FROM shifts s
    LEFT JOIN users uo ON uo.id = s.opened_by
    LEFT JOIN users uc ON uc.id = s.closed_by`;
}

function head(s: ShiftRow) {
  return {
    id: s.id,
    day: s.day,
    status: s.status,
    openedAt: new Date(s.openedAt).toISOString(),
    closedAt: s.closedAt ? new Date(s.closedAt).toISOString() : null,
    openedBy: s.openedBy ? { id: s.openedBy, name: s.openedByName } : null,
    closedBy: s.closedBy ? { id: s.closedBy, name: s.closedByName } : null,
    /** The box stored its own count at close (box 1.1.20 on). */
    reconciled: s.expectedCash != null,
  };
}

function explanationOut(
  e: { id: string; shiftId: string; method: string; kind: string; amount: Prisma.Decimal | string; comment: string; linkId: string | null; reversalOf: string | null; createdBy: string | null; createdAt: Date; createdByName?: string | null },
  reversed: Set<string> | null,
) {
  return {
    id: e.id,
    shiftId: e.shiftId,
    method: e.method,
    kind: e.kind,
    amount: f2(D(e.amount)),
    comment: e.comment,
    linkId: e.linkId,
    reversalOf: e.reversalOf,
    reversed: reversed ? reversed.has(e.id) : false,
    createdBy: e.createdBy,
    createdByName: e.createdByName ?? null,
    createdAt: new Date(e.createdAt).toISOString(),
  };
}

/** The figures of several shifts added up: a day, or the whole report. */
export function addUp(list: CashFigures[]): Omit<CashFigures, 'counted' | 'difference'> & {
  counted: { cash: string; card: string };
  difference: { cash: string; card: string; total: string };
} {
  const sum = (get: (x: CashFigures) => string | null) => f2(list.reduce((a, x) => a.add(D(get(x))), D(0)));
  return {
    openingCash: sum((x) => x.openingCash),
    payments: { cash: sum((x) => x.payments.cash), card: sum((x) => x.payments.card), other: sum((x) => x.payments.other) },
    deliveryFeesCash: sum((x) => x.deliveryFeesCash),
    deliveryFeesCard: sum((x) => x.deliveryFeesCard),
    deliveryFeesOther: sum((x) => x.deliveryFeesOther),
    refunds: { cash: sum((x) => x.refunds.cash), card: sum((x) => x.refunds.card), other: sum((x) => x.refunds.other) },
    debtsRepaid: { cash: sum((x) => x.debtsRepaid.cash), card: sum((x) => x.debtsRepaid.card) },
    system: { cash: sum((x) => x.system.cash), card: sum((x) => x.system.card), other: sum((x) => x.system.other), total: sum((x) => x.system.total) },
    till: { cashIn: sum((x) => x.till.cashIn), expenses: sum((x) => x.till.expenses), advances: sum((x) => x.till.advances), cashOut: sum((x) => x.till.cashOut) },
    expected: { cash: sum((x) => x.expected.cash), card: sum((x) => x.expected.card) },
    counted: { cash: sum((x) => x.counted.cash), card: sum((x) => x.counted.card) },
    difference: { cash: sum((x) => x.difference.cash), card: sum((x) => x.difference.card), total: sum((x) => x.difference.total) },
    explained: { cash: sum((x) => x.explained.cash), card: sum((x) => x.explained.card), total: sum((x) => x.explained.total) },
    unexplained: { cash: sum((x) => x.unexplained.cash), card: sum((x) => x.unexplained.card), total: sum((x) => x.unexplained.total) },
    realMoney: sum((x) => x.realMoney),
  };
}

// Copied from the cloud (cafe/shift-cash.service.ts) for «Прибыль» on the box.
/**
 * «Недостача / излишек по кассе» for «Прибыль»: the unexplained difference of
 * every closed shift of these branches that opened in [start, end), by the
 * working day it opened on. Same figures as the report, same five queries.
 */
export async function unexplainedByDay(db: Db, branchIds: string[], start: Date, end: Date, tz: string, dayStart = 0) {
  if (!branchIds.length) return [] as { d: string; amount: string }[];
  const p = { tz, dayStart } as Period;
  const shifts = await db.$queryRaw<ShiftRow[]>`
    ${shiftSelect(p)}
    WHERE s.branch_id = ANY(${branchIds}::uuid[]) AND s.status = 'CLOSED'
      AND s.opened_at >= ${start} AND s.opened_at < ${end}`;
  return unexplainedOf(db, shifts);
}

/** The same for named shifts, one row per shift (`d` is the shift id). */
export async function unexplainedOfShifts(db: Db, branchIds: string[], shiftIds: string[]) {
  if (!branchIds.length || !shiftIds.length) return [] as { d: string; amount: string }[];
  const shifts = await db.$queryRaw<ShiftRow[]>`
    ${shiftSelect(null)}
    WHERE s.branch_id = ANY(${branchIds}::uuid[]) AND s.id = ANY(${shiftIds}::uuid[]) AND s.status = 'CLOSED'`;
  const rows = await unexplainedOf(db, shifts, true);
  return rows;
}

async function unexplainedOf(db: Db, shifts: ShiftRow[], byShift = false) {
  const figures = await shiftFigures(db, shifts);
  const days = new Map<string, Prisma.Decimal>();
  for (const s of shifts) {
    const key = byShift ? s.id : s.day;
    days.set(key, (days.get(key) ?? D(0)).add(D(figures.get(s.id)!.money.unexplained.total)));
  }
  return [...days.entries()].map(([d, v]) => ({ d, amount: f2(v) }));
}
