import { onWindowDeployment } from './order-deployment.mjs';
// Unshipped test helper: the native-payment wire world over the seller's production wallet-session port. Every host start opens a
// new port over the client's scripted node and one data directory, with the fixture mnemonic's key: its signer for the purchase
// side and its roles for the host. The host takes the payment-evidence journal and consumer from the finalized session, so the
// commitment, evidence and Deliverable CREATEs are the port's own. The world answers the buyer's transfers on the node, holds and
// refuses node requests, holds a job's claim after its payment observation, plays the operator in manual approval mode, and counts
// what each job's evidence CREATE signed and sent. seller-node-wallet-world.mjs comes first: it installs the client's purchase hold
// before any client module loads.
import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import DatabaseSync from 'better-sqlite3';
import { blockAfterPayments, jsonResponse, keyRecordBytes, privateDataDirectory, replayNode, sellerApproval, setPurchaseAdmission, spyRpcSignatures,
  spyTransactionSignatures } from './seller-node-wallet-world.mjs';

const { createSellerWalletSession, mnemonicSigner, portOptions } = await import('./seller-wallet-session-world.mjs');
const { shippedEvidenceReader } = await import('./shipped-build-evidence.mjs');
const { privateModule, privateModuleUrl } = await import('./private-module.mjs');
const { confirmedNativeTransferNode, confirmedTransfer } = await import('./confirmed-native-transfer-fixture.mjs');
const { PAYMENT_EVIDENCE_JOURNAL, manualSellerApproval } = await import('./payment-evidence-test-journals.mjs');
const { assertLiveNodeUsed, liveFromEnvironment, liveNode } = await import('./live-node-forwarder.mjs');
const { nativePaymentWorld } = await import('./native-payment-wire-fixture.mjs');
const { openSellerKey } = await import('../../src/seller-key.mjs');
const { deriveWalletIdentity, validateMnemonic } = await import('../../src/cli/node-identity.mjs');
const { paymentEvidenceAddress } = await import('../../src/dacs/purchase-protocol.mjs');
const { lastNewOrderAt } = await import('../../src/devnet-demo/deployment-qualification.mjs');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { contestSettlement } = await import('./settlement-contest.mjs');

// The kind the client's payment-evidence adapter asks the operator with.
const EVIDENCE_ASK_KIND = 'payment-evidence-storage-create';
// Each buyer transfer is included in its own block from here on, above block 1 and below the block of what the seller writes after it.
const FIRST_TRANSFER_BLOCK = 100;
const SELLER_STATE = join('seller', 'seller-state.sqlite');
// A lapse row moves the host at most this far while a read is held: well inside the binder's 10 s deadline and the 300 s lease.
const MAX_LAPSE_JUMP_MS = 7000;
// How long, in real time, a row watches that a second claim leaves the settlement as it is, and how often it looks.
const SETTLEMENT_WATCH_MS = 1_000;
const SETTLEMENT_POLL_STEP_MS = 50;

// The host and its stages, loaded once per process with one change: the stages' clock adds the world's session offset, so a world
// can move the effect boundary's clock as a wait would, and leave it still when only the host's clock moves.
const present = (source, text, to) => { assert.ok(source.includes(text), `seller source contains ${text}`); return source.replace(text, to); };
const stagesUrl = await privateModuleUrl(new URL('../../src/dacs/host-stages.mjs', import.meta.url), ['setStagesOffset'], (source) =>
  `${present(source, 'now: () => performance.now(),', 'now: () => performance.now() + stagesOffset(),')}\nlet stagesOffset = () => 0; function setStagesOffset(read) { stagesOffset = read; }`);
const { setStagesOffset } = await import(stagesUrl);
const { startSellerHost: startHost } = await privateModule(new URL('../../src/host.mjs', import.meta.url), [],
  (source) => present(source, "from './dacs/host-stages.mjs'", `from '${stagesUrl}'`));

const callOf = (row) => row.body?.params?.[0];
// The nodeCall message or execute stage of a node request row, or null.
const stageOf = (row) => { const call = callOf(row); return call ? call.message || call.extra : null; };
// The transaction of a confirmTx or broadcastTx request row, or null.
const transactionOf = (row) => {
  const call = callOf(row);
  return call?.extra === 'confirmTx' ? call.data : call?.extra === 'broadcastTx' ? call.data.response.data.transaction : null;
};
// The logical address of a storage-program transaction, or null.
const addressOf = (transaction) => transaction?.content?.data?.[1]?.metadata?.logicalAddress ?? null;

/** A block-0 answer naming another chain, so the authority reader no longer approves the bound connection. */
export const otherChainAnswer = () => jsonResponse({ result: 200, response: { number: 0, status: 'confirmed', hash: 'f'.repeat(64), content: {} }, require_reply: false, extra: null });

/** Resolves as `promise` does, or rejects naming `what` once `ms` milliseconds of real time have passed. */
export const within = (promise, ms, what) => Promise.race([promise,
  new Promise((resolve, reject) => { setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms).unref(); })]);

// The fixture mnemonic's key roles, opened from a key file as the host's operator opens it.
async function openKeyRoles(t, signer, mnemonic) {
  const keyDirectory = privateDataDirectory(t), keyFile = join(keyDirectory, 'seller-key.json');
  writeFileSync(keyFile, keyRecordBytes(mnemonic), { mode: 0o600 });
  return openSellerKey({ filePath: keyFile, dataDirectory: keyDirectory, keyFormat: 'dacs-seller-key/v1', listingSeller: signer.claim, validateMnemonic,
    derive: async (words) => { const derived = await deriveWalletIdentity(words); return { claim: derived.claim, ed25519PrivateKey: derived.privateKey, cleanup() {} }; } });
}

// The operator of manual approval mode: it holds each payment-evidence ask until `answer(jobId, yes)` and approves the rest at once.
// `nextAsk(jobId)` resolves the job's next evidence ask.
function heldOperator() {
  const held = [], asks = [], waiting = [];
  const operator = (request) => {
    if (request?.content?.kind !== EVIDENCE_ASK_KIND) return Promise.resolve(true);
    const { jobId } = request.content;
    asks.push(jobId);
    const answered = new Promise((resolve) => { held.push({ jobId, resolve }); });
    for (const wait of waiting.filter((entry) => entry.jobId === jobId)) { waiting.splice(waiting.indexOf(wait), 1); wait.resolve(request); }
    return answered;
  };
  const answer = (jobId, yes) => {
    const at = held.findIndex((ask) => ask.jobId === jobId);
    if (at < 0) throw new TypeError(`no evidence ask of job ${jobId} is waiting`);
    held.splice(at, 1)[0].resolve(yes);
  };
  const nextAsk = (jobId) => new Promise((resolve) => { waiting.push({ jobId, resolve }); });
  return { operator, answer, nextAsk, pending: () => held.map(({ jobId }) => jobId), asked: (jobId) => asks.filter((asker) => asker === jobId).length };
}

// Where the evidence pass of a claim makes its last authority read before each effect, as a claim's node trace shows it: the
// signature follows the fourth getNetworkInfo and block-0 pair after the claim's second read of its transfer's status, and the
// confirmTx and broadcastTx follow the second and third pairs after its third. The first pair after each status read belongs to
// the observer, which reads the network once more to verify who signed the transfer.
const EVIDENCE_CUTS = Object.freeze({ signature: { statusReads: 2, pair: 4 }, confirm: { statusReads: 3, pair: 2 }, broadcast: { statusReads: 3, pair: 3 } });
const isBlockZero = (row) => stageOf(row) === 'getBlockByNumber' && callOf(row).data?.blockNumber === 0;

/** A node request predicate matching the authority read the evidence pass of a claim for `txHash` makes last before `cut`. */
export function evidenceCut(cut, txHash) {
  const { statusReads, pair } = EVIDENCE_CUTS[cut];
  let reads = 0, pairs = 0, afterInfo = false;
  return (row) => {
    const stage = stageOf(row);
    if (stage === 'getTransactionStatus' && callOf(row).data?.hash === txHash) { reads += 1; afterInfo = false; return false; }
    if (reads < statusReads) return false;
    const pairEnds = afterInfo && isBlockZero(row);
    afterInfo = stage === 'getNetworkInfo';
    if (pairEnds) pairs += 1;
    return pairEnds && pairs === pair;
  };
}

// Counts getNetworkInfo and block-0 pairs, one request at a time: `next(row)` is true when `row` ends a pair.
const pairCounter = () => {
  let afterInfo = false;
  return (row) => { const ends = afterInfo && isBlockZero(row); afterInfo = stageOf(row) === 'getNetworkInfo'; return ends; };
};

/**
 * A node request predicate for the artifact CREATE at `address`, counted from the request that makes it (or, with `startAfter`,
 * from the broadcastTx of the CREATE at that address): `nonce` matches the first account-nonce read, before the anchor stores
 * the CREATE's intent; `signature` the `pair`-th getNetworkInfo and block-0 pair after that read; `broadcast` the `pair`-th pair
 * after the CREATE's confirmTx. `world.calibrate` measures the pairs on an unheld pass.
 */
export function createCut(address, { cut, pair = 0, startAfter = null }) {
  let started = startAfter === null, nonceRead = false, confirmed = false, pairs = 0, ends = pairCounter();
  return (row) => {
    const stage = stageOf(row), sentTo = addressOf(transactionOf(row));
    if (!started) { started = stage === 'broadcastTx' && sentTo === startAfter; return false; }
    if (!nonceRead) { nonceRead = stage === 'getAddressNonce'; return nonceRead && cut === 'nonce'; }
    if (stage === 'confirmTx' && sentTo === address) { confirmed = true; pairs = 0; ends = pairCounter(); return false; }
    if (cut === 'nonce' || (cut === 'broadcast' && !confirmed) || !ends(row)) return false;
    pairs += 1;
    return pairs === pair;
  };
}

// From an unheld pass's node trace and events: how many pairs come between the CREATE's nonce read and its signature, and between
// its confirmTx and its broadcastTx, each ending right before that effect.
function calibrateCreate(trace, events, address, startAfter) {
  const start = startAfter === null ? 0 : trace.findIndex((entry) => entry.stage === 'broadcastTx' && addressOf(transactionOf(entry.row)) === startAfter) + 1;
  const nonce = trace.findIndex((entry, at) => at >= start && entry.stage === 'getAddressNonce');
  const signedAt = events.find((event) => event.kind === 'sign' && event.address === address)?.at;
  const at = (stage) => trace.findIndex((entry, index) => index > nonce && entry.stage === stage && addressOf(transactionOf(entry.row)) === address);
  const pairsBefore = (from, to) => {
    const ends = pairCounter();
    let pairs = 0;
    for (const entry of trace.slice(from, to)) if (ends(entry.row)) pairs += 1;
    assert.ok(isBlockZero(trace[to - 1].row) && trace[to - 2].stage === 'getNetworkInfo', `a getNetworkInfo and block-0 pair ends right before request ${to}`);
    return pairs;
  };
  assert.ok(start > 0 || startAfter === null, `the CREATE at ${startAfter} was sent`);
  assert.ok(nonce >= 0 && signedAt !== undefined, `the CREATE at ${address} read its nonce and was signed`);
  return { signature: pairsBefore(nonce + 1, signedAt), broadcast: pairsBefore(at('confirmTx') + 1, at('broadcastTx')) };
}

// One-shot node holds and refusals, asked before the world's transfer answers.
function nodeSeams() {
  const holds = [], made = [], refusals = [];
  const holdNext = (predicate) => {
    let reach, release;
    const hold = { predicate, row: null, open: true };
    hold.reached = new Promise((resolve) => { reach = resolve; });
    const released = new Promise((resolve) => { release = resolve; });
    hold.answer = (row) => { hold.row = row; reach(row); return released; };
    hold.release = (answer) => { hold.open = false; release(answer); };
    holds.push(hold);
    made.push(hold);
    return { reached: hold.reached, release: hold.release, held: () => hold.row !== null && hold.open };
  };
  const refuseNext = (predicate) => { refusals.push(predicate); };
  // Every hold's predicate sees every request, so a counting predicate counts the requests another hold takes too.
  const answer = (row) => {
    const hold = holds.filter((entry) => entry.predicate(row))[0];
    if (hold) { holds.splice(holds.indexOf(hold), 1); return hold.answer(row); }
    const refusal = stageOf(row) === 'broadcastTx' ? refusals.find((predicate) => predicate(row)) : undefined;
    if (refusal) { refusals.splice(refusals.indexOf(refusal), 1); return jsonResponse({ result: 400, response: 'TEST-refused' }); }
    return undefined;
  };
  // Cleanup releases every hold, the ones a request already waits on included, so no held request keeps a host from closing.
  return { holdNext, refuseNext, answer, releaseAll: () => { holds.splice(0); for (const hold of made) hold.release(); } };
}

// The buyer's transfers on the node: each in its own block, answered by its hash and block number.
function transferAnswers(clock) {
  const transfers = new Map(), blocks = new Map();
  const pay = ({ from, to, amountOs }) => {
    const blockNumber = FIRST_TRANSFER_BLOCK + transfers.size;
    const transfer = confirmedTransfer({ payee: to, amountOs, blockNumber, includedAt: clock(), nonce: transfers.size + 1 });
    assert.equal(transfer.payer, from);
    const { txHash } = transfer, answers = confirmedNativeTransferNode(transfer);
    transfers.set(txHash, answers);
    blocks.set(blockNumber, answers);
    return txHash;
  };
  const answer = async (row) => {
    const call = callOf(row);
    const answers = call?.message === 'getBlockByNumber' ? blocks.get(call.data?.blockNumber)
      : ['getTransactionStatus', 'getTxByHash'].includes(call?.message) ? transfers.get(call.data?.hash) : undefined;
    return answers ? jsonResponse(await answers[call.message]()) : undefined;
  };
  return { pay, answer };
}

// The world's one-shot hold of a job's claim after its payment observation, and the host callback that applies it.
function observationBarrier(rowCallback) {
  const barriers = new Map(), made = [];
  const callback = async (input) => {
    const barrier = barriers.get(input.jobId);
    if (barrier) { barriers.delete(input.jobId); barrier.reach(input); await barrier.opened; }
    if (rowCallback.current) await rowCallback.current(input);
  };
  const hold = (jobId) => {
    const barrier = {};
    barrier.reached = new Promise((resolve) => { barrier.reach = resolve; });
    barrier.opened = new Promise((resolve) => { barrier.release = resolve; });
    barriers.set(jobId, barrier);
    made.push(barrier);
    return { reached: barrier.reached, release: () => barrier.release() };
  };
  return { callback, hold, releaseAll: () => { for (const barrier of made) barrier.release(); } };
}

// A read-only handle on one of the host's SQLite files, closed after `read`.
function readOnly(path, read) {
  const db = new DatabaseSync(path, { readonly: true, fileMustExist: true });
  try { return read(db); } finally { db.close(); }
}

/**
 * Builds the world, makes `purchases` (0, 1 or 2) purchases and resolves it:
 * - `host` (the current host), `jobs` (the purchase handles, with `claimOnWire` and `commitOnWire`), `purchase({ commit })` (one more
 *   purchase, appended to `jobs`), `node`, `ledger` (policy mode's one approval ledger), `directory` (the world's own private
 *   directory), `dataDirectory`, `signer` and `roles`;
 * - `operator`, `answer(jobId, yes)`, `pending()`, `asked(jobId)` and `nextAsk(jobId)`: manual mode's operator, which holds every
 *   payment-evidence ask until it is answered;
 * - `reopen({ afterPaymentObservation })`: closes the host and starts it again over a new port on the same directory, node, key and
 *   approvals (a new manual composition in manual mode); without the option the host keeps its callback, `null` removes it.
 *   `nextStartAdds(options)` adds host options to the next start only, and the port of a start the host refuses is closed;
 * - `advanceSession(ms)` moves the port's and the stages' clocks; `advanceHost(ms)` moves the host's clock and `performance.now` and
 *   neither session clock; `clock()` is the host clock's reading and `hostAdvancedMs()` its total advance; `lapseAcross(hold,
 *   endsAt)` waits for the held read, moves the host just past `endsAt` (at most 7 s), then releases the read;
 * - `holdNext(predicate)`: the next node request matching it waits for `release(answer)`, resolves `reached` with its row, and
 *   `held()` is true until released; `refuseNext(predicate)`: the next matching broadcastTx is refused and not applied;
 *   `holdObservation(jobId)` (with `observationHolds`) holds that job's next claim after its payment observation until `release()`;
 *   `keptAloneBy(jobId)` watches for a second that the one settlement row stays that job's one claim, and `contestSettlement(jobId)`
 *   contests it with another payment phase of the job (`settlement-contest.mjs`);
 * - `artifactAnchor()`, `work(job)` (the job's durable `nativeEvidenceWork`; this restarts the host), `storedWork(job)` (the same,
 *   read while the host runs), `settlementRows()`, `evidenceAddress(jobId)`, `evidenceRows(jobId)`, `ledgerLines(jobId)` (the policy
 *   ledger's lines for the job's evidence), `writeApprovals(address)` (the outcome the wallet settled for each approved write that
 *   names `address`, null while unsettled), `journalEntries(name)` (a client journal's entries, read on a second handle),
 *   `lockFree(file)` (no lock is held on that SQLite file), `files()` (the data directory's entries), `trace` (every node request
 *   row with its stage) and `events` (the signatures and transmissions in order);
 * - `counts(jobId)`: what the job's evidence CREATE did, `{ transactionSignatures, rpcSignatures, rpcUncarried, confirms, broadcasts,
 *   resends, evidenceRows }`; `createCounts(address)` the same for any CREATE; `deliveries(jobId)` the job's Deliverable sends;
 *   `signedNonces(address)` the nonce of each transaction signed at `address`; `calibrate(address, { from, startAfter })` the
 *   `createCut` pairs an unheld pass from trace index `from` shows.
 * `live` names a live node run (`null` forces the scripted node; absent reads `DACS_LIVE_NODE`).
 */
export async function paymentEvidenceHostWorld(t, { approvalMode = 'policy', purchases = 1, afterPaymentObservation = null, observationHolds = false, readableApprovals = false, live } = {}) {
  const liveRun = live === undefined ? await liveFromEnvironment() : live;
  setPurchaseAdmission('testnet-tp1');
  const directory = privateDataDirectory(t);
  const signer = await mnemonicSigner(liveRun?.sellerMnemonic);
  const roles = await openKeyRoles(t, signer, liveRun?.sellerMnemonic);
  const node = liveRun ? liveNode({ fetch: globalThis.fetch, endpoint: liveRun.endpoint }) : replayNode();
  node.blockOf = blockAfterPayments;
  // A live row passes only when the live endpoint answered it: a row built on a live world that the test's own seams answered in full fails.
  if (liveRun) t.after(() => assertLiveNodeUsed(node));
  const events = [], trace = [];
  let fixture, hostClock = { now: () => 0, hostAdvancedMs: () => 0 }, sessionOffset = 0, ports = 0;
  try {
    assert.equal(roles.claim, signer.claim, 'the key roles are the signer\'s key');
    await spyTransactionSignatures(t.mock, (transaction) => { events.push({ kind: 'sign', address: addressOf(transaction), nonce: transaction.content.nonce, at: trace.length }); });
    await spyRpcSignatures(t.mock, (value) => { events.push({ kind: 'rpc', value, at: trace.length }); });
    const seams = nodeSeams(), transfers = transferAnswers(() => portClock.now());
    node.reply = async (row) => {
      const stage = stageOf(row), transaction = transactionOf(row);
      trace.push({ stage, row });
      if (transaction) events.push({ kind: 'request', stage, address: addressOf(transaction), hash: transaction.hash, signature: row.headers?.signature ?? null, at: trace.length - 1 });
      return (await seams.answer(row)) ?? (liveRun ? undefined : transfers.answer(row));
    };
    t.after(() => seams.releaseAll());
    const portClock = { now: () => hostClock.now() - hostClock.hostAdvancedMs() + sessionOffset };
    setStagesOffset(() => sessionOffset - hostClock.hostAdvancedMs());
    t.after(() => setStagesOffset(() => 0));
    const ledger = sellerApproval().retained, operator = heldOperator(), writeApprovals = [];
    // Policy mode: one ledger for the world's life, and an approval that records each write it approves and the wallet's settlement
    // of it, as the shipped composition settles every write it approved. With `readableApprovals` every start reads the requests this
    // ledger approved before, as the shipped composition does from its ledger file.
    const recorded = sellerApproval(ledger);
    const policyApproval = () => {
      const base = readableApprovals ? recorded : sellerApproval(ledger);
      const approve = async (request) => { writeApprovals.push({ request, outcome: null }); return base(request); };
      approve.settle = async (request, outcome) => { writeApprovals.findLast((entry) => entry.request === request).outcome = outcome; };
      return Object.assign(approve, { confirm: base.confirm, confirmed: base.confirmed, retained: ledger }, readableApprovals ? { approvedCreateRequests: base.approvedCreateRequests } : {});
    };
    const approveFor = () => (approvalMode === 'manual' ? manualSellerApproval({ directory, operator: operator.operator, now: () => portClock.now(), t }) : policyApproval());
    const liveEndpoint = liveRun ? { endpoint: liveRun.endpoint, readDeploymentEvidence: shippedEvidenceReader({ endpoint: liveRun.endpoint, clock: portClock }) } : {};
    const rowCallback = { current: afterPaymentObservation };
    const barrier = observationBarrier(rowCallback);
    t.after(() => barrier.releaseAll());
    const hostCallback = () => (observationHolds ? barrier.callback : rowCallback.current);
    let currentPort = null, newOrdersUntil;
    const open = async ({ buyerAccess, now, hostAdvancedMs, listing }) => {
      hostClock = { now, hostAdvancedMs };
      const options = await portOptions(node, async () => keyRecordBytes(liveRun?.sellerMnemonic), { signer, buyerAccess, approve: approveFor(), approvalMode,
        journalMode: ports === 0 ? 'create' : 'open', clock: portClock, ...liveEndpoint });
      // The last new order time, as the shipped composition computes it: from the port's own deployment evidence and the Listing's deadline.
      newOrdersUntil = await lastNewOrderAt({ readDeploymentEvidence: options.readDeploymentEvidence, deadlineSecAfterCommit: listing.terms.deadlineSecAfterCommit });
      ports += 1;
      currentPort = createSellerWalletSession(options);
      return currentPort;
    };
    let addedOnce = {};
    // The host closes the port it was handed, and the fixture's lease registration closes it when the factory fails first.
    const startWithPort = async ({ dataDirectory, buildCapabilities }) => {
      const added = addedOnce;
      addedOnce = {};
      return onWindowDeployment(startHost, { dataDirectory, buildCapabilities: async (lease) => ({ ...(await buildCapabilities(lease)), newOrdersUntil, afterPaymentObservation: hostCallback(), ...added }) });
    };
    const walletSession = { signer, roles, open, startHost: startWithPort, pay: liveRun ? liveRun.pay : transfers.pay, buyer: liveRun?.buyer ?? null };
    // A live node checks request stamps against real time, so a live world's clock ticks from the run's start.
    fixture = await nativePaymentWorld(t, { walletSession, publishSignedCreates: false, ...(liveRun ? { startAt: liveRun.startAt, ticking: true } : {}) });
    const jobs = [];
    const purchase = async ({ commit = true } = {}) => { const handle = await fixture.purchase({ commit }); jobs.push(handle); return handle; };
    for (let made = 0; made < purchases; made += 1) await purchase();
    const evidenceAddress = (jobId) => {
      const job = jobs.find((handle) => handle.jobId === jobId);
      if (!job) throw new TypeError(`job ${jobId} is not one of this world's purchases`);
      return paymentEvidenceAddress(jobId, job.payout.railId, job.payout.phaseIndex);
    };
    const evidenceRows = (jobId) => readOnly(join(fixture.dataDirectory, PAYMENT_EVIDENCE_JOURNAL), (db) =>
      db.prepare('SELECT tx_hash AS hash, nonce, signed_transaction AS signedTransaction, superseded_at AS supersededAt FROM evidence_creates WHERE logical_address = ?').all(evidenceAddress(jobId)));
    return {
      get host() { return fixture.host(); }, jobs, purchase, node, ledger, directory, dataDirectory: fixture.dataDirectory, signer, roles, trace, events,
      operator: operator.operator, answer: operator.answer, pending: operator.pending, asked: operator.asked, nextAsk: operator.nextAsk,
      nextStartAdds: (options) => { addedOnce = options; },
      reopen: async (options = {}) => {
        if (Object.hasOwn(options, 'afterPaymentObservation')) rowCallback.current = options.afterPaymentObservation;
        await fixture.restart();
      },
      advanceSession: (ms) => { sessionOffset += ms; },
      advanceHost: (ms) => fixture.advance(ms),
      lapseAcross: async (hold, endsAt) => {
        await hold.reached;
        const jump = endsAt - fixture.clock() + 1, before = fixture.hostAdvancedMs();
        assert.ok(jump >= 1 && jump <= MAX_LAPSE_JUMP_MS, `the host moves ${jump} ms across the request's end while its read is held`);
        fixture.advance(jump);
        assert.equal(fixture.hostAdvancedMs() - before, jump, 'the host advanced by exactly the jump');
        hold.release();
        return jump;
      },
      keptAloneBy: async (jobId) => {
        for (const started = Date.now(); Date.now() - started < SETTLEMENT_WATCH_MS;) {
          const rows = readOnly(join(fixture.dataDirectory, SELLER_STATE), (db) => db.prepare('SELECT value FROM seller_settlements').all());
          assert.deepEqual(rows.map((row) => JSON.parse(row.value).payload.body.claims.map((claim) => claim.jobId)), [[jobId]], 'the settlement holds the one claim of the job that keeps it');
          await new Promise((resolve) => { setTimeout(resolve, SETTLEMENT_POLL_STEP_MS); });
        }
      },
      contestSettlement: (jobId) => contestSettlement({ path: join(fixture.dataDirectory, SELLER_STATE), sign: roles.integritySigner.sign }, jobId),
      clock: () => fixture.clock(),
      hostAdvancedMs: () => fixture.hostAdvancedMs(),
      holdNext: seams.holdNext, refuseNext: seams.refuseNext,
      holdObservation: (jobId) => {
        if (!observationHolds) throw new TypeError('holdObservation needs a world built with observationHolds');
        return barrier.hold(jobId);
      },
      artifactAnchor: () => currentPort.artifactAnchor,
      work: (job) => fixture.work(job),
      // The job's `nativeEvidenceWork` as the seller state holds it, read on a read-only handle while the host runs, so no restart.
      storedWork: (job) => readOnly(join(fixture.dataDirectory, SELLER_STATE), (db) =>
        JSON.parse(db.prepare('SELECT value FROM seller_jobs WHERE job = ?').get(job.jobId).value).payload.body.session.nativeEvidenceWork),
      settlementRows: () => readOnly(join(fixture.dataDirectory, SELLER_STATE), (db) => db.prepare('SELECT id, job, value FROM seller_settlements ORDER BY id').all()),
      evidenceAddress, evidenceRows,
      ledgerLines: (jobId) => {
        const address = evidenceAddress(jobId);
        return ledger.entries.filter((entry) => entry.requestText.includes(address)).map((entry) => ({ ledgerId: entry.ledgerId, outcome: ledger.settled.get(entry.ledgerId) ?? null }));
      },
      writeApprovals: (address) => writeApprovals.filter(({ request }) => JSON.stringify(request).includes(address)).map(({ outcome }) => outcome),
      calibrate: (address, { from, startAfter = null }) => calibrateCreate(trace.slice(from), events.filter((event) => event.at >= from).map((event) => ({ ...event, at: event.at - from })), address, startAfter),
      journalEntries: async (name) => {
        const journal = openDurableWalletJournal({ path: join(fixture.dataDirectory, name), mode: 'open' });
        try { return await journal.entries(); } finally { journal.close(); }
      },
      counts: (jobId) => effectCounts(events, evidenceAddress(jobId), evidenceRows(jobId).length),
      createCounts: (address) => effectCounts(events, address, null),
      deliveries: (jobId) => effectCounts(events, `dacs4:deliverable:${jobId}`, null).broadcasts,
      signedNonces: (address) => events.filter((event) => event.kind === 'sign' && event.address === address).map((event) => event.nonce),
      lockFree: (file = PAYMENT_EVIDENCE_JOURNAL) => {
        const db = new DatabaseSync(join(fixture.dataDirectory, file), { fileMustExist: true, timeout: 0 });
        try { db.exec('BEGIN IMMEDIATE'); db.exec('COMMIT'); return true; } catch (error) { if (error.code === 'SQLITE_BUSY') return false; throw error; } finally { db.close(); }
      },
      files: () => readdirSync(fixture.dataDirectory).sort(),
    };
  } finally {
    // Registered after the fixture's own cleanup, so the roles close and the client's purchases are held again once every host closed.
    t.after(() => { roles.close(); setPurchaseAdmission('held'); });
  }
}

// What the CREATE at `address` signed and sent, from the world's ordered events. An RPC-authentication signature counts for it
// when one of its requests carries it, or when no request carries it and it was made after the CREATE's transaction signature and
// before its broadcastTx request.
function effectCounts(events, address, evidenceRows) {
  const requests = events.filter((event) => event.kind === 'request' && event.address === address);
  const carried = new Set(events.filter((event) => event.kind === 'request' && event.signature !== null).map((event) => event.signature));
  const sent = new Set();
  let broadcasts = 0, resends = 0;
  for (const request of requests.filter((event) => event.stage === 'broadcastTx')) {
    if (sent.has(request.hash)) resends += 1; else { sent.add(request.hash); broadcasts += 1; }
  }
  let rpcUncarried = 0, inWindow = false;
  for (const event of events) {
    if (event.kind === 'sign') inWindow = event.address === address;
    else if (event.kind === 'request' && event.stage === 'broadcastTx' && event.address === address) inWindow = false;
    else if (event.kind === 'rpc' && inWindow && !carried.has(event.value)) rpcUncarried += 1;
  }
  return { transactionSignatures: events.filter((event) => event.kind === 'sign' && event.address === address).length,
    rpcSignatures: new Set(requests.filter((event) => event.signature !== null).map((event) => event.signature)).size + rpcUncarried, rpcUncarried,
    confirms: requests.filter((event) => event.stage === 'confirmTx').length, broadcasts, resends, evidenceRows };
}
