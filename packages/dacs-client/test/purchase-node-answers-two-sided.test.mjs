// What a purchase does with a node answer that names no owner, or that does not agree with itself about the block: nothing is
// paid, no transaction number is recorded as used, and the reported hash stays until a complete answer. The purchase service, its
// stores, approval, handoff and wallet journal are the real ones; the node, the seller, the listing and the clock are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';

import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { readbackService, recordPayment, savedTwoSidedHandoff } = await import('./helpers/saved-two-sided-handoff.mjs');
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');

const OTHER = `0x${'d4'.repeat(32)}`, BLOCK = 7;

const verify = (w, p, txHash) => w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, token: p.token, ...(txHash ? { txHash } : {}) });

const usedNumbers = (w) => JSON.parse(w.table('wallet_nonce_consumptions')).map((row) => row.tx_hash);

async function handedOff(t, options) {
  const w = await retainedLaneWorld(t, standIns, options);
  const p = savedTwoSidedHandoff(w, await w.issue('TEST-payment'));
  w.service = readbackService(w);
  return { w, p };
}

for (const [signer, content] of [['the wallet', {}], ['another key of the account', { from: OTHER }]]) {
  const own = signer === 'the wallet';
  test(`a payment signed by ${signer} ${own ? 'settles' : 'stays held'} through the chain reader`, async (t) => {
    const { w, p } = await handedOff(t);
    const payment = w.signedTransfer(p, content), { hash } = payment;
    if (own) {
      await recordPayment(w, payment);
      w.chainNonce = p.expectedNonce;
    }
    w.node.set(p, payment);
    const { operation, verification } = await verify(w, p, hash);
    // Group (b): an unrecorded transfer from another key stays held; exact saved bytes settle.
    assert.deepEqual([operation.status, verification.outcome, verification.slotBlockNumber],
      own ? ['settled_verified', 'verified', BLOCK] : ['payment_uncertain', 'mismatch_unproven', BLOCK]);
    assert.deepEqual(usedNumbers(w), own ? [hash] : []);
  });
}
