// Unshipped test child: the real Listing publisher in a traced direct world over the real session, run under the
// refusal-record hook. Its one argument is the JSON `{ mode, caller, stop, index }`; the hook is registered with `{ mode, caller }`
// before any production module loads. With `stop`, the process stop is requested inside the world stop call that is the gate's
// final stop check of the Listing CREATE's broadcastTx phase (`index` among that phase's stop calls, calibrated by the parent);
// the world's own stop keeps answering false. The process stop flag never resets, so this runs in a process of its own.
// It sends one IPC message `{ kind: 'listing-stop-result', stopFlagBefore, stopFlagAtCut, worldStopAnswers, outcome, effects,
// listingSigns, signatureReads, createReads, receipt, record, cleanupErrors }`, closes its world, and exits 0.
import { register } from 'node:module';
import { REFUSAL_RECORD } from './seller-refusal-record-hook.mjs';

const args = JSON.parse(process.argv[2]);
const record = [];
globalThis[Symbol.for(REFUSAL_RECORD)] = record;
register('./seller-refusal-record-hook.mjs', import.meta.url, { data: { mode: args.mode, caller: args.caller } });

const EFFECTS = Object.freeze(['sign', 'node:confirmTx', 'node:broadcastTx', 'rpc-sign']);
const PHASES = Object.freeze(['S', 'sign', 'confirmTx', 'broadcastTx']);
const { mock } = await import('node:test');
const { createOperationOf, listingDraft, listingPublisher, listingWorld } = await import('./seller-publish-listing.mjs');
const { requestStop, stopRequested } = await import('../../src/devnet-demo/stop-request.mjs');

const cleanups = [], worldStopAnswers = [];
let stopFlagAtCut = null;
const { world } = await listingWorld({ after: (cleanup) => { cleanups.push(cleanup); }, mock },
  { stopped: () => { if (stopFlagAtCut !== null) worldStopAnswers.push(false); return false; } });
const draft = listingDraft(world), since = world.trace.baseline();
if (args.stop) world.trace.stopAt('broadcastTx', () => { requestStop(); stopFlagAtCut = stopRequested(); }, { index: args.index });
const stopFlagBefore = stopRequested();
// Each link of a rejection's cause chain, `code` null for a link without a string code.
const chainOf = (error) => (error ? [{ code: typeof error.code === 'string' ? error.code : null, message: String(error.message) }, ...chainOf(error.cause)] : []);
let outcome, receipt = null;
try {
  const published = await listingPublisher(world)(draft);
  outcome = { resolved: true, chain: [] };
  receipt = { ref: published.ref, txRef: published.txRef };
} catch (error) { outcome = { resolved: false, chain: chainOf(error) }; }

const events = world.trace.events(), details = world.trace.eventDetails(), after = events.slice(since);
const signedAt = events.indexOf('listing-sign', since), signatureId = details[signedAt]?.operationId ?? null;
// The CREATE's admission read is the first read after the signature that no pass has claimed yet.
const admission = events.findIndex((event, at) => at > signedAt && event === 'kit-read' && details[at].operationId === null);
const windows = world.trace.createWindows(createOperationOf(world.trace, signedAt), { since: admission });
const facts = { stopFlagBefore, stopFlagAtCut, worldStopAnswers, outcome, receipt,
  effects: Object.fromEntries(EFFECTS.map((name) => [name, after.filter((event) => event === name).length])),
  listingSigns: after.filter((event) => event === 'listing-sign').length,
  signatureReads: events.slice(since, signedAt).flatMap((event, offset) => (event === 'kit-read' ? [details[since + offset].operationId === signatureId] : [])),
  createReads: PHASES.map((phase) => windows[phase].filter((event) => event === 'kit-read').length), cleanupErrors: [] };
for (const cleanup of cleanups) {
  try { await cleanup(); } catch (error) { facts.cleanupErrors.push(error.message); }
}
mock.restoreAll();
await new Promise((resolve, reject) => { process.send({ kind: 'listing-stop-result', record, ...facts }, (error) => (error ? reject(error) : resolve())); });
process.disconnect();
