import test from 'node:test';
import assert from 'node:assert/strict';
// The helper installs the local relay before anything loads the SDK.
const { eventually, jobId, supported, world } = await import('./helpers/buyer-talk-world.mjs');

const options = { skip: !supported && 'needs WebSocket and module hooks' };
const domain = 'dacs-payee-bound-agreement:v1:';
const signatures = s => s.signed.filter(text => text.startsWith(domain));
const attempt = async work => { try { return await work(); } catch { return null; } };

// The real buyer host and worker over the local relay, up to the seller's acceptance of the first offer.
async function accepted(t) {
  const s = await world();
  t.after(() => s.close());
  assert.equal((await s.host.verifyEntry(jobId, s.entry())).ok, true);
  await s.worker.run();
  assert.ok(await eventually(() => s.seller.turns.length === 1));
  await s.sellerTurn('accept', { acceptedSequence: 1 });
  await s.worker.wait();
  await s.worker.status();
  assert.equal(s.facts.lifecycle.session.status, 'accepted');
  assert.equal(signatures(s).length, 0);
  return s;
}
async function step(s) {
  await attempt(() => s.worker.run());
  await eventually(() => s.seller.proposals.length);
}

test('the buyer signs the one Agreement at the accepted price, sends it and closes on both signatures', options, async t => {
  const s = await accepted(t);
  await step(s);
  const { talk, lifecycle } = s.facts, [slot, ...more] = talk.slots.filter(item => item.kind === 'agreement');
  assert.deepEqual(more, []);
  assert.deepEqual(signatures(s), [domain + talk.plan.agreementHash]);
  assert.equal(slot.bytes, signatures(s)[0]);
  assert.equal(s.seller.proposals.length, 1);
  assert.equal(s.seller.proposals[0].agreement.terms.price.amount, lifecycle.session.agreed.amount);
  assert.equal(talk.closedAt, undefined);

  await s.sellerComplete();
  await s.worker.wait();
  await s.worker.status();
  assert.ok(Number.isSafeInteger(s.facts.talk.closedAt));
  assert.equal(s.facts.lifecycle.agreement.finalized.signatures.length, 2);
  await s.worker.run();
  assert.equal(signatures(s).length, 1);

  // Later pieces read the closed Agreement through the same function. It answers from the saved facts only.
  const { agreementHash } = talk.plan, resolve = hash => s.host.directAgreement(s.host, jobId, 'resolve', { agreementHash: hash });
  const resolved = await resolve(agreementHash);
  assert.deepEqual([resolved.ok, resolved.value?.agreementHash, resolved.value?.live], [true, agreementHash, true]);
  assert.equal((await resolve('0'.repeat(64))).ok, false);
});

test('a repeat and a restart send the same saved proposal and never sign again', options, async t => {
  const s = await accepted(t);
  await step(s);
  const box = structuredClone(s.facts.talk.boxes), sent = s.relay.sent.at(-1);
  await s.worker.run();
  assert.equal(s.relay.sent.at(-1), sent);
  s.restart();
  await s.host.journal.checkpoint(jobId);
  assert.equal(s.facts.talk.paused, true);
  const count = s.relay.sent.length;
  await attempt(() => s.worker.run());
  assert.equal(s.relay.sent.length, count, 'a paused talk sends nothing');
  const revision = { talk: s.facts.talk.revision, lifecycle: s.facts.lifecycle.revision };
  assert.equal((await s.worker.goOn(revision)).ok, true);
  await s.worker.run();
  assert.ok(s.relay.sent.length > count);
  assert.equal(s.relay.sent.at(-1), sent);
  assert.deepEqual(s.facts.talk.boxes, box);
  assert.equal(signatures(s).length, 1);
});

test('a stop at any saved step of the Agreement leaves at most one signed text and one proposal', options, async t => {
  const plain = await accepted(t), first = plain.writes.length;
  await step(plain);
  const steps = plain.writes.length - first;
  // One relay connection per account, so each talk is closed before the next one opens.
  plain.close();
  assert.ok(steps > 4);
  t.diagnostic('saved steps: ' + steps);
  for (let index = 0; index < steps; index++) {
    for (const side of ['before ', 'after ']) {
      const s = await accepted(t), where = side + index;
      s.cut = side + (s.writes.length + index);
      await attempt(() => s.worker.run());
      assert.ok(s.process.stopped, where);
      s.restart();
      await s.host.journal.checkpoint(jobId);
      const { talk, lifecycle } = s.facts;
      await attempt(() => s.worker.goOn({ talk: talk.revision, lifecycle: lifecycle.revision }));
      for (let i = 0; i < 3; i++) await attempt(() => s.worker.run());
      await eventually(() => s.seller.proposals.length || !s.facts.lifecycle.agreement);
      assert.ok(new Set(signatures(s)).size <= 1, where);
      assert.ok(signatures(s).length <= 1, where);
      assert.ok(new Set(s.seller.proposals.map(item => JSON.stringify(item))).size <= 1, where);
      if (s.facts.lifecycle.agreement) assert.equal(s.seller.proposals.length > 0, true, where);
      s.close();
    }
  }
});

test('nothing is signed without approval in ask mode, after a stop, without permission or without a key', options, async t => {
  const waiting = await accepted(t);
  for (const place of [waiting.live, waiting.facts.talk]) place.limits.answerMode = 'ask';
  await attempt(() => waiting.worker.run());
  const { plan } = waiting.facts.talk;
  assert.ok(plan.agreementHash);
  assert.deepEqual([signatures(waiting).length, waiting.seller.proposals.length], [0, 0]);
  const revision = () => ({ talk: waiting.facts.talk.revision, lifecycle: waiting.facts.lifecycle.revision });
  assert.equal((await waiting.worker.approveAgreement(revision(), '0'.repeat(64))).ok, false);
  await attempt(() => waiting.worker.run());
  assert.equal(signatures(waiting).length, 0);
  assert.equal((await waiting.worker.approveAgreement(revision(), plan.agreementHash)).ok, true);
  await step(waiting);
  assert.deepEqual([signatures(waiting).length, waiting.seller.proposals.length], [1, 1]);
  waiting.close();

  for (const change of [
    s => { s.stopped = true; }, s => { s.live.sellerListed = false; }, s => { s.live.local = 'fail'; },
    s => { s.live.availableOs = '1'; }, s => { s.key = { sign: () => new Uint8Array(64) }; },
    s => { s.facts.talk.limits.topPrice = s.live.limits.topPrice = '7.999999999'; },
  ]) {
    const s = await accepted(t);
    change(s);
    await attempt(() => s.worker.run());
    assert.equal(s.facts.lifecycle.agreement, undefined, String(change));
    assert.equal(s.seller.proposals.length, 0, String(change));
    if (!s.key) assert.equal(signatures(s).length, 0, String(change));
    assert.equal(s.facts.talk.slots.some(slot => slot.kind === 'agreement' && slot.signature), false);
    s.close();
  }
});

test('the core function answers with a refusal when a reader, the talk or permission is missing', options, async t => {
  const s = await accepted(t), generatedAt = s.host.clock.read(0);
  const plan = (host = s.host, input = { generatedAt }) => s.host.directAgreement(host, jobId, 'plan', input);
  for (const missing of ['stopped', 'readAdmission', 'withJobLock', 'store']) {
    assert.equal((await plan({ ...s.host, [missing]: undefined })).ok, false, missing);
  }
  assert.equal((await plan(s.host, { generatedAt: generatedAt - 3_600_000 })).ok, false);
  assert.equal((await s.host.directAgreement(s.host, jobId, 'sign', { generatedAt })).ok, false);
  assert.equal((await plan(s.host, { generatedAt: s.host.clock.read(0) })).ok, true);
  s.stopped = true;
  assert.equal((await plan(s.host, { generatedAt: s.host.clock.read(0) })).ok, false);
  assert.equal(signatures(s).length, 0);
});
