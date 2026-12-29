// Unshipped test helper: the seller's Listing publication over the production wallet-session port and the client's scripted
// node (file-backed with `replayNode(stateFile)`), whose first CREATE broadcast a re-applied purchase hold withholds, and the
// readings the Listing resume rows assert: the operation's dispatch history and its classification, the retained rows, the
// node's confirmations and broadcasts, the transaction and RPC-authentication signatures and the operator's approvals.
// `forkWithheldChild` runs seller-withheld-crash-child.mjs in another process over the same files.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { cpSync, existsSync, readFileSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { ENDPOINT, privateDataDirectory, replayNode, setPurchaseAdmission, spyTransactionSignatures, T0 } from './seller-node-wallet-world.mjs';
import { manualApprovalFor, mnemonicSigner, walletSessionWorld } from './seller-wallet-session-world.mjs';
import { shippedEvidenceReader } from './shipped-build-evidence.mjs';

const { railAuthority } = await import('./effect-path-controls.mjs');
const { composeSellerApproval } = await import('../../src/devnet-demo/operator-approval.mjs');
const { createDevnetDemoListingPublisher, resumeDevnetDemoListingPublication } = await import('../../src/devnet-demo/listing.mjs');
const { fixtureListing } = await import('../fixtures/listings.mjs');
const { classifyDispatchHistory, createEffectHistoryReader, nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
const { decodeSignedTransaction } = await import('../../../dacs-client/src/wallet/devnet-native-transport.mjs');

const CHILD = new URL('./seller-withheld-crash-child.mjs', import.meta.url);
/** The node state file of a world's directory pair: the chain the scripted node replays. */
export const NODE_STATE = 'TEST-node-state.json';
/** The child's report file, in the state directory. */
export const CHILD_REPORT = 'TEST-child-report.json';

/** A settled promise: `{ value }`, or `{ error }` with its `code`. */
export const settled = (promise) => promise.then((value) => ({ value }), (error) => ({ error, code: error?.code }));
const messageOf = (row) => row.body?.params[0]?.message || row.body?.params[0]?.extra;

/**
 * Opens the Listing world in `directory` over `node`, finalized. Options: `journalMode` ('create', or 'open' over a directory a
 * process left), `stopped` (the host stop check, `() => false` by default), `policy` (policy approval mode over the kit's composition, whose
 * manual approval records each answer; manual mode otherwise; `operator` answers each ask, true by default; `signal` is the manual
 * approval's stop signal, or a function returning it, as createExactOperatorApproval takes it). The deployment evidence is the reviewed
 * build's until `controls.evidenceUnavailable` is set, after which reading it fails.
 * Optional `checkSetup` can throw synchronously before session setup opens purchase admission. Resolves the world:
 * - `publish()` and `resume(logicalAddress?)`: the Listing publisher and the explicit Listing resume, each settled;
 * - `withhold()`: one publication whose first CREATE broadcast the purchase hold, re-applied as the node answers its first
 *   confirmTx, withholds; the hold is lifted after it;
 * - `history()`, `eligibility()`: the operation's dispatch records and the client's classification of them;
 * - `retained()`: the retained signed CREATE (the anchor's wallet row), `signedRecord()`: the history's signed transaction;
 * - `rows()`: the anchor's Listing intent row and wallet row; `snapshot()`: both journals' entries as text;
 * - `effects()`: transaction signatures, RPC-authentication signatures, confirmTx and broadcastTx so far;
 * - `approvals()`: the operator's asks and decision lines (manual), or, in policy mode, the manual approval's asks and decision lines and the policy's confirmed writes;
 * - `onNode(hook)`: `hook(message, row)` runs on each node request first; a Response it returns answers the request;
 * - `onStop(hook)`: `hook()` runs synchronously at each host stop check, before the check answers.
 */
export async function listingResumeWorld(t, { directory = privateDataDirectory(t), node = replayNode(), journalMode = 'create',
  deployment, stopped, policy = false, operator = async () => true, signal = null, checkSetup } = {}) {
  const signatures = await spyTransactionSignatures(t.mock), rpcSignatures = [], controls = { evidenceUnavailable: false };
  const evidence = shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => T0 } });
  const readDeploymentEvidence = (request) => (controls.evidenceUnavailable ? Promise.reject(new Error('TEST-evidence-unavailable')) : evidence(request));
  const signer = await mnemonicSigner();
  const countedSigner = { ...signer, sign: (bytes) => { rpcSignatures.push(bytes); return signer.sign(bytes); } };
  const asks = [];
  // In policy mode the approval is the kit's own composition: the policy decides none of a Listing, and the manual approval is the
  // real exact-approval ledger in the world's directory, which records each answer it gives.
  const manualAsk = async (ask) => { asks.push('operator'); return operator(ask); };
  const manual = policy ? manualApprovalFor({ t, directory, operator: manualAsk, signal }).exact : null;
  const confirmed = [];
  const policyDecider = Object.assign(async () => assert.fail('the policy was asked to decide a Listing'), { confirm: async (validity) => { confirmed.push(validity); return true; } });
  const policyApproval = policy ? composeSellerApproval({ mode: 'policy', policy: policyDecider, manual }) : null;
  let stopHook = null;
  const stopCheck = stopped ?? (() => false);
  checkSetup?.();
  const world = await walletSessionWorld(t, { directory, node, stopped: () => { stopHook?.(); return stopCheck(); },
    ...(policy ? {} : { manualOperator: manualAsk, manualSignal: signal }),
    options: { journalMode, signer: countedSigner, readDeploymentEvidence, ...deployment, ...(policy ? { approve: policyApproval, approvalMode: 'policy' } : {}) } });
  const { session } = await world.finalize();
  const anchor = world.port.artifactAnchor;
  const publisher = createDevnetDemoListingPublisher({ anchor, sign: (bytes) => world.signer.signBytes(bytes), scanOwnListings: async () => ({ status: 'ok', anchors: [] }),
    loadRailResolution: railAuthority, runCreate: world.port.runCreate });
  const draft = () => { const value = fixtureListing(world.signer, { now: T0 }); delete value.signature; return value; };
  const entryOf = async (test) => (await session.artifactJournal.entries()).find(test) ?? null;
  const intentEntry = () => entryOf(([key, row]) => key.startsWith('demo/artifact/') && row?.input?.artifactKind === 'Listing');
  const lane = nativeWalletLaneKey(session.transport.pins, session.address);
  let hook = null;
  node.reply = (row) => hook?.(messageOf(row), row);
  const w = {
    world, session, anchor, node, directory, signatures, rpcSignatures, lane, controls,
    onNode: (next) => { hook = next; },
    onStop: (next) => { stopHook = next; },
    publish: () => settled(publisher(draft())),
    listing: async () => (await intentEntry())?.[1].input.artifact ?? null,
    logicalAddress: async () => (await intentEntry())?.[1].input.logicalAddress,
    operationId: async () => (await intentEntry())?.[0],
    resume: async (logicalAddress) => settled(resumeDevnetDemoListingPublication({ anchor, logicalAddress: logicalAddress ?? await w.logicalAddress() })),
    history: async () => createEffectHistoryReader(session.transport.journal).readOperation({ lane, operationId: await w.operationId() }),
    eligibility: async () => classifyDispatchHistory(await w.history()).status,
    signedRecord: async () => { const signed = (await w.history()).find((record) => record.state === 'signed'); return signed ? decodeSignedTransaction(signed.bytes) : null; },
    retained: async () => (await entryOf(([key]) => key.startsWith('demo/wallet/')))?.[1].signedTransaction ?? null,
    // The anchor's intent and wallet rows of the Listing CREATE, and the client transport's lane row of the seller wallet.
    rows: async () => ({ intent: (await intentEntry())?.[1] ?? null, wallet: (await entryOf(([key]) => key.startsWith('demo/wallet/')))?.[1] ?? null,
      lane: await session.transport.journal.get(lane) }),
    snapshot: async () => ({ transport: JSON.stringify(await session.transport.journal.entries()), artifact: JSON.stringify(await session.artifactJournal.entries()) }),
    effects: () => ({ signatures: signatures.length, rpcSignatures: rpcSignatures.length, confirmTx: node.confirms.length, broadcastTx: node.broadcasts.length }),
    approvals: () => ({ asks: asks.length, ...(policy ? { confirmed: confirmed.length } : {}), decisions: world.ledgerLines().filter((line) => line.decision !== undefined).length }),
    async withhold() {
      let held = false;
      w.onNode((message) => { if (!held && message === 'confirmTx') { held = true; setPurchaseAdmission('held'); } });
      const outcome = await w.publish();
      w.onNode(null);
      setPurchaseAdmission('testnet-tp1');
      return outcome;
    },
  };
  return w;
}

/**
 * Asserts the starting state of a withheld Listing CREATE: the publication refused, nothing broadcast, the retained signed CREATE
 * equal to the history's signed transaction, and a history the client classifies never-transmitted. Returns the retained bytes.
 */
export async function assertWithheld(w, outcome) {
  assert.ok(outcome.error, 'the publication did not resolve');
  assert.equal(w.node.broadcasts.length, 0, 'nothing was broadcast');
  const retained = await w.retained();
  assert.ok(retained, 'a signed CREATE is retained');
  assert.deepEqual(await w.signedRecord(), retained, 'the history signed the retained bytes');
  assert.equal(await w.eligibility(), 'never-transmitted');
  return retained;
}

/**
 * Asserts one resume that sent the retained CREATE: it resolved the publisher's `{ address, txRef }` for that transaction, the node
 * got one broadcast byte-equal to `retained` and `confirms` confirmations in all, and nothing new was signed. `approvals` are the
 * approvals before the resume: it asked for exactly one new approval of the retained CREATE, and a decision recorded for it.
 */
export function assertSentOnce(w, outcome, { retained, before, approvals, confirms }) {
  assert.equal(outcome.error, undefined, `the resume resolved: ${outcome.error?.code} ${outcome.error?.message}`);
  assert.equal(outcome.value.txRef, retained.hash, 'the receipt names the retained transaction');
  assert.match(outcome.value.address, /^stor-/);
  assert.deepEqual(w.node.broadcasts, [retained], 'one broadcast of the identical retained transaction');
  assert.deepEqual({ signatures: w.signatures.length, confirmTx: w.node.confirms.length }, { signatures: before.signatures, confirmTx: confirms }, 'no new transaction signature');
  assert.deepEqual(w.approvals(), { ...approvals, asks: approvals.asks + 1, ...(approvals.decisions === undefined ? {} : { decisions: approvals.decisions + 1 }) }, 'one new approval was asked for and decided');
}

/**
 * Traces the next resume on `w`: `events` lists each host stop check as 'stopped' and each node request by name, suffixed
 * '@dispatched' once the operation's history holds a dispatch-started record it did not hold at `start()`.
 */
export function traceResume(w) {
  const events = [];
  let started = null;
  const dispatches = async () => (await w.history()).filter((record) => record.state === 'dispatch-started').length;
  w.onStop(() => { if (started !== null) events.push('stopped'); });
  w.onNode(async (message) => {
    if (started !== null) events.push((await dispatches()) > started ? `${message}@dispatched` : message);
  });
  return { events, start: async () => { started = await dispatches(); } };
}

/**
 * The two late points of a resume, from the `events` of a traced control resume that sent: `hookRequest`, the number of the reopen
 * hook point (the last node request before the pass's dispatch-started, after the resume's qualification read), and `stopCheck`,
 * the number of the boundary's final stop check (the last stop check before the first node request after dispatch-started).
 */
export function resumePoints(events) {
  const dispatched = events.findIndex((event) => event.endsWith('@dispatched'));
  assert.ok(dispatched > 0 && events.includes('broadcastTx@dispatched'), `the control resume dispatched and broadcast: ${events}`);
  const before = events.slice(0, dispatched), requests = before.filter((event) => event !== 'stopped');
  assert.equal(before.at(-1), 'stopped', `a stop check is the last event before the send's first node request: ${events}`);
  assert.ok(requests.lastIndexOf('getNetworkInfo') < requests.length - 1, `the hook point follows the qualification read: ${requests}`);
  return { hookRequest: requests.length, stopCheck: before.filter((event) => event === 'stopped').length };
}

/**
 * Copies the directory and node state a process left into a new private pair. Returns `{ directory, stateDirectory }`.
 * The copy's subdirectories are made owner-only whatever the process umask, as the state directory's own are.
 */
export function copyWithheldState(t, { directory, stateDirectory }) {
  const copy = { directory: privateDataDirectory(t), stateDirectory: privateDataDirectory(t) };
  const umask = process.umask(0o077);
  try {
    cpSync(directory, copy.directory, { recursive: true });
    cpSync(join(stateDirectory, NODE_STATE), join(copy.stateDirectory, NODE_STATE));
  } finally { process.umask(umask); }
  return copy;
}

/**
 * Runs seller-withheld-crash-child.mjs in `mode` over `directory` and `stateDirectory`'s node state, with `point` when the mode
 * takes one. Resolves `{ pid, code, signal, report }` once it exits (`report` is what it wrote, or null). A child still running
 * when the test ends is killed.
 */
export async function forkWithheldChild(t, mode, { directory, stateDirectory }, point = '') {
  const child = fork(CHILD, [mode, directory, join(stateDirectory, NODE_STATE), join(stateDirectory, CHILD_REPORT), String(point)], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const [code, signal] = await once(child, 'exit');
  const reportFile = join(stateDirectory, CHILD_REPORT);
  return { pid: child.pid, code, signal, stderr, report: existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, 'utf8')) : null };
}

/** Opens the Listing world again over the files a child process left in `directory` and `stateDirectory`. */
export const reopenedWorld = (t, { directory, stateDirectory }, options = {}) =>
  listingResumeWorld(t, { directory, node: replayNode(join(stateDirectory, NODE_STATE)), journalMode: 'open', ...options });
