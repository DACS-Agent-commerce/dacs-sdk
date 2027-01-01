import { pass } from './seller-checks-world.mjs';
import { seller } from './protocol-fixture.mjs';

export function withChanges(input) {
  const { answer } = input;
  const kept = { ...pass, checkedBy: seller.claim, readFor: answer.read.jobId };
  answer.keep.push(kept);
  answer.drop.push({ claim: 'old', method: 'method' });
  answer.read.credentials.push({ controlled: true, claim: kept.claim, method: kept.method,
    validUntil: kept.validUntil, standing: 'checked', decision: 'pass' });
  return input;
}

if (process.send && process.argv[2]) process.once('message', async ({ release, question }) => {
  const { openJoin } = await import('./seller-directed-join.mjs');
  const w = await openJoin(process.argv[2], 'open', { release });
  w.db.function('stop_process', () => process.kill(process.pid, 'SIGKILL'));
  w.db.exec(`CREATE TEMP TRIGGER cut AFTER UPDATE ON kit_context_admissions
    WHEN json_extract(NEW.record, '$.sellerDecision') IS NOT NULL AND
      EXISTS(SELECT 1 FROM credential_passes WHERE claim = 'domain:one.example') AND
      NOT EXISTS(SELECT 1 FROM credential_passes WHERE claim = 'old')
    BEGIN SELECT stop_process(); END`);
  await w.route.directedVet.decide(question, ({ jobId, bundleHash, requirementHash }) => {
    const read = { jobId, bundleHash, judgedAt: question.presented.bundle.presentedAt, credentials: [] };
    w.route.credentials.save(withChanges({ checkedBy: seller.claim, requirementHash, answer: { read, keep: [], drop: [] } }));
  });
  throw new Error('transaction cut was not reached');
});
