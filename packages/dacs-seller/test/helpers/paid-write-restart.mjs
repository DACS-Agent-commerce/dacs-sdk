import { mock } from 'node:test';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { policyHostWorld } from './seller-policy-host-world.mjs';
import { spendPaidWrites } from './paid-write-budget.mjs';
import { FIXTURE_PROFILE } from './wire-authority-fixture.mjs';
import { operatorClosingError, SELLER_POLICY_WINDOW_MS } from '../../src/devnet-demo/operator-approval.mjs';

const [directory, step] = process.argv.slice(2);
const report = join(directory, 'buyer.json');
const { saved, jobId } = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : {};
if (step === 'retry') saved.at += SELLER_POLICY_WINDOW_MS;
const files = { dataDirectory: join(directory, 'seller'), vetDirectory: join(directory, 'vet') };
const operator = ({ content }) => {
  if (content.artifactKind === 'CompositeVerificationRecord') return true;
  throw operatorClosingError();
};
const host = await policyHostWorld({ mock, after() {} }, { files, saved, stateFile: join(directory, 'chain.json'), operator, purchaseProfile: () => FIXTURE_PROFILE });
let id = jobId, answer;
if (step === 'pay') {
  const { job } = await host.commit();
  id = job.jobId;
  await host.pay([job]);
  await spendPaidWrites(host, 12);
} else {
  answer = await host.claim(id);
}
const kinds = (transactions) => transactions.map(tx => tx.content.data[1].metadata.artifactKind);
const lines = await host.ledger();
writeFileSync(report, JSON.stringify({ saved: host.snapshot(), jobId: id, status: answer?.body.delivery?.status, http: answer?.status,
  reasons: lines.filter(line => line.policyReason).map(line => line.policyReason), confirms: kinds(host.node.confirms), sent: kinds(host.node.broadcasts) }));
process.kill(process.pid, 'SIGKILL');
