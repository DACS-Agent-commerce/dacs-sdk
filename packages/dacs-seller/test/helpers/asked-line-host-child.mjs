// Unshipped child of the asked-line purchase test: `node asked-line-host-child.mjs <data directory> [window]`. With `window` it runs on
// the windowed deployment (asked-line-deployment.mjs), over a node that reports 1.0.0-rc.35 with its forks. It opens the purchase world a
// parent made in that data directory, over the chain the parent keeps beside it, starts a host with the real capability factory, has a
// first order committed and a second one agreed, and writes both as their buyer holds them to `orders.json` beside the data directory
// (`{ committed, agreed }`). It then asks for the second order's commitment and kills this process (SIGKILL) as soon as the wallet's
// key has signed it, before anything of that signature is saved. A child that reaches its last line missed that point and exits 3.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { installFactoryStandIns } from './cli-start-factory-stand-ins.mjs';

const [dataDirectory, build] = process.argv.slice(2);
const deployments = build === 'window' ? await import('./asked-line-deployment.mjs') : null;
installFactoryStandIns();
const { purchaseWorld } = await import('./cli-start-purchase-world.mjs');
const { childContext } = await import('./listing-publish-command-world.mjs');

let armed = false;
const world = await purchaseWorld(childContext, { dataDirectory, stewardTag: 'TEST asked line', deployment: deployments?.windowDeployment(childContext) ?? null, onSigned: () => { if (armed) process.kill(process.pid, 'SIGKILL'); } });
if (deployments) {
  const { jsonResponse, ok } = await import('./seller-node-wallet-world.mjs'), { windowNetworkInfo } = await import('./asked-line-world.mjs');
  const { node } = world, { intercept } = node;
  node.intercept = async (row) => (row.body?.params?.[0]?.message === 'getNetworkInfo' ? jsonResponse(ok(windowNetworkInfo())) : intercept(row));
}
const { buyer } = await world.start();
const committed = await buyer.agree(buyer.newJobId()), answer = await buyer.commit(committed.jobId);
if (answer.body.status !== 'committed') throw new Error(`TEST the first order was not committed: ${JSON.stringify(answer)}`);
const agreed = await buyer.agree(buyer.newJobId());
writeFileSync(join(dirname(dataDirectory), 'orders.json'), JSON.stringify({ committed, agreed }));
armed = true;
await buyer.commit(agreed.jobId);
process.exit(3);
