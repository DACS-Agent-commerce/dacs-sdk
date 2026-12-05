// Unshipped child of the start recovery test: `node cli-start-recovery-child.mjs <data directory>`. It opens the purchase world a
// parent made in that data directory, over the chain the parent keeps beside it, starts a host with the real capability factory
// and drives one job to its payment. As soon as the approval ledger has authorized the payment evidence write, it writes
// `killed.json` beside the data directory (the approval's `{ ledgerId, requestText }` and the transaction signatures made so far)
// and kills this process (SIGKILL): the wallet's signer reservation then holds the write's request text, with no approval id and
// no signed bytes. A child that reaches its last line missed that point and exits 3.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { composedApprovalCalls, installFactoryStandIns } from './cli-start-factory-stand-ins.mjs';

installFactoryStandIns();
const { purchaseWorld } = await import('./cli-start-purchase-world.mjs');
const { childContext } = await import('./listing-publish-command-world.mjs');

const [dataDirectory] = process.argv.slice(2);
const world = await purchaseWorld(childContext, { dataDirectory });
composedApprovalCalls().replaceResult = (approve) => {
  const { retained } = approve;
  approve.retained = Object.freeze({ ...retained, prepare: async (request) => {
    const { ledgerId, requestText } = await retained.prepare(request);
    writeFileSync(join(dirname(dataDirectory), 'killed.json'), JSON.stringify({ ledgerId, requestText, signatures: world.signatures.length }));
    process.kill(process.pid, 'SIGKILL');
    return new Promise(() => {});
  } });
  return approve;
};
const started = await world.start();
const job = await started.buyer.agree(started.buyer.newJobId());
await started.buyer.commit(job.jobId);
await started.buyer.pay(job.jobId);
process.exit(3);
