import { claimUrl, menuSite } from './menu-site';

/**
 * Where a printed bill sends the diner.
 *
 * Worth a spec of its own because nothing else can catch it: the print
 * succeeds, the paper looks right, and the only person who finds out the QR
 * goes nowhere is a diner who scans it and blames their phone. Every bill
 * printed before this pointed at `menu.shuglabilim.com`, which the guest site
 * has not answered to since it became zakazet.com.
 */
describe('the site a receipt QR points at', () => {
  const held = process.env.MENU_BASE_URL;
  afterEach(() => {
    if (held === undefined) delete process.env.MENU_BASE_URL;
    else process.env.MENU_BASE_URL = held;
  });

  it('is the live guest site when a box says nothing', () => {
    delete process.env.MENU_BASE_URL;
    expect(menuSite()).toBe('https://zakazet.com');
    expect(claimUrl('abc')).toBe('https://zakazet.com/claim/abc');
  });

  it('is never the name the site used to have', () => {
    delete process.env.MENU_BASE_URL;
    expect(claimUrl('abc')).not.toContain('shuglabilim');
  });

  it('is whatever a staging box was told', () => {
    process.env.MENU_BASE_URL = 'https://staging.zakazet.com';
    expect(claimUrl('abc')).toBe('https://staging.zakazet.com/claim/abc');
  });

  it('does not double the slash when the address carries one', () => {
    process.env.MENU_BASE_URL = 'https://zakazet.com/';
    expect(claimUrl('abc')).toBe('https://zakazet.com/claim/abc');
  });

  it('falls back when the variable is set but empty', () => {
    // A compose file with `MENU_BASE_URL=` hands us an empty string, which is
    // not «configured» — it is a box with nothing set.
    process.env.MENU_BASE_URL = '   ';
    expect(menuSite()).toBe('https://zakazet.com');
  });
});
