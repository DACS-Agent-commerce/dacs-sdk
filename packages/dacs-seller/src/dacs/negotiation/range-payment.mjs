import { canonicalize, contentHash, finalityCommitmentAddress, signedBytes } from '@kynesyslabs/dacs';
import { agreementTerms, contributionVerifier } from '../purchase-protocol.mjs';
import { checkCommitmentChainBinding, checkStopForPaidDelivery } from './delivery-checks.mjs';
import { matchesPointer } from './purchase-checks.mjs';
import { withTalkedReadback } from './talked-readback.mjs';

const PORTS = ['liveBinding', 'boundAgreementHashOf', 'readTalk', 'readKill', 'verifyCommitment'];
const same = (left, right) => canonicalize(left) === canonicalize(right);
const validTime = value => Number.isSafeInteger(value) && value >= 0;

/** Whether a saved session is the order of a talked price. One mark is enough, so a session that lost another is never read as a fixed price. */
export const isRangeOrder = session => session?.agreement?.derivedFromPattern === 'rfq'
  || session?.commitment?.record?.pattern === 'rfq' || session?.rangeDeal !== undefined;

// The Agreement both signed: the order's two parties, in order, and a valid signature of each over exactly its hash.
function bothSigned({ parties, signatures }, hash, claims) {
  const bytes = signedBytes('dacs-payee-bound-agreement:v1:', hash);
  return [parties, signatures].every(list => Array.isArray(list) && list.length === 2)
    && ['buyer', 'seller'].every((role, index) => parties[index].role === role && parties[index].primaryClaim === claims[index]
      && signatures[index].party === claims[index] && signatures[index].algorithm === 'ed25519'
      && contributionVerifier({ ...signatures[index], signedBytes: bytes }) === 'valid');
}

/**
 * What a range order needs before the ordinary payment path of the agent may run for it. The full proof of the payment and its
 * exact amount stay with that path; this check makes sure that it reads the one Agreement that both signed.
 * `ports()` answers the talk host's ports or nothing. Each check throws `error(detail)` unless every
 * port is there and every answer fits, so a missing port is a refusal.
 * - `current(session)` is synchronous, for the last moment before a signature or a send.
 * - `verified(session)` also reads the talk and the finalized commitment again and compares the commitment's chain with the live one.
 * The KILL switch holds both. The purchase Stop is not asked: it never holds the evidence of a payment that is proven.
 */
export function createRangePaymentCheck({ seller, listingPin, ports, error }) {
  const held = new WeakSet();
  const refuse = (detail) => { const refusal = error(`range payment held: ${detail}`); held.add(refusal); throw refusal; };
  // A port that throws refuses with the name of its step.
  const guarded = (detail, work) => { try { return work(); } catch (cause) { if (held.has(cause)) throw cause; return refuse(detail); } };

  function host() {
    const found = guarded('ports', () => ports?.());
    const missing = PORTS.find(name => typeof found?.[name] !== 'function');
    return missing ? refuse(`port ${missing} is missing`) : found;
  }

  function current(session) {
    const port = host();
    return guarded('agreement', () => {
      const { jobId, agreement, agreementHash, commitment } = session, record = commitment?.record;
      if (!agreement || agreement.derivedFromPattern !== 'rfq' || contentHash({ ...agreement }) !== agreementHash
          || port.boundAgreementHashOf(jobId) !== agreementHash) return refuse('agreement');
      const terms = agreementTerms(agreement), buyer = session.buyerBundle.presentedBy;
      if (terms.jobId !== jobId || terms.buyer !== buyer || terms.seller !== seller || !same(terms.listing, listingPin)
          || !bothSigned(agreement, agreementHash, [buyer, seller])) return refuse('agreement');
      if (record?.pattern !== 'rfq' || record.jobId !== jobId || record.agreementHash !== agreementHash
          || commitment.agreementHash !== agreementHash || commitment.logicalAddress !== finalityCommitmentAddress(jobId)
          || record.signature?.signer !== seller || !same(record.listingRef, listingPin)) return refuse('commitment');
      const stop = checkStopForPaidDelivery({ kill: port.readKill(), purchaseStop: false, verifiedPaid: true });
      if (!stop.allowed) return refuse(stop.code);
      return port;
    });
  }

  async function verified(session) {
    const port = current(session), { jobId, agreementHash } = session;
    let row, checked;
    try {
      row = await port.readTalk(jobId);
      checked = await withTalkedReadback(() => port.verifyCommitment(structuredClone(session)));
    } catch { return refuse('commitment readback unavailable'); }
    if (row?.jobId !== jobId || !validTime(row.closedAt) || !matchesPointer(row.purchase, jobId, agreementHash)) return refuse('talk');
    // The live chain is read after every wait, right before the comparison.
    const chain = guarded('commitment', () => checkCommitmentChainBinding({ jobId, agreementHash, liveBinding: port.liveBinding(),
      commitment: { verified: checked?.valid === true, chain: checked?.chainIdentity, jobId: session.commitment.record.jobId,
        agreementHash: session.commitment.record.agreementHash, pattern: session.commitment.record.pattern, commitmentHash: contentHash(session.commitment.record) } }));
    if (!chain.ok) return refuse('commitment chain');
    current(session);
  }
  return Object.freeze({ current, verified });
}
