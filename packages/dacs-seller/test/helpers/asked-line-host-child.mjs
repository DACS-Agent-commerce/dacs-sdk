// Unshipped child of the asked-line purchase test: `node asked-line-host-child.mjs <data directory>`. It opens the purchase world a
// parent made in that data directory, over the chain the parent keeps beside it, starts a host with the real capability factory, has a
// first order committed and a second one agreed, and writes both as their buyer holds them to `orders.json` beside the data directory
// (`{ committed, agreed }`). It then asks for the second order's commitment and kills this process (SIGKILL) as soon as the wallet's
// key has signed it, before anything of that signature is saved. A child that reaches its last line missed that point and exits 3.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { installFactoryStandIns } from './cli-start-factory-stand-ins.mjs';

installFactoryStandIns();
const { purchaseWorld } = await import('./cli-start-purchase-world.mjs');
const { childContext } = await import('./listing-publish-command-world.mjs');

const [dataDirectory] = process.argv.slice(2);
let armed = false;
const world = await purchaseWorld(childContext, { dataDirectory, stewardTag: 'TEST asked line', onSigned: () => { if (armed) process.kill(process.pid, 'SIGKILL'); } });
const { buyer } = await world.start();
const committed = await buyer.agree(buyer.newJobId()), answer = await buyer.commit(committed.jobId);
if (answer.body.status !== 'committed') throw new Error(`TEST the first order was not committed: ${JSON.stringify(answer)}`);
const agreed = await buyer.agree(buyer.newJobId());
writeFileSync(join(dirname(dataDirectory), 'orders.json'), JSON.stringify({ committed, agreed }));
armed = true;
await buyer.commit(agreed.jobId);
process.exit(3);
