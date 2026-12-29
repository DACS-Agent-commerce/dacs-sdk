// Unshipped test helper: a TP-1 node the installed `dacs-seller` bin reaches over real HTTPS at `https://127.0.0.1:<port>/`, the
// canonical root form seller.json and the node client accept. Its certificate is made at start for IP 127.0.0.1, so a child
// trusts it only through NODE_EXTRA_CA_CERTS. Each request is answered by the persisted scripted node (replayNode), with the
// reads a passive Listing adoption makes scripted here: the chain identity call answers 404 so the genesis block is read, the
// genesis answers `genesisHash`, and the Listing a test holds is found by the history scan's prefix page, the reader's exact-name
// search, its transaction and its storage program. Each transaction the node holds or applies is included in its own block,
// numbered from one in that order, so a buyer's Agreement CREATE and transfer, held after the Listing, and the seller's later
// writes each have their own block. A participant's enrollment proof is signed fresh for each request, over the snapshot a test
// seeded, by the published test-only enrollment key. Any other read answers HTTP 500 with the scripted node's
// `TEST-unscripted-node-read:<message>`.
import { spawnSync } from 'node:child_process';
import { createPublicKey, verify } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { createServer } from 'node:https';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { canonicalize, contentHash, fixedPriceAgreementLogicalAddress, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { nodeHistoryPage, nodeTransactionAnswer } from '../../../../test/helpers/node-transaction-answer.mjs';
import { networkInfo } from '../../../dacs-client/test/helpers/tp1-node-fixture.mjs';
import { signatureDomainFromNetworkInfo, transactionSignatureMessage } from '../../src/dacs/signature-domain.mjs';
import { signResponse, successEnvelope, testOnlyNodeKey, unsignedResponse } from './enrollment-signing.mjs';
import { recordedNetworkInfo } from './recorded-testnet-node.mjs';
import { replayNode, T0 } from './seller-node-wallet-world.mjs';
import { hasExactFields } from './seller-user-child.mjs';

const { LISTING_HISTORY_SCAN_LIMIT } = await import('../../src/cli/listing-publication-record.mjs');
const { logicalListingAddress } = await import('../../src/dacs/listing.mjs');
const { listingPin } = await import('../../src/dacs/purchase-protocol.mjs');
const { deriveStorageAddress } = await import('../../src/dacs/wallet-transactions.mjs');

const APPROVED_CHAIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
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
// The read a purchase node answers itself: each signer's nonce. Its transactions, their status and their blocks are answered here,
// each transaction in its own block, so a reader of one transaction's block sees that transaction's time.
const PURCHASE_LEDGER_READS = new Set(['getAddressNonce']);
const ENROLLMENT_KEY = testOnlyNodeKey();
const PUBLISHED_ENROLLMENT_KEY = JSON.parse(readFileSync(new URL('../vectors/enrollment/test-public-key.json', import.meta.url), 'utf8'));
if (ENROLLMENT_KEY.publicKey !== PUBLISHED_ENROLLMENT_KEY.trustedNode.publicKey) throw new Error('TEST the derived enrollment key is not the published test key');

const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const rpc = (response) => json({ result: 200, response, require_reply: false, extra: null });
const unscripted = (message) => new Response(`TEST-unscripted-node-read:${message}`, { status: 500, headers: { 'content-type': 'text/plain' } });
const enrollmentRefused = (reason) => new Response(`TEST-enrollment-request-refused:${reason}`, { status: 400, headers: { 'content-type': 'text/plain' } });

// A self-signed certificate for IP 127.0.0.1, made in `directory`: `{ key, cert, certFile, keyFile }`.
function nodeCertificate(directory) {
  const keyFile = join(directory, 'node-key.pem'), certFile = join(directory, 'node-cert.pem');
  const made = spawnSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=TEST-fixture-node', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyFile, '-out', certFile], { encoding: 'utf8', timeout: OPENSSL_TIMEOUT_MS });
  if (made.error || made.status !== 0) throw new Error('TEST certificate generation failed');
  return { key: readFileSync(keyFile), cert: readFileSync(certFile, 'utf8'), certFile, keyFile };
}

// Replaces `file` with the JSON of `value`: written and fsynced under a temporary name, renamed over it, then its directory fsynced
// so the rename itself survives a power loss.
function writeDurably(file, value) {
  const temporary = `${file}.tmp`, fd = openSync(temporary, 'w', 0o600);
  try { writeSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temporary, file);
  const directory = openSync(dirname(file), 'r');
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

// The claim key signs the UTF-8 message for this transaction.
function signatureValid({ signature }, publicKeyHex, message) {
  if (signature?.type !== 'ed25519' || !/^0x[0-9a-f]{128}$/.test(signature.data ?? '')) return false;
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKeyHex, 'hex').toString('base64url') }, format: 'jwk' });
  return message !== null && verify(null, Buffer.from(message), key, Buffer.from(signature.data.slice(2), 'hex'));
}

// The first field in which `signedTransaction` is not `writer`'s own signed storage CREATE of `artifact` (of `artifactKind`, at
// `logicalAddress`, on the approved chain), or null when it is.
function heldCreateMismatch({ artifact, artifactKind, logicalAddress, writer }, signedTransaction) {
  const { content } = signedTransaction, operation = content.data[1], { metadata } = operation;
  const publicKeyHex = writer.slice(CLAIM_PREFIX.length);
  const checks = [
    ['hash', signedTransaction.hash === sha256Hex(JSON.stringify(content))],
    ['nonce', Number.isSafeInteger(content.nonce) && content.nonce >= 1],
    ['from', content.from === `0x${publicKeyHex}` && content.from_ed25519_address === content.from],
    ['chainIdentity', content.chainIdentity === APPROVED_CHAIN && metadata.networkBinding?.chainIdentity === APPROVED_CHAIN],
    ['artifactKind', metadata.artifactKind === artifactKind],
    ['data', canonicalize(operation.data) === canonicalize(artifact)],
    ['logicalAddress', metadata.logicalAddress === logicalAddress],
    ['contentHash', metadata.contentHash === contentHash(artifact)],
    ['envelopeHash', metadata.envelopeHash === sha256Hex(canonicalize(artifact))],
    ['storageAddress', operation.programName === logicalToStorageProgramName(logicalAddress) && operation.storageAddress === content.to
      && content.to === deriveStorageAddress(content.from, operation.programName, content.nonce)],
    ['signature', signatureValid(signedTransaction, publicKeyHex, signedTransaction.hash)],
  ];
  return checks.find(([, holds]) => !holds)?.[0] ?? null;
}

// The first field in which `signedTransaction` is not a storage CREATE its own `from` signed, on the approved chain, of the artifact,
// kind and logical address it names, or null when it is.
function selfSignedCreateMismatch(signedTransaction) {
  const { content } = signedTransaction, { data, metadata } = content.data[1];
  if (typeof metadata.artifactKind !== 'string' || typeof metadata.logicalAddress !== 'string') return 'metadata';
  return heldCreateMismatch({ artifact: data, artifactKind: metadata.artifactKind, logicalAddress: metadata.logicalAddress, writer: `${CLAIM_PREFIX}${content.from.slice(2)}` },
    signedTransaction);
}

// The first field in which `signedTransaction` is not a native DEM send its payer signed on the approved chain, or null when it is.
function heldTransferMismatch(signedTransaction, genesisHash, domain, blockNumber) {
  const { content } = signedTransaction, [kind, send] = content.data;
  const checks = [
    ['hash', signedTransaction.hash === sha256Hex(JSON.stringify(content))],
    ['nonce', Number.isSafeInteger(content.nonce) && content.nonce >= 1],
    ['from', /^0x[0-9a-f]{64}$/.test(content.from) && content.from_ed25519_address === content.from],
    ['chainIdentity', genesisHash === APPROVED_CHAIN],
    ['shape', !Object.hasOwn(content, 'network') && !Object.hasOwn(content, 'chainIdentity') && Array.isArray(content.gcr_edits)],
    ['send', content.type === 'native' && kind === 'native' && send.nativeOperation === 'send' && send.args.length === 2],
    ['to', send.args[0] === content.to],
    ['amount', /^[1-9][0-9]*$/.test(content.amount) && send.args[1] === content.amount],
    ['signature', signatureValid(signedTransaction, content.from.slice(2), transactionSignatureMessage(domain, signedTransaction.hash, blockNumber))],
  ];
  return checks.find(([, holds]) => !holds)?.[0] ?? null;
}

// Runs `mismatch`, taking a transaction of another shape as the field `shape`, and throws `TEST-held-<label>-mismatch:<field>`.
function assertHeld(label, mismatch) {
  let field;
  try { field = mismatch(); } catch { field = 'shape'; }
  if (field !== null) throw new Error(`TEST-held-${label}-mismatch:${field}`);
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
 * - `holdListing({ listing, signedTransaction })`: holds the Listing's signed storage CREATE as applied in the next block (block
 *   one on a new chain), as the chain holds it, without a broadcast; throws `TEST-held-listing-mismatch:<field>` and holds nothing
 *   for any other CREATE;
 * - `holdAgreement({ agreement, signedTransaction })`: holds the buyer's signed storage CREATE of `agreement` in the next block,
 *   readable by its exact-name search, storage program, transaction and block; resolves `{ txHash, blockNumber }`; throws
 *   `TEST-held-agreement-mismatch:<field>` and holds nothing for a CREATE another writer, chain or artifact gives;
 * - `holdTransfer({ signedTransaction })`: holds a native DEM send its payer signed in the next block, readable by its status,
 *   transaction and block; resolves `{ txHash, blockNumber }`; throws `TEST-held-transfer-mismatch:<field>` and holds nothing for
 *   any other transaction. Held transactions change no account nonce and are not chain writes;
 * - `chainWrites()`: the number of broadcastTx bodies received; `writeRecords()`: one `{ txHash, logicalAddress,
 *   signedTransaction }` per broadcast, in arrival order, with the storage CREATE's logical address (null for another
 *   transaction) and the broadcast transaction's JSON text; `reads()`: each read's message (a nodeCall message, or `GET <path>`);
 * - `cutOnBroadcast(action)`: for the next broadcastTx, awaits `action()` after the node applied and saved it and before the
 *   HTTP answer is written;
 * - `seedFixtureEnrollment({ participantClaim, entries })`: replaces the participant's complete enrollment snapshot with a copy of
 *   `entries` (each exactly `{ claim, profile, modules, evidence, revoked }`) and returns the stored copy; throws
 *   `TEST-enrollment-seed:<what>` for another entry shape or a node holding other than one Listing;
 * - `close()`: stops the server and drops its connections.
 * A `getParticipantEnrollmentProof` request for the held Listing's seller claim and full pin is answered with the node envelope
 * of a fresh response, signed by the published test-only key at block one, over the participant's seeded snapshot (a complete
 * empty set when none was seeded). A request of another shape, seller or pin answers HTTP 400; nothing is answered unsigned.
 * With `purchaseNode` (a `sharedPurchaseNode`), that node's one ledger replaces the scripted node: it answers each signer's nonce,
 * confirmTx, broadcastTx and storage-program reads, the transaction, status and block reads above answer from its applied
 * transactions, and every save writes its `exportState()` to `stateFile` (atomically, fsynced) before the write is answered. The
 * node then also resolves the TLS `certFile` and `keyFile` paths it serves from.
 * With `beforeReply`, the node awaits `beforeReply({ body, replied })` for each JSON request, after parsing `body` and before it
 * computes the answer; `replied` resolves true once that answer is written and false when the client closes first. A rejection
 * answers HTTP 500. Body-less GETs pass through.
 * An applied CREATE whose hash is in `asSigned` is answered richer than the recorded node answers: as it was signed, by a program
 * that names it. A reader that holds no signed copy of it can then prove it.
 */
export async function startHttpsCliFixtureNode({ directory, stateFile, genesisHash = APPROVED_CHAIN, purchaseNode, beforeReply, asSigned = new Set() }) {
  const { key, cert, certFile, keyFile } = nodeCertificate(directory);
  const node = purchaseNode ?? replayNode(stateFile);
  if (purchaseNode) node.save = () => writeDurably(stateFile, purchaseNode.exportState());
  const ledgerRead = (message) => purchaseNode !== undefined && PURCHASE_LEDGER_READS.has(message);
  const reads = [], writeRecords = [], balances = new Map(), enrollments = new Map();
  let cut = null, rpcUrl;

  const appliedCreates = () => [...node.applied.values()].filter((tx) => tx.content.data?.[1]?.operation === 'CREATE_STORAGE_PROGRAM');
  // The seller claim and full pin of the one Listing the node holds, or null when it holds none or several.
  const heldListingPin = () => {
    const creates = appliedCreates().filter((tx) => tx.content.data[1].metadata?.artifactKind === 'Listing');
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
  // The block of an applied transaction is its place in the order the node applied them, from one; 0 when it is not applied.
  const blockNumberOf = (hash) => [...node.applied.keys()].indexOf(hash) + 1;
  const blockHash = (number) => (number === 1 ? BLOCK_ONE_HASH : sha256Hex(`TEST https fixture block ${number}`));
  // The whole second a transaction's block is stamped with. A held transaction's is the second its timestamp falls in. A broadcast
  // transaction's block closes at the first whole second at or after its timestamp, and the node answers the broadcast only then
  // (answer), so a block time never precedes a reading its own transaction's timestamp came from, and no clock that signed the
  // transaction and has run since the answer reads a time before it.
  const closedSecond = new Map();
  let completeHeaders = false;
  const secondOf = (tx) => closedSecond.get(tx.hash) ?? Math.floor(tx.content.timestamp / 1000);
  // Block `number` holds the transaction applied in that place (block one, on a chain with none, holds nothing). Its time is the
  // latest of its own and every earlier transaction's, so block times never go back.
  const block = (number) => {
    const included = [...node.applied.values()].slice(0, number);
    const latest = Math.max(Math.floor(T0 / 1000), ...included.map(secondOf));
    // The purchase ledger serves the complete block header checked during evidence readback.
    return { number, status: 'confirmed', hash: blockHash(number),
      ...(completeHeaders ? { id: number, proposer: 'TEST-proposer', next_proposer: 'TEST-next', attrs: {} } : {}),
      ...(purchaseNode ? { id: number, proposer: 'TEST-proposer', next_proposer: 'TEST-next', attrs: {} } : {}),
      content: { previousHash: number === 1 ? APPROVED_CHAIN : blockHash(number - 1), timestamp: latest,
        ordered_transactions: included.slice(number - 1).map((tx) => tx.hash) },
      validation_data: { chainIdentity: APPROVED_CHAIN } };
  };
  const knownBlock = (number) => Number.isSafeInteger(number) && number >= 1 && number <= Math.max(1, node.applied.size);
  // Applies a held transaction in the next block without touching the account nonce the scripted node answers. On a purchase node
  // the ledger's lane rule holds: a transaction that is not its signer's next is refused and nothing is held. Its block is the one the
  // node reads it in, its place in the applied order.
  const hold = (label, signedTransaction) => {
    if (purchaseNode !== undefined && signedTransaction.content.nonce !== purchaseNode.nextNonce(signedTransaction.content.from)) {
      throw new Error(`TEST-held-${label}-refused:TEST-nonce-not-next`);
    }
    node.applied.set(signedTransaction.hash, structuredClone(signedTransaction));
    node.save();
    return { txHash: signedTransaction.hash, blockNumber: blockNumberOf(signedTransaction.hash) };
  };
  const executed = (tx) => {
    const blockNumber = blockNumberOf(tx.hash);
    return asSigned.has(tx.hash) ? { ...structuredClone(tx), status: 'confirmed', blockNumber } : nodeTransactionAnswer(tx, { blockNumber });
  };
  const storageProgram = async (path, scripted) => {
    const named = appliedCreates().find((tx) => asSigned.has(tx.hash) && path === `/storage-program/${tx.content.to}`);
    return named === undefined ? scripted() : json({ ...(await (await scripted()).json()), createdByTx: named.hash, interactionTxs: [named.hash] });
  };
  const historyPage = ({ query, options }) => {
    if (options?.offset !== HISTORY_PAGE.offset || options.limit !== HISTORY_PAGE.limit) return unscripted('searchStoragePrograms');
    return rpc(appliedCreates().filter((tx) => tx.content.data[1].programName.startsWith(query))
      .map((tx) => ({ programName: tx.content.data[1].programName, storageAddress: tx.content.to })));
  };
  const scriptedReads = {
    getChainIdentity: () => new Response('', { status: 404 }),
    getBlockByNumber: ({ blockNumber }) => blockNumber === 0 ? rpc({ number: 0, status: 'confirmed', hash: genesisHash, content: {} })
      : knownBlock(blockNumber) ? rpc(block(blockNumber)) : unscripted('getBlockByNumber'),
    getTxByHash: ({ hash }, scripted) => (node.applied.has(hash) ? rpc(executed(node.applied.get(hash))) : scripted()),
    getTransactionHistory: ({ address, ...page }) => rpc(nodeHistoryPage([...node.applied.values()]
      .filter((tx) => tx.content.from === address && tx.content.type === 'storageProgram').reverse().map(executed), page)),
    getTransactionStatus: ({ hash }, scripted) => {
      if (!node.applied.has(hash)) return scripted();
      const blockNumber = blockNumberOf(hash);
      if (!purchaseNode) return rpc({ state: 'included', blockNumber });
      // The chain goes on without a transaction: an empty block follows the last one and has recorded its result.
      return rpc({ state: 'included', blockNumber, resultCommittedInBlock: blockNumber + 1, checkedThroughBlock: node.applied.size + 1 });
    },
    searchStoragePrograms: (data, scripted) => data?.options?.exactMatch === false ? historyPage(data) : scripted(),
    getAddressInfo: ({ address }) => rpc({ balance: String(balances.get(address) ?? 0n) }),
    getParticipantEnrollmentProof: (data) => signFixtureEnrollmentAnswer(data),
    getNetworkInfo: async (data, scripted) => {
      const base = await (await scripted()).json();
      return rpc({ ...base.response, nodeVersion: recordedNetworkInfo().nodeVersion });
    },
  };

  async function answer(request, replied) {
    const text = await requestText(request), url = new URL(request.url, rpcUrl).href;
    const init = { method: request.method, headers: { 'content-type': 'application/json' }, ...(text === '' ? {} : { body: text }) };
    const scripted = () => node.fetch(url, init);
    if (text === '') {
      const path = new URL(url).pathname;
      reads.push(`GET ${path}`);
      return storageProgram(path, scripted);
    }
    const body = JSON.parse(text), call = body.params?.[0];
    if (beforeReply !== undefined) await beforeReply({ body, replied });
    if (body.method === 'nodeCall') {
      reads.push(call.message);
      if (ledgerRead(call.message)) return scripted();
      return Object.hasOwn(scriptedReads, call.message) ? scriptedReads[call.message](call.data, scripted) : scripted();
    }
    if (call?.extra !== 'broadcastTx') return scripted();
    const transaction = call.data?.response?.data?.transaction;
    writeRecords.push({ txHash: transaction?.hash ?? null, logicalAddress: transaction?.content?.data?.[1]?.metadata?.logicalAddress ?? null,
      signedTransaction: JSON.stringify(transaction) });
    const applied = await scripted();
    if (node.applied.has(transaction?.hash) && Number.isSafeInteger(transaction.content?.timestamp)) {
      const stamp = transaction.content.timestamp, second = Math.ceil(stamp / 1000);
      closedSecond.set(transaction.hash, second);
      await setTimeout(second * 1000 - stamp);
    }
    const action = cut;
    cut = null;
    await action?.();
    return applied;
  }

  const server = createServer({ key, cert }, (request, response) => {
    const replied = new Promise((resolve) => { response.on('close', () => resolve(response.writableFinished)); });
    answer(request, replied).catch((error) => (error.message.startsWith('TEST-unscripted-node-read:') ? unscripted(error.message.slice('TEST-unscripted-node-read:'.length))
      : new Response(`TEST-fixture-error:${error.message}`, { status: 500 }))).then(async (reply) => {
      response.writeHead(reply.status, { 'content-type': reply.headers.get('content-type') ?? 'application/json' });
      response.end(Buffer.from(await reply.arrayBuffer()));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  rpcUrl = `https://127.0.0.1:${server.address().port}/`;

  return {
    rpcUrl, ca: cert, caFile: certFile, ...(purchaseNode ? { certFile, keyFile } : {}),
    serveCompleteHeaders() { completeHeaders = true; },
    credit(address, dem) { balances.set(address, BigInt(dem) * OS_PER_DEM); },
    holdListing({ listing, signedTransaction }) {
      assertHeld('listing', () => heldCreateMismatch({ artifact: listing, artifactKind: 'Listing', logicalAddress: logicalListingAddress(listing),
        writer: listing.seller.identity.presentedBy }, signedTransaction));
      if (purchaseNode === undefined) node.nonce = signedTransaction.content.nonce;
      hold('listing', signedTransaction);
    },
    holdAgreement({ agreement, signedTransaction }) {
      assertHeld('agreement', () => heldCreateMismatch({ artifact: agreement, artifactKind: 'Agreement', logicalAddress: fixedPriceAgreementLogicalAddress(agreement.jobId),
        writer: agreement.parties.find((party) => party.role === 'buyer').primaryClaim }, signedTransaction));
      return hold('agreement', signedTransaction);
    },
    holdTransfer({ signedTransaction }) {
      const domain = signatureDomainFromNetworkInfo(networkInfo(node).response);
      assertHeld('transfer', () => heldTransferMismatch(signedTransaction, genesisHash, domain, node.applied.size + 1));
      return hold('transfer', signedTransaction);
    },
    chainWrites: () => writeRecords.length,
    writeRecords: () => structuredClone(writeRecords),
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

const broadcastBody = (transaction) => JSON.stringify({ method: 'execute', params: [{ message: '', data: { response: { data: { transaction } } }, extra: 'broadcastTx' }] });

/**
 * Starts the HTTPS fixture node over one shared purchase ledger: a `sharedPurchaseNode` on the real clock, each of whose
 * transactions the node reads back in its own block, loaded from `stateFile` when it exists and saved back to it before each
 * accepted write is answered. `beforeReply` is `startHttpsCliFixtureNode`'s. Resolves what
 * `startHttpsCliFixtureNode` resolves for a purchase node, plus:
 * - `snapshot()`: the ledger's applied hashes in order, its storage CREATEs and its native payments (`sharedPurchaseNode`'s), without
 *   the held Listing's CREATE, which is setup. `holdListing`, `holdAgreement` and `holdTransfer` hold through the ledger's lane rule
 *   too: a transaction that is not its signer's next nonce throws `TEST-held-<kind>-refused:TEST-nonce-not-next` and holds nothing;
 * - `holdSignedCreate({ signedTransaction })`: applies a storage CREATE its own `from` signed, through the same next-nonce acceptance
 *   and save as a broadcast, without counting as a chain write, and answers it as `asSigned` does; resolves `{ hash }`. Throws `TEST-held-create-mismatch:<field>` for
 *   another transaction and `TEST-held-create-refused:<answer>` when the nonce is not its signer's next; neither changes the ledger;
 * - `close()`: stops the server, then the ledger.
 */
export async function startSharedInstalledPurchaseNode({ directory, stateFile, genesisHash, beforeReply }) {
  const { sharedPurchaseNode } = await import('../../../../test/kit-client/shared-purchase-node.mjs');
  const initialState = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : undefined;
  const purchaseNode = sharedPurchaseNode({ clock: { now: () => Date.now() }, initialState });
  const asSigned = new Set();
  const node = await startHttpsCliFixtureNode({ directory, stateFile, genesisHash, purchaseNode, beforeReply, asSigned });
  async function holdSignedCreate({ signedTransaction }) {
    assertHeld('create', () => selfSignedCreateMismatch(signedTransaction));
    asSigned.add(signedTransaction.hash);
    const answer = await (await purchaseNode.fetch(purchaseNode.endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: broadcastBody(signedTransaction) })).json();
    if (answer.result !== 200) throw new Error(`TEST-held-create-refused:${answer.response}`);
    return { hash: signedTransaction.hash };
  }
  const close = async () => { try { await node.close(); } finally { await purchaseNode.close(); } };
  // The ledger's snapshot without the setup Listing the node was given: a purchase never writes a Listing, so a purchase's counts
  // start from what the Listing's setup left.
  const snapshot = () => {
    const all = purchaseNode.snapshot(), setup = new Set(all.creates.filter((create) => create.artifactKind === 'Listing').map((create) => create.hash));
    return { hashes: all.hashes.filter((hash) => !setup.has(hash)), creates: all.creates.filter((create) => !setup.has(create.hash)), payments: all.payments };
  };
  return { ...node, snapshot, holdSignedCreate, close };
}
