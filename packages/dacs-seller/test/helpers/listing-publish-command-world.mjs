// Unshipped test world for publishing a new Listing through `listing publish` and the effects it opens: a data directory `runInit`
// made with the fixture mnemonic and the kit's real derivation, a complete seller.json, the client's scripted TP-1 node (which
// confirms, applies and serves what it is sent, so the production passive reader reads it back), a complete keyless history
// scanner that records its calls, a test-signed DEM rail record, the reviewed build's deployment evidence and an exact approval
// callback. Every key signature the seller key makes goes through node:crypto's sign, which the world counts by its message.
import crypto from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ENDPOINT, FIXTURE_MNEMONIC, replayNode, setPurchaseAdmission, spyTransactionSignatures } from './seller-node-wallet-world.mjs';
import { shippedEvidenceReader } from './shipped-build-evidence.mjs';

// Loaded after the world above installs the client's purchase-hold hook, as every module that reaches the client must be.
const { completeConfig, sink, writeConfig } = await import('./listing-publish-world.mjs');
const { railSteward } = await import('./rail-authority-fixture.mjs');
const { runInit } = await import('../../src/cli/init.mjs');
const nodeIdentity = await import('../../src/cli/node-identity.mjs');
const { openListingPublication } = await import('../../src/cli/listing-publish-effects.mjs');
const { runListingPublish } = await import('../../src/cli/listing-publish.mjs');
const { publishListingStage, readListingPublication } = await import('../../src/cli/listing-publication-record.mjs');
const { sellerNodeConnection } = await import('../../src/cli/seller-composition.mjs');
const { listingTermsFromConfig } = await import('../../src/cli/config.mjs');
const { addressForClaim } = await import('../../src/dacs/demos-claims.mjs');
const { attachIdentityPresentation, buildListingDraft, buildUnsignedIdentityBundle } = await import('../../src/dacs/listing.mjs');
const { createPassiveListingReader } = await import('../../src/devnet-demo/passive-listing-reader.mjs');
const { acquireSellerStateLock } = await import('../../src/devnet-demo/seller-state-lock.mjs');

const PRESENTATION_PREFIX = 'dacs-bundle-presentation:v1:';
const LISTING_PREFIX = 'dacs-listing:v1:';
const STEWARD = railSteward('TEST listing publish command');
const NEW_LISTING_VALIDITY_MS = 30 * 24 * 3600_000;
const NOT_BEFORE_MARGIN_MS = 60_000;

/** The kit's real identity seams, with `init` handed the fixture mnemonic, so the key file holds a key the client wallet uses. */
export const fixtureIdentity = Object.freeze({ generateWalletMnemonic: async () => FIXTURE_MNEMONIC, validateMnemonic: nodeIdentity.validateMnemonic,
  deriveWalletIdentity: nodeIdentity.deriveWalletIdentity });

// The counters node:crypto's `sign` reports each signature to. It is replaced once per process by a function that reports, then signs.
const signatureCounters = new Set();
let signCounted = false;
const signatureKind = (bytes) => {
  const text = Buffer.from(bytes ?? []).toString('latin1');
  return text.startsWith(PRESENTATION_PREFIX) ? 'presentation' : text.startsWith(LISTING_PREFIX) ? 'listing' : 'other';
};

/**
 * Counts the seller key's Ed25519 signatures by message until the test ends, through node:crypto's `sign`: `presentation` and
 * `listing` (each message's domain), and `other` (RPC authentication). `onSign(kind)` runs before each one.
 */
export function countKeySignatures(t, onSign = () => {}) {
  if (!signCounted) {
    signCounted = true;
    const original = crypto.sign;
    crypto.sign = function countedSign(algorithm, bytes, ...rest) {
      const kind = signatureKind(bytes);
      for (const counter of signatureCounters) counter(kind);
      return Reflect.apply(original, this, [algorithm, bytes, ...rest]);
    };
    syncBuiltinESMExports();
  }
  const counts = { presentation: 0, listing: 0, other: 0 };
  const counter = (kind) => { onSign(kind); counts[kind] += 1; };
  signatureCounters.add(counter);
  t.after(() => signatureCounters.delete(counter));
  return counts;
}

/** The test context a child process gives the world: nothing runs after it, and a mocked method is replaced for good. */
export const childContext = Object.freeze({ after() {}, mock: Object.freeze({ method(object, name, implementation) { object[name] = implementation; } }) });

/**
 * Makes `node` answer the seller's account record with the domain links in `links`, or not at all while they are null. Returns
 * `{ links, reads }`: the links may be changed, and `reads` counts the reads of the record.
 */
export function serveDomainLinks(node, links) {
  const served = { links, reads: 0 }, fetch = node.fetch;
  node.fetch = async (url, init) => {
    if (typeof init?.body !== 'string' || JSON.parse(init.body).params?.[0]?.method !== 'getIdentities') return fetch(url, init);
    served.reads += 1;
    if (served.links === null) throw new Error('TEST-no-account-record');
    return Response.json({ result: 200, response: { web2: { domain: served.links } } });
  };
  return served;
}

/** The file the world's node keeps its chain in, beside the data directory, so a later process sees what an earlier one sent. */
export const chainFile = (dataDirectory) => join(dirname(dataDirectory), 'chain.json');

/**
 * A seller data directory made by `runInit` with the fixture identity and the complete seller.json (`changes` merged into its
 * `listing`), over a replayNode keeping its chain in `chainFile(dataDirectory)`. With `dataDirectory`, that existing one and its
 * seller.json and chain are used again, as a restart does. Resolves the world:
 * - `dataDirectory`, `parent`, `config`, `node`, `claim`, `address`;
 * - `historyScanner`: a complete, empty scan of the seller's own anchors, refusing any other owner, which records each
 *   `{ owner, prefix }` in `scans`; `authorize`: the exact approval callback, answering `answer` (true by default), which a
 *   test may change, and recording each request shown in `asked`;
 * - `signatures`: the nonce of each transaction the client signed; `keySignatures`: the key's signatures by kind;
 * - `onScan`, `onAsk` and `onTransactionSigned`: hooks a test may set, run before the scan or the approval answers and after
 *   each transaction signature;
 * - `run(options)`: one `runListingPublish` over the world, `options` replacing any input; resolves its stdout text.
 * The client's purchase hold is lifted for the test.
 */
export async function commandWorld(t, { dataDirectory: existing = null, listing: changes = {}, deployment, onKeySign } = {}) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  let dataDirectory = existing, parent = existing === null ? null : dirname(existing);
  if (existing === null) {
    parent = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-listing-command-')));
    chmodSync(parent, 0o700);
    t.after(() => rmSync(parent, { recursive: true, force: true }));
    dataDirectory = join(parent, 'seller');
    await runInit({ dataDirectory, identity: fixtureIdentity, stdout: sink() });
    const fresh = completeConfig(dataDirectory);
    writeConfig(dataDirectory, { ...fresh, ...(deployment && { rpcUrl: deployment.endpoint }), listing: { ...fresh.listing, ...changes } });
  }
  const config = JSON.parse(readFileSync(join(dataDirectory, 'seller.json'), 'utf8'));
  const node = replayNode(chainFile(dataDirectory));
  const { claim } = await nodeIdentity.deriveWalletIdentity(FIXTURE_MNEMONIC);
  const world = { dataDirectory, parent, config, node, claim, address: addressForClaim(claim), scans: [], asked: [], answer: true, onScan: null, onAsk: null,
    onTransactionSigned: null };
  world.signatures = await spyTransactionSignatures(t.mock, () => world.onTransactionSigned?.());
  world.keySignatures = countKeySignatures(t, (kind) => onKeySign?.(kind));
  world.historyScanner = async ({ owner, prefix }) => {
    world.scans.push({ owner, prefix });
    world.onScan?.();
    if (owner !== world.address) throw new Error(`TEST-unexpected-scan-owner:${owner}`);
    return { status: 'ok', anchors: [] };
  };
  world.authorize = (shown) => { world.asked.push(shown); world.onAsk?.(shown); return world.answer; };
  world.evidence = () => ({ railAuthority: STEWARD.railAuthority(), readDeploymentEvidence: deployment?.readDeploymentEvidence ?? shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => Date.now() } }) });
  world.run = async (options = {}) => {
    const stdout = sink();
    await runListingPublish({ dataDirectory, stdout, identity: fixtureIdentity, authorize: world.authorize, ...world.evidence(), fetchImpl: node.fetch,
      historyScanner: world.historyScanner, ...options });
    return stdout.text;
  };
  return world;
}

/** Publishes `w`'s stage 1 for `version` as the command does for a new Listing presented at `presentedAt`; resolves the record. */
export async function storeIntent(w, { version = 1, presentedAt = Date.now() } = {}) {
  const { bundle, bundleHash, message } = buildUnsignedIdentityBundle({ address: w.address, presentedAt, sessionSeed: `dacs-seller-listing:${w.config.listing.listingId}:${version}` });
  const notBefore = presentedAt - NOT_BEFORE_MARGIN_MS;
  return publishListingStage(w.dataDirectory, w.config.listing.listingId, 1, { listingVersion: version, terms: listingTermsFromConfig(w.config, w.claim, version), presentedAt, notBefore,
    notAfter: notBefore + NEW_LISTING_VALIDITY_MS, unsignedIdentityBundle: bundle, bundleHash, message });
}

/** Publishes `w`'s stage 3 from its stored stages 1 and 2 as the command does; resolves the draft. */
export async function storeDraft(w) {
  const [intent, presentation] = await readListingPublication(w.dataDirectory, w.config.listing.listingId);
  const identityBundle = attachIdentityPresentation({ bundle: intent.unsignedIdentityBundle, bundleHash: intent.bundleHash }, presentation.presentationSignature);
  const draft = buildListingDraft({ ...intent.terms, identityBundle, listingVersion: intent.listingVersion, notBefore: intent.notBefore, notAfter: intent.notAfter });
  await publishListingStage(w.dataDirectory, w.config.listing.listingId, 3, { draft });
  return draft;
}

/**
 * Opens `w`'s publication effects for stage 1's version as the command does, under the real state lock, over the world's node
 * connection and passive reader; `seams` passes openListingPublication's own (`isStopped`, `now`, `policyApproval`, `openKey`).
 * Resolves `{ effects, intent, close() }`; `close()` closes the effects, the reader and the lock.
 */
export async function openedPublication(w, seams = {}) {
  const [intent] = await readListingPublication(w.dataDirectory, w.config.listing.listingId);
  const lock = await acquireSellerStateLock(w.dataDirectory);
  const connection = sellerNodeConnection(w.config, { fetchImpl: w.node.fetch });
  const reader = createPassiveListingReader({ endpoint: connection.endpoint, fetchImpl: connection.fetchImpl });
  let effects;
  try {
    effects = await openListingPublication({ dataDirectory: w.dataDirectory, config: w.config, expectedClaim: w.claim, identity: fixtureIdentity, stateLock: lock,
      authorize: w.authorize, version: intent.listingVersion, historyScanner: w.historyScanner, connection, reader, ...w.evidence(), ...seams });
  } catch (error) { await reader.close(); lock.release(); throw error; }
  return { effects, intent, close: async () => { try { await effects.close(); } finally { await reader.close(); lock.release(); } } };
}

/**
 * Where a stop check call comes from, read from its stack: `hold` for an approval hold's synchronous read (which must answer a
 * boolean at once), `client` for the client boundary's and gate's awaited checks, and `kit` for the kit boundary's.
 */
export function stopCallKind(stack) {
  if (stack.includes('approval-hold.mjs')) return 'hold';
  return stack.includes('/dacs-client/') || stack.includes('create-pass.mjs') ? 'client' : 'kit';
}
