import { canonicalize } from '@kynesyslabs/dacs';
import { directAgreement } from '@kynesyslabs/dacs/negotiate';
import { classifyPurchase, parseRelay } from '@kynesyslabs/dacs/wire';
import { contributionVerifier } from '../purchase-protocol.mjs';
import { clockTime } from './clock.mjs';
import { signatureOf } from './connection.mjs';
import { createTalkPurchase } from './purchase.mjs';

const refuse = code => ({ ok: false, code });
const same = (left, right) => canonicalize(left) === canonicalize(right);
const none = () => false;
const missing = () => null;
const RETRY_MS = 5_000;

/** Both sides signed and the seller saved its closing time. No payment or purchase has followed from it yet. */
export const awaitsRequest = row => row?.closedAt !== undefined && row.terminalCause === undefined && !row.purchase;

/** The buyer's bundle this seller accepted for the job, with its hash, or null. */
export function acceptedPresentation(ledger, jobId) {
  const bound = ledger.jobBinding(jobId), accepted = bound && ledger.retained(bound.nonce)?.accepted;
  return accepted ? { buyerBundle: JSON.parse(accepted.buyerBundleText), buyerBundleHash: accepted.buyerBundleHash } : null;
}

// The saved talk in the form directAgreement reads, or null when the lifecycle's parties are not those of the saved checks.
function agreementView(row, record, ends) {
  const { binding, admission: { mutual }, signatureSlots: { entry, agreement: slot } } = row, { authority, session } = record;
  const checked = [['buyer', mutual.sellerAboutBuyer], ['seller', mutual.buyerAboutSeller]].every(([role, check]) => session[role].primaryClaim === binding[role]
    && session[role].bundleHash === check.record.bundleHash && same(session[role].vetRecordRef, check.receipt));
  if (!checked || !same(authority.verifiedListing.pin, binding.listingPin) || canonicalize(authority.verifiedListing.listing) !== binding.listingBytes) return null;
  const { revision, jobId, openings, settings, B, lastClock, paused, stopped, boundHash: agreementHash, boundGeneration: generation } = row;
  const saved = ['terminalCause', 'closedAt', 'purchase', 'agreementApproval'].filter(name => row[name] !== undefined).map(name => [name, row[name]]);
  return { storeVersion: 1, revision, operationId: jobId, binding: { role: 'seller', jobId, authority }, openings, settings, B, lastClock, paused, stopped, ends,
    entry: { ...row.entry.unsigned, signature: { ...signatureOf(binding.seller, ''), value: entry.signature } }, ...Object.fromEntries(saved),
    signatureSlots: slot ? { agreement: { ...slot.target, ...(slot.signature && { signature: { party: binding.seller, algorithm: 'ed25519', value: slot.signature } }) } } : {},
    ...(agreementHash !== undefined && { generation, agreementBinding: { agreementHash, generation } }) };
}

/**
 * The seller's part between its closing time and the buyer's first commitment request. `run` keeps the Agreement in the agent and
 * binds the command key before it sends `complete`, once for each start of the program and once more for each exact repeat of the
 * buyer's proposal, through B. It never closes a talk, writes a purchase pointer or frees a place. `deal` holds the ports
 * `{ agent, readSession, readPresentation, lease }`; without one of them nothing is kept, bound or sent.
 */
export function createClosedDeal({ deal, capabilities, talk, lifecycle, rows, lives, connection, clock, now, current, talkAllowed, verifyTurn, ingest }) {
  const { wall, startWall, elapsed } = clock;
  function readEnds(jobId) {
    try {
      const { status, claim, expiresAt: session } = deal.readSession(jobId);
      if (status !== 'live' || claim !== rows.get(jobId).binding.session.id) return null;
      const { expiresAt: command, delegationExpiresAt: delegation } = capabilities().readCapabilityJob({ jobId, lease: deal.lease() });
      return { session, delegation, command };
    } catch { return null; }
  }
  const resolve = (host, jobId, operation, input) => directAgreement({ ...host, talk: { ...host.talk, async load(role, id) {
    const read = await host.talk.load(role, id), life = await host.lifecycle.load(role, id), ends = readEnds(id);
    if (read.status !== 'ok' || life.status !== 'ok') return read.status === 'ok' ? life : read;
    const record = ends && agreementView(read.record, life.record, ends);
    return record ? { status: 'ok', record } : { status: 'unavailable' };
  } } }, jobId, operation, input);
  // The caller holds the job lock. The bytes are rebuilt from the saved response each time and must be those of the saved final
  // Agreement. Their box is sealed once and saved before it first leaves. Every repeat sends that box, also after a restart.
  async function sendComplete(jobId, packet) {
    const entry = lives.get(jobId).outbox.find(item => item.packet.kind === 'agreement-contribution');
    const nowMs = () => clockTime(rows.get(jobId).lastClock, wall(), startWall, elapsed());
    const host = { role: 'seller', lifecycle, talk: { load: (...args) => talk.load(...args), parseRelay, classifyPurchase }, talkAllowed, nowMs, verifyAgreementContribution: contributionVerifier };
    const encoded = entry ? await resolve(host, jobId, 'encode', entry.packet) : refuse('missing');
    if (!encoded.ok) return encoded;
    if (!Buffer.from(canonicalize(packet)).equals(Buffer.from(encoded.value))) return refuse('agreement');
    const row = rows.get(jobId);
    if (!row.completeBox) {
      const box = await connection.sealBox(jobId, Buffer.from(encoded.value));
      if (!box) return refuse('proof');
      const next = { ...row, completeBox: canonicalize(box), revision: row.revision + 1, lastClock: nowMs() };
      if ((await talk.compareAndSwap('seller', jobId, row.revision, next)).status !== 'written') return refuse('store');
    }
    return connection.sendBox(jobId, JSON.parse(rows.get(jobId).completeBox));
  }
  let made = null;
  function purchase() {
    if (made?.ok) return made;
    const ports = [deal?.agent?.saveTalkBinding, deal?.agent?.boundAgreementHashOf, deal?.readSession, deal?.readPresentation, deal?.lease];
    if (ports.some(port => typeof port !== 'function')) return refuse('runtime');
    return made = createTalkPurchase({ talk, lifecycle, directAgreement: resolve, agent: deal.agent, wall, elapsed, startWall, talkAllowed, verifyTurn, readEnds, sendComplete,
      capabilityStore: { readCapabilityJob: input => capabilities().readCapabilityJob(input), bindDelegatedAgreement: input => capabilities().bindDelegatedAgreement(input) },
      acquireLease: () => deal.lease(), readAcceptedPresentation: jobId => deal.readPresentation(jobId), verifyAgreementContribution: contributionVerifier,
      readStop: id => current(id).value?.stop, readPurchaseStop: id => current(id).value?.purchaseStop,
      // Closing, the purchase itself and the place belong to other parts. Here they refuse.
      verifyFinal: none, verifyEndEvidence: none, authorized: none, readAuthority: missing, readValuesDigest: missing,
      inspect: async () => refuse('runtime'), releasePlace() { throw new Error('denied'); } });
  }
  // `job` is the worker's memory of this talk. True keeps the talk's connection; false lets the worker leave it.
  async function run(jobId, job, event) {
    const row = rows.get(jobId), record = lives.get(jobId), coordinator = purchase();
    if (!awaitsRequest(row) || now() > row.B || !coordinator.ok || !record?.agreement?.finalized || !record.agreementProposal) return false;
    const proposalId = record.agreementProposal.packet.packetId;
    if (row.proposalId !== undefined && row.proposalId !== proposalId) return false;
    job.life.abort(); // The timer of the open talk has nothing left to send.
    const { finalized } = record.agreement, inner = { directVersion: '1', channelId: record.channelId };
    const proposal = canonicalize({ ...inner, kind: 'propose', agreement: { ...finalized, signatures: finalized.signatures.slice(0, 1) } });
    const repeats = input => input?.kind === 'propose' && Buffer.from(input.bytes).toString() === proposal;
    await connection.scan(jobId);
    const repeated = [...connection.takeInputs(jobId), event.input].filter(repeats).length > 0;
    if (event.input && !repeats(event.input)) await ingest(jobId, event.input); // Evidence only: the talk is closed.
    job.owed ||= repeated || !job.completed;
    if (!job.owed || now() < job.sendAfter) return true;
    job.sendAfter = now() + RETRY_MS;
    const complete = { ...inner, kind: 'complete', agreement: finalized }, { publishComplete, handleRepeatProposal } = coordinator.value;
    const sent = await (repeated ? handleRepeatProposal(jobId, record.agreementProposal.packet.packetId, complete) : publishComplete(jobId, complete));
    if (sent.ok && sent.value.sent) { job.completed = true; job.owed = false; }
    return true;
  }
  return Object.freeze({ run, resolve });
}
