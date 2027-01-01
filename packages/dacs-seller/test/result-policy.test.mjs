import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { compileFunction } from 'node:vm';
import { world, jobId, savedBlock } from './helpers/seller-checks-world.mjs';
import { retainedPaymentStore } from '../src/dacs/payment-phase.mjs';

const txHash = 'a'.repeat(64);
test('a custom storage reader keeps the result policy on every seller payment', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'result-seller-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const finalResultFrom of [7, 7, 8, 'not-active']) {
    const calls = [];
    const host = world(dir, { provider: { recordProof: { finalResultFrom } }, parts: {
      async provePayment(input) {
        calls.push(!!input.result);
        return { state: 'listed', txHash: input.txHash, block: { height: input.blockNumber } };
      },
    } });
    try {
      assert.equal(host.wire.agent.finalResultFrom, finalResultFrom);
      for (const id of [jobId, jobId, jobId + '2']) {
        assert.equal(await host.wire.agent.listed({ jobId: id, txHash, blockNumber: 7, proofStart: savedBlock(5) }), true);
      }
      assert.deepEqual(calls, Array(3).fill(finalResultFrom === 7));
    } finally { await host.close(); }
  }
  for (const finalResultFrom of [undefined, null, '', -1, 0.1, 2 ** 53]) {
    assert.throws(() => world(dir, { provider: { recordProof: { finalResultFrom } } }), { code: 'two_sided_final_result_missing' });
  }
});

// Isolate the same nested agent boundary used by native-payment-stage.
const source = readFileSync(new URL('../src/dacs/seller-agent.mjs', import.meta.url), 'utf8');
const readback = source.slice(source.indexOf('async function assertPaymentStillVerifies('), source.indexOf('function recordAnchorError('));
test('only an identical safe height and explicit rule can authorize a two-sided readback', async () => {
  for (const id of [jobId, jobId, jobId + '2']) {
    const intake = { settlementIdentity: { blockNumber: 7 }, settlementId: 's', permitId: 'p', evidenceHash: 'e', evidenceInput: {} };
    const work = { intake, txHash }, session = { jobId: id };
    const current = { ...intake, disposition: 'verified', fulfilment: 'claim' };
    let proofs = 0, two = true;
    const checks = { finalResultFrom: 7, listed: () => { proofs++; return true; } };
    const ports = {
      agreementTerms: () => ({}), verifySellerPaymentIntake: () => current, intakeDepsFor: () => ({}),
      retainedPaymentStore, receiptStore: {},
      canonicalize: JSON.stringify, twoSidedOrder: () => two, hostChecks: () => checks, SellerAgentError: Error,
    };
    const check = compileFunction(readback + '\nreturn assertPaymentStillVerifies;', Object.keys(ports))(...Object.values(ports));
    for (const height of [8, null, -1, '7', 7.5, 2 ** 53]) {
      current.settlementIdentity = { blockNumber: height };
      await assert.rejects(check(session, work), /payment_readback_required/);
      if (height === 8) continue;
      intake.settlementIdentity = current.settlementIdentity;
      await assert.rejects(check(session, work), /payment_readback_required/);
    }
    current.settlementIdentity = intake.settlementIdentity = { blockNumber: 7 };
    for (const rule of [undefined, '', null, -1, 2 ** 53]) {
      checks.finalResultFrom = rule;
      await assert.rejects(check(session, work), /payment_readback_required/);
    }
    two = false;
    await check(session, work);
    assert.equal(proofs, 0);
    two = true;
    checks.finalResultFrom = 7;
    await check(session, work);
    assert.equal(proofs, 1);
  }
});
