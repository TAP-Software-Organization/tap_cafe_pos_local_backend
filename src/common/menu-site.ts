/**
 * Where the QR on a printed bill sends the diner.
 *
 * The guest site is where a bill becomes part of somebody's account: they
 * scan the receipt, sign in, and `/claim/<order id>` attaches the bill to
 * them. The order id on the paper is the same UUID that syncs to the cloud,
 * so the cloud can resolve it.
 *
 * This had been written out twice, with `menu.shuglabilim.com` as the
 * fallback — a name the guest site has not answered to since it became
 * zakazet.com. `MENU_BASE_URL` is not set on a box's `.env`, so every bill a
 * cafe printed carried a QR to nowhere, and nobody could have told from the
 * till: the print succeeds, the paper looks right, and the diner who scans it
 * and gets an error blames their phone.
 *
 * So: one place, and a default that is the live site rather than a name from
 * a previous life. `MENU_BASE_URL` still overrides it, which is how staging
 * boxes point at staging.
 */
const DEFAULT_SITE = 'https://zakazet.com';

/** The guest site this box sends its diners to, without a trailing slash. */
export function menuSite(): string {
  const configured = (process.env.MENU_BASE_URL ?? '').trim();
  return (configured || DEFAULT_SITE).replace(/\/+$/, '');
}

/** The address printed as a QR on a bill, for a diner to claim it. */
export function claimUrl(orderId: string): string {
  return `${menuSite()}/claim/${orderId}`;
}
