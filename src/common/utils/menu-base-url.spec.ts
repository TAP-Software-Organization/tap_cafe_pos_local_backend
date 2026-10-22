import { menuBaseUrl } from './menu-base-url';

/**
 * Where a guest is sent by the QR on a printed slip (card #128).
 *
 * A receipt outlives the deploy that printed it. `shuglabilim.com` is being
 * dropped and its certificate ends on 15 Nov 2026, so a slip carrying it
 * fails in a guest's hand with a certificate warning — which is why the
 * default lives in one place now instead of two.
 */
describe('the address printed on a receipt', () => {
  const was = process.env.MENU_BASE_URL;
  afterEach(() => {
    if (was === undefined) delete process.env.MENU_BASE_URL;
    else process.env.MENU_BASE_URL = was;
  });

  it('is zakazet when a box was given nothing', () => {
    delete process.env.MENU_BASE_URL;

    expect(menuBaseUrl()).toBe('https://zakazet.com');
  });

  it('never falls back to the domain that is going away', () => {
    delete process.env.MENU_BASE_URL;

    expect(menuBaseUrl()).not.toContain('shuglabilim');
  });

  it('honours the address a cafe was given', () => {
    process.env.MENU_BASE_URL = 'https://menu.zakazet.com';

    expect(menuBaseUrl()).toBe('https://menu.zakazet.com');
  });

  it('drops a trailing slash, which would print as //claim', () => {
    process.env.MENU_BASE_URL = 'https://zakazet.com/';

    // It resolves either way, and it looks like a bug on paper.
    expect(menuBaseUrl()).toBe('https://zakazet.com');
  });

  it('treats an empty setting as no setting', () => {
    process.env.MENU_BASE_URL = '   ';

    // A box provisioned with an empty line in its .env must not print
    // "/claim/<id>" with no host in front of it.
    expect(menuBaseUrl()).toBe('https://zakazet.com');
  });
});
