// The Listing publisher's own per-publication stop check, over the real seller session. The gate's final stop check reads only
// the world's stop answer, so a stop raised there would be refused by the gate. Here the process stop is requested at the
// Listing CREATE's final barrier while the world's stop keeps answering false: the gate passes, and the Listing's own check is
// the first to refuse. That runs in a child process under the refusal-record hook, because the process stop never resets, and
// the record names the check that refused. With SELLER_REFUSAL_REVERT=listing the child runs without the Listing's check, and
// the refusal row must fail.
import test from 'node:test';
import assert from 'node:assert/strict';
import { listingDraft, listingPublisher, listingWorld } from './helpers/seller-publish-listing.mjs';
import { assertFirstRefusal, assertRefusedWithoutEffects, runRefusalChild } from './helpers/seller-refusal-record-hook.mjs';

const { stopRequested } = await import('../src/devnet-demo/stop-request.mjs');

const LISTING_CHILD = new URL('./helpers/listing-publish-stop-child.mjs', import.meta.url);
const RESULT = 'listing-stop-result';
// One signature and one confirmTx of the refused Listing CREATE, and nothing more.
const ALLOW = Object.freeze({ sign: 1, 'node:confirmTx': 1 });
const STOPPING = 'the operator is stopping';

test('the refusal-record hook passes the Listing\'s stop check through unchanged and records nothing when no stop is raised', async (t) => {
  const result = await runRefusalChild(t, { entry: LISTING_CHILD, kind: RESULT, args: { mode: 'record', caller: null, stop: false } });
  assert.deepEqual(result.outcome, { resolved: true, chain: [] }, 'the Listing resolved its finalized receipt');
  assert.notEqual(result.receipt, null);
  assert.deepEqual(result.effects, { sign: 1, 'node:confirmTx': 1, 'node:broadcastTx': 1, 'rpc-sign': 0 }, 'the Listing CREATE was signed, confirmed and sent once');
  // The broadcast came after every final stop check of the CREATE passed through the wrapped copy without a record.
  assert.deepEqual(result.record.filter((entry) => entry.caller === 'process-stop'), [], 'no passing final stop was recorded');
  assert.deepEqual(result.record, [], 'no check refused');
  assert.deepEqual(result.cleanupErrors, []);
});

test('a process stop raised at the Listing artifact CREATE\'s final barrier is refused by the Listing\'s own stop check, with no broadcast and no Listing receipt, after the retained Listing signature pass', async (t) => {
  // The unchanged control in a fresh world here: its broadcastTx phase ends with the gate's final stop check, the stop read of
  // the approval hold's revision and then the broadcast. The Listing's own check is not a test check, so it logs no `ca`. The
  // last stop call's index is the child's barrier.
  const { world } = await listingWorld(t);
  const since = world.trace.baseline();
  await listingPublisher(world)(listingDraft(world));
  const events = world.trace.events().slice(since);
  const read = events.lastIndexOf('kit-read', events.indexOf('node:broadcastTx'));
  const tail = events.slice(read + 1, events.indexOf('node:broadcastTx') + 1).filter((event) => !event.startsWith('node:') || event === 'node:broadcastTx');
  assert.deepEqual(tail, ['stop', 'stop', 'node:broadcastTx'],'the control\'s broadcastTx tail after its kit read');
  const index = world.trace.finalStopIndex('broadcastTx');

  const reverting = process.env.SELLER_REFUSAL_REVERT === 'listing';
  const result = await runRefusalChild(t, { entry: LISTING_CHILD, kind: RESULT,
    args: { mode: reverting ? 'revert-check' : 'record', caller: reverting ? 'listing' : null, stop: true, index } });
  assertFirstRefusal(result.record, { caller: 'listing', code: 'seller_stopped', message: STOPPING });
  assert.deepEqual(result.record.filter((entry) => entry.caller === 'process-stop'), [], 'the gate\'s final stop check did not refuse');
  assertRefusedWithoutEffects(result.outcome.chain, { effects: result.effects, allow: ALLOW });
  assert.deepEqual({ resolved: result.outcome.resolved, receipt: result.receipt }, { resolved: false, receipt: null }, 'no Listing receipt resolved');
  // The stop was requested inside the barrier, and the world's stop answered false at every call from there on.
  assert.deepEqual({ before: result.stopFlagBefore, atCut: result.stopFlagAtCut }, { before: false, atCut: true });
  assert.ok(result.worldStopAnswers.length > 0 && result.worldStopAnswers.every((answer) => answer === false), 'the world\'s stop kept answering false');
  // The retained signature pass came first, with its own reads and one Listing signature; the CREATE read once at its admission
  // and once in each gated phase.
  assert.equal(result.listingSigns, 1, 'one Listing signature, in its own pass');
  assert.deepEqual(result.signatureReads, [false, true], 'the signature pass\'s admission read and its gated sign read');
  assert.deepEqual(result.createReads, [1, 1, 1, 1], 'the CREATE\'s S = 1 and F = 1 for sign, confirmTx and broadcastTx');
  assert.deepEqual(result.cleanupErrors, []);
  assert.equal(stopRequested(), false, 'the stop was requested in the child, not here');
});
