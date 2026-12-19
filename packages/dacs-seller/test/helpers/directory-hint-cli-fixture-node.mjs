// Unshipped test helper for the Directory hint's command tests: a Listing signed by the seller, and a TP-1 node that `listing publish`
// reaches over HTTPS with a test certificate authority's certificate, which counts the chain writes it receives. The node holds the
// seller's genuinely signed CREATE (a confirmed earlier publication or an adoption), or keeps a chain in a state file that confirms,
// applies and serves what it is sent (a new or resumed publication) and answers the keyless history scan with an empty history.
import { writeFileSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import { contentHash, listingAddress, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { replayNode } from './seller-node-wallet-world.mjs';
import { LOOPBACK } from './doctor-running-world.mjs';
import { createTestCertificateAuthority } from './public-tls-harness.mjs';
import { NOW } from './protocol-fixture.mjs';
import { shippedEvidenceReader } from './shipped-build-evidence.mjs';

// Loaded after the node world above installs the client's purchase-hold hook, as every module that reaches the client must be.
const { readbackFixture } = await import('./sr2-readback-fixture.mjs');
const { attachIdentityPresentation, attachListingSignature, buildListingDraft, buildUnsignedIdentityBundle, listingSigningMessage } = await import('../../src/dacs/listing.mjs');
const { createPassiveListingReader } = await import('../../src/devnet-demo/passive-listing-reader.mjs');
const { publishListingStage } = await import('../../src/cli/listing-publication-record.mjs');
const { listingTermsFromConfig, listingTermsFromListing } = await import('../../src/cli/config.mjs');
const { railSteward } = await import('./rail-authority-fixture.mjs');

const RECORD = TP1_APPROVED_IDENTITY_RECORD;
const NODE_HOST = 'rpc.example.test';
const SESSION_NONCE = 'ab'.repeat(16);
const PUBLISHED_STAGE = 5;
// The seller's own connection as its CREATE records it; a reader compares only the network, chain identity and pin version.
const SELLER_BINDING = Object.freeze({ network: RECORD.network, chainIdentity: RECORD.chainIdentity, pinVersion: RECORD.pinVersion,
  endpoint: 'https://seller-node.example.invalid/', transportAuthority: 'dacs-seller-tp1-node' });

const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const reply = (response) => json({ result: 200, response, require_reply: false, extra: null });
const callOf = (init) => (init?.body === undefined ? null : JSON.parse(init.body).params?.[0] ?? null);

/** `signed` as the seller's genuinely signed CREATE a TP-1 node holds once confirmed, with the rows and blocks that serve it. */
function publishedCreate(signed, identity) {
  const logicalAddress = listingAddress(signed.seller.identity.presentedBy, signed.listingId, signed.listingVersion);
  const f = readbackFixture({ logicalAddress, artifact: signed, artifactKind: 'Listing' });
  Object.assign(f.signed.content, { network: RECORD.network, chainIdentity: RECORD.chainIdentity });
  f.signed.content.data[1].metadata.networkBinding = { ...SELLER_BINDING };
  f.signed.hash = sha256Hex(JSON.stringify(f.signed.content));
  f.signed.signature.data = `0x${identity.signBytes(Buffer.from(f.signed.hash)).toString('hex')}`;
  const tx = { ...structuredClone(f.signed), status: 'confirmed', blockNumber: 1 };
  const native = { ...f.native, metadata: structuredClone(f.signed.content.data[1].metadata), createdByTx: f.signed.hash, interactionTxs: [f.signed.hash] };
  const block = { number: 1, status: 'confirmed', hash: sha256Hex('TEST directory hint block one'),
    content: { previousHash: RECORD.chainIdentity, timestamp: NOW / 1000, ordered_transactions: [f.signed.hash] }, validation_data: { signers: ['TEST-validator'] } };
  return { logicalAddress, projection: structuredClone(f.signed), tx, native, block, rows: f.rows, networkInfo: f.networkInfo };
}

// The node's answer to one read, holding `held` (a publishedCreate) or nothing.
function answerRead(call, pathname, held) {
  if (call === null) return held && pathname === `/storage-program/${held.native.storageAddress}` ? json(held.native) : json({}, 404);
  if (call.message === 'getBlockByNumber') return reply(call.data.blockNumber === 0 ? { number: 0, status: 'confirmed', hash: RECORD.chainIdentity, content: {} } : held?.block ?? null);
  const answers = { getTxByHash: held?.tx ?? null, searchStoragePrograms: held?.rows ?? [], getNetworkInfo: held?.networkInfo ?? null,
    getChainIdentity: { chainId: null, genesisHash: RECORD.chainIdentity, genesisDataHash: sha256Hex('TEST genesis data') } };
  if (!Object.hasOwn(answers, call.message)) throw new Error(`TEST-unscripted-node-read:${call.message}`);
  return reply(answers[call.message]);
}

// The keyless history scan's reads: the chain identity check and the prefix search (an exact-name search is a readback's).
const isScanRead = (call) => call?.message === 'getChainIdentity' || (call?.message === 'searchStoragePrograms' && call.data?.options?.exactMatch === false);

// A fetch that reaches the HTTPS node at `url`, trusting only the authority `ca`.
const httpsFetch = (ca) => (url, init = {}) => new Promise((resolve, reject) => {
  const request = https.request(url, { method: init.method ?? 'GET', headers: Object.fromEntries(new Headers(init.headers)), ca, agent: false, signal: init.signal }, (response) => {
    const chunks = [];
    response.on('data', (chunk) => chunks.push(chunk));
    response.on('error', reject);
    response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: { 'content-type': response.headers['content-type'] ?? 'application/json' } })));
  });
  request.on('error', reject);
  request.end(init.body);
});

/**
 * A Listing of the seller `identity` (`{ address, claim, signBytes }`), built and signed as the kit builds one from `listing`, the
 * seller.json it describes. Resolves `{ listing, signedCreate, claim, reference }`: the signed Listing, the seller's signed CREATE
 * of it as a node holds it, the seller's claim, and `{ nativeAddress, transactionRef }`, the reference the production passive
 * reader reads back for it.
 */
export async function makeSignedDirectoryHintListing({ identity, listing }) {
  const unsigned = buildUnsignedIdentityBundle({ address: identity.address, presentedAt: NOW - 1000, sessionNonce: SESSION_NONCE });
  const identityBundle = attachIdentityPresentation(unsigned, identity.signBytes(Buffer.from(unsigned.message)).toString('base64url'));
  const draft = buildListingDraft({ ...listingTermsFromConfig(listing, identity.claim), identityBundle, listingVersion: 1, notBefore: NOW - 60_000,
    notAfter: NOW + 7 * 24 * 3600_000 });
  const signed = attachListingSignature(draft, identity.signBytes(Buffer.from(listingSigningMessage(draft))).toString('base64url'));
  const created = publishedCreate(signed, identity);
  const fetchImpl = async (url, init) => answerRead(callOf(init), new URL(url).pathname, created);
  const { receipt } = await readReceipt({ endpoint: 'https://rpc.example.invalid/', fetchImpl }, signed);
  return { listing: signed, signedCreate: created.projection, claim: identity.claim,
    reference: { nativeAddress: receipt.nativeAddress, transactionRef: receipt.transactionRef } };
}

// Stores stages 1 to 4 of `listing` (as `identity` made it) in `directory`: the steps a new publication stores before stage 5.
async function publishLocalStages(directory, listing, identity) {
  const { listingId } = listing, { presentedAt, sessionNonce, presentation } = listing.seller.identity;
  const unsigned = buildUnsignedIdentityBundle({ address: identity.address, presentedAt, sessionNonce });
  const { signature, ...draft } = listing;
  await publishListingStage(directory, listingId, 1, { listingVersion: listing.listingVersion, terms: listingTermsFromListing(listing), presentedAt,
    notBefore: listing.validity.notBefore, notAfter: listing.validity.notAfter, unsignedIdentityBundle: unsigned.bundle, bundleHash: unsigned.bundleHash,
    message: unsigned.message });
  await publishListingStage(directory, listingId, 2, { presentationSignature: presentation.signatures[0].signature });
  await publishListingStage(directory, listingId, 3, { draft });
  await publishListingStage(directory, listingId, 4, { signature });
}

// The passive reader's receipt for `signed`, read once through `fetchImpl` at `endpoint` and closed.
async function readReceipt({ endpoint, fetchImpl }, signed) {
  const reader = createPassiveListingReader({ endpoint, fetchImpl });
  try {
    return await reader.readPublishedListing({ logicalAddress: listingAddress(signed.seller.identity.presentedBy, signed.listingId, signed.listingVersion),
      writer: signed.seller.identity.presentedBy });
  } finally { await reader.close(); }
}

/**
 * Starts the node for the seller data directory `directory`, whose seller.json is `listing` (it is rewritten with the node's `rpcUrl`),
 * keeping its chain in `stateFile` when armed, with `identity` the seller that signs the Listing the node holds. Resolves:
 * - `rpcUrl`, `caFile`: the node's https root, and the certificate authority file whose certificate it serves;
 * - `holdListing()`: the node holds the signed CREATE of `listing` for `identity` from now on (a confirmed earlier publication or an
 *   adoption), and a broadcast is refused; resolves the makeSignedDirectoryHintListing result;
 * - `seedStage5({ origin, listing })`: stores the stage 5 of `listing` (the held Listing by default; after holdListing) in `directory`,
 *   through a readback of the node: with `origin` `adopted` (the default) alone, and with `local-stages` after stages 1 to 4 that
 *   produced it, as a publication this seller made itself;
 * - `armPublication({ stopAfter })`: the node keeps a chain in `stateFile` (nonce, applied transactions and broadcasts, so a
 *   later process sees what an earlier one sent) that confirms, applies and serves what it is sent; with `stopAfter: 'create'` this
 *   process is killed (SIGKILL) the moment the CREATE has been applied, as a first run that stops after the CREATE reached the node;
 * - `publicationInputs({ stdout, identity })`: the seven inputs `runListingPublish` is called with: the data directory, `stdout`, the
 *   identity seams `identity`, an approval callback that answers only the exact hash of the request it is shown, the rail authority,
 *   the deployment evidence reader and the fetch that reaches this node;
 * - `chainWrites()`: the broadcasts received since the start, however they were answered; `reads()`: the messages the node was asked;
 * - `close()`: stops the node.
 */
export async function startDirectoryHintCliFixtureNode({ directory, stateFile, identity, listing }) {
  const authority = createTestCertificateAuthority();
  const { certPem: cert, keyPem: key } = authority.issue(NODE_HOST);
  let held = null, chain = null, signed = null, writes = 0;
  const messages = [];
  const handle = async (url, init) => {
    const call = callOf(init);
    messages.push(call?.message ?? call?.extra ?? `GET ${new URL(url).pathname}`);
    if (call?.extra === 'broadcastTx') writes += 1;
    if (held !== null) return answerRead(call, new URL(url).pathname, held);
    if (chain === null) throw new Error('TEST the Directory hint fixture node holds nothing and is not armed');
    return isScanRead(call) ? answerRead(call, new URL(url).pathname, null) : chain.fetch(url, init);
  };
  const sockets = new Set();
  const server = https.createServer({ cert, key }, (request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const answer = await handle(`https://${LOOPBACK}${request.url}`, { method: request.method, body: body === '' ? undefined : body })
        .catch((error) => json({ error: String(error.message) }, 500));
      response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json' });
      response.end(Buffer.from(await answer.arrayBuffer()));
    });
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.on('tlsClientError', () => {});
  await new Promise((resolve) => server.listen(0, LOOPBACK, resolve));
  const rpcUrl = `https://${LOOPBACK}:${server.address().port}/`;
  const config = { ...listing, rpcUrl };
  writeFileSync(join(directory, 'seller.json'), `${JSON.stringify(config, null, 2)}\n`);
  const nodeFetch = httpsFetch(authority.caPem);
  const exactApproval = (shown) => shown.approvalHash === sha256Hex(JSON.stringify(shown.request));

  return {
    rpcUrl,
    caFile: authority.caFile,
    async holdListing() {
      signed = await makeSignedDirectoryHintListing({ identity, listing: config });
      held = publishedCreate(signed.listing, identity);
      return signed;
    },
    async seedStage5({ origin = 'adopted', listing: held = signed } = {}) {
      if (held === null) throw new Error('TEST holdListing comes before seedStage5');
      const { listing: stored, signedCreate } = held;
      const { receipt } = await readReceipt({ endpoint: rpcUrl, fetchImpl: nodeFetch }, stored);
      if (origin === 'local-stages') await publishLocalStages(directory, stored, identity);
      await publishListingStage(directory, config.listing.listingId, PUBLISHED_STAGE, { origin, listing: stored,
        logicalAddress: listingAddress(stored.seller.identity.presentedBy, stored.listingId, stored.listingVersion),
        listingVersion: stored.listingVersion, reference: { nativeAddress: receipt.nativeAddress, transactionRef: receipt.transactionRef },
        signedProjection: origin === 'adopted' ? null : signedCreate, contentHash: contentHash(stored), observedAt: receipt.observedAt });
    },
    armPublication({ stopAfter = null } = {}) {
      chain = replayNode(stateFile);
      if (stopAfter === null) return;
      if (stopAfter !== 'create') throw new Error(`TEST armPublication stops only after the CREATE, not after ${stopAfter}`);
      chain.reply = (row) => {
        const call = row.body?.params[0];
        if (call?.extra !== 'broadcastTx') return undefined;
        const tx = call.data.response.data.transaction;
        chain.applied.set(tx.hash, structuredClone(tx));
        chain.nonce = tx.content.nonce;
        chain.save();
        process.kill(process.pid, 'SIGKILL');
        return undefined;
      };
    },
    publicationInputs: ({ stdout, identity: seams }) => ({ dataDirectory: directory, stdout, identity: seams, authorize: exactApproval,
      railAuthority: railSteward('TEST directory hint').railAuthority(), readDeploymentEvidence: shippedEvidenceReader({ endpoint: rpcUrl, clock: { now: () => Date.now() } }),
      fetchImpl: nodeFetch }),
    chainWrites: () => writes,
    reads: () => [...messages],
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      authority.close();
    },
  };
}
