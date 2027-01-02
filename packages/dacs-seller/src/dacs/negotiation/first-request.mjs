import { contentHash } from '@kynesyslabs/dacs';
import { kitOperationAdmitted } from '../../kit-operation-guard.mjs';
import { agreementTerms, contributionVerifier } from '../purchase-protocol.mjs';
import { SellerTransportError } from '../seller-transport-auth.mjs';
import { createTalkPurchase } from './purchase.mjs';
import { matchesPointer, SELLER_CUTOFF_MS, talkBlocker, validateCommitmentRequest } from './purchase-checks.mjs';

const refuse = code => ({ ok: false, code });
const none = () => false;

/**
 * The buyer's first commitment request of a talk's deal. `firstRequest({ request, body, command })` runs on the commitment
 * route after the wire authenticated the request and before anything is reserved for it. It saves the purchase pointer once,
 * then the adopted values once; it signs and pays nothing. It throws for every refusal: 409 `not_agreed` only when the saved
 * talk can never become a purchase, else 503 `seller_not_ready`, which no store keeps as the request's answer.
 * `deal` holds `{ agent, readSession, lease }` and `resolveAgreement` reads the saved talk as `directAgreement` does; without
 * one of them, or without the commitment part (`commits()`), every request is refused with 503.
 */
export function createFirstRequest({ talk, lifecycle, now, read, current, renew, talkAllowed, inspect, deal, capabilities, resolveAgreement, commits }) {
  const commandKey = jobId => capabilities().readCapabilityJob({ jobId, lease: deal.lease() });
  const liveSession = jobId => {
    const session = deal.readSession(jobId);
    return session?.status === 'live' && session.claim === read(jobId)?.binding.session.id ? session : null;
  };
  function readEnds(jobId) {
    try {
      const { expiresAt: command, delegationExpiresAt: delegation } = commandKey(jobId);
      return { session: liveSession(jobId).expiresAt, delegation, command };
    } catch { return null; }
  }
  // The adopted terms with the fee limit saved at the talk's admission, so a restart with other settings gives the same digest.
  function readValuesDigest(jobId, agreementHash) {
    const agreement = deal.agent.transportAgreementOf(jobId), payFeeCeilingOs = read(jobId)?.binding.payFeeCeilingOs;
    if (!agreement || contentHash({ ...agreement }) !== agreementHash || payFeeCeilingOs === undefined) return null;
    const terms = agreementTerms(agreement);
    return contentHash({ terms, termsHash: contentHash(terms), feeLimits: { payFeeCeilingOs } });
  }
  // True only for the first transfer of this deal, under the job's live session and the command key bound to this Agreement.
  function authorized({ role, jobId, boundHash }, agreementHash, purpose) {
    try {
      const key = commandKey(jobId);
      return role === 'seller' && purpose === 'adopt' && boundHash === agreementHash && liveSession(jobId) !== null
        && key.agreementHash === agreementHash && key.generation === read(jobId).boundGeneration
        && deal.agent.boundAgreementHashOf(jobId) === agreementHash;
    } catch { return false; }
  }
  // The place is no longer counted once the pointer or the unpaid end is saved. Without one of them nothing is freed.
  function releasePlace(jobId) {
    const row = read(jobId);
    if (!row?.purchase && row?.terminalCause === undefined) throw new Error('denied');
  }

  let made = null;
  function purchase() {
    if (made?.ok) return made;
    if ([deal?.agent?.boundAgreementHashOf, deal?.readSession, deal?.lease, resolveAgreement].some(port => typeof port !== 'function')) return refuse('runtime');
    const startWall = now();
    return made = createTalkPurchase({ talk, lifecycle, directAgreement: resolveAgreement, agent: deal.agent, wall: now, startWall, elapsed: () => now() - startWall,
      capabilityStore: { readCapabilityJob: input => capabilities().readCapabilityJob(input), bindDelegatedAgreement: () => { throw new Error('denied'); } },
      acquireLease: () => deal.lease(), readEnds, readValuesDigest, authorized, releasePlace, inspect, talkAllowed,
      verifyAgreementContribution: contributionVerifier,
      readAuthority: id => current(id).value?.authority ?? null,
      readStop: id => current(id).value?.stop, readPurchaseStop: id => current(id).value?.purchaseStop,
      // Closing the talk, binding the key and sending the final belong to other parts. Here they refuse.
      readAcceptedPresentation: () => null, verifyFinal: none, verifyEndEvidence: none, verifyTurn: none, sendComplete: async () => refuse('denied') });
  }

  async function adopt(jobId, asked) {
    const coordinator = purchase();
    if (!coordinator.ok) return coordinator;
    // The seller's own record is ready only once the Agreement is kept and the command key is bound to it.
    if (deal.agent.boundAgreementHashOf(jobId) !== asked.agreementHash) return refuse('missing');
    const row = read(jobId), adopted = row.purchase && await deal.agent.readAdoptedSession(jobId);
    if (adopted?.agreementHash === asked.agreementHash && row.placeReleased === true && matchesPointer(row.purchase, jobId, asked.agreementHash)) {
      return validateCommitmentRequest(asked, jobId, { boundHash: row.boundHash, sessionId: row.binding.session.id, generation: row.boundGeneration,
        contextScopeHash: row.binding.contextScopeHash });
    }
    return coordinator.value.adoptOnCommitmentRequest(jobId, asked);
  }

  // The saved talk alone shows that no purchase can follow: it ended, was stopped, or its last time for a request has passed.
  async function isOver(jobId) {
    const saved = await talk.load('seller', jobId), life = await lifecycle.load('seller', jobId), row = saved.record;
    if (saved.status !== 'ok' || life.status !== 'ok' || row.purchase) return false;
    return row.stopped === true || now() > row.B + SELLER_CUTOFF_MS || ![null, 'not_closed', 'invalid'].includes(talkBlocker(row, life.record));
  }

  async function firstRequest({ request: { jobId, agreementHash }, body, command }) {
    const admittedAt = now();
    const asked = { authenticated: true, body, agreementHash, admittedAt,
      sessionId: command?.session?.claim, generation: command?.generation, contextScopeHash: command?.acceptedContextHash };
    let done = refuse('store'), over = false;
    try {
      if (!kitOperationAdmitted()) done = refuse('kit_operation_guard_off');
      else if ((await talk.load('seller', jobId)).status === 'ok') {
        await renew?.(jobId);
        done = await adopt(jobId, asked);
        // Another request of this job may have saved the pointer in between. This one then only finds it.
        if (done.code === 'changed' && read(jobId).purchase) done = await adopt(jobId, asked);
        over = !done.ok && await isOver(jobId);
      }
    } catch (cause) { throw new SellerTransportError('seller_not_ready', 503, { cause }); }
    if (over) throw new SellerTransportError('not_agreed', 409);
    // Until the commitment part is there, an adopted purchase waits: nothing is reserved that would keep a refusal as the answer.
    if (!done.ok || commits() !== true) throw new SellerTransportError('seller_not_ready', 503, { cause: done.code ?? 'commitment' });
    return asked;
  }

  return Object.freeze({ firstRequest });
}
