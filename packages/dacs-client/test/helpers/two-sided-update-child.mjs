import '../../../../test/wire/privateProfile.mjs';
// One process of a two-sided order across a program update: `directory step`. A first step takes the order to that point and is killed
// there: `context` (both checks passed, nothing planned), `exchange`, `claimed`, `asked` and `sent` (see two-sided-update-world.mjs) and
// `anchored` (the CREATE was read back and saved). The later steps open the same files with the next program.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deserialize, serialize } from 'node:v8';
import { useNextProfile, useTP2 } from './next-profile.mjs';

const [directory, step] = process.argv.slice(2), start = join(directory, 'start');
const saved = existsSync(start) ? deserialize(readFileSync(start)) : null;
if (saved) useNextProfile(step === 'not kept' ? null : saved.profile);
else useTP2();
const { openBuyer } = await import('./two-sided-update-world.mjs');
const JOB = '01J8N4YV7YVYQ4DB7M8T4C7W0A', NEXT_JOB = '01J8N4YV7YVYQ4DB7M8T4C7W0B', FIRST_NUMBER = 7;
const REASON = 'withdrawn by us, reason: the program was updated before the purchase was paid';
const NOTHING = { signatures: 0, exchanges: 0, requests: 0 };

/** Every saved row of the order, as text, read without the program. */
function savedOrder() {
  const db = new DatabaseSync(join(directory, 'buyer.sqlite'), { readOnly: true });
  try { return ['operations', 'operation_events', 'write_coordinates'].map((table) => JSON.stringify(db.prepare('SELECT * FROM ' + table).all())); }
  finally { db.close(); }
}

async function begin() {
  let id;
  const stop = () => {
    writeFileSync(start, serialize({ ...b.retain(), id, stopped: step, profile: b.profile, protocol: b.stateOf(id), terms: b.row(id).terms }));
    process.kill(process.pid, 'SIGKILL');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };
  const b = await openBuyer({ directory, at: (point) => { if (point === step) stop(); } });
  assert.equal(b.profile.revision, 'TP-2');
  id = await b.checkedOrder(JOB);
  assert.equal(b.row(id).terms.protocol.partyCheck, 'two-sided');
  if (step === 'context') stop();
  await b.signAndSubmit(id);
  assert.deepEqual([step, b.stateOf(id).stage], ['anchored', 'agreement-anchored']);
  stop();
}

/** The order is closed unpaid for the update, once, and everything it saved before is still there. `changed` names what else the start saves. */
function assertClosed(b, changed = {}) {
  const { id, protocol, terms } = saved;
  assert.equal(b.row(id).status, 'cancelled');
  assert.deepEqual(b.stateOf(id), { ...protocol, session: 'aborted-by-self', endReason: REASON, ...changed });
  assert.deepEqual(b.row(id).terms, terms);
  assert.deepEqual(b.events(id, 'closed_unpaid').map(({ data }) => data.reason), [REASON]);
  assert.equal(b.coordinates.get(id) ?? null, null);
}

/** The closed order takes no plan and no signature, not even its own saved one. */
async function assertNoStepLeft(b) {
  const agreementSignature = saved.protocol.signatures?.agreement ?? 'TEST-signature';
  for (const [method, args] of [['agreementPlan'], ['agreementSubmit', { agreementSignature }]]) {
    await assert.rejects(b.call(saved.id, method, args), { code: 'invalid_state' }, method);
  }
}

/** Takes a new order of another Listing to its CREATE. It is `held` by the closed order's CREATE, or it gets wallet number `number`. */
async function nextOrder(b) {
  const id = await b.checkedOrder(NEXT_JOB, 'TEST-other-listing');
  await b.signAndSubmit(id);
  const reason = () => b.stateOf(id).attempts.at(-1)?.reason;
  return { held() {
    assert.match(reason(), /wallet-fenced: another unresolved wallet handoff owns the nonce lane/);
    assert.deepEqual([b.counts.requests, b.node.broadcasts, b.stateOf(id).walletAnchorClaimed], [0, saved.node.broadcasts, undefined]);
  }, async takes(number) {
    assert.equal(b.stateOf(id).stage, 'agreement-anchored', reason());
    assert.deepEqual([(await b.planOf(id)).nonce, b.counts.requests, b.node.broadcasts], [number, 1, saved.node.broadcasts + 1]);
  }, retry: () => b.call(id, 'agreementSubmit') };
}

async function updated() {
  const { id, stopped } = saved;
  const b = await openBuyer({ directory, saved, skewMs: step === 'late' ? Date.parse(saved.terms.approvalExpiresAt) - Date.now() + 60_000 : 0 });
  assert.equal(b.profile.revision, 'TEST-next');
  // A CREATE that was asked for or sent has no result yet: the node does not show it.
  b.node.hidden = ['asked', 'sent'].includes(stopped);
  await assert.rejects(b.started(id), { code: 'purchase_not_open' });
  // Only a plan that never left the program is released with the order. Its claim stays, so it is not asked for again.
  // After the window the start also saves when the seller session ended.
  const released = stopped === 'claimed' ? { walletAnchor: null, revision: b.stateOf(id).revision, progressGeneration: b.stateOf(id).progressGeneration }
    : step === 'late' ? { sellerSessionFinalAt: saved.protocol.sessionBegin.scope.expiresAt } : {};
  assertClosed(b, released);
  await b.call(id, 'protocolRecheck');
  await assertNoStepLeft(b);
  assertClosed(b, released);
  assert.deepEqual([b.counts, b.node.broadcasts], [NOTHING, saved.node.broadcasts]);
  if (step === 'late') return b.close();

  const plan = await b.planOf(id);
  if (stopped === 'context' || stopped === 'exchange') {
    assert.equal(plan, undefined);
    await (await nextOrder(b)).takes(FIRST_NUMBER);
  } else if (stopped === 'claimed') {
    assert.deepEqual([plan.stage, plan.nonce, plan.retirement.reason], ['denied-unsigned', FIRST_NUMBER, 'purchase-ended-before-handoff']);
    await (await nextOrder(b)).takes(FIRST_NUMBER);
  } else if (stopped === 'anchored') {
    assert.deepEqual([plan.stage, plan.nonce], ['verified', FIRST_NUMBER]);
    await (await nextOrder(b)).takes(FIRST_NUMBER + 1);
  } else {
    assert.equal(plan.nonce, FIRST_NUMBER);
    await assert.rejects(b.service.retireUnsentAgreementPlan({ accountId: b.accountId, operationId: id }), { code: 'agreement_handoff_issued' });
    const next = await nextOrder(b);
    next.held();
    b.node.hidden = false;
    await b.call(id, 'protocolRecheck');
    await next.retry();
    if (stopped === 'sent') {
      // The CREATE landed after all. Its readback ends the hold, and the next one takes the number after it.
      assert.equal((await b.planOf(id)).stage, 'verified');
      assert.equal(b.events(id, 'protocol_wallet_anchor_read_back').length, 1);
      await next.takes(FIRST_NUMBER + 1);
    } else {
      // The wallet was asked and nobody knows what it did, so an account number that is still free proves nothing.
      assert.equal((await b.planOf(id)).stage, 'handoff-issued');
      next.held();
    }
  }
  assert.equal(b.row(id).status, 'cancelled');
  assert.deepEqual(b.stateOf(id).signatures, saved.protocol.signatures);
  assert.equal(b.events(id, 'protocol_wallet_anchor_claimed').length, saved.protocol.walletAnchorClaimed ? 1 : 0);
  b.close();
}

async function again() {
  const b = await openBuyer({ directory, saved });
  await assert.rejects(b.started(saved.id), { code: 'purchase_not_open' });
  assertClosed(b);
  assert.deepEqual([b.counts, b.node.broadcasts], [NOTHING, saved.node.broadcasts]);
  b.close();
}

async function notKept() {
  const before = savedOrder();
  await assert.rejects(openBuyer({ directory, saved }), { code: 'previous_purchase_open', message: /Nothing was changed/ });
  assert.deepEqual(savedOrder(), before);
}

await ({ updated, late: updated, again, 'not kept': notKept }[step] ?? begin)();
