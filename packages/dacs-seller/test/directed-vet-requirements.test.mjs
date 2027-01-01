import test from 'node:test';
import assert from 'node:assert/strict';
import { BASE_REQUIREMENT, possibleRequirements, requirementHash } from '@kynesyslabs/dacs';
import { runSellerCounterpartyFlow } from '../src/devnet-demo/agreement-context.mjs';
import { buyer, seller, JOB } from './helpers/protocol-fixture.mjs';

test('T35 — the seller asks otherSide the exact SDK demand selected by each hash', async () => {
  const evaluation = { evaluator: buyer.claim, subject: seller.claim, requirement: requirementHash(BASE_REQUIREMENT) };
  const bundle = { presentedBy: seller.claim };
  const replay = (hash, choices) => runSellerCounterpartyFlow({
    job: { jobId: JOB, open: () => true }, evaluation, requirement: BASE_REQUIREMENT,
    now: () => 1, state: { readPresentation: () => ({ bundle, challenge: {} }) },
    signPresentation: (_job, kept) => kept.bundle,
    checkAnswer: () => ({ presented: { for: evaluation, bundle } }),
    readRecord: () => ({ status: 'present', record: { requirementHash: hash }, requirement: { required: [] } }),
    possibleRequirements: base => { assert.deepEqual(base, BASE_REQUIREMENT); return choices; },
    otherSide: (_rows, _records, question) => question,
    authorizeEffect: assert.fail, evaluate: assert.fail,
  });
  const shipped = possibleRequirements(BASE_REQUIREMENT);
  const both = possibleRequirements(BASE_REQUIREMENT, { domain: 1, lei: 1 });
  assert.equal(shipped.size, 1);
  assert.equal(both.size, 98);
  for (const choices of [shipped, both]) {
    for (const [hash, requirement] of choices) {
      const { side } = await replay(hash, choices);
      assert.deepEqual(side.requirement, requirement);
      assert.equal(requirementHash(side.requirement), hash);
      assert.equal(side.evaluation.requirement, hash);
    }
    await assert.rejects(replay('0'.repeat(64), choices), { code: 'record-other-requirement' });
  }
});
