// The one fixture node a completed buyer world and its seller host share. It is the seller tests' replay node (each request in
// `calls`, each node read in `reads`, the serving node's confirmTx answer and reviewed build version) with one applied ledger for
// every signer: each signer reads and must use its own next nonce. It starts the seller host on the production wallet-session
// port with one mnemonic seller for the Listing, the host signer, the port key and the seller-side context producer.
import { createServer as createHttpsServer } from 'node:https';
import { ARTIFACT_SEPARATORS, canonicalize, contentHash, sha256Hex, signComponentArtifact } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { api, ENDPOINT, keyRecordBytes, nodeConnection, ok, replayNode, sellerApproval, setPurchaseAdmission } from '../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs';
import { recordedReads } from '../../packages/dacs-client/test/helpers/tp1-node-fixture.mjs';
import { createSellerWalletSession, mnemonicSigner } from '../../packages/dacs-seller/test/helpers/seller-wallet-session-world.mjs';
import { shippedEvidenceReader } from '../../packages/dacs-seller/test/helpers/shipped-build-evidence.mjs';
import { enrollment } from '../../packages/dacs-seller/test/helpers/kit-wallet-session.mjs';
import { integrityRoleOf, readOnlyRoleOf } from '../../packages/dacs-seller/test/helpers/agent-signing.mjs';
import { fixtureRef } from '../../packages/dacs-seller/test/helpers/local-anchor-fixture.mjs';
import { NOW } from '../../packages/dacs-seller/test/helpers/protocol-fixture.mjs';
import { FIXTURE_ENDPOINT } from '../../packages/dacs-seller/test/helpers/wire-buyer.mjs';
import { fixtureListing } from '../../packages/dacs-seller/test/fixtures/listings.mjs';
import { createOperatorBuyerAccess } from '../../packages/dacs-seller/src/devnet-demo/buyer-access.mjs';
import { verifyAgreementCreateAuthorization } from '../../packages/dacs-seller/src/dacs/commit-on-signature.mjs';
import { BARE_HASH_DOMAIN, signatureDomainFromNetworkInfo, transactionSignatureMessage } from '../../packages/dacs-seller/src/dacs/signature-domain.mjs';
import { verifyTransactionSignature } from '../../packages/dacs-seller/src/dacs/transaction-signature.mjs';
import { createDevnetDemoDeliveryCapability } from '../../packages/dacs-seller/src/devnet-demo/native-delivery.mjs';
import { createDevnetPurchasedReportProducer, isDevnetPurchasedReport } from '../../packages/dacs-seller/src/devnet-demo/deliverable.mjs';
import { kitEndpointProof } from '../../packages/dacs-client/test/helpers/kit-endpoint-proof.mjs';
import { composedKitHost } from './kit-host.mjs';
import { sellerContextProducer } from './seller-context-producer.mjs';

/** The TP-1 label of the approved identity record: the one TP-1 seller authority a shared node may serve. */
export const APPROVED_TP1_SELLER_LABEL = api.tp1AuthorityLabel({ recordDigest: sha256Hex(canonicalize(TP1_APPROVED_IDENTITY_RECORD)) });
/**
 * The receipt fee ceilings of both sides of the completed world. The seller's receipt reserves the price plus both ceilings, and
 * the buyer's handoff needs that reservation to cover the price plus the node's network fee (2 DEM here).
 */
export const WORLD_RECEIPT_FEE_CEILINGS = Object.freeze({ payFeeCeilingOs: '2000000000', anchorFeeCeilingOs: '300007' });
const DEFAULT_SELLER_AUTHORITY = 'TEST-RUN-shared-purchase-node';
const TEST_RUN_LABEL = /^TEST-RUN-[A-Za-z0-9._-]{8,80}$/;
const NODE_AUTHORITY = 'TEST-seller-port';
const AGREEMENT_SOURCE = 'TEST-native-agreement';
// Every applied transaction is in the scripted node's one block.
const APPLIED_BLOCK = 1;
// A balance far above any price and fee of these tests.
const BALANCE_OS = '1000000000000000';
const REPORT_TEXT = 'A report bought through the completed buyer world.';
const SAMPLE_JOB = '0'.repeat(26), SAMPLE_SETTLEMENT = `demos:${'0'.repeat(64)}`;
const reply = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const addressOf = (value) => String(value).replace(/^did:demos:agent:/, '0x').toLowerCase();
const STATE_MEMBERS = 'applied,hashes,nonces';

// Each signer's last applied nonce, as `[address, nonce]` entries sorted by the canonical (lower-case) address.
function laneEntries(applied) {
  const lanes = new Map();
  for (const tx of applied) lanes.set(addressOf(tx.content.from), Math.max(lanes.get(addressOf(tx.content.from)) ?? 0, tx.content.nonce));
  return [...lanes].sort(([a], [b]) => (a < b ? -1 : 1));
}

// The applied transactions of a state `exportState()` wrote, after checking its ordered hashes and nonce lanes are those transactions'.
function appliedOf(state) {
  const applied = state?.applied;
  const valid = state !== null && typeof state === 'object' && Object.keys(state).sort().join() === STATE_MEMBERS && Array.isArray(applied)
    && applied.every((tx) => typeof tx?.hash === 'string' && Number.isSafeInteger(tx.content?.nonce) && typeof tx.content.from === 'string')
    && canonicalize(state.hashes) === canonicalize(applied.map((tx) => tx.hash)) && canonicalize(state.nonces) === canonicalize(laneEntries(applied));
  if (!valid) throw new TypeError('initialState is not a state exportState wrote');
  return applied;
}

/** The seller's Agreement reader over the buyer CREATEs applied on `node`: present only for the writer's own verified CREATE. */
export function agreementAnchorOver(node) {
  const rejected = { disposition: 'rejected' };
  const readNetworkInfo = async () => {
    const response = await node.fetch(node.endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] }) });
    const parsed = await response.json();
    if (parsed?.result !== 200) throw new Error('getNetworkInfo unavailable');
    return parsed.response;
  };
  const readAgreement = async ({ logicalAddress, writer, agreementHash, signedProjection }) => {
    const tx = [...node.applied.values()].find((entry) => entry.content?.data?.[1]?.metadata?.logicalAddress === logicalAddress);
    if (!tx) return { disposition: 'absent' };
    const op = tx.content.data[1];
    let domain;
    try { domain = signatureDomainFromNetworkInfo(await readNetworkInfo()); } catch { return { disposition: 'indeterminate' }; }
    const blockNumber = typeof node.blockOf === 'function' ? node.blockOf(tx) : APPLIED_BLOCK;
    // An included CREATE is judged in the one form its block asks for, as the seller's own readback judges it.
    const form = transactionSignatureMessage(domain, tx.hash, blockNumber) === tx.hash ? BARE_HASH_DOMAIN : domain;
    try { verifyAgreementCreateAuthorization(tx, op.data, logicalAddress, writer, { domain: form }); } catch { return rejected; }
    if (contentHash(op.data) !== agreementHash || (signedProjection != null && signedProjection.hash !== tx.hash)) return rejected;
    return { disposition: 'present', artifact: structuredClone(op.data), ref: fixtureRef(logicalAddress, contentHash(op.data)),
      native: { source: AGREEMENT_SOURCE, evidenceMode: 'TEST-node-readback', nativeAddress: op.storageAddress, txRef: { kind: 'demos', txHash: tx.hash, blockNumber } } };
  };
  return { source: AGREEMENT_SOURCE, readAgreement, readNetworkInfo };
}

// The seller's Listing for `signer`, at the kit's public endpoint, declaring the exact size of the report `produce` makes. Its window
// ends at `notAfter` when given, and otherwise the fixture Listing's own end.
async function oneSellerListing(signer, produce, notAfter) {
  const draft = fixtureListing(signer, { now: NOW, notAfter });
  delete draft.signature;
  draft.seller.publicEndpoint = FIXTURE_ENDPOINT;
  const pin = { listingId: draft.listingId, version: draft.listingVersion, contentHash: contentHash(draft) };
  const sample = produce({ agreement: { jobId: SAMPLE_JOB, listingRef: pin }, listing: draft, settlementId: SAMPLE_SETTLEMENT });
  draft.offering.deliverable.expectedSizeBytes = Buffer.byteLength(canonicalize(sample));
  return signComponentArtifact(draft, ARTIFACT_SEPARATORS.Listing, { signer: signer.claim, algorithm: 'ed25519', sign: signer.signBytes });
}

// The seller port's three publications, all under the node's one seller authority.
function publicationsOf(authority) {
  return {
    settlementPublication: { artifactKind: 'SettlementEvidence', authority, phase: 'pay-dem', phaseIndex: 2, policy: api.DEVNET_SETTLEMENT_POLICY, railId: 'demos-native:DEM' },
    deliveryPublication: { artifactKind: 'Deliverable', authority, phase: 'deliver-storage-program', phaseIndex: 3, policy: api.DEVNET_DELIVERY_POLICY },
    demoArtifactPublication: { authority, policy: api.DEVNET_DEMO_ARTIFACT_POLICY, artifactKinds: [...api.DEVNET_DEMO_ARTIFACT_TYPES] },
  };
}

/**
 * Builds the shared node on `clock` (the kit's NOW by default) serving `sellerAuthority` (a `TEST-RUN-` label by default, or
 * `APPROVED_TP1_SELLER_LABEL`). Loading or building opens nothing; the caller registers `close()`. Members: the replay node's
 * `fetch`, `applied`, `mode`, `calls`, `broadcasts`, `reads` and `reply` (the one test hook); `endpoint`; `sellerAuthority`;
 * `buyerJobs` (job id to buyer address, which the seller's job access reads); `buyerEnrollment` (the host's enrollment source);
 * the read-only slots `sellerPort`, `sellerProducer`, `sellerEndpointProof` and `sellerRoute` of the latest start;
 * `startSellerHost(t, changes?)`; `serve({ key, cert })`; `snapshot()`; `nextNonce(address)`, the nonce that signer's next write
 * must carry; `holdInclusion(hash)` and `releaseInclusion(hash)`, which
 * make the status and by-hash reads of `hash` answer as for a transaction never applied and lift that; `exportState()`, the ledger
 * as `{ nonces, applied, hashes }` (each signer's last nonce by canonical address, the applied signed transactions and their hashes
 * in order); `close()`, which revokes everything the node gave out. `initialState`, a state `exportState()` returned, is applied
 * first.
 * Throws a TypeError for any other `sellerAuthority`, or an `initialState` whose hashes or nonces are not its transactions'.
 */
export function sharedPurchaseNode({ clock = { now: () => NOW }, sellerAuthority = DEFAULT_SELLER_AUTHORITY, initialState, signatureDomain, chainId = 1, enforceSignatureDomain = false } = {}) {
  if (!(typeof sellerAuthority === 'string' && TEST_RUN_LABEL.test(sellerAuthority)) && sellerAuthority !== APPROVED_TP1_SELLER_LABEL) {
    throw new TypeError('sellerAuthority must be a TEST-RUN- label or the approved TP-1 label');
  }
  const loaded = initialState === undefined ? [] : appliedOf(initialState);
  const node = replayNode();
  const appliedBlocks = new Map();
  let currentFork = signatureDomain === undefined ? null : structuredClone(signatureDomain);
  let currentChainId = chainId;
  let currentBlock = APPLIED_BLOCK;
  for (const tx of loaded) { node.applied.set(tx.hash, structuredClone(tx)); appliedBlocks.set(tx.hash, APPLIED_BLOCK); }
  node.blockOf = (tx) => appliedBlocks.get(tx?.hash) ?? APPLIED_BLOCK;
  const buyerJobs = new Map(), buyerEnrollment = enrollment([]), ports = [], heldInclusions = new Set();
  let testReply = null, closed = false, closing = null, port = null, producer = null, endpointProof = null, route = null;
  const nonceOf = (address) => Math.max(0, ...[...node.applied.values()].filter((tx) => addressOf(tx.content.from) === addressOf(address)).map((tx) => tx.content.nonce));
  const currentDomain = () => signatureDomainFromNetworkInfo({ forks: { osDenomination: { activated: true }, signatureDomain: currentFork ?? { activated: false } }, chainId: currentChainId });
  const signatureValidForCurrentDomain = (tx) => {
    const signerAddress = tx?.content?.from_ed25519_address ?? tx?.content?.from;
    return typeof tx?.hash === 'string' && typeof signerAddress === 'string' && tx?.signature?.type === 'ed25519'
      && verifyTransactionSignature({ address: signerAddress, hash: tx.hash, signature: tx.signature.data, domain: currentDomain() });
  };

  // The nonce `address`'s next transaction must carry. A write that does not carry it is refused; only an accepted one advances the lane.
  const nextNonce = (address) => nonceOf(address) + 1;
  const laneRefusal = (row) => {
    const call = row.body?.params[0];
    if (enforceSignatureDomain && call?.extra === 'confirmTx' && !signatureValidForCurrentDomain(call.data)) {
      return reply(ok({ data: { valid: false, message: 'TEST-signature-domain-mismatch', gas_operation: null, transaction: call.data } }));
    }
    if (call?.extra !== 'broadcastTx') return undefined;
    const tx = call.data.response.data.transaction;
    if (enforceSignatureDomain && !signatureValidForCurrentDomain(tx)) return reply({ result: 400, response: 'TEST-signature-domain-mismatch' });
    if (tx.content.nonce !== nextNonce(tx.content.from)) return reply({ result: 400, response: 'TEST-nonce-not-next' });
    appliedBlocks.set(tx.hash, currentBlock);
    return undefined;
  };
  Object.defineProperty(node, 'reply', { enumerable: true, get: () => async (row) => (await testReply?.(row)) ?? laneRefusal(row), set: (value) => { testReply = value; } });

  // The recorded testnet block, holding every applied transaction. A block's timestamp is fixed the first time it is read: a
  // block already created does not move when the world's clock advances, so a receipt taken at its creation still matches.
  const blockStamps = new Map();
  const blockAt = (number) => {
    const answer = JSON.parse(recordedReads.reads.find((read) => read.message === 'getBlockByNumber').rawAnswer);
    const timestamp = blockStamps.get(number) ?? Math.floor(clock.now() / 1000);
    blockStamps.set(number, timestamp);
    Object.assign(answer.response, { number, hash: 'b'.repeat(64) });
    const ordered = [...node.applied.values()].filter((tx) => node.blockOf(tx) === number).map((tx) => tx.hash);
    Object.assign(answer.response.content, { timestamp, previousHash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, ordered_transactions: ordered });
    return answer;
  };
  // The answers the replay node does not give: blocks on the node's clock, each signer's own nonce and a balance.
  const own = (row) => {
    if (row.body === null) return undefined;
    const { message, data } = row.body.params[0];
    // A held hash reads as the scripted node reads a transaction it never applied, while it stays applied.
    if (message === 'getTransactionStatus' && heldInclusions.has(data?.hash)) return reply(ok({ state: 'unknown' }));
    if (message === 'getTxByHash' && heldInclusions.has(data?.hash)) return reply({ result: 400, response: 'error' });
    if (message === 'getNetworkInfo' && currentFork !== null) {
      return reply(ok({ forks: { osDenomination: { activated: true }, signatureDomain: structuredClone(currentFork) }, chainId: currentChainId }));
    }
    if (message === 'getLastBlockNumber' && currentBlock > APPLIED_BLOCK) return reply(ok(currentBlock));
    if (message === 'getBlockByNumber' && data.blockNumber > 0) return reply(blockAt(data.blockNumber));
    if (message === 'getAddressNonce') return reply(ok(nonceOf(data.address)));
    if (message === 'getAddressInfo') return reply(ok({ balance: BALANCE_OS }));
    return undefined;
  };
  const setSignatureDomain = (fork, nextChainId = currentChainId, { nextBlock } = {}) => {
    currentFork = structuredClone(fork);
    currentChainId = nextChainId;
    if (nextBlock !== undefined) currentBlock = nextBlock;
    else if (fork?.activated === true && Number.isSafeInteger(fork.activationHeight) && fork.activationHeight > currentBlock) currentBlock = fork.activationHeight;
  };
  const replayed = node.intercept;
  Object.defineProperty(node, 'intercept', { value: async (row) => (await replayed(row)) ?? own(row), writable: false });

  async function deliveryCapability(t, sellerPort) {
    if (sellerAuthority !== APPROVED_TP1_SELLER_LABEL) return createDevnetDemoDeliveryCapability({ authority: sellerPort.artifactAnchor.authority, anchor: sellerPort.artifactAnchor });
    const connection = await nodeConnection(node);
    t.after(async () => { await connection.owner.close(); });
    const authority = await api.admitTp1Authority(connection.admission);
    if (api.tp1AuthorityLabel(connection.admission.binding) !== sellerAuthority) throw new TypeError('seller evidence binding differs from the node seller authority');
    return createDevnetDemoDeliveryCapability({ authority, binding: connection.admission.binding, anchor: sellerPort.artifactAnchor });
  }

  // The endpoint-proof capability of one start: it signs only the discovery document kitEndpointProof builds, until the start's test ends.
  function proofCapability(t, signer) {
    let open = true;
    t.after(() => { open = false; });
    const assertOpen = () => { if (!open || closed) throw new TypeError('the seller endpoint signer is closed'); };
    const sign = (bytes) => { assertOpen(); return signer.signBytes(bytes); };
    return async (input) => { assertOpen(); return kitEndpointProof({ ...input, signer: { claim: signer.claim, sign } }); };
  }

  /**
   * Starts the seller host on a fresh production port over this node. `changes` replaces host options; its node-only keys are
   * `journalMode` (the port's, 'create' by default), `endpointSigner` (`{ claim, signBytes }`, or null for no endpoint-proof
   * capability) and `listingNotAfter` (the Listing window's end in ms; seven days after NOW by default). Resolves `{ host, dataDirectory, seller: { claim, listing, listingPin } }`; the test's end closes the host.
   */
  async function startSellerHost(t, changes = {}) {
    if (closed) throw new TypeError('the shared node is closed');
    const { journalMode = 'create', endpointSigner, listingNotAfter, ...hostChanges } = changes;
    setPurchaseAdmission('testnet-tp1');
    t.after(() => setPurchaseAdmission('held'));
    const seller = await mnemonicSigner();
    Object.assign(seller, { integritySigner: integrityRoleOf(seller), readOnlyAnswerSigner: readOnlyRoleOf(seller) });
    const deliverableProducer = createDevnetPurchasedReportProducer({ producer: seller.claim, produce: () => REPORT_TEXT });
    const listing = hostChanges.listing ?? await oneSellerListing(seller, deliverableProducer, listingNotAfter);
    const buyerAccess = hostChanges.buyerAccess ?? createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: (jobId) => buyerJobs.get(jobId) ?? null });
    const sellerPort = createSellerWalletSession({ endpoint: ENDPOINT, transportAuthority: NODE_AUTHORITY, fetchImpl: node.fetch, signer: seller, loadKeyRecord: async () => keyRecordBytes(),
      approve: sellerApproval(), approvalMode: 'policy', journalMode, publications: publicationsOf(sellerAuthority), clock,
      readDeploymentEvidence: shippedEvidenceReader({ endpoint: ENDPOINT, clock }), buyerAccess });
    ports.push(sellerPort);
    port = sellerPort;
    const nativeDemDelivery = await deliveryCapability(t, sellerPort);
    producer ??= sellerContextProducer({ now: clock.now, seller });
    const schemaUrl = listing.offering.deliverable.schemaUrl;
    const deliverySchemaVerifier = { schemaUrl, verify: async (input) => (input.schemaUrl === schemaUrl && isDevnetPurchasedReport(input.cleartextPayload, { producer: seller.claim })
      ? { disposition: 'valid' } : { disposition: 'invalid' }) };
    const { host, dataDirectory } = await composedKitHost(t, { walletSession: sellerPort, artifactAnchor: sellerPort.artifactAnchor, nativePaymentEvidence: undefined,
      reconcilePaymentEvidence: undefined, readCommitmentReceipt: sellerPort.readCommitmentReceipt, publishSignedCreates: true, deliverySchemaVerifier, listing, signer: seller,
      newOrdersUntil: listing.validity.notAfter, nativeDemDelivery, deliverableProducer, buyerAccess, demDeliveryContext: producer.capability, sessionAdmission: producer.sessionAdmission, agreementAnchor: agreementAnchorOver(node),
      participantImplementations: buyerEnrollment, receiptFeeCeilings: WORLD_RECEIPT_FEE_CEILINGS, ...hostChanges, delegatedSessions: hostChanges.delegatedSessions ?? true });
    producer.useListing(listing);
    endpointProof = endpointSigner === null ? null : proofCapability(t, endpointSigner ?? seller);
    const started = host.url.startsWith('http://127.0.0.1:') ? Object.freeze({ url: host.url, publicOrigin: host.publicOrigin }) : null;
    route = started;
    t.after(() => { if (route === started) route = null; });
    return { host, dataDirectory: hostChanges.dataDirectory ?? dataDirectory, seller: { claim: seller.claim, listing, listingPin: host.listingPin } };
  }

  /** An HTTPS listener on 127.0.0.1 that answers every request through this node; `seen` counts requests and TLS client errors. */
  async function serve({ key, cert } = {}) {
    if (!key || !cert) throw new TypeError('serve needs a TLS key and certificate');
    const seen = { requests: 0, tlsClientErrors: 0 };
    const server = createHttpsServer({ key, cert }, async (request, response) => {
      seen.requests++;
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      try {
        const answer = await node.fetch(new URL(request.url, ENDPOINT).href, { method: request.method, headers: { 'content-type': 'application/json' },
          ...(body.length ? { body: body.toString('utf8') } : {}) });
        response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json' });
        response.end(Buffer.from(await answer.arrayBuffer()));
      } catch { response.writeHead(502).end(); }
    });
    server.on('tlsClientError', () => { seen.tlsClientErrors++; });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { endpoint: `https://127.0.0.1:${server.address().port}/`, seen, close: () => new Promise((resolve) => server.close(resolve)) };
  }

  /**
   * The ledger now: `{ hashes, creates, payments }`, the hashes of the applied transactions in order; for each applied storage CREATE,
   * `{ hash, from, nonce, artifactKind, logicalAddress }` read from the CREATE's own metadata; and the hashes of the applied native
   * transfers.
   */
  function snapshot() {
    const applied = [...node.applied.values()];
    const creates = applied.filter((tx) => tx.content.data?.[0] === 'storageProgram' && tx.content.data[1]?.operation === 'CREATE_STORAGE_PROGRAM')
      .map((tx) => ({ hash: tx.hash, from: tx.content.from, nonce: tx.content.nonce, artifactKind: tx.content.data[1].metadata?.artifactKind ?? null,
        logicalAddress: tx.content.data[1].metadata?.logicalAddress ?? null }));
    return { hashes: applied.map((tx) => tx.hash), creates, payments: applied.filter((tx) => tx.content.type === 'native').map((tx) => tx.hash) };
  }

  function exportState() {
    const applied = [...node.applied.values()];
    return { nonces: laneEntries(applied), applied: structuredClone(applied), hashes: applied.map((tx) => tx.hash) };
  }

  const close = () => closing ??= (async () => {
    closed = true;
    producer?.close();
    port = null; producer = null; endpointProof = null; route = null;
    for (const sellerPort of ports.splice(0)) await sellerPort.close();
  })();

  Object.defineProperties(node, {
    sellerPort: { enumerable: true, get: () => port },
    sellerProducer: { enumerable: true, get: () => producer },
    sellerEndpointProof: { enumerable: true, get: () => endpointProof },
    sellerRoute: { enumerable: true, get: () => route },
  });
  // A held hash reads as not yet included, whether it is applied before or after the hold; a release lifts it.
  const holdInclusion = (hash) => { heldInclusions.add(hash); };
  const releaseInclusion = (hash) => { heldInclusions.delete(hash); };
  return Object.assign(node, { endpoint: ENDPOINT, sellerAuthority, buyerJobs, buyerEnrollment, startSellerHost, serve, snapshot, exportState, nextNonce, holdInclusion, releaseInclusion,
    setSignatureDomain, close });
}
