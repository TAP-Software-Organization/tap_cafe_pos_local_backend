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
}

/// Одна услуга, как её применили к заказу.
export interface AppliedService {
  direction: string;
  chargeType: string;
  amount: Prisma.Decimal | number;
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

/// What the service charge is for this order, given what the branch charges.
///
/// Service is paid for being waited on at a table. A courier run and a bag
/// handed over the counter are not that — nobody laid the table, carried the
/// plates or cleared them — and a guest charged ten per cent "за
/// обслуживание" on a delivery is being charged for something that did not
/// happen. Both now come to the branch's figure only when the guest is
/// sitting in the room.
///
/// Lives here beside the arithmetic it feeds, so the quote the till reads out
/// and the bill the guest pays cannot answer this differently.
export function serviceTaxPercentFor(
  orderType: 'DINE_IN' | 'TAKEAWAY' | 'DELIVERY',
  branchPercent: number | null | undefined,
): number {
  if (orderType === 'TAKEAWAY' || orderType === 'DELIVERY') return 0;
  return branchPercent ?? 0;
}

export function priceOrder(input: OrderPricingInput): OrderPricing {
  const subtotal = round2(input.subtotal);

  let discountTotal = round2(sumMoney(input.applied.map((a) => a.discountAmount)));
  const maxPct = input.maxOrderDiscountPercent ?? 100;
  const discountCap = round2(subtotal.mul(maxPct).div(100));
  if (discountTotal.gt(discountCap)) discountTotal = discountCap;
  if (discountTotal.gt(subtotal)) discountTotal = subtotal;
  if (discountTotal.lt(0)) discountTotal = ZERO;

  const taxPercent = input.taxPercent ?? 0;
  const taxable = subtotal.sub(discountTotal);
  const taxTotal = round2(taxable.mul(taxPercent).div(100));

  const deliveryFee = input.deliveryFee == null ? ZERO : money(input.deliveryFee);
  const bookingFee = input.bookingFee == null ? ZERO : money(input.bookingFee);

  // Процент услуги берётся от еды после акций — от `taxable`, той же базы,
  // что и процент за обслуживание. Так «минус 20% персоналу» снимает со
  // стоимости еды и не трогает ни поездку курьера, ни бронь: за них кафе
  // заплатило, сколько бы ни стоил обед.
  const serviceTotals = (input.services ?? []).map((s) =>
    s.chargeType === 'PERCENT'
      ? round2(taxable.mul(money(s.amount)).div(100))
      : money(s.amount),
  );
  let serviceCharges = ZERO;
  let serviceDiscounts = ZERO;
  (input.services ?? []).forEach((s, i) => {
    if (s.direction === 'DISCOUNT') serviceDiscounts = serviceDiscounts.add(serviceTotals[i]);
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
