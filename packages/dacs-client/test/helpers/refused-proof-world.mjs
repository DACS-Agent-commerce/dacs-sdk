import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentHash } from '@kynesyslabs/dacs';
import { buildNativeTransferPayload, payloadHash } from '../../src/dacs/wallet-transactions.mjs';
import { refusedPaymentProof } from '../../src/devnet-demo/issued-readback.mjs';
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';
import { nativeWalletLaneKey } from '../../src/wallet/effect-history.mjs';

export const pins = { network: 'testnet', chainIdentity: 'a'.repeat(64), pinVersion: 'test' };
const transportBinding = { network: pins.network, chainIdentity: pins.chainIdentity };
export const from = '0x' + '1'.repeat(64), lane = nativeWalletLaneKey(pins, from);
export const unsigned = { proof: 'nothing-signed' };
export const doubt = { code: 'payment_recovery_uncertain' };

export function handoff(id = 'first', expectedNonce = 3, twoSided = true) {
  const target = '0x' + '2'.repeat(64), amountOs = '1000000000';
  const terms = { network: pins.network, domain: { mode: 'public-chain-read', ...transportBinding },
    buyer: { wallet: from }, seller: { payee: target }, price: { amountOs },
    protocol: { jobId: id, transportBinding, ...(twoSided ? { partyCheck: 'two-sided' } : {}) } };
  const operation = { id, kind: 'purchase', terms, termsHash: contentHash(terms), status: 'payment_handoff', state: { protocol: {} } };
  const payload = buildNativeTransferPayload({ from, to: target, amountOs, nonce: expectedNonce, timestamp: 1000, encoding: 'os-string' });
  const data = { nonceFence: expectedNonce - 1, expectedNonce, payloadHash: payloadHash(payload) };
  const coordinates = { operationId: id, kind: 'dem-transfer', network: pins.network, from, target, amountOs, payload,
    ...data, reportedTxHash: null, observation: null };
  return { operation, coordinates, events: [{ type: 'payment_handoff', seq: 1, data }] };
}

export function proofWorld(t) {
  const dir = mkdtempSync(join(tmpdir(), 'refused-local-')), path = join(dir, 'journal.sqlite');
  const open = mode => openDurableWalletJournal({ path, mode, lockTimeoutMs: 0 });
  const source = { journal: open('create'), pins, transportBinding, nativeTransferClaimed: async () => null,
    rpc() { throw new Error('proof must be local'); } };
  t.after(() => { source.journal.close(); rmSync(dir, { recursive: true, force: true }); });
  return { path, source, restart() { source.journal.close(); source.journal = open('open'); },
    read: (row = handoff(), options) => refusedPaymentProof({ sourceCapability: source, ...row, ...options }) };
}
