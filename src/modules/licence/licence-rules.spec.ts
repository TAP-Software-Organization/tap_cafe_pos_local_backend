import { generateKeyPairSync } from 'crypto';
import { throwawayIssuer } from '../../../test/licence-issuer';
import {
  blockedFrom,
  DAY_MS,
  ladder,
  Licence,
  parsePublicKey,
  replacement,
  verifyLicence,
} from './licence-rules';

const BRANCH = '11111111-1111-4111-8111-111111111111';
const OTHER_BRANCH = '22222222-2222-4222-8222-222222222222';

describe('reading a licence', () => {
  const issuer = throwawayIssuer();
  const key = parsePublicKey(issuer.publicKeyPem)!;
  const licence = (extra = {}) => issuer.licence(BRANCH, 1_000, 2_000, extra);

  it('takes a good one', () => {
    const checked = verifyLicence(licence(), key, BRANCH);

    expect(checked).toMatchObject({
      licence: { branchId: BRANCH, plan: 'PRO', issuedAt: 1_000, validUntil: 2_000 },
    });
  });

  it('turns down a payload changed after signing', () => {
    const signed = licence();
    const longer = signed.payload.replace('1970', '2099');

    expect(verifyLicence({ ...signed, payload: longer }, key, BRANCH)).toEqual({
      reason: 'bad signature',
    });
  });

  it('turns down a licence signed by somebody else', () => {
    const forged = throwawayIssuer().licence(BRANCH, 1_000, 2_000);

    expect(verifyLicence(forged, key, BRANCH)).toEqual({ reason: 'bad signature' });
  });

  it('turns down another branch', () => {
    expect(verifyLicence(licence(), key, OTHER_BRANCH)).toEqual({
      reason: 'licence is for another branch',
    });
  });

  it('turns down a version it does not know', () => {
    expect(verifyLicence(licence({ v: 2 }), key, BRANCH)).toEqual({
      reason: 'unknown licence version 2',
    });
  });

  it('turns down a box that cannot say which branch it is', () => {
    expect(verifyLicence(licence(), key, null)).toEqual({
      reason: 'this box does not know its branch',
    });
  });

  it('turns down dates nobody can read', () => {
    const bad = issuer.signText(
      JSON.stringify({ v: 1, branchId: BRANCH, plan: 'PRO', issuedAt: 'soon', validUntil: 'later' }),
    );

    expect(verifyLicence(bad, key, BRANCH)).toEqual({ reason: 'licence dates are unreadable' });
  });

  it.each([[null], ['text'], [{}], [{ payload: 1, signature: 2 }]])(
    'turns down %j without throwing',
    (shape) => {
      expect(verifyLicence(shape, key, BRANCH)).toEqual({ reason: 'not a signed licence' });
    },
  );
});

describe('the public key', () => {
  const issuer = throwawayIssuer();
  const raw = issuer.publicKeyDer.subarray(-32);

  it.each([
    ['PEM', issuer.publicKeyPem],
    ['PEM with its newlines flattened by an env file', issuer.publicKeyPem.replace(/\n/g, '\\n')],
    ['base64 SPKI', issuer.publicKeyDer.toString('base64')],
    ['base64 of the raw 32 bytes', raw.toString('base64')],
  ])('is read from %s', (_name, text) => {
    const signed = issuer.licence(BRANCH, 1, 2);

    expect(verifyLicence(signed, parsePublicKey(text)!, BRANCH)).toHaveProperty('licence');
  });

  it('is refused if it is not Ed25519', () => {
    const { publicKey } = generateKeyPairSync('x25519');
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    expect(parsePublicKey(pem)).toBeNull();
  });

  it('is refused if it is nonsense', () => {
    expect(parsePublicKey('not a key')).toBeNull();
  });
});

describe('the ladder', () => {
  const validUntil = Date.UTC(2027, 1, 1);
  const at = (days: number, ms = 0) => validUntil + days * DAY_MS + ms;

  it.each([
    ['a long way out', -30, 0, 'OK', 30],
    ['a moment before the warning', -7, -1, 'OK', 8],
    ['7 days before', -7, 0, 'WARNING', 7],
    ['the last day', -1, 0, 'WARNING', 1],
    ['the last moment', 0, 0, 'WARNING', 0],
    ['the first moment of day 1', 0, 1, 'GRACE', 7],
    ['the end of day 1', 1, 0, 'GRACE', 7],
    ['the first moment of day 2', 1, 1, 'GRACE', 6],
    ['the end of day 7', 7, 0, 'GRACE', 1],
    ['the first moment of day 8', 7, 1, 'LIMITED', 14],
    ['the end of day 8', 8, 0, 'LIMITED', 14],
    ['the end of day 21', 21, 0, 'LIMITED', 1],
    ['the first moment of day 22', 21, 1, 'BLOCKED', 0],
    ['the end of day 22', 22, 0, 'BLOCKED', 0],
    ['a year on', 365, 0, 'BLOCKED', 0],
  ])('%s', (_name, days, ms, state, daysLeft) => {
    expect(ladder(validUntil, at(days, ms))).toEqual({ state, daysLeft });
  });

  it('closes new orders the moment day 21 is over', () => {
    expect(ladder(validUntil, blockedFrom(validUntil)).state).toBe('LIMITED');
    expect(ladder(validUntil, blockedFrom(validUntil) + 1).state).toBe('BLOCKED');
  });
});

describe('which licence is kept', () => {
  const held = (issuedAt: number, validUntil: number) =>
    ({ issuedAt, validUntil }) as Licence;

  it('takes the first one', () => {
    expect(replacement(null, held(1, 2), 3)).toBe('REPLACE');
  });

  it('takes a longer one, whenever it was issued', () => {
    expect(replacement(held(10, 100), held(5, 200), 50)).toBe('REPLACE');
  });

  it('takes a newer one with the same date', () => {
    expect(replacement(held(10, 100), held(11, 100), 50)).toBe('REPLACE');
  });

  it('has nothing to do for the same licence again', () => {
    expect(replacement(held(10, 100), held(10, 100), 50)).toBe('SAME');
  });

  it('keeps a valid longer one over a newer shorter one', () => {
    expect(replacement(held(10, 100), held(20, 90), 50)).toBe('SHORTER');
  });

  it('keeps an expired one over a shorter one that is not newer', () => {
    expect(replacement(held(10, 100), held(10, 90), 150)).toBe('SHORTER');
  });

  it('takes whatever the cloud sends now once the held one has expired', () => {
    expect(replacement(held(10, 100), held(5, 90), 150, true)).toBe('REPLACE');
  });

  it('keeps a valid longer one over the cloud as well', () => {
    expect(replacement(held(10, 100), held(20, 90), 50, true)).toBe('SHORTER');
  });

  it('takes a newer shorter one once the held one has expired', () => {
    expect(replacement(held(10, 100), held(20, 90), 150)).toBe('REPLACE');
  });
});
