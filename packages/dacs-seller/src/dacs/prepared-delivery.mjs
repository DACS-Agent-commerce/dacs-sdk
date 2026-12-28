// The accepted payment pass can finish one prepared Deliverable after the session ends.
// Carry the original journal scope only through that pass and its resume call.
import { canonicalize } from '@kynesyslabs/dacs';
import { AsyncLocalStorage } from 'node:async_hooks';

const claims = new AsyncLocalStorage();
const waiting = 'the buyer can still request delivery approval';
const held = () => { throw Object.assign(new Error('the prepared delivery needs its original send decision'), { code: 'wallet_journal_conflict' }); };

export const preparedDelivery = Object.freeze({
  waiting,
  async inspect(journal, session, query, afterSession, { readDelivery, isMiss, released, evidenceReady }) {
    let read;
    try { read = await readDelivery(); }
    catch (error) { if (!isMiss(error)) throw error; read = { status: 'absent' }; }
    const { jobId, logicalAddress } = query, work = session.nativeEvidenceWork;
    if (!journal || read?.status !== 'absent' || journal.journalId !== session.deliveryWalletJournal ||
        session.stage !== 'native-payment-evidenced' || !work.nativeReceipt || released?.(jobId) !== false ||
        session.deliverySentReport?.settlementId !== work.intake.settlementId || work.deliveryEvidenceRecord !== 1 ||
        session.deliveryEvidenceSigning || session.deliveryEvidenceWork || journal.withheldMarkerOf(query) !== 'prepared' ||
        canonicalize(session.deliveryAdapter.deliveryBinding) !== canonicalize(query.deliveryBinding)) return { read };
    const scope = await journal.readWithheldCreateScope({ jobId, logicalAddress, expectedJournalId: journal.journalId });
    if (!scope || scope.hash !== (await journal.readSignedProjection({ logicalAddress }))?.hash || !await evidenceReady()) return { read };
    return { open: afterSession ? { first: true, prepared: scope } : { problem: waiting } };
  },
  run(jobId, ended, work) {
    return claims.run({ jobId, ended }, work);
  },
  // The initial review and the payment claim must agree on one signed predecessor.
  pin(jobId, hash) {
    const claim = claims.getStore();
    if (!claim) return;
    if (claim.jobId !== jobId || (claim.hash && claim.hash !== hash)) held();
    claim.hash = hash;
  },
  checkReplacement(input, live, observed) {
    const claim = claims.getStore();
    if (!claim?.hash) return;
    if (claim.jobId !== input.jobId || live?.txHash !== claim.hash || observed?.txHash !== claim.hash ||
        !(observed.checked?.applied || (observed.checked?.neverExecuted && observed.checked.nonceFree))) held();
  },
  resume(jobId, scope, work) {
    const claim = claims.getStore();
    if (claim?.jobId !== jobId || !claim.ended()) held();
    return claims.run({ ...claim, scope }, work);
  },
  // Under the journal writer lock, before the ordinary marker comparison and send approval.
  scope(input, journalId, markers, found) {
    const claim = claims.getStore();
    if (!claim?.scope) return null;
    const { scope } = claim;
    if (!claim.ended() || claim.jobId !== input.jobId || scope.operationId !== journalId || scope.lane !== input.logicalAddress ||
        scope.hash !== found.live?.txHash || found.reason || found.pending || markers.withheldMarkerOf(input) !== 'prepared') held();
    return scope;
  },
});
