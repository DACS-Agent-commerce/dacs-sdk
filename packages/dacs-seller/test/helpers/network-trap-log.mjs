// A register file that installs the no-network trap in every Node process that loads it through NODE_OPTIONS, children
// included, and writes one log per process into the same directory when that process exits: its pid, argv and the
// network calls the trap refused.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const TRAP_URL = new URL('./no-network-trap.mjs', import.meta.url).href;
const LOG_NAME = /^network-trap-\d+\.json$/;

/** Writes the register file into `directory` and returns the NODE_OPTIONS value that preloads it. */
export function networkTrapNodeOptions(directory) {
  const register = join(directory, 'register-network-trap.mjs');
  writeFileSync(register, `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { installNoNetworkTrap } from ${JSON.stringify(TRAP_URL)};
const { calls } = installNoNetworkTrap();
process.on('exit', () => writeFileSync(join(${JSON.stringify(directory)}, 'network-trap-' + process.pid + '.json'), JSON.stringify({ pid: process.pid, argv: process.argv, calls })));
`);
  return `--import=${pathToFileURL(register).href}`;
}

/** Returns the logs the register file wrote in `directory`, one `{ pid, argv, calls }` per process that exited. */
export function networkTrapLogs(directory) {
  return readdirSync(directory).filter((name) => LOG_NAME.test(name)).map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')));
}
