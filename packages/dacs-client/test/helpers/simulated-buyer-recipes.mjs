// Simulated release only. The test authority signs both the recipe and the exact list.
import { generateKeyPairSync } from 'node:crypto';
import { contentHash, ed25519Sign, rawPublicKey, signComponentArtifact, signedBytes } from '@kynesyslabs/dacs';

export async function simulatedBuyerRecipes() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = rawPublicKey(publicKey);
  const signer = 'did:demos:agent:' + Buffer.from(raw).toString('hex');
  const sign = bytes => ed25519Sign(bytes, privateKey);
  const recipe = await signComponentArtifact({
    recipeVersion: 1, scheme: 'did', defaultMethod: { kind: 'self-signed' }, defaultMaxAgeSec: 3600,
    parserRules: { format: 'raw', matcher: 'present' }, retryClass: 'permanent', availability: 'live',
    governance: { proposedBy: signer, acceptedAt: 1, anchoring: 'in-code' },
  }, 'dacs-recipe:v1:', { algorithm: 'ed25519', signer, sign });
  const entries = [recipe];
  const bytes = signedBytes('dacs-x-recipe-list:v1:', contentHash({ entries }));
  const signature = { algorithm: 'ed25519', signer, value: Buffer.from(sign(bytes)).toString('base64url') };
  return { list: { entries, signature }, signerKey: { signer, publicKey: Uint8Array.from(raw) } };
}
