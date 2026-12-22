// A read of the chain that fails, comes late or answers something else, in one paid purchase: nothing is paid on it, nothing saved
// meanwhile is overwritten, and a verified delivery is kept.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { FAILED_READS, readsWorld } from './helpers/late-and-failed-reads-world.mjs';

const protocolOf = (x) => x.stored().state.protocol;
const agreementOf = (x) => fixedPriceAgreementLogicalAddress(x.p.jobId);

test('an Agreement the chain does not show stops the approval and the handoff, and is paid once after it is back', async (t) => {
  let journal;
  const configure = (composed) => {
    journal = composed.walletAgreement.journal;
    return composed;
  };
  const { w, reads, next, payments } = await readsWorld(t, { configure });
  const x = await next();
  await x.submit();
  const written = await journal.entries();
  assert.ok(protocolOf(x).commitment, 'the seller\'s commitment itself was read back');
  for (const [name, failure] of Object.entries(FAILED_READS)) {
    reads.answer(agreementOf(x), failure);
    await assert.rejects(x.challenge(), { code: 'agreement_unverified' }, `the Agreement ${name}`);
    assert.equal(x.stored().status, 'awaiting_approval');
  }
  reads.heal();
  const question = await x.challenge();
  let handOver = () => x.approve(question);
  for (const [name, failure] of Object.entries(FAILED_READS)) {
    reads.answer(agreementOf(x), failure);
    const { payload, refused } = await handOver();
    assert.deepEqual([payload, refused, x.stored().status], [null, 'agreement_unverified', 'approved'], `the Agreement ${name}`);
    assert.equal(w.coordinates(x.p.id), null, 'no transaction number is reserved');
    handOver = () => x.p.call('prepareHandoff');
  }
  assert.deepEqual([payments(), await journal.entries()], [0, written], 'nothing is paid, and no write is planned');
  reads.heal();
  assert.ok((await handOver()).payload, 'the same approval is handed over once the Agreement reads back');
  await x.report();
  assert.deepEqual([x.stored().status, payments()], ['settled_verified', 1]);
});
