// The registry commands of strict consume (each consumer's npm install and the native driver's rebuild) and the package
// sets its two consumers install. The commands run through the bounded release command with the credential-free npm
// environment, so every registry answer passes the bounded transport.
import { fileURLToPath } from "node:url";
import semver from "semver";
import { credentialFreeNpmEnvironment, runReleaseCommand } from "./release-command.mjs";

/** The whole-command deadline of each consumer registry command, in seconds. */
export const CONSUMER_COMMAND_TIMEOUT_SECONDS = 300;
/** npm's fetch timeout for the consumer registry commands: above the transport's 15 s per-request deadline, which ends a stalled answer first. */
export const CONSUMER_NPM_FETCH_TIMEOUT_MS = 20_000;
// Also bounds what node-gyp downloads through undici, which the credential-free environment's preload does not reach.
const BOUNDED_UNDICI_FETCH = fileURLToPath(new URL("./bounded-undici-fetch.cjs", import.meta.url));
const STDERR_TAIL_CHARACTERS = 2_000;
// The two refusals the bounded transport throws inside npm; npm prints them on stderr.
const TRANSPORT_REFUSAL = /ELIMIT npm HTTP response[^\n]*|ETIMEDOUT npm HTTP deadline/;
const WITHOUT_NATIVE_PACKAGES = ["@kynesyslabs/dacs", "@kynesyslabs/dacs-node", "@kynesyslabs/dacs-client"];
const NATIVE_DRIVER = "better-sqlite3";

/**
 * Runs one consumer registry command in `cwd` with the credential-free npm environment of this process's environment plus
 * `extraEnv`, npm's fetch timeout and a 300 s deadline. Resolves its stdout (and, for `npm publish`, stderr) on a clean exit. Rejects `consumer command
 * unavailable|timed out|killed|failed: <command> <first argument> ...` with the last stderr; the cause is the adapter's
 * cause, else the transport refusal npm printed, if any.
 */
export async function runConsumerCommand(command, args, cwd, extraEnv = {}) {
  const bounded = credentialFreeNpmEnvironment({ ...process.env, ...extraEnv });
  const env = { ...bounded, NODE_OPTIONS: `${bounded.NODE_OPTIONS} --require="${BOUNDED_UNDICI_FETCH}"`, npm_config_fetch_timeout: String(CONSUMER_NPM_FETCH_TIMEOUT_MS) };
  const { exitCode, signal, timedOut, stdout, stderr, cause } = await runReleaseCommand(command, args, { cwd, env, seconds: CONSUMER_COMMAND_TIMEOUT_SECONDS });
  // `npm publish` prints its file listing on stderr.
  if (exitCode === 0 && signal === null && !timedOut && cause === undefined) return command === "npm" && args[0] === "publish" ? stdout + stderr : stdout;
  const id = `${command} ${args[0]}`;
  const outcome = cause !== undefined ? `unavailable: ${id}` : timedOut ? `timed out: ${id}` : signal !== null ? `killed: ${id} ${signal}` : `failed: ${id} exit ${exitCode}`;
  const transport = TRANSPORT_REFUSAL.exec(stderr)?.[0];
  const kept = cause ?? (transport === undefined ? undefined : new Error(transport));
  throw new Error(`consumer command ${outcome}\n${stderr.slice(-STDERR_TAIL_CHARACTERS)}`, kept === undefined ? undefined : { cause: kept });
}

/** The artifacts a consumer installs, in input order: core, dacs-node and the client for "without-native"; all for "with-native". */
export function consumerPackages(artifacts, phase) {
  if (phase === "with-native") return [...artifacts];
  if (phase === "without-native") return artifacts.filter(({ manifest }) => WITHOUT_NATIVE_PACKAGES.includes(manifest.name));
  throw new Error(`unknown consumer phase: ${phase}`);
}

/**
 * The native driver the set admits: the seller's `dependencies` pin, which must be exact and equal dacs-node's exact
 * `optionalDependencies` pin. Returns `{ name: "better-sqlite3", version }`. Throws when either pin is missing, empty or
 * ranged, or when they differ.
 */
export function admittedNativeDriver(artifacts) {
  const pin = (name, section) => artifacts.find(({ manifest }) => manifest.name === name)?.manifest[section]?.[NATIVE_DRIVER];
  const pins = [pin("@kynesyslabs/dacs-seller", "dependencies"), pin("@kynesyslabs/dacs-node", "optionalDependencies")];
  if (pins.some(version => typeof version !== "string" || semver.valid(version) !== version)) throw new Error(`native dependency must use an exact version: ${NATIVE_DRIVER}`);
  if (pins[0] !== pins[1]) throw new Error(`native dependency pins differ: ${NATIVE_DRIVER}`);
  return { name: NATIVE_DRIVER, version: pins[0] };
}

/**
 * The `name@range` install arguments for the external peers `artifacts` declare, one per peer. Throws `missing packed
 * internal dependency: <name>` when an artifact depends on one of `internalNames` the set does not hold, and `peer ranges
 * differ: <name>` when two artifacts ask different ranges of one peer.
 */
export function externalPeers(artifacts, internalNames) {
  const peers = new Map();
  for (const { manifest } of artifacts) for (const section of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    for (const [name, range] of Object.entries(manifest[section] ?? {})) {
      if (internalNames.includes(name)) {
        if (!artifacts.some(artifact => artifact.manifest.name === name)) throw new Error(`missing packed internal dependency: ${name}`);
      } else if (section === "peerDependencies") {
        if (peers.has(name) && peers.get(name) !== range) throw new Error(`peer ranges differ: ${name}`);
        peers.set(name, range);
      }
    }
  }
  return [...peers].map(([name, range]) => `${name}@${range}`);
}
