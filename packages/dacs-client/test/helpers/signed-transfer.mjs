import { createHash } from 'node:crypto';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';

export const sender = createEphemeralWallet();

export function signedTransfer(content, signer = sender) {
  if (content.from !== signer.address || content.from_ed25519_address !== signer.address) throw new Error('test transfer needs its payer');
  const hash = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  return { hash, content, signature: { type: 'ed25519', data: signer.signHex(hash) } };
}
