import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const { RULES, jobId, talkWorld, until } = await import('./helpers/talk-seller.mjs');

// The helper puts its relay in place first, so everything that loads the relay module comes after it.
const { verifySavedAgreement } = await import('../src/dacs/negotiation/agreement-step.mjs');
const { requestTalkAction, talkReport } = await import('../src/cli/talk-approvals.mjs');
const { parseTalkAction } = await import('../src/cli/talk-requests.mjs');

const DOMAIN = 'dacs-payee-bound-agreement:v1:';
const finals = w => w.signed.filter(text => text.startsWith(DOMAIN));
const closed = w => until(async () => { const row = await w.row(); return row.closedAt !== undefined && row; }, 'closing time', 40_000);

/** A talk in which the seller took the buyer's offer. The buyer has the accept and, unless told otherwise, confirmed it. */
async function accepted(t, { confirm = true, ...options } = {}) {
  const w = await talkWorld(t, options);
  await w.open();
  await w.peer.sendOpening();
  await w.peer.gotReply();
  await w.peer.offer('10');
  if (w.settings.answerMode === 'ask') {
    await until(() => w.peer.receipts.length, 'receipt', 40_000);
    await wait(2000);
    const { revision, reviewTarget: { decisionId } } = await until(async () => { const row = await w.row(); return row.reviewTarget?.code && row; }, 'question', 40_000);
    assert.equal((await w.host.runtime.act(jobId, revision, { kind: 'answer', decisionId, answer: { action: 'accept' } })).ok, true);
  }
  const [answer] = await until(() => w.peer.turns.length && w.peer.turns, 'answer', 40_000);
  assert.equal(answer.value.type, 'accept');
  await w.peer.take(answer);
  w.confirm = async () => {
    await w.peer.receipt(answer);
    await until(async () => (await w.life()).session.status === 'accepted', 'confirmed accept', 40_000);
  };
  if (confirm) await w.confirm();
  return w;
}

/** One slot, one signature and one final that both sides signed. */
async function assertClosedOnce(w, { plan }) {
  const row = await closed(w), life = await w.life(), target = { generatedAt: plan.draft.generatedAt, agreementHash: plan.agreementHash };
  assert.deepEqual(finals(w), [DOMAIN + plan.agreementHash]);
  assert.deepEqual(row.agreementApproval, target);
  assert.deepEqual(row.signatureSlots.agreement.target, target);
  assert.equal(await verifySavedAgreement(row, life), true);
  assert.ok(row.closedAt <= row.B && row.closedAt >= life.agreementProposal.arrivedAt);
  assert.deepEqual(life.agreement.finalized.signatures.map(({ party }) => party), [w.buyer, w.seller]);
  return row;
}

// What follows the closing time, the hand-over of the final and the exact repeat, is in negotiation-closed-deal.test.mjs.
test('the seller checks the proposal, signs once, saves the final and then the closing time', { timeout: 120_000 }, async t => {
  const w = await accepted(t), sent = await w.peer.propose();
  await assertClosedOnce(w, sent);
  const steps = ['proposal of the buyer', 'number for agreement', 'signature of agreement', 'final Agreement', 'closing time'];
  assert.deepEqual(w.writes.filter(name => steps.includes(name)), steps);
  assert.deepEqual(w.errors, []);
});

test('a proposal that comes before the receipt for the accept waits and is signed once after it', { timeout: 120_000 }, async t => {
  const w = await accepted(t, { confirm: false }), sent = await w.peer.propose();
  await until(async () => (await w.row()).staged?.some(item => item.kind === 'propose'), 'waiting proposal', 40_000);
  await wait(2000);
  assert.equal(finals(w).length, 0);
  await w.confirm();
  await assertClosedOnce(w, sent);
});

for (const step of ['after number for agreement', 'after final Agreement', 'after closing time']) {
  test('a restart ' + step + ' goes on with the same slot and no second signature', { timeout: 150_000 }, async t => {
    const w = await accepted(t);
    w.cut(step);
    const sent = await w.peer.propose();
    await until(() => w.wasCut, 'end ' + step, 40_000);
    await w.stop();
    const { signatureSlots: { agreement: slot } } = await w.row();
    assert.equal(slot.target.agreementHash, sent.plan.agreementHash);
    await w.open();
    const row = await assertClosedOnce(w, sent);
    assert.equal(row.signatureSlots.agreement.bytes, slot.bytes);
    await w.stop();
    await w.open();
    await w.peer.post(sent.bytes);
    await wait(3000);
    assert.equal(finals(w).length, 1);
    assert.equal((await w.row()).closedAt, row.closedAt);
  });
}

test('a wrong signature, another text or a missing end of the key gives no slot and no signature', { timeout: 150_000 }, async t => {
  const w = await accepted(t);
  const nothing = async text => {
    await wait(3000);
    const row = await w.row();
    assert.equal(finals(w).length, 0, text);
    assert.equal(row.signatureSlots.agreement, undefined, text);
    assert.equal(row.closedAt, undefined, text);
  };
  const { bytes } = await w.peer.forge({ key: 'seller' });
  assert.equal(w.host.runtime.push(jobId, { kind: 'propose', bytes, observedAt: w.now() }).ok, true);
  await nothing('signed by another key');
  assert.equal((await w.row()).staged.at(-1).verdict, 'agreement');
  await w.peer.forge({ change: draft => ({ ...draft, terms: { ...draft.terms, price: { ...draft.terms.price, amount: '9' } } }) });
  await nothing('another price');
  assert.deepEqual((await w.row()).staged.map(item => item.verdict), ['agreement', 'agreement']);
  const { ends } = w;
  w.ends = null;
  const sent = await w.peer.propose();
  await nothing('no end of the key');
  w.ends = ends;
  await assertClosedOnce(w, sent);
});

test('when the seller wants to be asked, only the approved Agreement is signed, once', { timeout: 150_000 }, async t => {
  const w = await accepted(t, { settings: { ...RULES, answerMode: 'ask' } }), sent = await w.peer.propose();
  const question = () => until(async () => { const row = await w.row(); return row.reviewTarget?.approval && row; }, 'question', 40_000);
  // The sweep of the places saves the clock and renews an open question, so each answer reads the latest one.
  const approve = async agreementHash => {
    const { revision, reviewTarget: { decisionId } } = await question();
    return w.host.runtime.act(jobId, revision, { kind: 'approveAgreement', decisionId, agreementHash });
  };
  await question();
  await wait(6000);
  assert.equal(finals(w).length, 0);
  assert.equal((await approve('f'.repeat(64))).ok, false);
  await wait(1000);
  assert.equal(finals(w).length, 0, 'another hash approves nothing');
  await until(async () => (await approve(sent.plan.agreementHash)).ok, 'approval', 20_000);
  await assertClosedOnce(w, sent);
});

// The operator's own command and report. They read the clock of this machine; here that is the test's time.
const ASK = { ...RULES, answerMode: 'ask' };
async function command(t, w, ...args) {
  const clock = t.mock.method(Date, 'now', w.now);
  try { return await requestTalkAction(w.dataDirectory, parseTalkAction(args)); } finally { clock.mock.restore(); }
}
const taken = (t, w, ...args) => until(async () => (await command(t, w, ...args)).ok, 'taken command', 20_000);
// A read beside a save of the running seller may find the talk unreadable for an instant. Then the report has no entries, and it is read again.
const shown = (w, old) => until(async () => {
  const view = (await talkReport(w.dataDirectory, w.now(), { negotiation: {} })).entries?.[0];
  return view?.agreement &&view.decisionId && view.decisionId !== old && view;
}, 'shown Agreement', 40_000);

/** The buyer's proposal is in, and the operator sees it. */
async function asked(t) {
  const w = await accepted(t, { settings: ASK }), sent = await w.peer.propose();
  return { w, sent, view: await shown(w) };
}

test('the operator sees the exact draft, and only its exact hash is signed, once', { timeout: 200_000 }, async t => {
  const { w, sent, view } = await asked(t);
  assert.equal(view.agreement.agreementHash, sent.plan.agreementHash);
  await wait(6000);
  assert.equal((await shown(w)).decisionId, view.decisionId, 'the question keeps its ID while the clock is saved');
  assert.equal((await command(t, w, view.decisionId, 'approveAgreement', 'f'.repeat(64))).ok, false);
  await wait(3000);
  assert.deepEqual([finals(w).length, (await w.row()).signatureSlots.agreement], [0, undefined], 'another hash approves nothing');
  await taken(t, w, view.decisionId, 'approveAgreement', sent.plan.agreementHash);
  const { closedAt } = await assertClosedOnce(w, sent);
  // Another draft after the approval, and the same command again, sign nothing.
  await w.peer.forge({ change: draft => ({ ...draft, generatedAt: draft.generatedAt + 1 }) });
  await command(t, w, view.decisionId, 'approveAgreement', sent.plan.agreementHash);
  await wait(6000);
  assert.deepEqual([finals(w).length, (await w.row()).closedAt], [1, closedAt]);
  assert.deepEqual(w.errors, []);
});

for (const at of ['before approval', 'after approval', 'before number for agreement', 'after number for agreement']) {
  test('an end of the seller ' + at + ' of the operator signs the approved draft once', { timeout: 250_000 }, async t => {
    const { w, sent, view } = await asked(t);
    w.cut(at);
    await taken(t, w, view.decisionId, 'approveAgreement', sent.plan.agreementHash);
    await until(() => w.wasCut, 'end ' + at, 40_000);
    await w.stop();
    await w.open();
    await assertClosedOnce(w, sent);
  });
}

// The shared talk record then only knows that the key may have been used. It never asks it again, so this talk ends without a deal.
test('an end of the seller between the signature and the final signs no second time and hands nothing over', { timeout: 250_000 }, async t => {
  const { w, sent, view } = await asked(t);
  w.cut('after signature of agreement');
  await taken(t, w, view.decisionId, 'approveAgreement', sent.plan.agreementHash);
  await until(() => w.wasCut, 'end after the signature', 40_000);
  await w.stop();
  await w.open();
  await w.peer.post(sent.bytes);
  await wait(10_000);
  assert.deepEqual([finals(w).length, (await w.row()).closedAt], [1, undefined]);
});

for (const at of ['before approval', 'after approval', 'after number for agreement']) {
  test('the operator\'s Stop ' + at + ' leaves no signature', { timeout: 250_000 }, async t => {
    const { w, sent, view } = await asked(t);
    w.cut(at);
    await taken(t, w, view.decisionId, 'approveAgreement', sent.plan.agreementHash);
    await until(() => w.wasCut, 'end ' + at, 40_000);
    await w.stop();
    assert.deepEqual(await requestTalkAction(w.dataDirectory, { kind: 'stop', jobId }), { ok: true });
    await w.open();
    await until(async () => (await w.row()).terminalCause, 'saved end', 40_000);
    await wait(6000);
    assert.deepEqual([finals(w).length, (await w.row()).closedAt], [0, undefined]);
  });
}

test('after new settings the operator approves the draft again', { timeout: 250_000 }, async t => {
  const { w, sent, view } = await asked(t);
  w.cut('after approval');
  await taken(t, w, view.decisionId, 'approveAgreement', sent.plan.agreementHash);
  await until(() => w.wasCut, 'end after the approval', 40_000);
  await w.stop();
  w.settings = { ...ASK, lowestPrice: '8.2' };
  await w.open();
  const again = await shown(w, view.decisionId);
  await wait(6000);
  assert.equal(finals(w).length, 0, 'the old approval signs nothing');
  await taken(t, w, again.decisionId, 'approveAgreement', sent.plan.agreementHash);
  await assertClosedOnce(w, sent);
});

test('the operator declines the draft, and the talk ends without a signature', { timeout: 200_000 }, async t => {
  const { w, view } = await asked(t);
  await taken(t, w, view.decisionId, 'decline');
  await until(async () => (await w.row()).terminalCause, 'saved end', 60_000);
  assert.equal(finals(w).length, 0);
});
