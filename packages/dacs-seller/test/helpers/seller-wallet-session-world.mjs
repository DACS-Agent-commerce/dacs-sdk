// Unshipped test helper: the seller's production wallet-session port over the client's scripted TP-1 node, with the fixture
// mnemonic's key and a signer from the same key. The world opens the host's real stages over the port and finalizes them under
// the real seller state lock in a private directory, which is the host's own call of the port's finalize. The client's purchase
// hold is lifted through its test hook for the test, as sellerWalletWorld does.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createPrivateKey, sign as signWithKey } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ARTIFACT_JOURNAL, COMPOSITION_JOURNAL, ENDPOINT, FIXTURE_MNEMONIC, T0, api, finalization, keyRecordBytes, privateDataDirectory, replayNode, sellerApproval,
  sellerPublications, setPurchaseAdmission } from './seller-node-wallet-world.mjs';
import { shippedEvidenceReader } from './shipped-build-evidence.mjs';
import { createPublishTrace } from './seller-publish-trace.mjs';

const { createSellerWalletSession } = await import('../../src/devnet-demo/seller-wallet-session.mjs');
const { openSellerStages } = await import('../../src/dacs/host-stages.mjs');
const { acquireSellerStateLock } = await import('../../src/devnet-demo/seller-state-lock.mjs');
const { deriveWalletIdentity } = await import('../../src/cli/node-identity.mjs');
const { enrollment } = await import('./kit-wallet-session.mjs');
const { composeSellerApproval, createExactOperatorApproval } = await import('../../src/devnet-demo/operator-approval.mjs');

export { createSellerWalletSession };

/** Return the job context for a session CREATE. */
export const jobCreate = () => api.passContext({ operationClass: 'job-create', currentAuthorization: () => true });
/** Time allowed for a session test pass. */
export const PASS_WINDOW_MS = 10_000;
/** A pass of `session` over `fence`, opened as the host's effect boundary opens one. */
export const passOver = (session, fence) => session.effectPass({ fence, deadline: T0 + PASS_WINDOW_MS, refreshAuthority() {}, finalStop() {}, synchronousChecks: [],
  feeCeilingOs: finalization.feeCeilingOs, context: jobCreate() });

/** Sends `request` through `wallet` in one pass of `session` on a fence the session leased. */
export async function inSessionPass(session, wallet, request) {
  const lease = await session.acquireConnectionFence();
  try { return await session.runInEffectPass(passOver(session, lease), () => wallet.request(request)); } finally { lease.release(); }
}

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const MANUAL_MAX_TOTAL_OS = '50000000000';
/** The approval ledger file the world's manual approval writes, in the world's directory. */
export const APPROVAL_LEDGER = 'approvals.jsonl';

/**
 * The kit's manual approval over the real exact-approval ledger `approvals.jsonl` in `directory`: each ask goes to
 * `operator({ approvalHash, request })`, whose answer is the operator's; `signal` (optional) gives each ask's AbortSignal, whose
 * abort ends that ask as a shutdown does. Returns `{ approve, exact }`: the composed seller approval and the ledger's own approval.
 */
export function manualApprovalFor({ t, directory, operator, now = () => T0, signal = null }) {
  const exact = createExactOperatorApproval({ maxTotalOs: MANUAL_MAX_TOTAL_OS, evidencePath: join(directory, APPROVAL_LEDGER), sellerApproval: { mode: 'manual' }, now, authorize: operator, signal });
  t.after(() => exact.stop());
  return { approve: composeSellerApproval({ mode: 'manual', policy: exact, manual: exact }), exact };
}

/**
 * Forks the test child module `child` with `args` and resolves once it exits by SIGKILL; fails the test with its stderr when it
 * exits any other way. A child still running when the test ends is killed.
 */
export async function forkUntilKilled(t, child, args) {
  const forked = fork(child, args, { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  t.after(() => { if (forked.exitCode === null && forked.signalCode === null) forked.kill('SIGKILL'); });
  let stderr = '';
  forked.stderr.on('data', (chunk) => { stderr += chunk; });
  assert.deepEqual(await once(forked, 'exit'), [null, 'SIGKILL'], `the child died at its cut: ${stderr}`);
}

/** The approval ledger lines in `directory`, parsed; none when the ledger does not exist yet. */
export function approvalLedgerLines(directory) {
  const path = join(directory, APPROVAL_LEDGER);
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
}
const NODE_AUTHORITY = 'vector-authority';
/** The Listing pin the world's stages are opened with. */
export const LISTING_PIN = Object.freeze({ listingId: 'TEST-listing', version: 1, contentHash: 'c'.repeat(64) });
/** The node's execute stages: each confirmTx and broadcastTx body the world's node received. */
export const EXECUTE_STAGES = Object.freeze(['confirmTx', 'broadcastTx']);

/** The signer `{ claim, sign, signBytes }` of `mnemonic` (the fixture's by default), from the key `init` derives. */
export async function mnemonicSigner(mnemonic = FIXTURE_MNEMONIC) {
  const identity = await deriveWalletIdentity(mnemonic);
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, identity.privateKey.subarray(0, 32)]), format: 'der', type: 'pkcs8' });
  identity.privateKey.fill(0);
  const signBytes = (bytes) => signWithKey(null, bytes, key);
  return { claim: identity.claim, sign: signBytes, signBytes };
}

/** True when every byte `value` (a Uint8Array, another ArrayBuffer view or an ArrayBuffer) holds is 0. */
export const allZero = (value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)).every((byte) => byte === 0);

/**
 * The port's options over `node` with the fixture key: `loadKeyRecord` is the given one, and the deployment evidence is the reviewed
 * build's for the port's endpoint, observed now on the options' clock. `overrides` replace any option; a key set to `undefined` is left out.
 */
export async function portOptions(node, loadKeyRecord, overrides = {}) {
  const clock = overrides.clock ?? { now: () => T0 };
  const options = { endpoint: ENDPOINT, transportAuthority: NODE_AUTHORITY, fetchImpl: node.fetch, signer: await mnemonicSigner(), loadKeyRecord, approve: sellerApproval(),
    approvalMode: 'policy', journalMode: 'create', publications: sellerPublications(), clock, readDeploymentEvidence: shippedEvidenceReader({ endpoint: overrides.endpoint ?? ENDPOINT, clock }), ...overrides };
  for (const [name, value] of Object.entries(options)) if (value === undefined) delete options[name];
  return options;
}

/**
 * Builds the production port over the client's scripted node (`replayNode`) in `directory` (a new private one by default), opens the
 * host's stages over it and takes the seller state lock. Resolves the world:
 * - `port`, `stages`, `node`, `directory`, `stateLock` (the lock the host passes), `signer`;
 * - `returnedKeys`: every value `loadKeyRecord` returned, and `keyLoads`: how often it was called;
 * - `finalize(stop, gateInputs)`: the host's `stages.finalize({ dataDirectory, stopped, stopCheck, assertLocalEffectAdmission, stateLock })`,
 *   whose finalized session it keeps as `world.session`; `hostGate` (a createHostEffectGate) supplies the two gate inputs when given;
 * - `issuanceJournals()`: the issuance journals present in the directory; `executeStages()`: the node's execute stages so far.
 * Seams: `keyBytes()` is what `loadKeyRecord` returns (or throws); with `gateKeyLoad` it waits for `world.releaseKeyLoad()` and
 * `world.keyLoadStarted` resolves when it is called; with `closeInsideWalletBuild` the lock's `held()` closes the port on its first
 * call after `loadKeyRecord` returned, then answers the real value; `nodeScript(row)` answers the node's requests after the binding;
 * `createPort(options)` builds the port (`createSellerWalletSession` by default). With `countAuthority`, the stages are opened over
 * a frozen delegate of the port whose `connectionAuthority` adds one to `world.authorityReads` on each call, so every authority
 * read through the stages' binding is counted.
 * `stopped` is the synchronous stop check `finalize()` passes by default (`() => false` when omitted), kept as `world.stopped`.
 * `approve` is the port's approval double in place of `sellerApproval()`. With `trace`, `world.trace` is a new publish trace that
 * watches the node and the transaction signatures from before the port is built, wraps the approval double (`trace.approval`),
 * the signer's `sign` (`trace.wrapSigner`, so `world.signer.sign` is the wrapped one) and the stop check `finalize` passes
 * (`trace.wrapStop`), and opens the stages over `trace.delegate` of the counting delegate.
 * With `manualOperator`, the port's approval is the kit's manual approval (manualApprovalFor) in `directory`, on the port's clock,
 * in approvalMode 'manual', with `manualSignal` as its stop signal; `world.manual` is its ledger approval and `world.ledgerLines()` reads the ledger.
 * `restart()` closes the stages (and the port), releases the lock, takes a new lock on the same directory, builds a fresh port
 * over the same node with `journalMode: 'open'`, opens the stages over it as above (the trace's connection is the port's own
 * again) and resolves `finalize()`'s `{ effectBoundary, session }`; it replaces `port`, `stages`, `lock` and `stateLock`, and
 * throws TypeError while a trace hold or stop is armed.
 * `acquireLock(directory)` takes the first lock, in place of the seller's own, for a test of two processes on one directory.
 * `t.after` closes the world's current stages and releases its current lock.
 */
export async function walletSessionWorld(t, { directory = privateDataDirectory(t), node = replayNode(), keyBytes = () => keyRecordBytes(), gateKeyLoad = false,
  closeInsideWalletBuild = false, nodeScript = null, options = {}, createPort = createSellerWalletSession, countAuthority = false, stopped = () => false,
  approve = undefined, trace = false, manualOperator = null, manualSignal = null, hostGate = null, acquireLock = acquireSellerStateLock } = {}) {
  setPurchaseAdmission('testnet-tp1');
  const world = { node, directory, returnedKeys: [], keyLoads: 0, stopped, trace: null, ledgerLines: () => approvalLedgerLines(directory) };
  if (manualOperator !== null) {
    const manual = manualApprovalFor({ t, directory, operator: manualOperator, signal: manualSignal, now: () => (options.clock ?? { now: () => T0 }).now() });
    world.manual = manual.exact;
    options = { approvalMode: 'manual', approve: manual.approve, ...options };
  }
  if (trace) {
    world.trace = createPublishTrace({ after: (release) => t.after(release) });
    world.trace.watchNode(node);
    world.signedNonces = await world.trace.spySignatures(t.mock);
  }
  let keyReturned = false, closedInBuild = false, started;
  world.keyLoadStarted = new Promise((resolve) => { started = resolve; });
  const gate = gateKeyLoad ? new Promise((resolve) => { world.releaseKeyLoad = resolve; }) : null;
  const loadKeyRecord = async () => {
    world.keyLoads += 1;
    started();
    await gate;
    const bytes = keyBytes();
    if (typeof bytes === 'object' && bytes !== null) world.returnedKeys.push(bytes);
    keyReturned = true;
    return bytes;
  };
  world.options = await portOptions(node, loadKeyRecord, { ...(approve === undefined ? {} : { approve }), ...options });
  if (world.trace) {
    const { signer, approve: approval } = world.options;
    Object.assign(world.options, { signer: { ...signer, sign: world.trace.wrapSigner(signer.sign) }, approve: world.trace.approval(approval) });
  }
  world.signer = world.options.signer;
  world.authorityReads = 0;
  // The port over `options` and the stages opened over it (through the counting and trace delegates when asked for).
  const openPort = async (options) => {
    world.port = createPort(options);
    const { authority, connectionAuthority, artifactAnchor, finalize, close } = world.port;
    const counted = Object.freeze({ authority, artifactAnchor, finalize, close,
      connectionAuthority: (...args) => { world.authorityReads += 1; return connectionAuthority(...args); } });
    const walletSession = world.trace ? world.trace.delegate(counted) : countAuthority ? counted : world.port;
    world.stages = await openSellerStages({ walletSession, participantImplementations: enrollment(), sellerClaim: world.signer.claim, listingPin: LISTING_PIN,
      retainedJob: () => null, maxConcurrent: 1 });
  };
  await openPort(world.options);
  if (nodeScript) node.reply = nodeScript;
  const lock = await acquireLock(directory);
  // Cleanup reads the world's current stages and lock, which a restart replaces.
  t.after(async () => { setPurchaseAdmission('held'); try { await world.stages.close(); } finally { world.lock.release(); } });
  world.lock = lock;
  world.stateLock = !closeInsideWalletBuild ? lock : { path: lock.path, release: () => lock.release(), held: () => {
    if (keyReturned && !closedInBuild) { closedInBuild = true; world.port.close(); }
    return lock.held();
  } };
  // The stop check is synchronous: the session's payment-evidence adapter reads it before each approval ask. The boundary's stop
  // check and local admission are `gateInputs` (the world's `hostGate` by default), or that stop check and an open hook.
  world.finalize = async (stop = world.stopped, gateInputs = hostGate) => {
    const stopped = world.trace ? world.trace.wrapStop(stop) : stop;
    const { stopCheck, assertLocalEffectAdmission } = gateInputs ?? { stopCheck: stopped, assertLocalEffectAdmission: () => {} };
    const finalized = await world.stages.finalize({ dataDirectory: directory, stopped, stopCheck, assertLocalEffectAdmission, stateLock: world.stateLock, now: Date.now });
    world.session = finalized.session;
    return finalized;
  };
  // A restart over the same directory and node: the current stages (and so the port) close and the lock is released, then a
  // new lock is taken, a fresh port opens the existing journals, the stages are opened over it and finalized with the
  // world's stop check. A hold or stop the trace has armed would never be reached, so a restart refuses while one waits.
  world.restart = async () => {
    if (world.trace?.armed()) throw new TypeError('a restart cannot run while a trace hold or stop is armed');
    await world.stages.close();
    world.lock.release();
    world.lock = await acquireSellerStateLock(directory);
    world.stateLock = world.lock;
    world.options = { ...world.options, journalMode: 'open' };
    await openPort(world.options);
    return world.finalize();
  };
  world.issuanceJournals = () => [COMPOSITION_JOURNAL, ARTIFACT_JOURNAL].filter((name) => existsSync(join(directory, name)));
  world.executeStages = () => node.reads.filter((read) => EXECUTE_STAGES.includes(read)).length;
  return world;
}
