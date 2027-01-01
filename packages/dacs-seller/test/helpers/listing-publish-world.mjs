// Unshipped test world for `dacs-seller listing publish`: a data directory made by `runInit` with the test identity double,
// a complete seller.json, Listings built and signed the way the kit builds them, and a scripted TP-1 node that holds the
// seller's genuinely signed Listing CREATE and answers the production passive Listing reader's reads in the recorded node's form.
import { chmodSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentHash, listingAddress, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { nodeHistoryPage, nodeInclusionAnswer, nodeSearchRow, nodeStorageAnswer, nodeTransactionAnswer, signedCreateContent } from '../../../../test/helpers/node-transaction-answer.mjs';
import { identityDouble } from './init-identity-fixture.mjs';
import { NOW, seller } from './protocol-fixture.mjs';
import { readbackFixture } from './sr2-readback-fixture.mjs';

const { runInit } = await import('../../src/cli/init.mjs');
const { listingTermsFromConfig } = await import('../../src/cli/config.mjs');
const { attachIdentityPresentation, buildUnsignedIdentityBundle, rebuildListingDraft } = await import('../../src/dacs/listing.mjs');
const { createPassiveListingReader } = await import('../../src/devnet-demo/passive-listing-reader.mjs');

const RECORD = TP1_APPROVED_IDENTITY_RECORD;
/** The seed of the identity double: it derives the same key as the protocol fixture's `seller`, which signs every CREATE. */
export const SELLER_SEED = 17;
export const RPC_URL = 'https://rpc.example.invalid/';
export const LISTING_ID = 'TEST-listing';
// The seller's own connection as its CREATE records it; a reader compares only the network, chain identity and pin version.
const SELLER_BINDING = Object.freeze({ network: RECORD.network, chainIdentity: RECORD.chainIdentity, pinVersion: RECORD.pinVersion,
  endpoint: 'https://seller-node.example.invalid/', transportAuthority: 'dacs-seller-tp1-node' });
// Files acquireSellerStateLock writes; every other entry of the data directory is compared.
const LOCK_ENTRIES = /^(?:seller-state\.lock|holders)(?:\/|$)/;

const json = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const reply = (response) => json({ result: 200, response, require_reply: false, extra: null });

/** The complete seller.json for `dataDirectory`. */
export const completeConfig = (dataDirectory) => ({
  format: 'dacs-seller-config/v1', dataDirectory, keyPath: join(dataDirectory, 'seller-key.json'),
  rpcUrl: RPC_URL, publicOrigin: 'https://seller.example.invalid',
  listener: { mode: 'proxy', host: '127.0.0.1', port: 8080 }, directoryOrigin: null,
  listing: { listingId: LISTING_ID, displayName: 'TEST seller', title: 'TEST text', description: 'TEST description',
    category: 'test.text', tags: ['test'], priceDem: '1.00', deadlineSecAfterCommit: 3600 },
  service: { kind: 'fixed-text', text: 'TEST response' }, sellerApproval: { mode: 'policy' },
});

/** Writes `config` over the data directory's seller.json, keeping its mode. */
export const writeConfig = (dataDirectory, config) => writeFileSync(join(dataDirectory, 'seller.json'), `${JSON.stringify(config, null, 2)}\n`);

/**
 * A private parent directory and a data directory under it made by `runInit` with the identity double, its seller.json then
 * completed. Returns `{ parent, dataDirectory, identity, config }`; the directories are removed after the test.
 */
export async function sellerDataDirectory(t) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-listing-publish-')));
  chmodSync(parent, 0o700);
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dataDirectory = join(parent, 'seller'), identity = identityDouble(SELLER_SEED);
  await runInit({ dataDirectory, identity, stdout: { write() {} } });
  const config = completeConfig(dataDirectory);
  writeConfig(dataDirectory, config);
  return { parent, dataDirectory, identity, config };
}

/**
 * The four signed stage inputs and the signed Listing of `version`, built with the kit's own Listing builders from `config`'s
 * terms (with `listing`'s changes) and signed by `signer` (the seller by default), its identity presented at `presentedAt` and
 * valid from `notBefore` to `notAfter`: `{ intent, presentationSignature, draft, signature, listing }`, where `intent` holds stage
 * 1's fields. `claims` are the credentials it shows beside the seller's own claim. `alter(draft)`, when given, changes the built draft
 * before it is signed; with `sessionNonce` the identity carries it, which every reader accepts.
 */
export function signedListing(config, { version = 1, signer = seller, presentedAt = NOW - 1000, listing: changes = {}, notBefore = NOW - 60_000,
  notAfter = NOW + 7 * 24 * 3600_000, alter = () => {}, sessionNonce, claims = [] } = {}) {
  const unsigned = buildUnsignedIdentityBundle({ address: signer.address, presentedAt, sessionNonce, claims });
  const presentationSignature = signer.signBytes(Buffer.from(unsigned.message)).toString('base64url');
  const identityBundle = attachIdentityPresentation(unsigned, presentationSignature);
  const terms = { ...config.listing, ...changes };
  const publishedTerms = listingTermsFromConfig({ ...config, listing: terms }, signer.claim, version);
  const draft = rebuildListingDraft({ ...publishedTerms, identityBundle, publicEndpoint: config.publicOrigin, listingVersion: version, notBefore, notAfter });
  alter(draft);
  const listing = { ...structuredClone(draft), signature: { algorithm: 'ed25519', signer: signer.claim, value: signer.signBytes(signedBytes('dacs-listing:v1:', contentHash(draft))).toString('base64url') } };
  const intent = { listingVersion: version, terms: publishedTerms,
    presentedAt, notBefore, notAfter, unsignedIdentityBundle: unsigned.bundle, bundleHash: unsigned.bundleHash, message: unsigned.message };
  return { intent, presentationSignature, draft, signature: listing.signature, listing };
}

// Signs `signed` again over its current content with the seller's key.
function signAgain(signed) {
  signed.hash = sha256Hex(JSON.stringify(signed.content));
  signed.signature.data = `0x${seller.signBytes(Buffer.from(signed.hash)).toString('hex')}`;
}

/**
 * `artifact` (a Listing) inside the seller's genuinely signed CREATE as a TP-1 node holds it once confirmed, at the address of
 * the Listing's own seller, id and version unless `logicalAddress` is given. `alter(content)`, when given, changes the content
 * before it is signed. Returns `{ logicalAddress, projection, tx, native, block, rows, history, networkInfo }`: `projection` is
 * the signed CREATE, `history` the writer's storage transactions, newest first, and the others are the node's answers.
 */
export function publishedCreate(artifact, { logicalAddress, alter = () => {} } = {}) {
  logicalAddress ??= listingAddress(artifact.seller.identity.presentedBy, artifact.listingId, artifact.listingVersion);
  const f = readbackFixture({ logicalAddress, artifact, artifactKind: 'Listing' });
  Object.assign(f.signed.content, { network: RECORD.network, chainIdentity: RECORD.chainIdentity });
  f.signed.content.data[1].metadata.networkBinding = { ...SELLER_BINDING };
  f.signed.content = signedCreateContent(f.signed.content, { referenceBlock: 0 });
  alter(f.signed.content);
  signAgain(f.signed);
  const { hash, content, signature } = f.signed, tx = nodeTransactionAnswer(f.signed), native = nodeStorageAnswer(f.signed);
  const block = { number: 1, status: 'confirmed', hash: sha256Hex('TEST listing publish block one'),
    content: { previousHash: RECORD.chainIdentity, timestamp: NOW / 1000, ordered_transactions: [f.signed.hash] }, validation_data: { signers: ['TEST-validator'] } };
  return { logicalAddress, projection: structuredClone({ hash, content, signature }), tx, native, block, rows: [nodeSearchRow(native)], history: [structuredClone(tx)], networkInfo: f.networkInfo };
}

/** The search page size of the history scan: its bound of 50 programs and one more to see a longer history. */
export const SCAN_PAGE_LIMIT = 51;

/**
 * A scripted TP-1 node holding `published` (or nothing when it is null). `calls` lists each read (`GET <path>` or the nodeCall
 * message); `gate`, when set, is awaited before each answer. The history scan's prefix search (exactMatch false, limit 51)
 * answers `scanRows` when set, else the held CREATE's rows; an exact search answers only the rows of that name, as the node does. `answer(message, { url, init, call })`, when set, may return a
 * Response that replaces the scripted one. A message neither reader sends fails the read.
 */
export function scriptedNode(published) {
  const node = { calls: [], gate: null, published, scanRows: null, answer: null };
  node.fetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    const call = init.body === undefined ? null : JSON.parse(init.body).params[0];
    const message = call?.message ?? `GET ${pathname}`;
    node.calls.push(message);
    await node.gate;
    const replaced = await node.answer?.(message, { url, init, call });
    if (replaced !== undefined) return replaced;
    const held = node.published;
    if (call === null) {
      return held && pathname === `/storage-program/${held.native.storageAddress}` ? json(held.native)
        : new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    }
    if (message === 'getBlockByNumber') return reply(call.data.blockNumber === 0 ? { number: 0, status: 'confirmed', hash: RECORD.chainIdentity, content: {} } : held?.block ?? null);
    const prefixSearch = message === 'searchStoragePrograms' && call.data.options.exactMatch === false;
    if (prefixSearch && call.data.options.limit !== SCAN_PAGE_LIMIT) throw new Error(`TEST-unscripted-scan-limit:${call.data.options.limit}`);
    if (message === 'getTransactionHistory') return reply(nodeHistoryPage(call.data.address === held?.native.owner ? held.history : [], call.data));
    const answers = { getTxByHash: held?.tx ?? null, getTransactionStatus: nodeInclusionAnswer(held?.tx),
      searchStoragePrograms: prefixSearch ? node.scanRows ?? held?.rows ?? [] : (held?.rows ?? []).filter((row) => row.programName === call.data?.query),
      getNetworkInfo: held?.networkInfo ?? null, getChainIdentity: { chainId: null, genesisHash: RECORD.chainIdentity, genesisDataHash: sha256Hex('TEST genesis data') } };
    if (!Object.hasOwn(answers, message)) throw new Error(`TEST-unscripted-node-read:${message}`);
    return reply(answers[message]);
  };
  return node;
}

/** Stage 5's fields for `listing` adopted from `node`, read once through the production passive reader the way an adoption does. */
export async function adoptedStageFields(node, listing) {
  const reader = createPassiveListingReader({ endpoint: RPC_URL, fetchImpl: node.fetch });
  try {
    const logicalAddress = listingAddress(listing.seller.identity.presentedBy, listing.listingId, listing.listingVersion);
    const { receipt, signedProjection } = await reader.readPublishedListing({ logicalAddress, writer: listing.seller.identity.presentedBy });
    return { origin: 'adopted', listing, logicalAddress, listingVersion: listing.listingVersion,
      reference: { nativeAddress: receipt.nativeAddress, transactionRef: receipt.transactionRef }, signedProjection,
      contentHash: contentHash(listing), observedAt: receipt.observedAt };
  } finally { await reader.close(); }
}

/** Installs `node.fetch` as `globalThis.fetch` until the test ends. */
export function installNodeFetch(t, node) {
  const original = globalThis.fetch;
  globalThis.fetch = node.fetch;
  t.after(() => { globalThis.fetch = original; });
}

/** Every entry under `directory` but the state lock's files, with its mode and, for a file, its bytes. */
export function directorySnapshot(directory) {
  return readdirSync(directory, { recursive: true }).filter((name) => !LOCK_ENTRIES.test(name)).sort().map((name) => {
    const stat = statSync(join(directory, name));
    return [name, stat.mode, stat.isFile() ? readFileSync(join(directory, name)).toString('base64') : null];
  });
}

/** A writable sink that keeps what it is given. */
export function sink() {
  const out = { text: '' };
  out.write = (text) => { out.text += text; return true; };
  return out;
}

export { NOW };
