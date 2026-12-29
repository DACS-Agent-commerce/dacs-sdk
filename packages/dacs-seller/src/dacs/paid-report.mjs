import { canonicalize, contentHash } from '@kynesyslabs/dacs/canonical';

// A null slot belongs to a new payment. Its absence on older work cannot establish
// that the module has never answered, so leave that work on its original checks.
function saveDraft(session, text, persist) {
  const work = session.nativeEvidenceWork, previous = work.reportDraft;
  work.reportDraft = text;
  try { persist(session); }
  catch (error) { work.reportDraft = previous; throw error; }
}

export function paidReport(session, settlementId, produce, reportProblem, persist) {
  const work = session.nativeEvidenceWork;
  if (work?.reportDraft === undefined) return produce();
  const text = work.reportDraft ?? canonicalize(produce());
  const report = JSON.parse(text);
  if (settlementId !== work.intake.settlementId || report?.jobId !== session.jobId ||
      report.agreementHash !== contentHash(session.agreement) || report.settlementId !== settlementId ||
      canonicalize(report) !== text) throw new Error('the paid report differs from its purchase');
  // Size and depth errors are correctable before permit consumption.
  if (work.reportDraft === null && reportProblem(report) === null) saveDraft(session, text, persist);
  return report;
}

// Only an explicit rejection before consumption allows a replacement. A timeout keeps the draft.
export function rejectDraft(session, persist) {
  if (typeof session?.nativeEvidenceWork?.reportDraft === 'string') saveDraft(session, null, persist);
}
