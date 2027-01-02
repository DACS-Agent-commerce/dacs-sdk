import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { canonicalDemosAgentPublicKey } from '@kynesyslabs/dacs/identity';
import { directAgreement, rfqLifecyclePacketId } from '@kynesyslabs/dacs/negotiate';
import { classifyPurchase, parseRelay } from '@kynesyslabs/dacs/wire';
import { admission } from '../dacs/negotiation-authority.mjs';
import { reading } from '../dacs/negotiation-inbox.mjs';
import { withBuyerLock } from '../dacs/negotiation-store.mjs';
import { halted } from './buyer-talk-signer.mjs';
import { signedOpening } from './buyer-talk-wire.mjs';

const refuse = code => ({ ok: false, code });

// The buyer's saved talk in the form the core function reads. Nothing is added that the talk does not hold.
function view(talk, stopped) {
  const { binding, plan, agreementApproval, terminalCause, closedAt, purchase } = talk;
  const { jobId, authority, sessionEnd: session, approvalEnd: approval, delegationEnd: delegation, commandKeyEnd: command } = binding;
  const slot = talk.slots?.find(item => item.kind === 'agreement');
  const agreement = slot && { ...slot.approval, ...(slot.signature && { signature: { party: slot.signer, algorithm: 'ed25519',
    value: Buffer.from(slot.signature).toString('base64url') } }) };
  const row = talk.incoming?.find(item => item.kind === 'complete' && !item.done);
  return {
    storeVersion: talk.storeVersion, operationId: talk.operationId, revision: talk.revision, binding: { role: 'buyer', jobId, authority },
    entry: talk.entry, openings: { buyer: signedOpening(talk), seller: talk.sellerOpening },
    paused: talk.paused, stopped: stopped !== false || halted(talk), B: talk.end, preparedAt: talk.terms.preparedAt,
    lastClock: talk.lastClock, ends: { session, approval, delegation, command }, limits: { topPrice: talk.limits.topPrice },
    signatureSlots: agreement ? { agreement } : {}, ...(agreementApproval && { agreementApproval }),
    ...(plan && { reviewTarget: { generatedAt: plan.generatedAt, agreementHash: plan.agreementHash } }),
    ...(terminalCause !== undefined && { terminalCause }), ...(closedAt !== undefined && { closedAt }), ...(purchase !== undefined && { purchase }),
    ...(row && { staged: { kind: 'complete', bytes: Uint8Array.from(Buffer.from(row.message, 'base64url')), label: row.label, observedAt: row.observedAt } }),
  };
}

// The core function reads a completed Agreement once, before both signatures are saved. Until the talk is closed the worker asks again
// for the same message. The answer is then rebuilt from the saved Agreement, for exactly the saved bytes. The worker verifies both again.
function savedComplete(talk, life, input) {
  if (halted(talk) || talk.terminalCause || talk.closedAt != null || talk.purchase || life.failure) return refuse('stopped');
  const { channelId, agreement: { finalized, contributions: [, sellerContribution] } } = life, { jobId, seller, buyer } = talk.binding;
  const bytes = Buffer.from(canonicalize({ directVersion: '1', channelId, kind: 'complete', agreement: finalized }));
  if (input?.kind !== 'complete' || !bytes.equals(Buffer.from(input.bytes))) return refuse('agreement');
  const packet = { packetVersion: '1', jobId, channelId, sender: seller, recipient: buyer, kind: 'agreement-contribution', sellerContribution };
  return { ok: true, value: { ...packet, packetId: rfqLifecyclePacketId(packet) } };
}

/**
 * The core Agreement function over the buyer's saved talk. It takes the job lock itself, so the caller must not hold it. It has no key
 * and saves nothing. A missing reader, a stop or changed permission gives a refusal.
 */
export async function buyerDirectAgreement(host, jobId, operation, input) {
  try {
    return await withBuyerLock(host, jobId, async facts => {
      const { talk, stopped } = facts;
      if (!talk?.entry || !talk.sellerOpening || !facts.lifecycle) return refuse('missing');
      const live = await host.readAdmission(jobId), now = () => reading(host, talk);
      const allowed = live?.ok === true && facts.limitsUnchanged === true && facts.bothChecksPassed === true && facts.sellerOnOwnList === true;
      if (operation === 'decode' && facts.lifecycle.agreement?.finalized) {
        return allowed && stopped === false && host.stopped() === false ? savedComplete(talk, facts.lifecycle, input) : refuse('denied');
      }
      return directAgreement({
        role: 'buyer', nowMs: now, lifecycle: { load: (role, id) => host.store.lifecycle.load(role, id) },
        talk: { parseRelay, classifyPurchase, async load(role, id) {
          const saved = await host.store.talk.load(role, id);
          return saved.status === 'ok' ? { status: 'ok', record: view(saved.record, stopped) } : saved;
        } },
        talkAllowed: id => id === jobId && allowed && stopped === false && host.stopped() === false
          && admission(talk, live.value, host, jobId, now()) === null,
        verifyAgreementContribution({ role, party, algorithm, value, signedBytes }) {
          const key = algorithm === 'ed25519' && talk.binding[role] === party && canonicalDemosAgentPublicKey(party);
          return key ? host.verifyPrimary(key, Uint8Array.from(signedBytes), value) : 'invalid';
        },
      }, jobId, operation, input);
    });
  } catch { return refuse('store'); }
}
