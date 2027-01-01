// Module-customization hook behind cli-fixture-loader.mjs's `fixtureRecord` option, for children that run the installed `start`.
// It serves two installed modules changed, each in lines that must occur exactly once:
// - the seller's node-qualification module, with only its two deployment pins and its three packaged record file names set to
//   the fixture record's digest, its signer's key and the absolute file URLs of the fixture's files; the reviewed builds, the
//   record reader and the verifier run as shipped. With a `windowBuild` (order-deployment.mjs) the host's read of the order
//   deployment answers that build once the record has passed every check, since no reviewed build has a proven window yet;
// - the client's purchase hold, set from 'held' to the TP-1 admission, as the client's own tests lift it, so the installed
//   `start` can build its native transport. The hold's per-call checks run as shipped.
import { pathToFileURL } from 'node:url';

let substitution = null;

const PINS = Object.freeze({ digest: 'PINNED_DEPLOYMENT_SHA256', publicKeyHex: 'PINNED_DEPLOYER_PUBLIC_KEY' });
const RECORD_FILES = Object.freeze({ record: 'deployment-record.json', digest: 'deployment.sha256', key: 'deployer-public-key.json' });
const SHIPPED_PURCHASES = /^export const PURCHASE_ADMISSION = '(?:held|testnet-tp1)';$/m;
const ADMITTED_PURCHASES = "export const PURCHASE_ADMISSION = 'testnet-tp1';";

// `source` with the one match of `pattern` replaced by `replacement`; throws TEST-cli-fixture-loader:<module>-source:<what>
// unless there is exactly one.
function replaceOnce(source, pattern, replacement, where) {
  const matches = source.match(new RegExp(pattern.source, `${pattern.flags}g`)) ?? [];
  if (matches.length !== 1) throw new Error(`TEST-cli-fixture-loader:${where}`);
  return source.replace(pattern, replacement);
}

/**
 * The installed qualification module `source` served for `fixtureRecord` (`{ digest, publicKeyHex, paths: { record, digest, key } }`):
 * each `export const <pin> = '<64 hex>';` line set to the record's value and each record file name literal set to the absolute file
 * URL of its fixture file. Throws `TEST-cli-fixture-loader:qualification-source:<pin or file name>` for a declaration or name that
 * does not occur exactly once. With `windowBuild`, `readOrderDeployment` returns it in place of the reviewed build, never in place of none.
 */
export function substitutedQualificationSource(source, { digest, publicKeyHex, paths, windowBuild }) {
  const values = { digest, publicKeyHex };
  let served = source;
  for (const [name, pin] of Object.entries(PINS)) {
    served = replaceOnce(served, new RegExp(`^export const ${pin} = '[0-9a-f]{64}';$`, 'm'), `export const ${pin} = '${values[name]}';`, `qualification-source:${pin}`);
  }
  for (const [name, file] of Object.entries(RECORD_FILES)) {
    served = replaceOnce(served, new RegExp(`'${file.replaceAll('.', '\\.')}'`), JSON.stringify(pathToFileURL(paths[name]).href), `qualification-source:${file}`);
  }
  if (windowBuild !== undefined) {
    served = replaceOnce(served, /^ {2}return \{ build, limit \};$/m, `  return { build: build && ${JSON.stringify(windowBuild)}, limit };`, 'qualification-source:order-deployment');
  }
  return served;
}

/**
 * The installed client's purchase hold `source` with its one `PURCHASE_ADMISSION` line, whether it declares 'held' or the TP-1
 * admission, set to the TP-1 admission. Throws `TEST-cli-fixture-loader:purchase-hold-source:declaration` when that line does not
 * occur exactly once.
 */
export const admittedPurchaseHoldSource = (source) => replaceOnce(source, SHIPPED_PURCHASES, ADMITTED_PURCHASES, 'purchase-hold-source:declaration');

/** Receives `{ qualificationUrl, purchaseHoldUrl, fixtureRecord }` from the register call: the two installed modules' file URLs and the record. */
export async function initialize(data) {
  substitution = data;
}

/** Loads `url` through the later hooks, serving the two installed modules substituted. */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (url === substitution.qualificationUrl) return { ...loaded, source: substitutedQualificationSource(String(loaded.source), substitution.fixtureRecord) };
  if (url === substitution.purchaseHoldUrl) return { ...loaded, source: admittedPurchaseHoldSource(String(loaded.source)) };
  return loaded;
}
