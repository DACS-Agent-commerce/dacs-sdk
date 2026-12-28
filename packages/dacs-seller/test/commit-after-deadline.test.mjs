import test from 'node:test';
import assert from 'node:assert/strict';
import { commitmentFixture } from './helpers/commitment-fixture.mjs';
import { JOB, NOW, seller } from './helpers/protocol-fixture.mjs';
import { SellerAgentError, transportOutcome } from '../src/dacs/seller-agent.mjs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { provenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { listingPin } from '../src/dacs/purchase-protocol.mjs';
import { createSellerDurableState, SELLER_STATE_SIGNING_DOMAIN } from '../src/dacs/seller-durable-state.mjs';

const signatures = (f) => f.signed.filter((text) => !text.startsWith(SELLER_STATE_SIGNING_DOMAIN)).length;
const untilDeadline = (agreement) => agreement.terms.deadline - NOW;

test('a first commitment at the Agreement deadline is refused and leaves no commitment work', async (t) => {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  f.advance(untilDeadline(agreement));
  await assert.rejects(agent.commit({ jobId: JOB }), (error) => error.code === 'agreement_deadline_passed' && error.status === 409);
  assert.equal(agent.retainsCommitmentWork(JOB), false);
  assert.equal(f.local.writes.length, 0);
});

test('a first commitment with one millisecond beyond the signing margin is signed and published once', async (t) => {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  const before = signatures(f);
  f.advance(untilDeadline(agreement) - 60_001);
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  assert.equal(signatures(f), before + 1);
  assert.equal(f.local.writes.length, 1);
});

test('the signing margin excludes its boundary before and after restart', async (t) => {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  f.advance(untilDeadline(agreement) - 60_000);
  for (const current of [agent, null]) {
    const seller = current ?? await f.open(), before = signatures(f);
    await assert.rejects(seller.commit({ jobId: JOB }), { code: 'agreement_deadline_passed', status: 409 });
    assert.equal(seller.retainsCommitmentWork(JOB), false);
    assert.equal(signatures(f), before);
    assert.equal(f.local.writes.length, 0);
    seller.close();
  }
});

test('an unsigned CREATE is refused at the margin after restart', async (t) => {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  let asked = 0;
  f.native.readRetained = async () => provenUnsignedAbsence('no CREATE intent');
  f.native.publish = async () => { asked++; throw new Error('operator_closing'); };
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'commitment_failed' });
  agent.close();
  f.advance(untilDeadline(agreement) - 60_000);
  const fresh = await f.open(), before = signatures(f);
  await assert.rejects(fresh.commit({ jobId: JOB }), { code: 'agreement_deadline_passed', status: 409 });
  assert.equal(signatures(f), before);
  assert.equal(asked, 1);
  assert.equal(f.local.writes.length, 0);
});

test('the wallet checks the margin again when approval returns', async (t) => {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  const publish = f.native.publish;
  f.native.publish = async (input) => {
    f.advance(untilDeadline(agreement) - 60_000);
    input.authorizeSigning();
    return publish(input);
  };
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'agreement_deadline_passed', status: 409 });
  assert.equal(f.local.writes.length, 0);
});

test('an unsigned publication resumes with the identical signed commitment after the clock advances', async (t) => {
  const f = await commitmentFixture(t), { agent } = await f.prepare();
  const publish = f.native.publish, records = [];
  const read = f.native.readRetained;
  f.native.readRetained = async (query) => {
    const found = await read(query);
    return found.status === 'absent' ? provenUnsignedAbsence('no signed CREATE') : found;
  };
  f.native.publish = async (input) => {
    records.push(structuredClone(input.artifact));
    if (records.length === 1) throw new Error('approval interrupted');
    return publish(input);
  };
  const before = signatures(f);
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'commitment_failed' });
  agent.close();
  f.advance(1_000);
  const fresh = await f.open();
  assert.equal((await fresh.commit({ jobId: JOB })).status, 'committed');
  assert.equal(records.length, 2);
  assert.deepEqual(records[1], records[0]);
  assert.equal(signatures(f), before + 1);
  assert.equal(f.local.writes.length, 1);
});

test('a commitment made before the deadline is read back after it', async (t) => {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  f.advance(untilDeadline(agreement) + 1);
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
});

test('a first commitment refused after the deadline is answered as a definite 409 refusal on both commitment routes, not as an uncertain outcome', async (t) => {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  f.advance(untilDeadline(agreement));
  const refused = await agent.commit({ jobId: JOB }).catch((failure) => failure);
  assert.equal(refused.code, 'agreement_deadline_passed');
  // The fixture's agent comes from its own copy of the module, so the transport sees the same refusal as this module's error class.
  const error = new SellerAgentError(refused.code, refused.message, refused.status);
  for (const path of [DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.commitmentSignature]) {
    const outcome = transportOutcome(path, { error }, { retained: false });
    assert.deepEqual({ status: outcome.status, disposition: outcome.disposition, error: outcome.value.error }, { status: 409, disposition: 'no-effect', error: 'agreement_deadline_passed' }, path);
  }
});

test('a late commitment with unavailable readback keeps the attempt open for the same job', async (t) => {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  let asked = 0, reads = 0, outcome;
  f.native.readRetained = async () => {
    if (!asked) return provenUnsignedAbsence('no CREATE intent');
    reads++;
    throw new Error('TEST read unavailable');
  };
  f.native.publish = async (input) => {
    asked++;
    f.advance(untilDeadline(agreement) - 60_000);
    input.authorizeSigning();
    assert.fail('the margin excludes this signature');
  };
  const transport = { path: DACS_SELLER_HTTP_PATHS.commitments, check() {}, settle(value) { outcome = value; } };
  await assert.rejects(agent.commit({ jobId: JOB }, { transport }), { code: 'agreement_deadline_passed' });
  assert.equal(asked, 1);
  assert.equal(reads, 1);
  assert.equal(f.local.writes.length, 0);
  assert.equal(agent.retainsCommitmentWork(JOB), true);
  assert.equal(outcome.disposition, 'indeterminate');
  assert.equal(outcome.status, 503);
  assert.equal(outcome.noEffect, false);
  assert.equal(outcome.value.error, 'operation_uncertain');
  assert.match(outcome.value.message, /readback for the same job before paying/);
});

test('a marked commitment needs unsigned proof at the margin before publication', async t => {
  let afterSignature, outcome, publications = 0;
  const wallet = { ...seller, signBytes(bytes) {
    const signature = seller.signBytes(bytes);
    if (!Buffer.from(bytes).toString().startsWith(SELLER_STATE_SIGNING_DOMAIN)) afterSignature?.();
    return signature;
  } };
  const f = await commitmentFixture(t, { seller: wallet }), { agent, agreement } = await f.prepare();
  const before = signatures(f);
  f.native.readRetained = async () => {
    afterSignature = () => {
      afterSignature = null;
      f.advance(untilDeadline(agreement) - 60_000);
    };
    return { ...provenUnsignedAbsence('no CREATE intent') };
  };
  f.native.publish = async () => { publications++; assert.fail('the margin excludes publication'); };
  const transport = { path: DACS_SELLER_HTTP_PATHS.commitments, check() {}, settle(value) { outcome = value; } };
  await assert.rejects(agent.commit({ jobId: JOB }, { transport }), { code: 'agreement_deadline_passed' });
  assert.equal(signatures(f), before + 1);
  assert.equal(publications, 0);
  assert.equal(agent.retainsCommitmentWork(JOB), true);
  assert.equal(outcome.status, 503);
  assert.equal(outcome.noEffect, false);
  assert.equal(outcome.value.error, 'operation_uncertain');
  assert.match(outcome.value.message, /readback for the same job before paying/);
  agent.close();
  assert.equal((await f.open()).retainsCommitmentWork(JOB), true);
});

test('the margin check reads the same commitment passively before clearing the attempt', async t => {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  const reads = [];
  f.native.readRetained = async (input, options) => {
    reads.push({ ...input, resend: options.resend });
    if (reads.length === 1) {
      f.advance(untilDeadline(agreement) - 60_000);
      return provenUnsignedAbsence('no CREATE intent');
    }
    return { status: 'indeterminate', reason: 'readback pending' };
  };
  f.native.publish = assert.fail;
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'agreement_deadline_passed' });
  assert.equal(reads.length, 2);
  assert.equal(reads[1].logicalAddress, 'dacs3:commit:' + JOB);
  assert.equal(reads[1].resend, false);
  assert.equal(reads[1].fresh, true);
  assert.equal(reads[1].proofOfNoIntent, true);
  assert.equal(agent.retainsCommitmentWork(JOB), true);
  assert.equal(f.local.writes.length, 0);
});

for (const skew of [30_000, 600_000]) {
  test(`a seller ${skew} ms behind commits once after its clock reaches the Agreement time`, async (t) => {
    const f = await commitmentFixture(t), { agent, agreement } = await f.prepare({ generatedAt: NOW + skew });
    const before = signatures(f), started = agreement.generatedAt - skew;
    f.native.unsignedProof = async ({ logicalAddress }) => f.local.writes.includes(logicalAddress)
      ? null : provenUnsignedAbsence('the fixture has made no commitment CREATE');
    await assert.rejects(agent.commit({ jobId: JOB }), (error) => error.code === 'commitment_failed' &&
      error.cause?.message === 'agreement commitment fails its provisional time checks');
    assert.equal(agent.durableSessionOf(JOB).commitCreatedAt, started);
    assert.equal(signatures(f), before);
    assert.equal(f.local.writes.length, 0);
    agent.close();
    f.advance(skew);
    const fresh = await f.open();
    assert.equal((await fresh.commit({ jobId: JOB })).status, 'committed');
    assert.equal(fresh.durableSessionOf(JOB).commitCreatedAt, agreement.generatedAt);
    assert.equal((await fresh.commit({ jobId: JOB })).status, 'committed');
    assert.equal(signatures(f), before + 1);
    assert.equal(f.local.writes.length, 1);
  });
}

for (const record of ['a key call', 'a retained CREATE']) {
  test(`a provisional time stays fixed while the journal reports ${record}`, async (t) => {
    const f = await commitmentFixture(t), { agent, agreement } = await f.prepare({ generatedAt: NOW + 30_000 }), before = signatures(f);
    await assert.rejects(agent.commit({ jobId: JOB }), { code: 'commitment_failed' });
    agent.close();
    f.advance(30_000);
    if (record === 'a key call') f.native.unsignedProof = async () => null;
    else f.native.readRetained = async () => ({ status: 'indeterminate', reason: 'signed CREATE awaiting its block' });
    const fresh = await f.open();
    await assert.rejects(fresh.commit({ jobId: JOB }), { code: 'commitment_readback_required' });
    assert.equal(fresh.durableSessionOf(JOB).commitCreatedAt, agreement.generatedAt - 30_000);
    assert.equal(signatures(f), before);
    assert.equal(f.local.writes.length, 0);
  });
}

async function savedEarlyTime(t, marker) {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare({ generatedAt: NOW + 30_000 });
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'commitment_failed' });
  assert.equal(agent.durableSessionOf(JOB).commitCreatedAt, NOW);
  agent.close();
  const state = await createSellerDurableState({ dir: f.dir, integritySigner: f.config.signer, listingPin: listingPin(f.listing) });
  try {
    await state.withJob(JOB, session => {
      if (marker === undefined) delete session.commitmentPublishAsked;
      else session.commitmentPublishAsked = marker;
      state.saveSession(session);
    });
  } finally { state.close(); }
  f.advance(30_000);
  return { f, agreement };
}

test('a saved time 30 seconds early without a publication marker renews once on proof of no CREATE', async t => {
  const { f, agreement } = await savedEarlyTime(t), before = signatures(f);
  const read = f.native.readRetained;
  f.native.readRetained = async query => {
    const row = await read(query);
    return row.status === 'absent' && query.proofOfNoIntent && f.local.writes.length === 0
      ? provenUnsignedAbsence('no commitment CREATE in the fixture journal') : row;
  };
  const fresh = await f.open();
  assert.equal((await fresh.commit({ jobId: JOB })).status, 'committed');
  assert.equal(fresh.durableSessionOf(JOB).commitCreatedAt, agreement.generatedAt);
  assert.equal((await fresh.commit({ jobId: JOB })).status, 'committed');
  assert.equal(signatures(f), before + 1);
  assert.equal(f.local.writes.length, 1);
});

test('a publication marker and a retained signed CREATE hold the saved time', async t => {
  const { f } = await savedEarlyTime(t, true), before = signatures(f);
  let checked = false;
  f.native.readRetained = async query => {
    checked = query.proofOfNoIntent && query.fresh;
    return { status: 'indeterminate', reason: 'signed CREATE awaiting its block' };
  };
  const fresh = await f.open();
  await assert.rejects(fresh.commit({ jobId: JOB }), { code: 'commitment_readback_required' });
  assert.equal(checked, true);
  assert.equal(fresh.durableSessionOf(JOB).commitCreatedAt, NOW);
  assert.equal(signatures(f), before);
  assert.equal(f.local.writes.length, 0);
});
