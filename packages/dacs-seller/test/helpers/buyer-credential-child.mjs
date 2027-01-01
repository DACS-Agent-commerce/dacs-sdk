import { host } from './buyer-credential-host.mjs';
import { until } from './buyer-credential-world.mjs';
import { jobId } from './seller-checks-world.mjs';

const w = host(process.argv[2]);
try {
  const bundleHash = await w.check();
  w.state.now = until;
  await w.warm();
  const proof = w.wire.agent.commitmentStart(jobId, bundleHash);
  process.stdout.write(JSON.stringify({ height: proof.height, bundleHash }));
} finally { w.close(); }
