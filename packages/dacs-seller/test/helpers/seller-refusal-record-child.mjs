// Unshipped test child: one production seller host world, run under the refusal-record hook. Its one argument is the JSON
// `{ row, mode, caller, jobId, calibration }`; the hook is registered with `{ mode, caller }` before any production module loads.
// - Row `control`: one job runs unheld through its five CREATE lanes.
// - Row `evidence-claim`: two committed jobs share one payment. The first job's delivery evidence CREATE is parked at its final
//   authority read while the second job's payment request, through real HTTP admission, binds the same settlement; the read is
//   then released as a refusal.
// - Any other row parks one real caller's CREATE at its final authority read (`calibration` is that lane's, measured on an
//   unchanged job in another world), moves the one fact the row names, then releases the read as a refusal. The row is
//   `<lane>-<move>`, lane `commitment`, `vet-seller`, `vet-buyer`, `deliverable` or `evidence` and move `owner`, `revision`,
//   `lease` (the host's clock past the Vet attempt's lease) or `k1` (the K1 admission revision); row `stop` requests the
//   process stop while the commitment is parked.
// It sends one IPC message `{ kind: 'refusal-record-result', row, mode, record, facts }`, closes its world, and exits 0.
import { register } from 'node:module';
import { REFUSAL_RECORD } from './seller-refusal-record-hook.mjs';

const args = JSON.parse(process.argv[2]);
const record = [];
globalThis[Symbol.for(REFUSAL_RECORD)] = record;
register('./seller-refusal-record-hook.mjs', import.meta.url, { data: { mode: args.mode, caller: args.caller } });

const { jobId: JOB_ID } = args;
// Far past any lease the host gives a context attempt from T0.
const LEASE_MOVE_MS = 86_400_000;
const { mock } = await import('node:test');
const { compositeVerificationAddress, finalityCommitmentAddress } = await import('@kynesyslabs/dacs');
const { ENDPOINT, T0 } = await import('./seller-node-wallet-world.mjs');
const { shippedEvidenceReader } = await import('./shipped-build-evidence.mjs');
const { buyer } = await import('./protocol-fixture.mjs');
const { createPaymentBarrier, createSellerSessionHostWorld } = await import('./seller-session-host-world.mjs');
const { deliverableAddress, deliveryEvidenceAddress } = await import('../../src/dacs/purchase-protocol.mjs');
const { requestStop, stopRequested } = await import('../../src/devnet-demo/stop-request.mjs');

let at = T0;
const cleanups = [];
const scope = { after: (cleanup) => { cleanups.push(cleanup); }, mock };
// Only the claim row holds a second job's payment claim before it binds.
const barrier = args.row === 'evidence-claim' ? createPaymentBarrier(scope) : null;
const world = await createSellerSessionHostWorld(scope,
  { now: () => at, readDeploymentEvidence: shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => T0 } }),
    afterPaymentObservation: barrier?.afterPaymentObservation ?? null });
const LANES = Object.freeze({
  commitment: { logicalAddress: finalityCommitmentAddress(JOB_ID), artifactKind: 'FinalityCommitmentRecord' },
  'vet-seller': { logicalAddress: compositeVerificationAddress(JOB_ID, world.signer.claim), artifactKind: 'CompositeVerificationRecord' },
  'vet-buyer': { logicalAddress: compositeVerificationAddress(JOB_ID, buyer.claim), artifactKind: 'CompositeVerificationRecord' },
  deliverable: { logicalAddress: deliverableAddress(JOB_ID), artifactKind: 'Deliverable' },
  evidence: { logicalAddress: deliveryEvidenceAddress(JOB_ID), artifactKind: 'SettlementEvidence' },
});
const MOVES = Object.freeze({
  owner: () => world.replaceJobOwner(JOB_ID),
  revision: (lane) => world.replaceSignedJobRevision(JOB_ID, lane),
  lease: async () => { at = T0 + LEASE_MOVE_MS; return { now: at }; },
  k1: () => world.replaceK1Revision(JOB_ID),
  stop: async () => { requestStop(); return { stopRequested: stopRequested() }; },
});

const addressOf = (transaction) => transaction.content.data[1].metadata.logicalAddress;
// The HTTP answer a job step resolved, or the refused one its rejection carries.
const answered = (pending) => pending.then(({ outcome }) => outcome, (error) => error.answer ?? { status: null, body: { message: error.message } });
// The same for a job handle's `runTo`, which resolves the HTTP answer itself.
const answeredStep = (pending) => pending.catch((error) => error.answer ?? { status: null, body: { message: error.message } });
// The operation id of each CREATE the node was asked to confirm, by address: the id its transaction signature ran under.
function createIds() {
  const events = world.trace.events(), details = world.trace.eventDetails();
  const confirms = events.flatMap((event, index) => (event === 'node:confirmTx' ? [index] : []));
  return Object.fromEntries(world.node.confirms.map((transaction, ordinal) => [addressOf(transaction), details[events.lastIndexOf('sign', confirms[ordinal])]?.operationId ?? null]));
}
// The effects of the CREATE at `logicalAddress`: its transaction signatures (by operation id), confirmTx and broadcastTx requests.
function effectsAt(logicalAddress, operationId) {
  const details = world.trace.eventDetails();
  return { sign: world.trace.events().filter((event, index) => event === 'sign' && details[index]?.operationId === operationId).length,
    'node:confirmTx': world.node.confirms.filter((transaction) => addressOf(transaction) === logicalAddress).length,
    'node:broadcastTx': world.node.broadcasts.filter((transaction) => addressOf(transaction) === logicalAddress).length };
}
const readBack = async ({ logicalAddress, artifactKind }) => (await world.port.artifactAnchor.readRetained({ logicalAddress, artifactKind })).status;
const sent = () => ({ confirmed: world.node.confirms.map(addressOf), broadcast: world.node.broadcasts.map(addressOf) });

// One job through all five lanes, unheld.
async function control() {
  const commit = await answered(world.job.runTo('commitment', { jobId: JOB_ID }));
  await world.payShared([{ jobId: JOB_ID }]);
  const paid = await answered(world.job.runTo('evidence', { jobId: JOB_ID }));
  const ids = createIds(), lanes = {};
  for (const [lane, target] of Object.entries(LANES)) lanes[lane] = { ...effectsAt(target.logicalAddress, ids[target.logicalAddress]), readBack: await readBack(target) };
  return { answers: [commit, paid].map(({ status, body }) => ({ status, outcome: body?.status ?? body?.error ?? null })), lanes };
}

// The row's CREATE parked at its final authority read, the row's fact moved, then the read released as a refusal.
async function heldRow(row) {
  const [lane, move] = row === 'stop' ? ['commitment', 'stop'] : [row.slice(0, row.lastIndexOf('-')), row.slice(row.lastIndexOf('-') + 1)];
  const target = LANES[lane];
  if (target === undefined || MOVES[move] === undefined) throw new TypeError(`TEST unknown row ${row}`);
  const paid = lane === 'deliverable' || lane === 'evidence';
  if (paid) {
    await world.job.runTo('commitment', { jobId: JOB_ID });
    await world.payShared([{ jobId: JOB_ID }]);
  }
  const hold = world.holdAuthority({ logicalAddress: target.logicalAddress, calibration: args.calibration });
  const answer = answered(world.job.runTo(paid ? 'evidence' : 'commitment', { jobId: JOB_ID }));
  const reached = await Promise.race([hold.reached, answer.then((ended) => { throw new Error(`TEST the run ended before its held CREATE: ${JSON.stringify(ended)}`); })]);
  const moved = (await MOVES[move](lane)) ?? null;
  const released = await hold.release({ ending: 'refusal' }).catch((error) => ({ error: error.message }));
  return refusedFacts({ lane, move, target, reached, moved, released, outcome: await answer });
}

// The facts of one refused CREATE: its own effects by operation id, the host's answer to its request, and its read-back.
async function refusedFacts({ lane, move, target, reached, moved, released, outcome: { status, body }, ...more }) {
  const ids = createIds(), operationId = ids[target.logicalAddress] ?? null, details = world.trace.eventDetails();
  // The host's answer to the request that made the refused CREATE: its error, or the evidence publication a paid answer names.
  const refused = { code: body?.error ?? body?.delivery?.evidencePublication ?? null, message: body?.message ?? body?.delivery?.reason ?? null };
  return { lane, move, reached, moved, released, answer: { status, code: refused.code }, operationId, createIds: ids, sent: sent(),
    vetSignatureIds: world.trace.events().flatMap((event, index) => (event === 'vet-sign' ? [details[index]?.operationId ?? null] : [])),
    refusalChain: [refused],
    effects: effectsAt(target.logicalAddress, operationId), readBack: await readBack(target), ...more };
}

// The first value of `read()` that is not undefined, read every 20 ms for at most 3 s: inside the 10 s bound of a parked read.
async function within(read) {
  for (let waited = 0; waited <= 3000; waited += 20) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  throw new Error('TEST no seller-state row matched within 3000 ms');
}

// Jobs A and B, committed and paid by one transfer. B's payment request observes the transfer and waits at the barrier; A's
// delivery evidence CREATE is then parked at its final authority read. B is released and binds the shared settlement through the
// host's admission while A stays parked; then A's read is released as a refusal.
async function claimRow() {
  const target = LANES.evidence;
  const { job: first } = await world.job.runTo('commitment', { jobId: JOB_ID });
  const { job: second } = await world.secondJob();
  const shared = await world.payShared([first, second]);
  barrier.arm(second.jobId);
  const answeredB = answeredStep(second.runTo('evidence'));
  await barrier.entered;
  const before = world.settlementRow(shared.settlementId);
  const hold = world.holdAuthority({ logicalAddress: target.logicalAddress, calibration: args.calibration });
  const answeredA = answeredStep(first.runTo('evidence'));
  const reached = await Promise.race([hold.reached, answeredA.then((ended) => { throw new Error(`TEST the run ended before its held CREATE: ${JSON.stringify(ended)}`); })]);
  const parked = world.settlementRow(shared.settlementId);
  const parkedAt = world.trace.events().length;
  barrier.release();
  const bound = await within(() => { const row = world.settlementRow(shared.settlementId); return row?.claims.length === 2 ? row : undefined; });
  const released = await hold.release({ ending: 'refusal' }).catch((error) => ({ error: error.message }));
  const outcomeB = await answeredB;
  const secondCreates = {};
  for (const address of [deliverableAddress(second.jobId), deliveryEvidenceAddress(second.jobId)]) {
    secondCreates[address] = { intent: await world.port.artifactAnchor.hasIntent(address), confirmed: world.node.confirms.filter((tx) => addressOf(tx) === address).length,
      broadcast: world.node.broadcasts.filter((tx) => addressOf(tx) === address).length };
  }
  const outcomeA = await answeredA;
  // Approvals, signatures, settlements and node sends after A was parked: neither B nor A's refused CREATE may have made any.
  const effectsAfterParked = world.trace.events().slice(parkedAt).filter((event) => ['sign', 'approve', 'settle', 'node:confirmTx', 'node:broadcastTx'].includes(event));
  return refusedFacts({ lane: 'evidence', move: 'claim', target, reached, moved: { before, parked, bound }, released, outcome: outcomeA,
    claimB: { status: outcomeB.status, outcome: outcomeB.body?.status ?? null, reason: outcomeB.body?.reason ?? null, creates: secondCreates, effectsAfterParked } });
}

const facts = args.row === 'control' ? await control() : args.row === 'evidence-claim' ? await claimRow() : await heldRow(args.row);
facts.cleanupErrors = [];
for (const cleanup of cleanups) {
  try { await cleanup(); } catch (error) { facts.cleanupErrors.push(error.message); }
}
mock.restoreAll();
await new Promise((resolve, reject) => {
  process.send({ kind: 'refusal-record-result', row: args.row, mode: args.mode, record, facts }, (error) => (error ? reject(error) : resolve()));
});
process.disconnect();
