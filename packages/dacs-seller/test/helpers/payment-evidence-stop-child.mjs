// Child process of the payment-evidence stop rows. It builds the payment-evidence host world with one purchase, under TEMP_DIRECTORY
// (the parent removes it), pays and claims, and holds the evidence pass's last authority read before MODE's effect: `signature`,
// `confirm` or `broadcast`. While the read is held it requests the process-wide stop, then releases it. Once the claim has its
// answer it prints one JSON line, `{ code, counts }`: the job's durable `anchorError.code` (null when it has none) and the
// evidence-scoped counts. With the third argument `control` the stop is not requested: the same held read is only released.
// Usage: node payment-evidence-stop-child.mjs MODE TEMP_DIRECTORY [control]
import { mock } from 'node:test';
import { setPurchaseAdmission } from './seller-node-wallet-world.mjs';

const [mode, temporary, variant] = process.argv.slice(2);
// Every directory the world makes is under the parent's directory.
process.env.TMPDIR = temporary;
const { paymentEvidenceHostWorld, evidenceCut } = await import('./payment-evidence-host-world.mjs');
const { requestStop } = await import('../../src/devnet-demo/stop-request.mjs');
setPurchaseAdmission('held');

const cleanups = [];
const world = await paymentEvidenceHostWorld({ mock, after: (cleanup) => cleanups.push(cleanup) }, { live: null });
const [job] = world.jobs, txHash = await job.pay();
const hold = world.holdNext(evidenceCut(mode, txHash));
const claim = job.claim(txHash);
await hold.reached;
if (variant !== 'control') requestStop();
hold.release();
await claim;
const code = world.storedWork(job).anchorError?.code ?? null;
process.stdout.write(`${JSON.stringify({ code, counts: world.counts(job.jobId) })}\n`);
for (const cleanup of cleanups) await cleanup();
process.exit(0);
