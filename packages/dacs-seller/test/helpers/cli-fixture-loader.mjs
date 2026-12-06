// Unshipped loader for children that run the installed seller package (the prepared consumer's `dacs-seller` bin and the
// seller-user child): a register file, loaded through NODE_OPTIONS, that admits the installed copy of the kit's operation guard,
// records every module served substituted, and installs the network trap with only the fixture node's loopback ports admitted
// and every DNS lookup refused. The child's refused and admitted connections are written to the same transcript as it exits.
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const KIT_GUARD_FIXTURE_URL = new URL('./kit-guard-fixture.mjs', import.meta.url).href;
const NO_NETWORK_TRAP_URL = new URL('./no-network-trap.mjs', import.meta.url).href;
const TRANSCRIPT_HOOK_URL = new URL('./cli-fixture-transcript-hook.mjs', import.meta.url).href;
const INSTALLED_SELLER = ['node_modules', '@kynesyslabs', 'dacs-seller'];
const SELLER_PACKAGE_NAME = '@kynesyslabs/dacs-seller';

/**
 * The file URL of the installed guard module under the prepared consumer `app` (an absolute directory). Throws
 * `TEST-cli-fixture-loader:unrecognized-layout` when `app` does not hold the installed seller package and its guard.
 */
export function installedGuardUrl(app) {
  const seller = join(app, ...INSTALLED_SELLER), guard = join(seller, 'src', 'kit-operation-guard.mjs');
  const manifest = join(seller, 'package.json');
  if (!isAbsolute(app) || !existsSync(manifest) || JSON.parse(readFileSync(manifest, 'utf8')).name !== SELLER_PACKAGE_NAME || !existsSync(guard)) {
    throw new Error('TEST-cli-fixture-loader:unrecognized-layout');
  }
  return pathToFileURL(realpathSync(guard)).href;
}

// The register file's text: guard admission, then the recorder (registered last, so it sees what the guard hook served), then
// the trap, whose calls are appended to the transcript when the child exits.
const registerSource = ({ guardUrl, transcriptFile, allowedPorts }) => `import { appendFileSync } from 'node:fs';
import { register } from 'node:module';
import { registerKitGuardFixture } from ${JSON.stringify(KIT_GUARD_FIXTURE_URL)};
import { installNoNetworkTrap } from ${JSON.stringify(NO_NETWORK_TRAP_URL)};
registerKitGuardFixture([${JSON.stringify(guardUrl)}]);
register(${JSON.stringify(TRANSCRIPT_HOOK_URL)}, import.meta.url, { data: { transcriptFile: ${JSON.stringify(transcriptFile)} } });
const trap = installNoNetworkTrap({ allowLoopbackPorts: ${JSON.stringify(allowedPorts)}, trapDns: true });
process.on('exit', () => {
  for (const call of trap.calls) appendFileSync(${JSON.stringify(transcriptFile)}, JSON.stringify({ kind: 'connection', pid: process.pid, ...call }) + '\\n');
});
`;

/**
 * Writes the register file into `work` for children of the prepared consumer `app` and returns `{ env, transcript() }`. `env`
 * holds `NODE_OPTIONS` (`--import=<register file>`), `DACS_SELLER_APP` (the consumer root the seller-user child imports
 * from) and, with `nodeCa` (the fixture node's CA file), `NODE_EXTRA_CA_CERTS`. `allowedPorts` are the loopback ports the trap
 * admits. `transcript()` returns `{ moduleSubstitutions, connections }`, each a list of `{ pid, ... }` records in order.
 * Throws `TEST-cli-fixture-loader:unrecognized-layout` for an `app` that is not a prepared consumer.
 */
export function cliFixtureLoader({ app, work, allowedPorts, nodeCa }) {
  const guardUrl = installedGuardUrl(app);
  const transcriptFile = join(work, 'transcript.jsonl'), registerFile = join(work, 'register-cli-fixture.mjs');
  writeFileSync(registerFile, registerSource({ guardUrl, transcriptFile, allowedPorts }));
  const env = { NODE_OPTIONS: `--import=${pathToFileURL(registerFile).href}`, DACS_SELLER_APP: app, ...(nodeCa === undefined ? {} : { NODE_EXTRA_CA_CERTS: nodeCa }) };
  const transcript = () => {
    const lines = existsSync(transcriptFile) ? readFileSync(transcriptFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
    const ofKind = (kind) => lines.filter((line) => line.kind === kind).map((line) => {
      const record = { ...line };
      delete record.kind;
      return record;
    });
    return { moduleSubstitutions: ofKind('module'), connections: ofKind('connection') };
  };
  return { env, transcript };
}
