import { canonicalize, contentHash, isCanonicalJobId } from '@kynesyslabs/dacs';
import { isCanonicalEd25519Signature } from './demos-claims.mjs';
import { buildAdoptedSessionPatch } from './negotiation/purchase-checks.mjs';
import { isHex64 } from './seller-saved-request.mjs';

const same = (left, right) => { try { return canonicalize(left) === canonicalize(right); } catch { return false; } };
const ok = Object.freeze({ ok: true });
const refuse = code => ({ ok: false, code });

// The signed Agreement of a talk, for exactly this job, buyer, seller and Listing. Its signatures were verified by the local
// resolve before it came here; their form is checked again.
function agreementFits(agreement, { jobId, buyer, seller, listingPin, agreementHash }) {
  const { parties, signatures } = agreement ?? {};
  return agreement?.jobId === jobId && agreement.derivedFromPattern === 'rfq' && same(agreement.listingRef, listingPin)
    && [parties, signatures].every(list => Array.isArray(list) && list.length === 2)
    && [['buyer', buyer], ['seller', seller]].every(([role, claim], index) => parties[index]?.role === role
      && parties[index].primaryClaim === claim && signatures[index]?.party === claim
      && signatures[index].algorithm === 'ed25519' && isCanonicalEd25519Signature(signatures[index].value))
    && isHex64(agreementHash) && contentHash({ ...agreement }) === agreementHash;
}

/**
 * The seller agent's record of one talk's deal: `rangeDeal` in the job's saved session, `{ agreement, agreementHash,
 * boundGeneration?, adopted? }`. `load(jobId)` reads the verified saved session, `withJob(jobId, work)` runs `work(session)`
 * under the job's lock, `start(sessionRecord)` makes the first session after the checks of a proposal, and `save(session)`
 * writes it in one transaction. Each writer answers `{ ok: true }` for an exact repeat and refuses any other value.
 * With `vetted` (the native profile) the finalized session also names the two Vet records of its Agreement, as every committed one does.
 * The session's own `agreementHash` is set only on adoption and its `agreement` only by the finalized commitment.
 */
export function createRangeRecord({ seller, listingPin, load, withJob, start, save, vetted = false }) {
  const change = async (jobId, work) => {
    if (!isCanonicalJobId(jobId)) return refuse('invalid');
    try { return await withJob(jobId, work); }
    catch (error) { return { ...refuse('store'), reason: error?.code ?? 'unknown' }; }
  };
  const write = async (session, deal, more = {}) => { await save({ ...session, ...more, rangeDeal: { ...session.rangeDeal, ...deal } }); return ok; };

  return Object.freeze({
    retainTalkAgreement: ({ jobId, sessionRecord, agreement, agreementHash }) => change(jobId, async session => {
      const buyer = sessionRecord?.buyerBundle?.presentedBy;
      if (sessionRecord?.jobId !== jobId || !agreementFits(agreement, { jobId, buyer, seller, listingPin, agreementHash })) return refuse('agreement');
      if (session) {
        const { rangeDeal, buyerBundleHash } = session;
        return rangeDeal?.agreementHash === agreementHash && same(rangeDeal.agreement, agreement)
          && buyerBundleHash === sessionRecord.buyerBundleHash ? ok : refuse('changed');
      }
      return write(await start(sessionRecord), { agreement: structuredClone(agreement), agreementHash });
    }),
    // Called once the command key is bound. Until then the record names no bound Agreement.
    saveTalkBinding: ({ jobId, agreementHash, generation }) => change(jobId, async session => {
      const deal = session?.rangeDeal;
      if (!deal || deal.agreementHash !== agreementHash || !Number.isSafeInteger(generation) || generation < 1) return refuse('changed');
      if (deal.boundGeneration !== undefined) return deal.boundGeneration === generation ? ok : refuse('changed');
      return write(session, { boundGeneration: generation });
    }),
    boundAgreementHashOf(jobId) {
      const deal = load(jobId)?.rangeDeal;
      return deal?.boundGeneration === undefined ? null : deal.agreementHash;
    },
    // The caller has saved the purchase pointer. The values must be those of the retained Agreement.
    saveAdoptedSession: (jobId, adopted) => change(jobId, async session => {
      const deal = session?.rangeDeal;
      if (deal?.boundGeneration === undefined) return refuse('missing');
      const expected = buildAdoptedSessionPatch({ ...deal, valuesDigest: adopted?.valuesDigest });
      if (!expected.ok || !same(expected.value, adopted)) return refuse('agreement');
      if (deal.adopted !== undefined) return same(deal.adopted, adopted) ? ok : refuse('changed');
      return write(session, { adopted: structuredClone(adopted) }, { agreementHash: deal.agreementHash });
    }),
    // The finalized commitment of the adopted deal, once. From here the session holds what an ordinary committed order holds.
    saveFinalizedSession: (jobId, finalized) => change(jobId, async session => {
      const deal = session?.rangeDeal, { agreement, commitment, phaseResults, startedAt, lastUpdatedAt } = finalized ?? {};
      if (deal?.adopted === undefined) return refuse('missing');
      if (!same(agreement, deal.agreement) || commitment?.agreementHash !== deal.agreementHash
        || commitment.record?.jobId !== jobId || commitment.record.agreementHash !== deal.agreementHash) return refuse('agreement');
      if (session.commitment) return same(session.commitment, commitment) && same(session.agreement, agreement) ? ok : refuse('changed');
      if (session.stage !== 'proposed' || session.agreement) return refuse('changed');
      const [buyer, seller] = agreement.parties.map(party => party.vetRecordRef);
      return write(session, {}, structuredClone({ agreement, commitment, phaseResults, startedAt, lastUpdatedAt, ...(vetted && { vetCheckpoint: { buyer, seller } }), stage: 'committed' }));
    }),
    readAdoptedSession(jobId) {
      const session = load(jobId), adopted = session?.rangeDeal?.adopted;
      if (adopted === undefined) return null;
      return structuredClone({ ...adopted, ...(session.commitment && { commitment: session.commitment, agreement: session.agreement }) });
    },
  });
}
