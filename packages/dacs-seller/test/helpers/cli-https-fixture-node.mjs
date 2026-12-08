// Unshipped test helper: a TP-1 node the installed `dacs-seller` bin reaches over real HTTPS at `https://127.0.0.1:<port>/`, the
// canonical root form seller.json and the node client accept. Its certificate is made at start for IP 127.0.0.1, so a child
// trusts it only through NODE_EXTRA_CA_CERTS. Each request is answered by the persisted scripted node (replayNode), with the
// reads a passive Listing adoption makes scripted here: the chain identity call answers 404 so the genesis block is read, the
// genesis answers `genesisHash`, block one includes every applied transaction, and the Listing a test holds is found by the
// history scan's prefix page, the reader's exact-name search, its transaction and its storage program. A participant's
// enrollment proof is signed fresh for each request, over the snapshot a test seeded, by the published test-only enrollment key.
// Any other read answers HTTP 500 with the scripted node's `TEST-unscripted-node-read:<message>`.
import { spawnSync } from 'node:child_process';
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { canonicalize, contentHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { signResponse, successEnvelope, testOnlyNodeKey, unsignedResponse } from './enrollment-signing.mjs';
import { replayNode, T0 } from './seller-node-wallet-world.mjs';
import { hasExactFields } from './seller-user-child.mjs';

const { QUALIFIED_NODE_BUILDS } = await import('../../src/devnet-demo/deployment-qualification.mjs');
const { LISTING_HISTORY_SCAN_LIMIT } = await import('../../src/cli/listing-publication-record.mjs');
const { logicalListingAddress } = await import('../../src/dacs/listing.mjs');
const { listingPin } = await import('../../src/dacs/purchase-protocol.mjs');
const { deriveStorageAddress } = await import('../../src/dacs/wallet-transactions.mjs');

const APPROVED_CHAIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
// The reviewed node build of the approved chain, whose `reportedVersion` the fixture's getNetworkInfo reports.
const REVIEWED_NODE_BUILD = QUALIFIED_NODE_BUILDS.find((build) => build.chainIdentity === APPROVED_CHAIN);
// The history scanner reads one page of its bound plus one, from the start.
const HISTORY_PAGE = Object.freeze({ offset: 0, limit: LISTING_HISTORY_SCAN_LIMIT + 1 });
const MAX_REQUEST_BYTES = 1024 * 1024;
const OS_PER_DEM = 10n ** 9n;
const OPENSSL_TIMEOUT_MS = 15_000;
const CLAIM_PREFIX = 'did:demos:agent:';
const BLOCK_ONE_HASH = sha256Hex('TEST https fixture block one');
// Enrollment proofs are signed at block one, the block the fixture answers with BLOCK_ONE_HASH.
const ENROLLMENT_BLOCK = Object.freeze({ height: 1, blockHash: BLOCK_ONE_HASH });
const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0;
const ENROLLMENT_REQUEST_FIELDS =['version', 'sellerClaim', 'participantClaim', 'listingPin', 'nonce'];
const ENROLLMENT_ENTRY_FIELDS = ['claim', 'profile', 'modules', 'evidence', 'revoked'];
const ENROLLMENT_KEY = testOnlyNodeKey();
const PUBLISHED_ENROLLMENT_KEY = JSON.parse(readFileSync(new URL('../vectors/enrollment/test-public-key.json', import.meta.url), 'utf8'));
if (ENROLLMENT_KEY.publicKey !== PUBLISHED_ENROLLMENT_KEY.trustedNode.publicKey) throw new Error('TEST the derived enrollment key is not the published test key');

const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const rpc = (response) => json({ result: 200, response, require_reply: false, extra: null });
const unscripted = (message) => new Response(`TEST-unscripted-node-read:${message}`, { status: 500, headers: { 'content-type': 'text/plain' } });
const enrollmentRefused = (reason) => new Response(`TEST-enrollment-request-refused:${reason}`, { status: 400, headers: { 'content-type': 'text/plain' } });

// A self-signed certificate for IP 127.0.0.1, made in `directory`: `{ key, cert, certFile }`.
function nodeCertificate(directory) {
  const keyFile = join(directory, 'node-key.pem'), certFile = join(directory, 'node-cert.pem');
  const made = spawnSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=TEST-fixture-node', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyFile, '-out', certFile], { encoding: 'utf8', timeout: OPENSSL_TIMEOUT_MS });
  if (made.error || made.status !== 0) throw new Error('TEST certificate generation failed');
  return { key: readFileSync(keyFile), cert: readFileSync(certFile, 'utf8'), certFile };
}

// True when the CREATE's `signature` is the claim key's Ed25519 signature over the UTF-8 bytes of its hash.
function createSignatureValid({ hash, signature }, publicKeyHex) {
  if (signature?.type !== 'ed25519' || !/^0x[0-9a-f]{128}$/.test(signature.data ?? '')) return false;
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKeyHex, 'hex').toString('base64url') }, format: 'jwk' });
  return verify(null, Buffer.from(hash), key, Buffer.from(signature.data.slice(2), 'hex'));
}

// The first field in which `signedTransaction` is not the Listing's own signed storage CREATE, or null when it is.
function heldListingMismatch(listing, signedTransaction) {
  const { content } = signedTransaction, operation = content.data[1], { metadata } = operation;
  const publicKeyHex = listing.seller.identity.presentedBy.slice(CLAIM_PREFIX.length), logicalAddress = logicalListingAddress(listing);
  const checks = [
    ['hash', signedTransaction.hash === sha256Hex(JSON.stringify(content))],
    ['nonce', Number.isSafeInteger(content.nonce) && content.nonce >= 1],
    ['from', content.from === `0x${publicKeyHex}`],
    ['data', canonicalize(operation.data) === canonicalize(listing)],
    ['logicalAddress', metadata.logicalAddress === logicalAddress],
    ['contentHash', metadata.contentHash === contentHash(listing)],
    ['envelopeHash', metadata.envelopeHash === sha256Hex(canonicalize(listing))],
    ['storageAddress', operation.programName === logicalToStorageProgramName(logicalAddress) && operation.storageAddress === content.to
      && content.to === deriveStorageAddress(content.from, operation.programName, content.nonce)],
    ['signature', createSignatureValid(signedTransaction, publicKeyHex)],
  ];
  return checks.find(([, holds]) => !holds)?.[0] ?? null;
}

// The request body as text, refusing more than MAX_REQUEST_BYTES.
async function requestText(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) throw new Error('TEST-fixture-request-too-large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Starts the HTTPS fixture node with its certificate files in `directory` and its chain in `stateFile` (replayNode's), so a
 * restarted fixture on the same file sees what was applied. `genesisHash` (the approved TP-1 identity by default) is the hash
 * block zero answers. Resolves:
 * - `rpcUrl` (`https://127.0.0.1:<port>/`), `ca` (the certificate) and `caFile` (its path);
 * - `credit(address, dem)`: getAddressInfo answers `balance` = `dem` DEM in OS for `address`;
 * - `holdListing({ listing, signedTransaction })`: holds the Listing's signed storage CREATE as applied at block one, as the
 *   chain holds it, without a broadcast; throws `TEST-held-listing-mismatch:<field>` and holds nothing for any other CREATE;
 * - `chainWrites()`: the broadcastTx bodies received; `reads()`: each read's message (a nodeCall message, or `GET <path>`);
 * - `cutOnBroadcast(action)`: for the next broadcastTx, awaits `action()` after the node applied and saved it and before the
 *   HTTP answer is written;
 * - `seedFixtureEnrollment({ participantClaim, entries })`: replaces the participant's complete enrollment snapshot with a copy of
 *   `entries` (each exactly `{ claim, profile, modules, evidence, revoked }`) and returns the stored copy; throws
 *   `TEST-enrollment-seed:<what>` for another entry shape or a node holding other than one Listing;
 * - `close()`: stops the server and drops its connections.
 * A `getParticipantEnrollmentProof` request for the held Listing's seller claim and full pin is answered with the node envelope
 * of a fresh response, signed by the published test-only key at block one, over the participant's seeded snapshot (a complete
 * empty set when none was seeded). A request of another shape, seller or pin answers HTTP 400; nothing is answered unsigned.
 */
export async function startHttpsCliFixtureNode({ directory, stateFile, genesisHash = APPROVED_CHAIN }) {
  const { key, cert, certFile } = nodeCertificate(directory);
  const node = replayNode(stateFile);
  const reads = [], balances = new Map(), enrollments = new Map();
  let writes = 0, cut = null, rpcUrl;

  const appliedCreates = () => [...node.applied.values()].filter((tx) => tx.content.data?.[1]?.operation === 'CREATE_STORAGE_PROGRAM');
  // The seller claim and full pin of the one Listing the node holds, or null when it holds none or several.
  const heldListingPin = () => {
    const creates = appliedCreates();
    if (creates.length !== 1) return null;
    const listing = creates[0].content.data[1].data;
    return { sellerClaim: listing.seller.identity.presentedBy, listingPin: listingPin(listing) };
  };
  // The signed answer to one enrollment request, after checking it is exactly a request for the held Listing.
  const signFixtureEnrollmentAnswer = (data) => {
    if (!hasExactFields(data, ENROLLMENT_REQUEST_FIELDS) || data.version !== 1 || !isNonEmptyString(data.sellerClaim) || !isNonEmptyString(data.participantClaim)
      || typeof data.nonce !== 'string' || !/^[0-9a-f]{64}$/.test(data.nonce)) return enrollmentRefused('malformed');
    const held = heldListingPin();
    if (held === null || data.sellerClaim !== held.sellerClaim || canonicalize(data.listingPin) !== canonicalize(held.listingPin)) return enrollmentRefused('not-the-held-listing');
    const { sellerClaim, participantClaim, listingPin: pin, nonce } = data;
    const unsigned = unsignedResponse({ request: { sellerClaim, participantClaim, listingPin: pin, nonce }, observedBlock: ENROLLMENT_BLOCK },
      structuredClone(enrollments.get(participantClaim) ?? []));
    return json(successEnvelope(signResponse(unsigned, ENROLLMENT_KEY)));
  };
  const blockOne = () => {
    const latest = Math.max(T0, ...[...node.applied.values()].map((tx) => tx.content.timestamp));
    return { number: 1, status: 'confirmed', hash: BLOCK_ONE_HASH,
      content: { previousHash: APPROVED_CHAIN, timestamp: Math.floor(latest / 1000), ordered_transactions: [...node.applied.keys()] },
      validation_data: { chainIdentity: APPROVED_CHAIN } };
  };
  const historyPage = ({ query, options }) => {
    if (options?.offset !== HISTORY_PAGE.offset || options.limit !== HISTORY_PAGE.limit) return unscripted('searchStoragePrograms');
    return rpc(appliedCreates().filter((tx) => tx.content.data[1].programName.startsWith(query))
      .map((tx) => ({ programName: tx.content.data[1].programName, storageAddress: tx.content.to })));
  };
  const scriptedReads = {
    getChainIdentity: () => new Response('', { status: 404 }),
    getBlockByNumber: ({ blockNumber }) => blockNumber === 0 ? rpc({ number: 0, status: 'confirmed', hash: genesisHash, content: {} })
      : blockNumber === 1 ? rpc(blockOne()) : unscripted('getBlockByNumber'),
    searchStoragePrograms: (data, scripted) => data?.options?.exactMatch === false ? historyPage(data) : scripted(),
    getAddressInfo: ({ address }) => rpc({ balance: String(balances.get(address) ?? 0n) }),
    getParticipantEnrollmentProof: (data) => signFixtureEnrollmentAnswer(data),
    getNetworkInfo: async (data, scripted) => {
      const base = await (await scripted()).json();
      return rpc({ ...base.response, nodeVersion: { version: REVIEWED_NODE_BUILD.reportedVersion } });
    },
  };

  async function storageProgram(path, scripted) {
    const created = appliedCreates().find((tx) => path === `/storage-program/${tx.content.to}`);
    if (created === undefined) return scripted();
    return json({ ...(await (await scripted()).json()), createdByTx: created.hash, interactionTxs: [created.hash] });
  }

  async function answer(request) {
    const text = await requestText(request), url = new URL(request.url, rpcUrl).href;
    const init = { method: request.method, headers: { 'content-type': 'application/json' }, ...(text === '' ? {} : { body: text }) };
    const scripted = () => node.fetch(url, init);
    if (text === '') {
      const path = new URL(url).pathname;
      reads.push(`GET ${path}`);
      return storageProgram(path, scripted);
    }
    const body = JSON.parse(text), call = body.params?.[0];
    if (body.method === 'nodeCall') {
      reads.push(call.message);
      return Object.hasOwn(scriptedReads, call.message) ? scriptedReads[call.message](call.data, scripted) : scripted();
    }
    if (call?.extra !== 'broadcastTx') return scripted();
    writes += 1;
    const applied = await scripted();
    const action = cut;
    cut = null;
    await action?.();
    return applied;
  }

  const server = createServer({ key, cert }, (request, response) => {
    answer(request).catch((error) => (error.message.startsWith('TEST-unscripted-node-read:') ? unscripted(error.message.slice('TEST-unscripted-node-read:'.length))
      : new Response(`TEST-fixture-error:${error.message}`, { status: 500 }))).then(async (reply) => {
      response.writeHead(reply.status, { 'content-type': reply.headers.get('content-type') ?? 'application/json' });
      response.end(Buffer.from(await reply.arrayBuffer()));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  rpcUrl = `https://127.0.0.1:${server.address().port}/`;

  return {
    rpcUrl, ca: cert, caFile: certFile,
    credit(address, dem) { balances.set(address, BigInt(dem) * OS_PER_DEM); },
    holdListing({ listing, signedTransaction }) {
      let field;
      try { field = heldListingMismatch(listing, signedTransaction); } catch { field = 'shape'; }
      if (field !== null) throw new Error(`TEST-held-listing-mismatch:${field}`);
      node.applied.set(signedTransaction.hash, structuredClone(signedTransaction));
      node.nonce = signedTransaction.content.nonce;
      node.save();
    },
    chainWrites: () => writes,
    reads: () => [...reads],
    cutOnBroadcast(action) { cut = action; },
    seedFixtureEnrollment({ participantClaim, entries }) {
      if (heldListingPin() === null) throw new Error('TEST-enrollment-seed:held-listing');
      if (!isNonEmptyString(participantClaim)) throw new Error('TEST-enrollment-seed:participantClaim');
      if (!Array.isArray(entries) || !entries.every((entry) => hasExactFields(entry, ENROLLMENT_ENTRY_FIELDS))) throw new Error('TEST-enrollment-seed:entries');
      enrollments.set(participantClaim, structuredClone(entries));
      return structuredClone(entries);
    },
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}
