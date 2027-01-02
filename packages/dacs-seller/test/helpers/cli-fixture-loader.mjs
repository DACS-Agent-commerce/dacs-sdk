// Unshipped loader for children that run the installed seller package (the prepared consumer's `dacs-seller` bin and the
// seller-user child): a register file, loaded through NODE_OPTIONS, that admits the installed copy of the kit's operation guard,
// records every module served substituted, and installs the network trap with only the fixture node's loopback ports admitted
// and every lookup of a name refused. The child's refused and admitted connections are written to the same transcript as it exits.
// With a fixture deployment record, for `start` children, it also serves the installed node-qualification module pinned to that
// record and the installed client's purchase hold admitted (cli-fixture-loader-hook.mjs). With a seller clock file, each child's
// `Date.now` is the real time plus the offset the file holds, read again on every call, so a test can move a
// running seller's clock forward.
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { admittedPurchaseHoldSource, substitutedQualificationSource } from './cli-fixture-loader-hook.mjs';
import { windowBuild } from './order-deployment.mjs';

const KIT_GUARD_FIXTURE_URL = new URL('./kit-guard-fixture.mjs', import.meta.url).href;
const NO_NETWORK_TRAP_URL = new URL('./no-network-trap.mjs', import.meta.url).href;
const TRANSCRIPT_HOOK_URL = new URL('./cli-fixture-transcript-hook.mjs', import.meta.url).href;
const START_HOOK_URL = new URL('./cli-fixture-loader-hook.mjs', import.meta.url).href;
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
function startSubstitution(app, { digest, publicKeyHex, paths }, windowDeployment) {
  const fixtureRecord = { digest, publicKeyHex, paths, ...(windowDeployment ? { windowBuild } : {}) };
  return { fixtureRecord, qualificationUrl: checkedModuleUrl(app, [...INSTALLED_SELLER, ...INSTALLED_QUALIFICATION], (source) => substitutedQualificationSource(source, fixtureRecord)),
    purchaseHoldUrl: checkedModuleUrl(app, INSTALLED_PURCHASE_HOLD, admittedPurchaseHoldSource) };
}

// The register file's lines for a seller clock file: `Date.now` replaced, before the child's own entry loads, by the real time
// plus the file's offset, read on every call and never rounded, or floored to the whole second with `wholeSecondClock`.
// The offset is a whole number of milliseconds, never negative and never smaller than one already read; a missing or malformed
// file or a decreasing offset throws TEST-seller-clock:<what> from the call, and the first call is made here, so a child whose file is wrong at start does not start.
const sellerClockSource = (sellerClockFile, wholeSecondClock) => `import { readFileSync as readSellerClockFile } from 'node:fs';
const realNow = Date.now;
let sellerClockOffset = 0;
const readSellerClockOffset = () => {
  let text;
  try { text = readSellerClockFile(${JSON.stringify(sellerClockFile)}, 'utf8'); } catch { throw new Error('TEST-seller-clock:missing'); }
  if (!/^(0|[1-9][0-9]{0,14})$/.test(text)) throw new Error('TEST-seller-clock:malformed');
  if (Number(text) < sellerClockOffset) throw new Error('TEST-seller-clock:decreasing');
  sellerClockOffset = Number(text);
  return sellerClockOffset;
};
readSellerClockOffset();
Date.now = () => ${wholeSecondClock ? 'Math.floor((realNow() + readSellerClockOffset()) / 1000) * 1000' : 'realNow() + readSellerClockOffset()'};
`;

// The register file's text: the seller clock when there is one, guard admission, the start children's hook when there is a fixture
// record, then the recorder (registered last, so it sees what the other hooks served), then the trap, whose calls are appended to
// the transcript when the child exits.
const registerSource = ({ guardUrl, transcriptFile, allowedPorts, startHookData, sellerClockFile, wholeSecondClock }) => `${sellerClockFile === undefined ? '' : sellerClockSource(sellerClockFile, wholeSecondClock)}import { appendFileSync } from 'node:fs';
import { register } from 'node:module';
import { registerKitGuardFixture } from ${JSON.stringify(KIT_GUARD_FIXTURE_URL)};
import { installNoNetworkTrap } from ${JSON.stringify(NO_NETWORK_TRAP_URL)};
registerKitGuardFixture([${JSON.stringify(guardUrl)}]);
${startHookData === null ? '' : `register(${JSON.stringify(START_HOOK_URL)}, import.meta.url, { data: ${JSON.stringify(startHookData)} });`}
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
 * that record's digest, key and files, and the installed client's purchase hold admitted; with `windowDeployment` too, the host takes
 * new orders on the practice deployment (order-deployment.mjs). `transcript()` returns
 * `{ moduleSubstitutions, connections }`, each a list of `{ pid, ... }` records in order. With `sellerClockFile` (a path that does
 * not exist yet), the loader makes that file private holding offset 0, every child's `Date.now` runs that many milliseconds ahead
 * (sellerClockSource), and the result also has `advanceSellerClockBy(ms)`, which moves the offset forward by a positive whole `ms`
 * (replacing the file atomically, so a running child reads the old or the new offset, never part of one) and returns the new
 * offset; it throws `TEST-seller-clock:advance` for any other `ms`. With `wholeSecondClock`, that same clock is floored to the whole
 * second, the resolution of the fixture node's block times. Throws `TEST-cli-fixture-loader:unrecognized-layout` for an `app` that
 * is not a prepared consumer, and `TEST-cli-fixture-loader:qualification-source:<what>` or
 * `...:purchase-hold-source:declaration` when an installed module cannot take its substitution.
 */
export function cliFixtureLoader({ app, work, allowedPorts, nodeCa, fixtureRecord, windowDeployment = false, sellerClockFile, wholeSecondClock = false }) {
  const guardUrl = installedGuardUrl(app);
  const startHookData = fixtureRecord === undefined ? null : startSubstitution(app, fixtureRecord, windowDeployment);
  const transcriptFile = join(work, 'transcript.jsonl'), registerFile = join(work, 'register-cli-fixture.mjs');
  if (sellerClockFile !== undefined) writeFileSync(sellerClockFile, '0', { mode: 0o600, flag: 'wx' });
  writeFileSync(registerFile, registerSource({ guardUrl, transcriptFile, allowedPorts, startHookData, sellerClockFile, wholeSecondClock }));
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
  if (sellerClockFile === undefined) return { env, transcript };
  const advanceSellerClockBy = (ms) => {
    if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error('TEST-seller-clock:advance');
    const offset = Number(readFileSync(sellerClockFile, 'utf8')) + ms, next = `${sellerClockFile}.next`;
    writeFileSync(next, String(offset), { mode: 0o600 });
    renameSync(next, sellerClockFile);
    return offset;
  };
  return { env, transcript, advanceSellerClockBy };
}
