// Unshipped test fixture: a command run on a real pseudo-terminal through util-linux `script`, so its stdin and stderr are
// terminals, with the terminal's merged output read from `script`'s stdout and the operator's typing written to `script`'s stdin.
// runStartChild (cli-start-child.mjs) uses it with `terminal: true`; direct-terminal-approval-child.mjs runs under it too. No
// `isTTY` is patched anywhere: the child's streams are real terminals.
import { spawn, spawnSync } from 'node:child_process';

/** The variable a child on the pseudo-terminal sees set to '1'. */
export const TERMINAL_CHILD_ENV = 'DACS_SELLER_TEST_TERMINAL';
const SCRIPT = 'script';
const PROMPT = /Type APPROVE ([0-9a-f]{64}) to authorize this exact seller transaction: /g;

const quoted = (word) => `'${String(word).replaceAll('\'', '\'\\\'\'')}'`;

/** Throws unless util-linux `script` runs here: a terminal row must fail, never skip, where it cannot run. */
export function assertTerminalAvailable() {
  const ran = spawnSync(SCRIPT, ['--version'], { encoding: 'utf8' });
  if (ran.status !== 0) throw new Error(`TEST util-linux script is required for the terminal approval tests: ${ran.error?.message ?? ran.stderr}`);
}

/**
 * Spawns `command args` on a new pseudo-terminal, in `cwd` with `env` and TERMINAL_CHILD_ENV set. Returns the `script` process:
 * its stdin is the terminal's keyboard and its stdout the terminal's output; it exits with the command's status.
 */
export function spawnOnTerminal(command, args, { cwd, env }) {
  assertTerminalAvailable();
  const child = spawn(SCRIPT, ['-q', '-f', '-e', '-c', [command, ...args].map(quoted).join(' '), '/dev/null'], { cwd, env: { ...env, [TERMINAL_CHILD_ENV]: '1' }, stdio: 'pipe' });
  // A line typed after the command has ended its asks and exited reaches no one: that is not a failure of the row.
  child.stdin.on('error', (error) => { if (error.code !== 'EPIPE') throw error; });
  return child;
}

/** The approval hashes the terminal output `text` has prompted for, each once, in the order first shown. */
export const promptedHashes = (text) => [...new Set([...text.matchAll(PROMPT)].map(([, hash]) => hash))];

/** The `{ approvalHash, request }` lines the terminal output `text` has shown, in order. */
export const shownRequests = (text) => text.split('\n').filter((line) => line.includes('{"approvalHash":'))
  .map((line) => JSON.parse(line.slice(line.indexOf('{"approvalHash":'))));
