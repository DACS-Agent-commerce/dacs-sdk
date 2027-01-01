import assert from 'node:assert/strict';
import test from 'node:test';
import { anchorFixture } from './helpers/anchor-isolated-fixture.mjs';
import { JOB, seller } from './helpers/protocol-fixture.mjs';
import { jobRecords, listingRecord } from './helpers/wallet-journal-room-world.mjs';
import { replacementWorld } from './helpers/commitment-replacement-world.mjs';
import { isProvenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { NEVER_ASKED, NOT_SAID, askedOf } from '../src/devnet-demo/retained-create-recovery.mjs';

const refusal = (code) => ({ success: false, error: { code } });

async function publications() {
  const { buyerVet, commitment, delivery, evidence } = await jobRecords(seller, JOB, { report: 'TEST' });
  return [listingRecord(seller), buyerVet, commitment, delivery, evidence];
}

async function publication(input, vetMode) {
  const w = await anchorFixture({ artifactKinds: [input.artifactKind], vetMode });
  const publish = (options) => w.open().publish({ ...input, ...options });
  const row = async () => (await w.journal.entries()).find(([key]) => key.startsWith('demo/artifact/'))[1];
  w.controls.request = () => assert.fail('the approval ended before the wallet request');
  return { ...w, publish, row };
}

test('a later operator refusal preserves an open request for every publication kind', async () => {
  for (const input of await publications()) {
    const w = await publication(input);
    w.controls.approval = () => { throw new Error('TEST approval interrupted'); };
    await assert.rejects(w.publish(), /TEST approval interrupted/);
    const open = await w.row();
    assert.deepEqual([open.stage, open.asked, askedOf(open)], ['intent', undefined, NOT_SAID]);
    w.controls.approval = undefined;
    w.controls.approvalAnswer = refusal('user_rejected');
    assert.equal((await w.publish()).status, 'rejected');
    const denied = await w.row();
    assert.deepEqual([denied.stage, denied.error, denied.asked, askedOf(denied)], ['denied', 'user_rejected', true, NOT_SAID], input.artifactKind);
    if (input.artifactKind === 'Listing') {
      w.controls.approvalAnswer = refusal('sign-authorization-open');
      assert.equal((await w.publish({ reaskDenied: true })).status, 'indeterminate');
      const retry = await w.row();
      assert.deepEqual([retry.stage, retry.asked, askedOf(retry)], ['intent', true, NOT_SAID]);
    }
  }
});

test('a first operator refusal finishes before the wallet request', async () => {
  for (const input of await publications()) {
    const w = await publication(input);
    w.controls.approvalAnswer = refusal('user_rejected');
    assert.equal((await w.publish()).status, 'rejected');
    const denied = await w.row();
    assert.deepEqual([denied.stage, denied.asked, askedOf(denied)], ['denied', undefined, NEVER_ASKED], input.artifactKind);
    if (input.artifactKind === 'Listing') {
      w.controls.approvalAnswer = refusal('operator_closing');
      assert.equal((await w.publish({ reaskDenied: true })).status, 'indeterminate');
      const retry = await w.row();
      assert.deepEqual([retry.stage, retry.asked, askedOf(retry)], ['closing', undefined, NEVER_ASKED]);
    }
  }
});

test('each publication records a possible wallet request before the call and keeps it through the answer', async () => {
  for (const input of await publications()) {
    for (const [code, stage] of [['operator_closing', 'closing'], ['wallet-refused', 'unsigned'], ['user_rejected', 'denied']]) {
      const w = await publication(input);
      let calls = 0;
      w.controls.request = async () => {
        calls++;
        const saved = await w.row();
        assert.deepEqual([saved.stage, saved.asked], ['intent', true], input.artifactKind);
        return refusal(code);
      };
      assert.equal((await w.publish()).status, stage === 'denied' ? 'rejected' : 'indeterminate');
      const saved = await w.row();
      assert.deepEqual([calls, saved.stage, saved.error, askedOf(saved)], [1, stage, code, NOT_SAID], input.artifactKind);
    }
  }
});

for (const vetMode of [undefined, 'counterparty']) test(`a Listing approval waits for the current intent across overlapping publications${vetMode ? ' of a two-sided seller' : ''}`, async () => {
  const w = await publication(listingRecord(seller), vetMode);
  let calls = 0;
  w.controls.request = () => { calls++; throw new Error('TEST request interrupted'); };
  w.controls.approval = async () => {
    w.controls.approval = undefined;
    await assert.rejects(w.publish(), /TEST request interrupted/);
    w.controls.approval = () => { throw new Error('TEST approval interrupted'); };
    if (vetMode) {
      const { status, reason } = await w.publish();
      assert.equal(status, 'indeterminate');
      assert.match(reason, /^the wallet did not answer for Listing /);
    } else await assert.rejects(w.publish(), /TEST approval interrupted/);
    w.controls.approvalAnswer = refusal('user_rejected');
  };
  await assert.rejects(w.publish(), { code: 'approval_request_changed' });
  const retained = await w.row();
  assert.deepEqual([calls, retained.stage, retained.asked, askedOf(retained)], [1, 'intent', true, vetMode ? 'unanswered' : NOT_SAID]);
});

test('a Listing waits for the request mark to be saved before calling the wallet', async () => {
  const w = await publication(listingRecord(seller)), { put } = w.journal;
  w.journal.put = async (key, value) => {
    if (value.asked) throw new Error('TEST request save unavailable');
    await put(key, value);
  };
  await assert.rejects(w.publish(), /TEST request save unavailable/);
  const retained = await w.row();
  assert.deepEqual([retained.stage, retained.asked, askedOf(retained)], ['intent', undefined, NOT_SAID]);
});

test('both reads describe a shutdown and distinguish a complete history from a retained write', async () => {
  const w = await replacementWorld();
  w.controls.request = async () => refusal('operator_closing');
  assert.equal((await w.publish()).status, 'indeterminate');
  const [key, row] = await w.row();
  assert.deepEqual([row.stage, row.asked, row.supersedes.hash], ['closing', true, w.lostHash]);
  for (const read of ['read', 'readRetained']) {
    const answer = await w.open()[read](row.input);
    assert.equal(isProvenUnsignedAbsence(answer), true);
    assert.match(answer.reason, /shutdown interrupted this CREATE/);
    assert.match(answer.reason, /publishing it asks again/);
    assert.doesNotMatch(answer.reason, /before anything was signed|never signed/);
  }
  await w.journal.put(key, { ...row, hash: 'd'.repeat(64) });
  for (const read of ['read', 'readRetained']) {
    const answer = await w.open()[read](row.input);
    assert.equal(isProvenUnsignedAbsence(answer), false);
    assert.deepEqual(answer, { status: 'absent', reason: 'A shutdown interrupted this CREATE.' });
  }
});

test('withdrawal after approval keeps the replacement open without calling the wallet', async () => {
  for (const check of ['authorize', 'currentAuthorization']) {
    const w = await replacementWorld();
    let allowed = true, calls = 0;
    w.controls.approval = () => { allowed = false; };
    w.controls.request = () => { calls++; return refusal('wallet-refused'); };
    const [, original] = await w.row();
    const publish = () => w.open().publish({ ...original.input, [check]: () => allowed });
    await assert.rejects(publish(), { code: 'not-authorized' });
    const [, row] = await w.row();
    assert.deepEqual([calls, row.stage, row.asked, askedOf(row, row.supersedes)], [0, 'intent', true, NOT_SAID], check);
    w.source.transportBinding = { endpoint: 'https://other.invalid' };
    await assert.rejects(w.publish(), { code: 'conflict' });
    assert.equal(calls, 0);
  }
});
