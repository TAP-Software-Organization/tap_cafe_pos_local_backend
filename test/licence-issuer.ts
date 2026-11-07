import { generateKeyPairSync, sign } from 'crypto';

/// A signer that lives for one test run, standing in for the cloud. The private
/// half never leaves memory, and the real key has no business anywhere near a
/// test.
export function throwawayIssuer() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const signText = (payload: string) => ({
    payload,
    signature: sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64'),
  });
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    publicKeyDer: publicKey.export({ type: 'spki', format: 'der' }),
    signText,
    licence: (
      branchId: string,
      issuedAt: number,
      validUntil: number,
      extra: Record<string, unknown> = {},
    ) =>
      signText(
        JSON.stringify({
          v: 1,
          branchId,
          plan: 'PRO',
          issuedAt: new Date(issuedAt).toISOString(),
          validUntil: new Date(validUntil).toISOString(),
          ...extra,
        }),
      ),
  };
}
