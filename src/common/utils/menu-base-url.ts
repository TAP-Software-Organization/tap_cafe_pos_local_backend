/**
 * Where the guest site lives, for anything a guest has to be able to reach
 * from a printed slip (card #128).
 *
 * One place, because the address has moved once already: receipts printed in
 * cafes still carry `menu.shuglabilim.com`, a domain whose certificate ends
 * on 15 Nov 2026 and is not renewed. A default spelled out in two services is
 * a default that gets changed in one of them.
 */
export function menuBaseUrl(): string {
  const configured = process.env.MENU_BASE_URL?.trim();
  // A trailing slash would make the QR read `…//claim/<id>`, which resolves
  // but looks like a bug on paper.
  return (configured || 'https://zakazet.com').replace(/\/+$/, '');
}
