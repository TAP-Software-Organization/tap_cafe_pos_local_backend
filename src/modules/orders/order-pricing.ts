import { Prisma } from '@prisma/client';
import { money, round2, sumMoney, ZERO } from '../../common/utils/money';
import { AppliedPromotion } from '../promotions/promotion-engine';

/// What an order comes to, once the promotions have had their say.
///
/// Kept apart from the order it prices so the till can ask the same question
/// about a basket that has not been sent yet. A basket priced by the app and
/// an order priced by the server disagreeing is worse than the app saying
/// nothing: the cashier reads the figure out loud before the guest ever sees
/// a bill.
export interface OrderPricingInput {
  subtotal: Prisma.Decimal;
  applied: AppliedPromotion[];

  /// The branch's guardrail against stacked promotions gutting a bill.
  /// Null or absent means no limit beyond the subtotal itself.
  maxOrderDiscountPercent?: number | null;

  /// Service charge, as a percentage of what is left after the discount.
  taxPercent?: number | null;

  /// Charged on top and never discounted — a promotion takes money off the
  /// food, not off the courier.
  deliveryFee?: Prisma.Decimal | number | null;

  /// What holding the table cost. On top like the delivery fee, and outside
  /// the service charge for the same reason: service is charged on the food,
  /// and a guest who booked has not eaten any more because of it.
  bookingFee?: Prisma.Decimal | number | null;

  /// Услуги филиала, поставленные на этот заказ: VIP-комната, пробковый сбор,
  /// «Персонал — минус 20%». Наценки прибавляются, скидки отнимаются; процент
  /// в обоих случаях считается от еды после акций — от той же базы, что и
  /// процент за обслуживание.
  services?: readonly AppliedService[];

  /// Во что заказ обошёлся кафе: техкарты всех строк по средней закупочной.
  /// Нужен только когда на заказе стоит услуга «По закупочной» (`atCost`);
  /// без него такая услуга ничего не снимает.
  costTotal?: Prisma.Decimal | number | null;
}

/// Одна услуга, как её применили к заказу.
export interface AppliedService {
  direction: string;
  chargeType: string;
  amount: Prisma.Decimal | number;

  /// «По закупочной»: строка снимает со счёта всё, что выше себестоимости.
  /// Пока она стоит на заказе, остальные услуги и обслуживание — ноль.
  atCost?: boolean | null;

  /// Строка за время стола — та, что пришла из сеанса игры, а не из
  /// справочника услуг. Процент считается и от неё: на бильярде время и есть
  /// весь счёт, и «минус 20%» на столе без еды раньше давали ноль (Расул,
  /// 17 дек 2026).
  tableSessionId?: string | null;

  /// Как её зовут. Расчёту имя не нужно, но тот же список показывают гостю —
  /// в корзине планшета и на кассе, — и «плюс 6.75» без объяснения там не
  /// годится.
  name?: string;
  nameRu?: string | null;
  nameTm?: string | null;
  nameTr?: string | null;
}

export interface OrderPricing {
  subtotal: Prisma.Decimal;
  discountTotal: Prisma.Decimal;
  taxTotal: Prisma.Decimal;
  deliveryFee: Prisma.Decimal;
  bookingFee: Prisma.Decimal;

  /// Во что обошлась каждая услуга, в том же порядке, в каком их передали:
  /// вызывающему надо записать эти деньги на свои строки.
  serviceTotals: Prisma.Decimal[];

  /// Сумма наценок и сумма скидок по услугам, обе неотрицательные.
  serviceCharges: Prisma.Decimal;
  serviceDiscounts: Prisma.Decimal;

  total: Prisma.Decimal;
}

/// Обслуживание больше не отдельное число филиала.
///
/// Здесь жил `serviceTaxPercentFor`: он брал процент с филиала и обнулял его
/// для навынос и доставки. Процент переехал в справочник услуг — это и была
/// услуга, просто заведённая мимо него, — и правило «только за столом»
/// переехало вместе с ним, в выбор автоуслуг (`OrdersService.autoServicesFor`).
/// Колонка `branches.service_tax_percent` осталась: она синкуется, и старые
/// боксы читают её по-прежнему.

export function priceOrder(input: OrderPricingInput): OrderPricing {
  const subtotal = round2(input.subtotal);

  let discountTotal = round2(sumMoney(input.applied.map((a) => a.discountAmount)));
  const maxPct = input.maxOrderDiscountPercent ?? 100;
  const discountCap = round2(subtotal.mul(maxPct).div(100));
  if (discountTotal.gt(discountCap)) discountTotal = discountCap;
  if (discountTotal.gt(subtotal)) discountTotal = subtotal;
  if (discountTotal.lt(0)) discountTotal = ZERO;

  const services = input.services ?? [];
  const atCostIndex = services.findIndex((s) => s.atCost === true);
  const atCost = atCostIndex >= 0;

  // По закупочной гость платит то, во что еда обошлась кафе — и ничего
  // сверху: ни обслуживания, ни других услуг.
  const taxPercent = atCost ? 0 : input.taxPercent ?? 0;
  const taxable = subtotal.sub(discountTotal);

  // Время стола приходит такими же строками услуг, только фиксированными и
  // привязанными к сеансу игры. Процент — и скидка, и наценка — считается от
  // еды после акций плюс время, которое в счёте осталось: долю гостя, уже
  // рассчитавшегося отдельным счётом, сеанс снял минусовой строкой, и
  // скидывать с неё второй раз не с чего. Ниже нуля время не уходит: такой
  // счёт никому ничего не должен.
  const timeNet = services.reduce((acc, s) => {
    if (!s.tableSessionId) return acc;
    const amount = money(s.amount);
    return s.direction === 'DISCOUNT' ? acc.sub(amount) : acc.add(amount);
  }, ZERO);
  const timeBase = timeNet.lt(0) ? ZERO : round2(timeNet);
  const percentBase = round2(taxable.add(timeBase));

  const taxTotal = round2(percentBase.mul(taxPercent).div(100));

  const deliveryFee = input.deliveryFee == null ? ZERO : money(input.deliveryFee);
  const bookingFee = input.bookingFee == null ? ZERO : money(input.bookingFee);

  // Процент услуги берётся от `percentBase` — еда после акций плюс время
  // стола, — от той же базы, что и процент за обслуживание. Так «минус 20%
  // персоналу» снимает и со стоимости еды, и со стоимости игры, но не трогает
  // ни поездку курьера, ни бронь: за них кафе заплатило, сколько бы ни стоил
  // обед.
  const cost = input.costTotal == null ? null : round2(money(input.costTotal));
  const serviceTotals = services.map((s, i) => {
    if (atCost) {
      if (i !== atCostIndex || cost == null) return ZERO;
      const off = round2(taxable.sub(cost));
      return off.lt(0) ? ZERO : off;
    }
    return s.chargeType === 'PERCENT'
      ? round2(percentBase.mul(money(s.amount)).div(100))
      : money(s.amount);
  });
  let serviceCharges = ZERO;
  let serviceDiscounts = ZERO;
  services.forEach((s, i) => {
    if (s.direction === 'DISCOUNT' || i === atCostIndex) serviceDiscounts = serviceDiscounts.add(serviceTotals[i]);
    else serviceCharges = serviceCharges.add(serviceTotals[i]);
  });
  serviceCharges = round2(serviceCharges);
  serviceDiscounts = round2(serviceDiscounts);

  let total = round2(
    subtotal
      .sub(discountTotal)
      .add(taxTotal)
      .add(deliveryFee)
      .add(bookingFee)
      .add(serviceCharges)
      .sub(serviceDiscounts),
  );
  // Скидок может набраться больше, чем стоит счёт. Гость тогда не должен
  // кафе ничего — но и кафе не должно гостю: ниже нуля счёт не опускается.
  if (total.lt(0)) total = ZERO;

  return {
    subtotal,
    discountTotal,
    taxTotal,
    deliveryFee,
    bookingFee,
    serviceTotals,
    serviceCharges,
    serviceDiscounts,
    total,
  };
}
