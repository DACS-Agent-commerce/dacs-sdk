// The accepted payment pass can finish one prepared Deliverable after the session ends.
// Carry the original journal scope only through that pass and its resume call.
import { canonicalize } from '@kynesyslabs/dacs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { continueJobCreate, unsentDeliverableHash } from '../devnet-demo/job-create-continuation.mjs';

const claims = new AsyncLocalStorage();
const waiting = 'the buyer can still request delivery approval';
const held = () => { throw Object.assign(new Error('the prepared delivery needs its original send decision'), { code: 'wallet_journal_conflict' }); };

export const preparedDelivery = Object.freeze({
  waiting,
  async inspect(journal, session, query, afterSession, { readDelivery, isMiss, released, evidenceReady, nativeReader }) {
    let read;
    try { read = await readDelivery(); }
    catch (error) { if (!isMiss(error)) throw error; read = { status: 'absent' }; }
    const { jobId, logicalAddress } = query, work = session.nativeEvidenceWork;
    const confirmationHash = !journal && nativeReader && session.deliveryWalletJournal === undefined &&
      session.deliveryJournalUnsigned === undefined && session.deliveryAdapter.reconciliationId === undefined &&
      unsentDeliverableHash(read, query);
    if (!confirmationHash && (!journal || read?.status !== 'absent' || journal.journalId !== session.deliveryWalletJournal ||
        journal.withheldMarkerOf(query) !== 'prepared')) return { read };
    if (session.stage !== 'native-payment-evidenced' || !work.nativeReceipt || released?.(jobId) !== false ||
        session.deliverySentReport?.settlementId !== work.intake.settlementId || work.deliveryEvidenceRecord !== 1 ||
        session.deliveryEvidenceSigning || session.deliveryEvidenceWork ||
        canonicalize(session.deliveryAdapter.deliveryBinding) !== canonicalize(query.deliveryBinding)) return { read };
    if (confirmationHash) {
      if (!await evidenceReady()) return { read };
      preparedDelivery.pin(jobId, confirmationHash);
      return { open: afterSession ? { first: true, confirmationHash } : { problem: waiting } };
    }
    const scope = await journal.readWithheldCreateScope({ jobId, logicalAddress, expectedJournalId: journal.journalId });
    if (!scope || scope.hash !== (await journal.readSignedProjection({ logicalAddress }))?.hash || !await evidenceReady()) return { read };
    return { open: afterSession ? { first: true, prepared: scope } : { problem: waiting } };
  },
  run(jobId, ended, work) {
    return claims.run({ jobId, ended }, work);
  },
  sessionEnded(jobId) {
    const claim = claims.getStore();
    return claim?.jobId === jobId && claim.ended() === true;
  },
  // The initial review and the payment claim must agree on one signed predecessor.
  pin(jobId, hash) {
    const claim = claims.getStore();
    if (!claim) return;
    if (claim.jobId !== jobId || (claim.hash && claim.hash !== hash)) held();
    claim.hash = hash;
  },
  // The confirmation uses the lease holder's fresh read and the same approval path as an ordinary retry.
  async confirm(hash, read, query, currentAuthorization) {
    if (!hash || unsentDeliverableHash(read, query) !== hash) held();
    const authorize = () => {
      const claim = claims.getStore();
      if (claim?.jobId !== query.jobId || claim.hash !== hash || !claim.ended()) held();
      return currentAuthorization();
    };
    if (authorize() !== true) return read;
    return continueJobCreate(read, authorize, { expectedAgreementHash: query.deliveryBinding.agreementHash });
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
