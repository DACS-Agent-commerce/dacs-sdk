// Unshipped test world for doctor's Listing check and `doctor --running` through the real runDoctor: a data directory whose
// stage 5 holds the seller's signed Listing, a scripted TP-1 node answering the doctor's own reads as the process fetch, a second
// scripted node holding the Listing's genuinely signed CREATE for the passive reader, and a loopback HTTPS seller whose
// certificate is made at test time. The two running checks reach it only through dependency pairs that map one public test
// address to it and trust its certificate; the connection guard refuses every other connection.
import https from 'node:https';
import { Readable } from 'node:stream';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_FORMAT, DACS_SELLER_HTTP_V1, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_CAPABILITIES, TP1_PROFILE_ID,
  TP1_PROFILE_REVISION, discoverySigningBytes } from '@kynesyslabs/dacs/wire';
import { DacsPublicHttpsFetchError } from '@kynesyslabs/dacs-node/public-fetch';
import { identityDouble } from './init-identity-fixture.mjs';
import { ADMITTED_ADDRESS, LOOPBACK, SELLER_HOST, harnessTlsPair, servedCertificate } from './doctor-running-world.mjs';
import { doctorNode, doctorWorld } from './doctor-world.mjs';
import { LISTING_ID, NOW, SELLER_SEED, adoptedStageFields, publishedCreate, scriptedNode, signedListing, sink } from './listing-publish-world.mjs';
import { seller } from './protocol-fixture.mjs';

const { publishListingStage } = await import('../../src/cli/listing-publication-record.mjs');
const { listingPin } = await import('../../src/dacs/purchase-protocol.mjs');
const { runDoctor } = await import('../../src/cli/doctor.mjs');

/** The public origin of the world's seller, whose certificate the HTTPS seller serves. */
export const PUBLIC_ORIGIN = `https://${SELLER_HOST}`;
/** The instant the runner's clock reads: inside the fixture Listing's window. */
export const RUNNER_NOW_MS = NOW;
const DISCOVERY_LIFETIME_MS = 600_000;
const IDENTITY = identityDouble(SELLER_SEED);
const RECORD = TP1_APPROVED_IDENTITY_RECORD;
const PROFILE = Object.freeze({ modules: TESTNET_PROFILE_TP1.tuple, recordWrites: 'before-agreement/v1', id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity: RECORD.chainIdentity,
  pinVersion: RECORD.pinVersion });

/**
 * A data directory with a complete seller.json for PUBLIC_ORIGIN (`config` merged into it) and the seller's Listing built from
 * it (`listing` passes signedListing's options), held in its CREATE by `listingNode`, a scripted node, and stored as stage 5 read
 * once from it. With `origin: 'local-stages'` stages 1 to 4 are stored too and stage 5 keeps the CREATE's signed projection;
 * otherwise stage 5 alone is adopted. `change(listing)`, for an adopted one, changes a copy of the signed Listing that both the
 * CREATE and stage 5 then hold, and `stage5(fields, world)` changes stage 5's fields before they are stored. Returns doctorWorld's world
 * with `built`, `stored` (the Listing stage 5 holds), `published` and `listingNode`.
 */
export async function runnerWorld(t, { config = {}, listing = {}, origin = 'adopted', change = () => {}, stage5 = () => {} } = {}) {
  const world = await doctorWorld(t, { publicOrigin: PUBLIC_ORIGIN, ...config });
  const built = signedListing(world.config, listing);
  const stored = structuredClone(built.listing);
  change(stored);
  const published = publishedCreate(stored);
  const listingNode = scriptedNode(published);
  const fields = await adoptedStageFields(listingNode, stored);
  if (origin === 'local-stages') {
    const inputs = [built.intent, { presentationSignature: built.presentationSignature }, { draft: built.draft }, { signature: built.signature }];
    for (const [index, input] of inputs.entries()) await publishListingStage(world.dataDirectory, LISTING_ID, index + 1, input);
    Object.assign(fields, { origin, signedProjection: published.projection });
  }
  stage5(fields, world);
  await publishListingStage(world.dataDirectory, LISTING_ID, 5, fields);
  listingNode.calls.length = 0;
  return { ...world, built, stored, published, listingNode };
}

/**
 * The exact bytes of a discovery document for `listing`, issued at `now` and signed by `signer` (the seller by default) over the
 * wire's signing bytes; `payload` replaces payload members. Returns `{ bytes, payload }`.
 */
export function discoveryDocument(listing, { now = RUNNER_NOW_MS, ready = true, signer = seller, payload: changes = {} } = {}) {
  const payload = { format: DACS_SELLER_DISCOVERY_FORMAT, profile: PROFILE, seller: signer.claim, publicEndpoint: listing.seller.publicEndpoint,
    transport: [DACS_SELLER_HTTP_V1], listings: [listingPin(listing)], capabilities: TP1_CAPABILITIES, ready, issuedAt: now, expiresAt: now + DISCOVERY_LIFETIME_MS, ...changes };
  const signature = signer.signBytes(discoverySigningBytes(payload)).toString('base64url');
  return { bytes: Buffer.from(canonicalize({ payload, signature })), payload };
}

/**
 * Starts a loopback HTTPS seller with a fresh certificate for SELLER_HOST valid `days` days on `port` (one the system chooses when
 * omitted), closed after the test. `respond(request, response)` answers each request. Returns `{ port, ca, paths, close() }`:
 * `paths` lists each request's path; `close()` stops it and ends its open connections, as a stopped seller.
 */
export async function startHttpsSeller(t, { days = 400, port = 0, respond }) {
  const { cert, key } = servedCertificate(t, { days });
  const open = new Set(), paths = [];
  const server = https.createServer({ cert, key }, (request, response) => { paths.push(request.url); respond(request, response); });
  server.on('connection', (socket) => { open.add(socket); socket.on('error', () => {}); socket.once('close', () => open.delete(socket)); });
  server.on('tlsClientError', () => {});
  await new Promise((resolve) => server.listen(port, LOOPBACK, resolve));
  const close = () => new Promise((resolve) => { for (const socket of open) socket.destroy(); server.close(() => resolve()); });
  t.after(() => (server.listening ? close() : undefined));
  return { port: server.address().port, ca: cert, paths, close };
}

/** A respond function that serves `bytes` as the discovery JSON with `status`, and `headers` added. */
export const serveBytes = (bytes, { status = 200, headers = {} } = {}) => (request, response) => {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(bytes);
};

/**
 * A public fetch dependency pair `{ resolveHost, request }` for `server`: `resolveHost` answers `answers`; `request` maps
 * ADMITTED_ADDRESS to the server and makes one real HTTPS exchange that sends the given headers, trusts the server's certificate
 * for the URL's host and honours the signal. By default it reads at most `maxBytes` and resolves a Response over the bytes read,
 * failing public-fetch-response-too-large past it; with `stream: true` it resolves once the headers arrive, the body still
 * streaming from the socket and `maxBytes` not applied. Returns `{ dependencies, lookups, requests }`.
 */
export function harnessDiscoveryPair(server, { answers = [ADMITTED_ADDRESS], stream = false } = {}) {
  const lookups = [], requests = [];
  const resolveHost = async (hostname) => { lookups.push(hostname); return answers; };
  const request = (input) => new Promise((resolve, reject) => {
    requests.push(input);
    if (input.approvedAddresses[0] !== ADMITTED_ADDRESS) { reject(new Error('TEST pair connects only the admitted test address')); return; }
    const url = new URL(input.url);
    const outgoing = https.request({ host: LOOPBACK, port: server.port, servername: url.hostname, ca: server.ca, path: `${url.pathname}${url.search}`, method: 'GET',
      agent: false, headers: Object.fromEntries(input.headers), signal: input.signal }, (incoming) => {
      const headers = new Headers(Object.entries(incoming.headers).filter(([, value]) => typeof value === 'string'));
      if (stream) { resolve(new Response(Readable.toWeb(incoming), { status: incoming.statusCode, headers })); return; }
      const chunks = [];
      let total = 0;
      incoming.on('data', (chunk) => {
        total += chunk.length;
        if (total > input.maxBytes) outgoing.destroy(new DacsPublicHttpsFetchError('public-fetch-response-too-large'));
        else chunks.push(chunk);
      });
      incoming.once('end', () => resolve(new Response(Buffer.concat(chunks), { status: incoming.statusCode, headers })));
      incoming.once('error', reject);
    });
    outgoing.once('error', reject);
    outgoing.end();
  });
  return { dependencies: { resolveHost, request }, lookups, requests };
}

/**
 * Runs the real runDoctor for `world` with `running` (true by default) and `dependencies` as its test dependencies, the doctor's
 * own node (`node`, doctorNode() by default) as the process fetch and Date.now pinned to `nowMs`. With `server` and no
 * `dependencies`, both running pairs reach `server` and check 11 reads `world.listingNode`. Returns `{ passed, context, output,
 * check(name) }`.
 */
export async function runRunner(world, { server, dependencies, running = true, node = doctorNode(), nowMs = RUNNER_NOW_MS } = {}) {
  const realFetch = globalThis.fetch, realNow = Date.now;
  const given = dependencies ?? { listingFetchImpl: world.listingNode.fetch, discoveryDependencies: harnessDiscoveryPair(server).dependencies,
    tlsDependencies: harnessTlsPair(server).dependencies };
  globalThis.fetch = node.fetch;
  Date.now = () => nowMs;
  const stdout = sink();
  try {
    const { passed, context } = await runDoctor({ dataDirectory: world.dataDirectory, identity: IDENTITY, stdout, running }, given);
    return { passed, context, output: stdout.text, check: (name) => context.checks.find((entry) => entry.name === name) };
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
  }
}
