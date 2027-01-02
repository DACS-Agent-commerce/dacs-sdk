import { onWindowDeployment } from './order-deployment.mjs';
// Unshipped fixture: the kit's commitment fixture started through `startSellerHost`, for the early commitment route
// (`commitments/signature`). It counts what the host does that matters to that route: the seller's commitment signatures, the
// commitment writes handed to the artifact anchor, its readbacks, the buyer Agreement reads, the factory runs and the closes of what
// the factory opened. Every host it starts is closed, and every directory removed, when the test ends.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import * as core from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { contributionVerifier } from '../../src/dacs/purchase-protocol.mjs';
import { startSellerHost } from '../../src/host.mjs';
import { KIT_TP1_VET_MODE } from './seller-vet-mode.mjs';
import { agreementCreateProjection } from './agreement-create-projection.mjs';
import { selectShopNetwork } from './signature-commitment-options.mjs';
import { commitmentFixture, paymentEvidenceFor } from './commitment-fixture.mjs';
import { provingNoIntent } from './host-context-client.mjs';
import { hostAuthority } from './kit-wallet-session.mjs';
import { fetchAsHost, proxyListener } from './listener-host.mjs';
import { JOB, buyer, seller } from './protocol-fixture.mjs';
import { signedBuyerClient } from './signed-buyer-driver.mjs';
import { FIXTURE_ENDPOINT, wireAuthentication, wireBuyer } from './wire-buyer.mjs';

const BUYER = Object.freeze({ claim: buyer.claim, sign: buyer.signBytes });
const SELLER = Object.freeze({ claim: seller.claim, sign: seller.signBytes });
const CLIENT_TIMEOUT_MS = 60_000;

/** A promise with its resolver, for a gate the test opens. */
const gate = () => {
  let open;
  const opened = new Promise((resolve) => { open = resolve; });
  return { opened, open };
};

/**
 * One seller over one private data directory. `start(changes)` starts a host in the factory form: a `dataDirectory` in `changes`
 * replaces the top-level one, every other member replaces a member of the factory's result, so `start({ commitOnSignature: true })`
 * gives the host the setting where it reads it. `buildCapabilities` is that factory with no changes. `counts` runs on across
 * restarts; `anchor` holds the switches of the counted artifact anchor; `events` is the order of the commitment and buyer
 * Agreement writes. `agree(host, jobId)` proposes through the host and returns the job with its finalized Agreement and the
 * buyer's signed Agreement CREATE, with the buyer's signed client of that host; `clientFor(host, job)` is such a client of another
 * host, a restarted one. `post(host, job, path, body)` sends any body to `path` with the buyer's own signature and
 * answers `{ status, body, signed }`, a signed answer verified first; `rawEarly(host, job, body)` posts to the early route.
 */
export async function earlyHostWorld(t, { ownNetwork = true } = {}) {
  if (ownNetwork) selectShopNetwork(t);
  const f = await commitmentFixture(t, { vetMode: KIT_TP1_VET_MODE, publicEndpoint: FIXTURE_ENDPOINT, deferPaymentEvidence: true });
  const dataDirectory = await mkdtemp(join(tmpdir(), 'TEST-early-commitment-host-'));
  // The agent options the host does not take: it owns its directory, Vet mode and challenge ledger, and reads the setting itself.
  const { nativeArtifactAnchor, ...config } = f.config;
  for (const key of ['durableDirectory', 'commitOnSignature', 'vetMode', 'challengeLedger']) delete config[key];
  const counts = { factoryRuns: 0, registeredCloses: 0, portCloses: 0, publishes: 0, readbacks: 0, agreementReads: 0 };
  const events = [];
  const { readAgreement } = config.agreementAnchor;
  config.agreementAnchor = { ...config.agreementAnchor, readAgreement: async (query) => { counts.agreementReads++; return readAgreement(query); } };
  // The fixture anchor carries the devnet anchor's no-intent proof, so a refused early attempt that signed nothing can be retried.
  const anchor = countedAnchor(provingNoIntent(nativeArtifactAnchor), { counts, events });
  t.after(() => anchor.releasePublish());
  const buildWith = (members) => async (lease) => {
    counts.factoryRuns++;
    // The payment-evidence journal registers its close through this lease, so each close of it is counted.
    const counted = { dataDirectory: lease.dataDirectory, register: (close, ...rest) => lease.register(() => { counts.registeredCloses++; return close(); }, ...rest) };
    const port = hostAuthority(), close = port.walletSession.close;
    port.walletSession.close = () => { counts.portCloses++; return close(); };
    return { ...config, ...paymentEvidenceFor(counted), artifactAnchor: anchor.capability, ...port, listener: proxyListener(), ...members };
  };
  const hosts = [], directories = [dataDirectory];
  t.after(async () => {
    for (const host of hosts) await host.close().catch(() => {});
    for (const directory of directories) await rm(directory, { recursive: true, force: true });
  });
  const start = async ({ dataDirectory: directory = dataDirectory, ...members } = {}) => {
    const host = await onWindowDeployment(startSellerHost, { dataDirectory: directory, buildCapabilities: buildWith(members) });
    hosts.push(host);
    return host;
  };
  const emptyDirectory = async () => {
    const directory = await mkdtemp(join(tmpdir(), 'TEST-early-commitment-host-'));
    directories.push(directory);
    return directory;
  };
  const clock = f.config.now;
  const clientFor = (host, job) => signedBuyerClient({ url: host.url, authentication: wireAuthentication({ buyer: BUYER, seller: SELLER, listingPin: host.listingPin, clock },
    () => job.agreementHash), fetchImpl: fetchAsHost(), commitOnSignature: true, timeoutMs: CLIENT_TIMEOUT_MS });
  const agree = async (host, jobId = JOB) => {
    const request = await f.proposal(host, jobId), agreementHash = request.proposal.plan.agreementHash;
    const client = clientFor(host, { agreementHash });
    const answer = await client.propose(request);
    if (answer.disposition !== 'complete') throw new Error(`TEST the proposal was not complete: ${JSON.stringify(answer)}`);
    const agreement = await core.finalizeFixedPriceAgreementContributions(request.proposal.plan, [request.proposal.buyerContribution, answer.contribution], contributionVerifier);
    return { jobId, agreementHash, request, client, agreement, signedCreate: agreementCreateProjection(agreement) };
  };
  const post = async (host, job, path, body) => {
    const buyerWire = await wireBuyer({ buyer: BUYER, seller: SELLER, listingPin: host.listingPin, clock });
    const signed = await buyerWire.signRequest(path, body, { jobId: job.jobId, agreementHash: job.agreementHash });
    const response = await fetchAsHost()(`${host.url}${path}`, { method: 'POST',
      headers: { 'content-type': 'application/json', [DACS_SELLER_HTTP_HEADER]: signed.header }, body: signed.text });
    const bytes = Buffer.from(await response.arrayBuffer()), header = response.headers.get(DACS_SELLER_HTTP_HEADER);
    if (header !== null) await buyerWire.authentication(() => null).verifyResponse(signed.payload, { header, status: response.status, responseBytes: bytes });
    return { status: response.status, body: JSON.parse(bytes.toString('utf8')), signed: header !== null };
  };
  /** The seller's commitment signatures so far: every signed text under the finality commitment separator. */
  const commitmentSignatures = () => f.signed.filter((text) => text.startsWith(core.FINALITY_COMMITMENT_SEPARATOR)).length;
  const rawEarly = (host, job, body) => post(host, job, PATHS.commitmentSignature, body);
  return { f, dataDirectory, counts, events, anchor, start, buildCapabilities: buildWith({}), emptyDirectory, clock, agree, clientFor, post, rawEarly, commitmentSignatures,
    heldAgreementAnchor: (signedCreate) => heldAgreementAnchor(t, events, signedCreate) };
}

/**
 * The fixture's artifact anchor, counted: `publish` and `readRetained` calls, and a `commitment-write-started` and
 * `commitment-write-completed` event around each publish. Switches: `loseAcknowledgement` (the next publish stores its CREATE and
 * then throws), `readbackIndeterminate` (every readback answers indeterminate) and `holdPublish()` (the next publish waits until
 * `releasePublish()`; the returned promise resolves once it has started).
 */
function countedAnchor(inner, { counts, events }) {
  let held = null;
  const switches = { loseAcknowledgement: false, readbackIndeterminate: false };
  const capability = { ...inner,
    publish: async (input) => {
      counts.publishes++;
      events.push('commitment-write-started');
      if (held !== null) { held.started.open(); await held.release.opened; }
      const written = await inner.publish(input);
      if (switches.loseAcknowledgement) {
        switches.loseAcknowledgement = false;
        throw new Error('TEST lost commitment acknowledgement');
      }
      events.push('commitment-write-completed');
      return written;
    },
    readRetained: async (query, options) => {
      counts.readbacks++;
      if (switches.readbackIndeterminate) return { status: 'indeterminate', reason: 'TEST readback indeterminate' };
      return inner.readRetained(query, options);
    },
  };
  return Object.assign(switches, {
    capability,
    holdPublish: () => { held = { started: gate(), release: gate() }; return held.started.opened; },
    releasePublish: () => { held?.release.open(); },
  });
}

/**
 * The buyer's own Agreement anchor for `signedCreate`, whose write stays pending until `release()`. Its `onCreateAuthorized` keeps
 * the callback the early commitment wrapper hands it, and its write calls that callback with the signed CREATE only when one was kept.
 */
function heldAgreementAnchor(t, events, signedCreate) {
  const written = gate();
  t.after(() => written.open());
  let notify = null;
  const anchor = {
    onCreateAuthorized: (_input, callback) => { notify = callback; },
    anchorAgreement: async () => {
      events.push('agreement-write-started');
      notify?.(signedCreate);
      await written.opened;
      events.push('agreement-write-completed');
      return { disposition: 'submitted' };
    },
  };
  return { anchor, release: written.open };
}

/** The route keys of the job's purchase allocation, read from the host's transport store with a read-only connection. */
export function allocationSlots(dataDirectory, jobId) {
  const db = new Database(join(dataDirectory, 'transport', 'transport.sqlite'), { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare('SELECT record FROM kit_allocations WHERE jobId = ?').get(jobId);
    return row === undefined ? null : Object.keys(JSON.parse(row.record).slots).sort();
  } finally { db.close(); }
}

/** The seller agent's saved session of the job, read from its durable state with a read-only connection; null when there is none. */
export function durableSession(dataDirectory, jobId) {
  const db = new Database(join(dataDirectory, 'seller', 'seller-state.sqlite'), { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare('SELECT value FROM seller_jobs WHERE job = ?').get(jobId);
    return row === undefined ? null : JSON.parse(row.value).payload.body.session;
  } finally { db.close(); }
}
