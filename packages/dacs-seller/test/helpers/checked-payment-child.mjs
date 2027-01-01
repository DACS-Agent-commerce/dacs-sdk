import { once } from 'node:events';
import { blockSource, checksAt } from './checked-block-source.mjs';

const [{ release, headers, validators, claim }] = await once(process, 'message');
const { jobId, world } = await checksAt(release);
const { catchUp, provePayment } = await import('@kynesyslabs/dacs/evidence');
const reads = [];
const nodeSource = blockSource(validators, ask => { reads.push(ask.from); return headers; });
const w = world(process.argv[2], { parts: { catchUp, provePayment }, provider: { nodeSource } });
w.addBuyer();
if (!claim) {
  await w.wire.recover();
  await w.work.drain();
}
const proofStart = w.wire.agent.commitmentStart(jobId);
const listed = claim && await w.wire.agent.listed({ jobId, proofStart, ...claim });
process.send({ proofStart, reads, listed });
await once(process, 'message');
