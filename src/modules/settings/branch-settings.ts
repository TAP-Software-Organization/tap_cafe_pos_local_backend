/**
 * The branch settings that decide what the till will accept.
 *
 * The two functions here are taken from the server (apps/gateway/src/modules/
 * cafe/branch-settings.ts) so that a guest ordering on the web and a cashier
 * ringing the same order up are told the same thing. The server's file also
 * holds the cafe-page settings — phones, cuisines, the guest payload — which
 * the box has no screen for and so does not carry.
 */

type Paused = { ordersPausedUntil?: Date | null };

/** The pause is over once its time has passed — no job needed to lift it. */
export const pausedUntil = (b: Paused, now = new Date()): Date | null =>
  b.ordersPausedUntil && b.ordersPausedUntil > now ? b.ordersPausedUntil : null;

type DeliveryPricing = {
  deliveryFee: { toString(): string };
  freeDeliveryFrom?: { toString(): string } | null;
};

/**
 * A-14: the delivery fee on this food subtotal — nothing once it reaches the
 * free-delivery line.
 *
 * A line of zero is not the same as no line: `null` means the branch never
 * gives delivery away, while `0` would make every order free.
 */
export function deliveryFeeFor(b: DeliveryPricing, subtotal: number): number {
  const fee = Number(b.deliveryFee.toString());
  const free = b.freeDeliveryFrom != null ? Number(b.freeDeliveryFrom.toString()) : null;
  return free != null && free > 0 && subtotal >= free ? 0 : fee;
}

/**
 * Кому идёт плата за доставку — `branches.delivery_fee_to_cafe` (12 дек 2026,
 * парная миграция 20261212120000_branch_delivery_fee_to_cafe):
 *  - false (по умолчанию, как было всегда) — курьеры оставляют доставку себе:
 *    курьер сдаёт в кассу заказ без доставки, доставка не выручка ресторана;
 *  - true — ресторан платит курьерам сам и забирает доставку: курьер сдаёт
 *    всё, доставка входит в выручку и в «Получено денег».
 * Правило одно в кассе и в кабинете: courierDue (orders/courier-due.ts),
 * NET_TOTAL и tillPayments (reports/sales-reports.service.ts), ящик смены.
 */
export const deliveryFeeToCafe = (b: { deliveryFeeToCafe?: boolean | null }): boolean =>
  b.deliveryFeeToCafe === true;
