// Unshipped child for the Directory hint's restart case: `node directory-hint-publish-child.mjs <data directory>` runs
// `listing publish` over the world the parent made (listing-publish-command-world.mjs) and, at the hint's DNS lookup, after the
// publication report and the lock release, writes `REPORTED <the command's stdout as JSON>` and kills this process (SIGKILL).
import { writeSync } from 'node:fs';
import { routeDirectoryHint } from './directory-hint-routing.mjs';
import { childContext, commandWorld } from './listing-publish-command-world.mjs';

const [dataDirectory] = process.argv.slice(2);
const stdout = { text: '', write(text) { stdout.text += text; return true; } };
routeDirectoryHint(childContext, { dependencies: {
  resolveHost: () => {
    writeSync(1, `REPORTED ${JSON.stringify(stdout.text)}\n`);
    process.kill(process.pid, 'SIGKILL');
  },
  connectTls: () => { throw new Error('TEST the killed child never connects'); },
} });
const w = await commandWorld(childContext, { dataDirectory });
await w.run({ stdout });
