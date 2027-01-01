import './helpers/wire-client-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { TESTNET_PROFILE_TP1 } from '@kynesyslabs/dacs/wire';
import { withTransaction } from '../src/dacs/transfer-record.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { BOUND_PIN_VERSION } = await import('./helpers/native-payment-relay.mjs');
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { walletPaymentContent } = await import('./helpers/signed-transfer.mjs');

test('ordinary buyer never asks an active result reader on settlement, repeat or restart', async t => {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
  const seed = w.seedCommitted;
  w.seedCommitted = async (...args) => {
    const p = await seed(...args);
    const row = w.ops.get(w.accountId, p.operationId);
    row.terms.protocol.wireProfile.modules = TESTNET_PROFILE_TP1.tuple;
    w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?')
      .run(JSON.stringify(row.terms), contentHash(row.terms), p.operationId);
    return p;
  };
  const p = await w.issue('TEST-ordinary-no-result');
  const { operationId } = p, coords = w.coordinates.get(operationId);
  const content = { ...walletPaymentContent(coords.payload.content), from: w.seller.address, from_ed25519_address: w.wallet.address };
  const hash = sha256Hex(JSON.stringify(content)), blockNumber = 7;
  const body = { hash, status: 'confirmed', blockNumber, content, signature: { type: 'ed25519', data: w.seller.signHex(hash) } };
  const observation = withTransaction({ status: 'included', execution: 'executed', nonce: content.nonce,
    txHash: hash, payer: coords.from, payee: coords.target, amountOs: coords.amountOs, blockNumber, sourceDisposition: 'included' }, body);
  w.chainNonce = p.expectedNonce;
  let requests = 0;
  const purchaseChecks = { finalResultFrom: 0, async provePayment() { requests++; return { state: 'not-checked' }; } };
  for (const restart of [false, true]) {
    if (restart) await w.restart();
    w.node.answer(hash, { observation, body });
    const service = w.serviceWith(w.protocol, { purchaseChecks });
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await service.verifyDeal({ accountId: w.accountId, operationId, txHash: hash });
      assert.equal(result.operation.terms.protocol.partyCheck, undefined);
      assert.equal(result.operation.status, 'settled_verified');
      assert.equal(result.verification.outcome, 'verified');
      assert.equal(requests, 0);
    }
  }
});
