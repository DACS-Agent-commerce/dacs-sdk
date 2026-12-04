// Unshipped loader for children that run the installed seller package (the prepared consumer's `dacs-seller` bin and the
// seller-user child): a register file, loaded through NODE_OPTIONS, that admits the installed copy of the kit's operation guard,
// records every module served substituted, and installs the network trap with only the fixture node's loopback ports admitted
// and every DNS lookup refused. The child's refused and admitted connections are written to the same transcript as it exits.
// With a fixture deployment record, for `start` children, it also serves the installed node-qualification module pinned to that
// record and the installed client's purchase hold admitted (cli-fixture-loader-hook.mjs).
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { admittedPurchaseHoldSource, substitutedQualificationSource } from './cli-fixture-loader-hook.mjs';

const KIT_GUARD_FIXTURE_URL = new URL('./kit-guard-fixture.mjs', import.meta.url).href;
const NO_NETWORK_TRAP_URL = new URL('./no-network-trap.mjs', import.meta.url).href;
const TRANSCRIPT_HOOK_URL = new URL('./cli-fixture-transcript-hook.mjs', import.meta.url).href;
const RECORD_HOOK_URL = new URL('./cli-fixture-loader-hook.mjs', import.meta.url).href;
const INSTALLED_SELLER = ['node_modules', '@kynesyslabs', 'dacs-seller'];
const INSTALLED_QUALIFICATION = ['src', 'devnet-demo', 'deployment-qualification.mjs'];
const INSTALLED_PURCHASE_HOLD = ['node_modules', '@kynesyslabs', 'dacs-client', 'src', 'dacs', 'purchase-admission-state.mjs'];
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

// The file URL of the installed module at `segments` under `app`, after checking that `substitute` applies to its source; throws
// the substitution's TEST-cli-fixture-loader:<what> before any child starts.
function checkedModuleUrl(app, segments, substitute) {
  const path = realpathSync(join(app, ...segments));
  substitute(readFileSync(path, 'utf8'));
  return pathToFileURL(path).href;
}

// What the start children's hook substitutes for `fixtureRecord`: the two installed modules' URLs and the record's pins and paths.
function startSubstitution(app, { digest, publicKeyHex, paths }) {
  const fixtureRecord = { digest, publicKeyHex, paths };
  return { fixtureRecord, qualificationUrl: checkedModuleUrl(app, [...INSTALLED_SELLER, ...INSTALLED_QUALIFICATION], (source) => substitutedQualificationSource(source, fixtureRecord)),
    purchaseHoldUrl: checkedModuleUrl(app, INSTALLED_PURCHASE_HOLD, admittedPurchaseHoldSource) };
}

// The register file's text: guard admission, the fixture record's hook when given, then the recorder (registered last, so it sees
// what the other hooks served), then the trap, whose calls are appended to the transcript when the child exits.
const registerSource = ({ guardUrl, transcriptFile, allowedPorts, recordSubstitution }) => `import { appendFileSync } from 'node:fs';
import { register } from 'node:module';
import { registerKitGuardFixture } from ${JSON.stringify(KIT_GUARD_FIXTURE_URL)};
import { installNoNetworkTrap } from ${JSON.stringify(NO_NETWORK_TRAP_URL)};
registerKitGuardFixture([${JSON.stringify(guardUrl)}]);
${recordSubstitution === null ? '' : `register(${JSON.stringify(RECORD_HOOK_URL)}, import.meta.url, { data: ${JSON.stringify(recordSubstitution)} });`}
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
 * admits. With `fixtureRecord` (makeFixtureDeploymentRecord's result), the installed node-qualification module is served pinned to
 * that record's digest, key and files, and the installed client's purchase hold admitted. `transcript()` returns
 * `{ moduleSubstitutions, connections }`, each a list of `{ pid, ... }` records in order. Throws
 * `TEST-cli-fixture-loader:unrecognized-layout` for an `app` that is not a prepared consumer, and
 * `TEST-cli-fixture-loader:qualification-source:<what>` or `...:purchase-hold-source:held` when an installed module cannot take
 * its substitution.
 */
export function cliFixtureLoader({ app, work, allowedPorts, nodeCa, fixtureRecord }) {
  const guardUrl = installedGuardUrl(app);
  const recordSubstitution = fixtureRecord === undefined ? null : startSubstitution(app, fixtureRecord);
  const transcriptFile = join(work, 'transcript.jsonl'), registerFile = join(work, 'register-cli-fixture.mjs');
  writeFileSync(registerFile, registerSource({ guardUrl, transcriptFile, allowedPorts, recordSubstitution }));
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
