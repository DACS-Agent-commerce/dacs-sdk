// Keep expired decisions in the history. An approval can still name a possible signature.
export function addressHistory({ attempts, written }, address, asked, questionEnded = () => false, valid = () => false) {
  const unanswered = [];
  for (const [id, attempt] of attempts) {
    const { request, approvalHash } = attempt;
    if (attempt.answered || attempt.reservation || request?.content?.logicalAddress !== address) continue;
    // Without an intent the address alone matters, even when the operator never answered.
    if (!asked) return [...written, { request, approvalHash, approved: null }];
    if (attempt.outcome === null) {
      // Only a first Vet question with no remaining operator can count as unapproved.
      if (typeof address !== 'string' || !address.startsWith('dacs2:composite:') || !questionEnded(id)) return null;
      // The ledger shares the decoded request with its question. Separate attempts can have identical bytes.
      if (!written.some(line => line.request === request)) unanswered.push({ request, approvalHash, approved: false });
    }
  }
  if (unanswered.length) return [...written, ...unanswered];
  if (asked && !written.some(line => line.request?.content?.logicalAddress === address)) return null;
  if (written.length) return written;

  // A ledger of questions for other Vet addresses was read, but records no decision for this address.
  const vetAddress = value => typeof value === 'string' && /^dacs2:composite:[^:]+:[^:]+$/.test(value);
  if (!vetAddress(address) || !attempts.size) return null;
  const questions = [];
  for (const { request, approvalHash, answered, reservation, outcome } of attempts.values()) {
    const content = request?.content;
    if (answered !== false || reservation !== null || (outcome !== null && outcome !== 'released')
      || content?.artifactKind !== 'CompositeVerificationRecord'
      || !valid(request) || !vetAddress(content.logicalAddress) || content.logicalAddress === address
      || !content.logicalAddress.startsWith(`dacs2:composite:${content.jobId}:`)) return null;
    questions.push({ request, approvalHash, approved: false });
  }
  return questions;
}
