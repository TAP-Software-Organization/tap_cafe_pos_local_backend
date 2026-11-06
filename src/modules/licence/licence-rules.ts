import { createPublicKey, KeyObject, verify } from 'crypto';

/// What the owner decided on 5 November 2026 (decisions Р-3, Р-4, Р-6 in the
/// subscription spec). Nothing here touches a disk or a clock, so every rule
/// can be tested at its exact boundary.

export const DAY_MS = 24 * 60 * 60 * 1000;
const WARNING_DAYS = 7;
const LAST_GRACE_DAY = 7;
const LAST_LIMITED_DAY = 21;
/// A shift already open when new orders close may run this much longer.
export const OPEN_SHIFT_LIMIT_MS = DAY_MS;

export type LicenceState = 'OK' | 'WARNING' | 'GRACE' | 'LIMITED' | 'BLOCKED';

/// `OFF`: this box has no public key, so the mechanism does not exist here.
/// `NONE`: it has one and no licence yet. "Not issued yet" is never a block.
/// `NOT_ENFORCED`: the cloud said enforcement does not apply to this branch, so
/// the box runs as if it had no licence, even if it holds one.
export type LicenceStatusState = LicenceState | 'OFF' | 'NONE' | 'NOT_ENFORCED';

export interface LicenceStatus {
  state: LicenceStatusState;
  daysLeft: number | null;
  validUntil: string | null;
}

/// Exactly what the cloud signs and sends. Kept as received: the signature is
/// over the bytes of `payload`, so it must never be parsed and rebuilt.
export interface SignedLicence {
  payload: string;
  signature: string;
}

export interface Licence {
  branchId: string;
  plan: string;
  issuedAt: number;
  validUntil: number;
  signed: SignedLicence;
}

/// Ed25519's fixed DER header, for a key given as the bare 32 bytes.
const ED25519_SPKI_HEADER = Buffer.from('302a300506032b6570032100', 'hex');

/// Takes a PEM, base64 SPKI or base64 of the raw 32 bytes, because the key
/// reaches a box through an env file and that is where PEM newlines get lost.
export function parsePublicKey(text: string): KeyObject | null {
  const value = text.trim().replace(/\\n/g, '\n');
  try {
    const key = value.includes('BEGIN')
      ? createPublicKey(value)
      : createPublicKey({ key: spkiFromBase64(value), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
}

function spkiFromBase64(value: string): Buffer {
  const der = Buffer.from(value, 'base64');
  return der.length === 32 ? Buffer.concat([ED25519_SPKI_HEADER, der]) : der;
}

/// A licence this box may act on, or the reason it may not. The only way a
/// `Licence` comes into being, so holding one means all of this was checked.
export function verifyLicence(
  signed: unknown,
  key: KeyObject,
  branchId: string | null,
): { licence: Licence } | { reason: string } {
  const { payload, signature } = (signed ?? {}) as Partial<SignedLicence>;
  if (typeof payload !== 'string' || typeof signature !== 'string') {
    return { reason: 'not a signed licence' };
  }

  // Before a single field of the payload is looked at.
  let genuine = false;
  try {
    genuine = verify(null, Buffer.from(payload, 'utf8'), key, Buffer.from(signature, 'base64'));
  } catch {
    genuine = false;
  }
  if (!genuine) return { reason: 'bad signature' };

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return { reason: 'payload is not json' };
  }
  if (body?.v !== 1) return { reason: `unknown licence version ${String(body?.v)}` };
  if (!branchId) return { reason: 'this box does not know its branch' };
  if (String(body.branchId).toLowerCase() !== branchId.toLowerCase()) {
    return { reason: 'licence is for another branch' };
  }
  const issuedAt = Date.parse(String(body.issuedAt));
  const validUntil = Date.parse(String(body.validUntil));
  if (!Number.isFinite(issuedAt) || !Number.isFinite(validUntil)) {
    return { reason: 'licence dates are unreadable' };
  }

  return {
    licence: {
      branchId,
      plan: String(body.plan),
      issuedAt,
      validUntil,
      signed: { payload, signature },
    },
  };
}

/// When new orders close: the moment day 22 starts.
export function blockedFrom(validUntil: number): number {
  return validUntil + LAST_LIMITED_DAY * DAY_MS;
}

/// Where the ladder stands, and how many days are left on the current step.
///
/// Days are whole periods of 24 hours counted from `validUntil` itself, not
/// calendar dates: `validUntil` is the last moment of the licence, one
/// millisecond later is day 1, and day 2 starts 24 hours after that. So there
/// is no gap between the steps and no moment two of them could claim.
export function ladder(
  validUntil: number,
  now: number,
): { state: LicenceState; daysLeft: number } {
  if (now <= validUntil) {
    const daysLeft = Math.ceil((validUntil - now) / DAY_MS);
    return { state: daysLeft <= WARNING_DAYS ? 'WARNING' : 'OK', daysLeft };
  }
  const day = Math.ceil((now - validUntil) / DAY_MS);
  if (day <= LAST_GRACE_DAY) return { state: 'GRACE', daysLeft: LAST_GRACE_DAY + 1 - day };
  if (day <= LAST_LIMITED_DAY) return { state: 'LIMITED', daysLeft: LAST_LIMITED_DAY + 1 - day };
  return { state: 'BLOCKED', daysLeft: 0 };
}

export type Replacement = 'REPLACE' | 'SAME' | 'SHORTER';

/// Whether a good licence takes the place of the one held.
///
/// The ban on shorter licences stops a cafe being cut short by an old file or
/// a replay. The one exception is the only way a cloud correction can land,
/// once the held one has run out anyway: a newer licence, or anything the cloud
/// sends now, since the held licence's `issuedAt` may be the wrong date.
export function replacement(
  current: Licence | null,
  next: Licence,
  now: number,
  fromCloud = false,
): Replacement {
  if (!current) return 'REPLACE';
  if (next.validUntil > current.validUntil) return 'REPLACE';
  if (next.validUntil === current.validUntil) {
    return next.issuedAt > current.issuedAt ? 'REPLACE' : 'SAME';
  }
  const newer = fromCloud || next.issuedAt > current.issuedAt;
  return newer && current.validUntil < now ? 'REPLACE' : 'SHORTER';
}
