// A delegated commitment whose lost answer comes back past its 30s signature life is asked once more under a new command ID.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, finalityCommitmentAddress, fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { entriesOn, plannedPaidPurchase, protocolOf } = await import('./helpers/paid-receipt-steps.mjs');
const { delegatedCommandBody, pendingHandoffEntry, savedCommandBody, selectedEffectEntry } = await import('../src/dacs/delegated-commands.mjs');

const { commitments: COMMITMENTS, payments: PAYMENTS, state: STATE } = DACS_SELLER_HTTP_PATHS;
/** Beyond the 30s wire response signature lifetime, well inside the session and approval. */
const PAST_ANSWER_LIFE_MS = 35_000;
/** Inside the 30s wire response signature lifetime. */
const INSIDE_ANSWER_LIFE_MS = 10_000;

test('only the latest answered Agreement state for this pending commitment supplies the saved read', () => {
  const identity = { agreementHash: 'agreement', proposalHash: 'proposal' }, payload = { transportIdentity: identity };
  const scope = { jobId: 'job', buyer: 'buyer', seller: 'seller' };
  const base = { stage: 'agreement-anchored', sessionBegin: { scope }, sessionDelegation: { payload: {}, signature: 'fixture' },
    sessionCommandCapability: { token: 'capability', generation: 1 }, agreementBinding: { agreementHash: identity.agreementHash },
    agreement: { hash: identity.agreementHash }, proposalResult: { sellerContribution: { party: 'seller' } } };
  const body = delegatedCommandBody(base, 'read', STATE, payload);
  const read = { ...pendingHandoffEntry(base, body), revision: 1, stage: 'answered',
    request: { bodyHash: body.bodyHash, generation: 1, requestId: 'read' },
    answer: { result: { answer: { proposal: { proposalHash: identity.proposalHash }, contribution: { party: 'seller' } } } } };
  const commit = { ...pendingHandoffEntry(base, delegatedCommandBody(base, 'commit', COMMITMENTS, { jobId: scope.jobId })), revision: 2 };
  const saved = { ...base, delegatedCommandHandoffs: { read, commit } };
  assert.equal(selectedEffectEntry(saved, STATE, payload), 'read');

  for (const [label, change] of [
    ['other stage', p => { p.stage = 'agreement-signing'; }],
    ['other Agreement', p => { p.agreement.hash = 'other'; }],
    ['other generation', p => { p.sessionCommandCapability.generation++; }],
    ['other capability', p => { p.sessionCommandCapability.token = 'other'; }],
    ['other request', (_, row) => { row.request.requestId = 'other'; }],
    ['other body hash', (_, row) => { row.request.bodyHash = 'other'; }],
    ['other stored bytes', (_, row) => { row.bodyB64 = Buffer.from('{}').toString('base64url'); }],
    ['no verified request', (_, row) => { delete row.request; }],
    ['before binding', (p, row) => {
      delete p.agreementBinding;
      const unbound = delegatedCommandBody(p, 'read', STATE, payload);
      row.request.bodyHash = unbound.bodyHash;
      row.bodyB64 = Buffer.from(canonicalize(unbound)).toString('base64url');
    }],
    ['pending read', (_, row) => { row.stage = 'pending'; }],
    ['resume read', (_, row) => { row.resumeOf = 'suspension'; }],
    ['refused read', (_, row) => { row.refusal = { status: 404 }; }],
    ['no proposal', (_, row) => { delete row.answer.result.answer.proposal; }],
    ['no contribution', (_, row) => { delete row.answer.result.answer.contribution; }],
    ['no saved result', p => { delete p.proposalResult; }],
    ['other contribution', (_, row) => { row.answer.result.answer.contribution.party = 'other'; }],
    ['newer pending read', (_, row, entries) => { entries.next = { ...row, revision: 3, stage: 'pending' }; }],
    ['newer seller state', (p, _, entries) => {
      const next = delegatedCommandBody(p, 'next', STATE, payload);
      entries.next = { ...read, ...pendingHandoffEntry(p, next), stage: 'answered', revision: 3,
        request: { ...read.request, requestId: 'next', bodyHash: next.bodyHash },
        answer: { result: { answer: { proposal: {}, contribution: { party: 'other' } } } } };
    }],
    ['no commitment', (_, __, entries) => { delete entries.commit; }],
    ['answered commitment', (_, __, entries) => { entries.commit.stage = 'answered'; }],
    ['answered follow-up', (_, __, entries) => { entries.follow = { ...commit, stage: 'answered', revision: 3 }; }],
  ]) {
    const p = structuredClone(saved), entries = p.delegatedCommandHandoffs;
    change(p, entries.read, entries);
    assert.equal(selectedEffectEntry(p, STATE, payload), null, label);
  }
  assert.equal(selectedEffectEntry(saved, STATE, { transportIdentity: { ...identity, proposalHash: 'other' } }), null);
});

test('a lost commitment answer replayed past its signature life is asked once more under a new ID and saves the seller receipt with one commitment write', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
  const agreementAddress = fixedPriceAgreementLogicalAddress(p.jobId), commitmentAddress = finalityCommitmentAddress(p.jobId);
  b.gate(COMMITMENTS, 'lose-answer');
  await p.call('agreementSubmit', signature);

  const [[firstId, first]] = entriesOn(b, p, COMMITMENTS), signatures = b.signatures();
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage, first.stage, protocolOf(b, p).sellerReceipt ?? null],
    ['agreement_pending', 'agreement-anchored', 'pending', null]);
  assert.deepEqual([b.native.createsAt(agreementAddress), b.native.createsAt(commitmentAddress)], [1, 1]);

  const reads = b.commandSends(STATE).map(({ requestId }) => requestId);
  assert.ok(reads.length > 0);
  b.advanceBoth(PAST_ANSWER_LIFE_MS);
  await p.call('protocolRecheck');
  assert.deepEqual(b.commandSends(STATE).map(({ requestId }) => requestId), reads);

  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['awaiting_approval', 'seller-committed']);
  assert.equal(protocolOf(b, p).sellerReceipt?.agreementHash, protocolOf(b, p).agreement.hash, 'sellerReceipt is saved');
  const entries = entriesOn(b, p, COMMITMENTS);
  assert.equal(entries.length, 2, 'original pending entry and answered re-ask');
  const [[id1, e1], [id2, e2]] = entries;
  assert.deepEqual([id1, e1.stage, e2.stage, e2.reaskOf], [firstId, 'pending', 'answered', firstId]);
  assert.notEqual(id1, id2);
  assert.equal(canonicalize(savedCommandBody(e2).body.payload), canonicalize(savedCommandBody(e1).body.payload));
  assert.deepEqual(b.commandSends(COMMITMENTS).map(({ requestId }) => requestId), [id1, id1, id2]);
  assert.deepEqual([b.native.createsAt(agreementAddress), b.native.createsAt(commitmentAddress), b.signatures(), b.host.counts.buyerTransfers, b.commandSends(PAYMENTS).length],
    [1, 1, signatures, 0, 0], 'one commitment write in total, no new wallet signature');
});

test('a lost commitment answer replayed inside its signature life still sends the same ID and bytes', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
  b.gate(COMMITMENTS, 'lose-answer');
  await p.call('agreementSubmit', signature);
  const [[firstId, first]] = entriesOn(b, p, COMMITMENTS);

  b.advanceBoth(INSIDE_ANSWER_LIFE_MS);
  await p.call('protocolRecheck');

  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['awaiting_approval', 'seller-committed']);
  assert.equal(protocolOf(b, p).sellerReceipt?.agreementHash, protocolOf(b, p).agreement.hash);
  const entries = entriesOn(b, p, COMMITMENTS);
  assert.equal(entries.length, 1);
  assert.deepEqual([entries[0][0], entries[0][1].stage], [firstId, 'answered']);
  assert.deepEqual(b.commandSends(COMMITMENTS).map(({ requestId }) => requestId), [firstId, firstId]);
  assert.equal(entries[0][1].bodyB64, first.bodyB64);
  assert.equal(b.native.createsAt(finalityCommitmentAddress(p.jobId)), 1);
});

test('an unusable answer to a commitment command that never reached the seller before does not start a second ask', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
  b.gate(COMMITMENTS, 'unsigned-refusal');
  await p.call('agreementSubmit', signature);

  const entries = entriesOn(b, p, COMMITMENTS);
  assert.deepEqual([b.commandSends(COMMITMENTS).length, entries.length, entries[0][1].stage, protocolOf(b, p).stage],
    [1, 1, 'pending', 'agreement-anchored']);
  assert.equal(b.native.createsAt(finalityCommitmentAddress(p.jobId)), 0);
});

test('after the approval or session has ended no new commitment command goes out for a lost answer', async (t) => {
  for (const limit of ['approval-ended', 'scope-ended', 'capability-ended']) {
    await t.test(limit, async (t) => {
      const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
      b.gate(COMMITMENTS, 'lose-answer');
      await p.call('agreementSubmit', signature);
      const [[firstId]] = entriesOn(b, p, COMMITMENTS), saved = canonicalize(entriesOn(b, p, COMMITMENTS)), proto = protocolOf(b, p);

      if (limit === 'approval-ended') b.advanceBoth(Date.parse(b.stored(p.id).expiresAt) - b.now() + 1);
      else if (limit === 'scope-ended') b.advanceBoth(proto.sessionBegin.scope.expiresAt - b.now());
      else b.advanceBoth(proto.sessionCommandCapability.expiresAt - b.now());

      await p.call('protocolRecheck');
      assert.deepEqual([canonicalize(entriesOn(b, p, COMMITMENTS)), protocolOf(b, p).stage, b.native.createsAt(finalityCommitmentAddress(p.jobId))],
        [saved, 'agreement-anchored', 1], `${limit}: no new command admitted`);
      assert.ok(b.commandSends(COMMITMENTS).every(({ requestId }) => requestId === firstId), `${limit}: no new command sent`);
    });
  }
});

test('a process restart between the two commitment asks leaves one readable state and no extra commitment write', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
  const commitmentAddress = finalityCommitmentAddress(p.jobId);
  b.gate(COMMITMENTS, 'lose-answer');
  await p.call('agreementSubmit', signature);
  const [[firstId]] = entriesOn(b, p, COMMITMENTS);

  b.advanceBoth(PAST_ANSWER_LIFE_MS);
  b.restart();
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage, entriesOn(b, p, COMMITMENTS).length], ['agreement_pending', 'agreement-anchored', 1]);

  await p.call('protocolRecheck');
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['awaiting_approval', 'seller-committed']);
  assert.equal(protocolOf(b, p).sellerReceipt?.agreementHash, protocolOf(b, p).agreement.hash);
  assert.deepEqual([entriesOn(b, p, COMMITMENTS).length, entriesOn(b, p, COMMITMENTS)[1][1].reaskOf, b.native.createsAt(commitmentAddress)], [2, firstId, 1]);
});
