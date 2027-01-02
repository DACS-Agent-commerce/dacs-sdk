import { finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, projectedCommitmentReceiptTime } from '@kynesyslabs/dacs/wire';
import { signedCreateFor } from '../dacs/buyer-chain-readback.mjs';
import { createCommitmentReceiptReader } from '../dacs/commitment-receipt-reader.mjs';
import { routeEntries, undecidedWait } from '../dacs/delegated-commands.mjs';
import { same } from '../dacs/negotiation-authority.mjs';
import { createNegotiationGate } from '../dacs/negotiation-gate.mjs';
import { readRfqCommitment } from '../dacs/purchase-protocol.mjs';
import { sessionRequestKey } from '../dacs/seller-session-records.mjs';

const route = DACS_SELLER_HTTP_PATHS.commitments;
const refuse = code => ({ ok: false, code });
const allowedBy = verdict => verdict?.ok === true && verdict.value === null;

// The purchase of an accepted price: one saved pointer, one saved price and one commitment command. `host` is the connected
// talk (buyer-talk-connection.mjs) and `commands` the purchase's command journal (buyerCommandsOf). Nothing here signs or pays.
// Three members of `host` come from other parts and are read at each call. Without one the purchase is refused:
// - `directAgreement(host, jobId, 'resolve', { agreementHash })` verifies the saved Agreement. The job lock is held.
// - `readAdmission(jobId)` must also accept the purchase after its price was saved.
// - `readCommitmentCreate(jobId, { logicalAddress, transactionHash })` finds the seller's signed commitment CREATE.
export function connectTalkPurchase(host, commands) {
  if (!commands?.binding || !commands.sourceCapability || !commands.chainReadback) return undefined;
  const { accountId, store } = host, { sourceCapability, chainReadback } = commands;
  const { chainIdentity } = sourceCapability.pins;
  // The jobs whose lock this process holds now, with the facts read under that lock.
  const held = new Map();
  // The seller's signed commitment CREATE by its address, once it has proven the offered commitment.
  const proven = new Map();

  async function load(jobId) {
    const [talk, life] = await Promise.all([store.talk.load('buyer', jobId), store.lifecycle.load('buyer', jobId)]);
    if (talk.status !== 'ok' || life.status !== 'ok') return null;
    const row = commands.read(accountId, talk.record.operationId);
    return row?.terms.protocol.jobId === jobId ? { talk: talk.record, life: life.record, row } : null;
  }
  const stopped = (jobId, { talk, life }) => held.get(jobId)?.stopped !== false || host.stopped?.() !== false
    || Boolean(talk.buyerStopped || talk.stop || life.failure);
  // A closed talk that may still save its pointer or its price.
  const open = (jobId, saved) => !stopped(jobId, saved) && saved.talk.paused === false && !saved.talk.terminalCause
    && Number.isSafeInteger(saved.talk.closedAt) && !saved.row.terms.price;

  async function withJob(jobId, run) {
    // Every fact of the lock is kept, also the results of both checks: the Agreement part refuses a talk without them.
    return host.withJobLock(jobId, async ({ ...facts }) => {
      delete facts.talk;
      delete facts.lifecycle;
      held.set(jobId, facts);
      try { return await run(); } finally { held.delete(jobId); }
    });
  }
  // The host as the gate and the Agreement see it while this process holds the job lock. The lock admits no second entry.
  const underLock = more => ({ ...host, ...more, async withJobLock(jobId, run) {
    const saved = held.has(jobId) && await load(jobId);
    if (!saved) throw new Error('The job lock is not held');
    return run({ ...held.get(jobId), talk: saved.talk, lifecycle: saved.life, stopped: stopped(jobId, saved) });
  } });
  const allowedUnderLock = async jobId => allowedBy(await createNegotiationGate(underLock()).talkAllowed(jobId));

  async function read(jobId) {
    const saved = await load(jobId);
    if (!saved) return undefined;
    const { talk, life, row } = saved, { binding, purchase, terminalCause } = talk, { protocol: p } = row.state, { price } = row.terms;
    if (!same(life.authority, binding.authority)) return undefined;
    const terminal = terminalCause && (['late', 'expired'].includes(terminalCause) ? terminalCause : 'stopped');
    const request = p.commitmentRequest && p.sellerRequests?.[sessionRequestKey(p.commitmentRequest.requestId)];
    return structuredClone({
      priceTalk: true, role: 'buyer', jobId, operationId: talk.operationId, authority: binding.authority, preparedAt: talk.terms.preparedAt,
      topPrice: talk.limits.topPrice, stopped: stopped(jobId, saved),
      queuedAt: life.outbox.find(entry => entry.packet.kind === 'agreement-proposal')?.queuedAt,
      lifecycle: { revision: life.revision, session: life.session, ...(life.agreement?.finalized && { finalized: life.agreement.finalized }) },
      talk: { revision: talk.revision, endsAt: talk.end, closedAt: talk.closedAt, ...(terminal && { terminal }), ...(purchase && { purchase }) },
      ends: { session: binding.sessionEnd, approval: binding.approvalEnd, delegation: binding.delegationEnd, command: binding.commandKeyEnd },
      ...(price && { adopted: { agreementHash: row.terms.agreementHash, amountOs: price.amountOs } }),
      ...(request?.sentAt !== undefined && { commitmentRequestedAt: request.sentAt }),
      ...(p.commitment && { commitment: { agreementHash: p.agreement.hash, pattern: 'rfq', chain: p.commitment.chain, anchorReceipt: p.commitment.anchorReceipt } }),
      ...(row.status === 'settled_verified' && { paid: true }),
    });
  }

  // The buyer's approval, session and command key as saved for this purchase. It gives no permission to pay. For the payment itself
  // ('pay') the seller's commitment must be saved, and another program than the one that agreed may go on (checkPayer).
  function authorizedRow(row, hash, purpose) {
    if (!row || !['adopt', 'commit', 'pay', 'deliver'].includes(purpose)) return false;
    const { agreementBinding: bound, sessionCommandCapability: key, commitment } = row.state.protocol;
    if (row.terms.price ? row.terms.agreementHash !== hash || !same(bound, { agreementHash: hash, generation: key.generation }) : purpose !== 'adopt') return false;
    if (purpose === 'deliver' && commitment) return true;
    if (purpose === 'pay' && !commitment) return false;
    try { (purpose === 'pay' ? commands.checkPayer : commands.check)(row); return true; } catch { return false; }
  }
  function authorized(job, hash, purpose) {
    const row = commands.read(accountId, job.operationId), end = Date.parse(row?.expiresAt);
    return row?.terms.protocol.jobId === job.jobId && Object.values(job.ends).every(time => time === end) && authorizedRow(row, hash, purpose);
  }
  async function clock(jobId) {
    const { talk, life, row } = await load(jobId);
    return host.clock.read(Math.max(talk.lastClock, life.updatedAt, Date.parse(row.updatedAt)));
  }

  // The Agreement part reports a live result only before the pointer is saved. After a restart between the pointer and the
  // price, the same pointer continues under the same conditions.
  async function resolve(jobId, operation, input) {
    if (typeof host.directAgreement !== 'function') return refuse('runtime');
    const allowed = await allowedUnderLock(jobId);
    const result = await host.directAgreement(underLock({ talkAllowed: id => id === jobId && allowed }), jobId, operation, input);
    if (result?.ok !== true) return result;
    const saved = await load(jobId), { purchase, operationId, end } = saved.talk;
    const own = purchase ? same(purchase, { operationId, jobId, agreementHash: input.agreementHash }) : result.value.live === true;
    return { ok: true, value: { ...result.value, live: allowed && own && open(jobId, saved) && await clock(jobId) <= end } };
  }

  async function swap(job, purchase, through) {
    const { jobId } = job, saved = await load(jobId), { talk, life } = saved;
    if (talk.revision !== job.talk.revision || life.revision !== job.lifecycle.revision || talk.purchase || !open(jobId, saved)) return false;
    const now = await clock(jobId);
    if (now > through) return false;
    const next = { ...talk, purchase: { ...purchase }, lastClock: now, revision: talk.revision + 1 };
    const written = await store.talk.compareAndSwap('buyer', jobId, talk.revision, next);
    return written.status === 'written' && same(written.record, next);
  }

  // The seller's offered commitment as saved. Only `reader` proves it, on the buyer's own node.
  async function readCommitment(address) {
    const jobId = [...held.keys()].find(id => finalityCommitmentAddress(id) === address), p = (await load(jobId)).row.state.protocol;
    const answered = routeEntries(p, route).find(([, entry]) => entry.stage === 'answered' && !entry.refusal)?.[1];
    const { record, nativeAddress, anchorTxRef, anchorReceipt } = p.commitment ?? answered.answer.result.answer.commitment;
    return Buffer.from(JSON.stringify({ record, nativeAddress, anchorTxRef, anchorReceipt }));
  }
  async function reader(anchored, chain) {
    const { jobId } = anchored.record, saved = await load(jobId), agreement = saved?.life.agreement?.finalized;
    if (!agreement) return 'indeterminate';
    const { terms, state: { protocol: p } } = saved.row, logicalAddress = finalityCommitmentAddress(jobId);
    const signedProjection = signedCreateFor(logicalAddress, { retained: p.chainReadback })
      ?? await host.readCommitmentCreate?.(jobId, { logicalAddress, transactionHash: anchored.anchorReceipt.transactionRef.value });
    if (!signedProjection) return 'indeterminate';
    const verdict = await createCommitmentReceiptReader({ chainReadback, sourceCapability, now: () => performance.now(),
      purchase: { agreement, listing: p.listing, seller: terms.seller.claim, jobId, signedProjection } })(anchored, chain);
    if (verdict === 'valid') proven.set(logicalAddress, signedProjection);
    return verdict;
  }
  Object.defineProperty(reader, 'chainIdentity', { value: chainIdentity, enumerable: true });

  // The row as saved now, or null when it was withdrawn or another step moved it on.
  function unchanged(row) {
    const latest = commands.read(accountId, row.id);
    return latest && commands.sameProgress(row, latest) ? latest : null;
  }
  // An answer is saved only after the command client verified the seller's proof. It must be the saved one and answer this command.
  function verifyAnswer(row, { request: expected }, entry) {
    const saved = unchanged(row)?.state.protocol.delegatedCommandHandoffs[expected.requestId], request = saved?.answer?.request;
    return Boolean(request) && saved.stage === 'answered' && same(saved, entry)
      && Object.entries(expected).every(([name, want]) => want === null ? request[name] != null : same(want, request[name] ?? null));
  }
  // A saved command without a result goes out again with the same ID and bytes, once the seller's wait is over.
  function reconcile(pipe, requestId) {
    const p = unchanged(pipe.holder.get())?.state.protocol, entry = p?.delegatedCommandHandoffs?.[requestId];
    return entry?.route === route && !(undecidedWait(p, entry.reaskOf ?? requestId, host.clock.read(0)) > 0);
  }

  const local = { binding: commands.binding, withJob, read, authorized, clock, talkAllowed: allowedUnderLock, resolve, swap, readCommitment, readCommitmentReceipt: reader };
  // The payment part holds the job lock itself, so this read does not take it a second time. The permission to pay is the signed
  // quote, which the payment part checks. A payment that was already handed out keeps its first time.
  const payment = { withJob, handedOut: commands.handedOut, readRfqCommitment: (jobId, hash, purpose, handedOffAt) => readRfqCommitment({ ...local,
    withJob: (id, run) => held.has(id) ? run() : refuse('runtime'),
    read: async id => { const job = await read(id); return job && { ...job, ...(handedOffAt !== undefined && { handedOffAt }) }; } }, jobId, hash, purpose) };

  return {
    binding: commands.binding, feeLimits: commands.feeLimits, reader, projectedCommitmentReceiptTime, verifyAnswer, reconcile,
    now: () => host.clock.read(0),
    running: row => host.stopped?.() === false && unchanged(row) !== null,
    authorized: (row, hash, purpose) => authorizedRow(unchanged(row), hash, purpose),
    talkAllowed: async jobId => allowedBy(await createNegotiationGate(host).talkAllowed(jobId)),
    withOperation: commands.withCommands,
    admitCommand: commands.admitCommand,
    // The last check runs before the send. The journal's own fourth argument means something else.
    async runCommand(pipe, requestId, timeoutMs, beforeSend) {
      await beforeSend();
      return commands.runCommand(pipe, requestId, timeoutMs);
    },
    // The commitment is saved with the CREATE that proved it. The payment report reads the commitment again with these bytes.
    save(row, patch, status) {
      const address = patch.commitment?.address, create = proven.get(address), { chainReadback: kept } = row.state.protocol;
      return commands.save(row, create ? { ...patch, chainReadback: { ...kept, [address]: create } } : patch, status).status === status;
    },
    local, payment,
  };
}
