import { onWindowDeployment } from './order-deployment.mjs';
// Unshipped test helper: the production seller host, started by startSellerHost over the registered wallet-session port on the
// client's scripted node, and a buyer that drives its jobs over loopback HTTP. The host takes the port and its own anchor handle
// and no payment-evidence pair, so it runs its production branch. One seller key, the port's, signs everything: the host's three
// signer roles, the Listing and its identity bundle, the Vet provider's records and the deliverable producer's claim. A publish
// trace and an address observer watch the node, the approvals and the transaction signatures from before the port is built.
//
// Three test inputs stand in for chain facts the scripted node cannot give. The buyer's Agreement reads back as the test buyer
// anchored it. The Listing revocation check is the port's own, except that its answer for a missing marker reads as an active
// Listing: the port's check answers only revoked or unavailable, because the scripted node proves no marker absent. And the
// port's demo artifact publication also declares SettlementEvidence, so the seller publishes its delivery evidence.
import { nativeSendEdits } from '../../../../test/helpers/node-transaction-answer.mjs';
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { join } from 'node:path';
import DatabaseSync from 'better-sqlite3';
import { canonicalize, contentHash, createFixedPriceAgreementSignatureContribution, createFixedPriceAgreementSigningPlan, deriveFixedPriceAgreement,
  finalityCommitmentAddress, finalizeFixedPriceAgreementContributions, fixedPriceAgreementLogicalAddress, sha256Hex } from '@kynesyslabs/dacs';
import { ENDPOINT, T0, blockAfterPayments, jsonResponse, keyRecordBytes, ok, privateDataDirectory, replayNode, sellerApproval, sellerPublications, setPurchaseAdmission } from './seller-node-wallet-world.mjs';
import { createPublishTrace } from './seller-publish-trace.mjs';
import { RECEIPT_FEE_CEILINGS, buyer } from './protocol-fixture.mjs';

const { DACS_SELLER_HTTP_PATHS: PATHS } = await import('@kynesyslabs/dacs/wire');
const { createSellerWalletSession, portOptions } = await import('./seller-wallet-session-world.mjs');
const { integrityRoleOf, readOnlyRoleOf } = await import('./agent-signing.mjs');
const { enrollment } = await import('./kit-wallet-session.mjs');
const { proxyListener } = await import('./listener-host.mjs');
const { FIXTURE_ENDPOINT, wireBuyer } = await import('./wire-buyer.mjs');
const { hostBuyer } = await import('./host-context-client.mjs');
const { agreementCreateProjection } = await import('./agreement-create-projection.mjs');
const { railSteward } = await import('./rail-authority-fixture.mjs');
const { KIT_TP1_VET_MODE, startSellerHost } = await import('../../src/host.mjs');
const { isSellerWalletSession } = await import('../../src/devnet-demo/seller-wallet-session.mjs');
const { createDevnetDemoAgreementContextProvider } = await import('../../src/devnet-demo/agreement-context.mjs');
const { createDevnetDemoDeliveryCapability } = await import('../../src/devnet-demo/native-delivery.mjs');
const { createDevnetPurchasedReportProducer } = await import('../../src/devnet-demo/deliverable.mjs');
const { createOperatorBuyerAccess } = await import('../../src/devnet-demo/buyer-access.mjs');
const { openPartyVetStore } = await import('../../src/devnet-demo/party-vet-store.mjs');
const { createDemDeliveryContext } = await import('../../src/dacs/dem-delivery-context-consumer.mjs');
const { SellerAgentError } = await import('../../src/dacs/seller-agent.mjs');
const { addressForClaim } = await import('../../src/dacs/demos-claims.mjs');
const { attachIdentityPresentation, attachListingSignature, buildListingDraft, buildUnsignedIdentityBundle, listingSigningMessage } = await import('../../src/dacs/listing.mjs');
const { NATIVE_PAYMENT_EVIDENCE } = await import('../../src/dacs/native-payment-evidence-consumer.mjs');
const { contributionVerifier } = await import('../../src/dacs/purchase-protocol.mjs');
const { SELLER_STATE_SIGNING_DOMAIN } = await import('../../src/dacs/seller-durable-state.mjs');
const { contestSettlement } = await import('./settlement-contest.mjs');

/** The receipt fee ceilings the host world's seller declares: the protocol fixture's frozen `RECEIPT_FEE_CEILINGS`. */
export const HOST_RECEIPT_FEE_CEILINGS = RECEIPT_FEE_CEILINGS;

const CONTEXT_AUTHORITY = 'TEST-seller-session-host-world';
const AGREEMENT_SOURCE = 'TEST-seller-session-host-world/agreement';
const PRICE_DEM = '2.5';
const LISTING_LEAD_MS = 60_000;
const PRESENTATION_LEAD_MS = 1000;
// Generated job ids: this stem and a six-digit sequence, a canonical job id.
const JOB_STEM = '01J8N4YV7YVYQ4DB7M8T';
// The lanes a job is driven through, in order. The one payment request makes both the Deliverable and the delivery evidence.
const LANES = Object.freeze(['commitment', 'deliverable', 'evidence']);
// Each shared transfer is included in its own block from this number on; the seller's authority reads ask for blocks 0 and 1 only.
const FIRST_PAYMENT_BLOCK = 7;
const TRANSFER_READS = new Set(['getTransactionStatus', 'getTxByHash']);
const AUTHORITY_MESSAGES = new Set(['getBlockByNumber', 'getNetworkInfo']);
const EFFECT_EVENTS = new Set(['sign', 'approve', 'settle', 'node:confirmTx', 'node:broadcastTx']);
const HOLD_ENDINGS = Object.freeze(['broadcast', 'refusal']);
const CLAIM_PREFIX = 'did:demos:agent:';

// The seller's signed Listing over `signer` (`{ claim, signBytes }`), sized for the report `produce` makes.
function sellerListing(signer, produce, deadlineSecAfterCommit, priceDem = PRICE_DEM) {
  const signWallet = (message) => `0x${signer.signBytes(Buffer.from(message)).toString('hex')}`;
  const unsigned = buildUnsignedIdentityBundle({ address: addressForClaim(signer.claim), presentedAt: T0 - PRESENTATION_LEAD_MS, sessionSeed: 'seller-session-host-world' });
  const draft = buildListingDraft({ identityBundle: attachIdentityPresentation(unsigned, signWallet(unsigned.message)), displayName: 'Session host seller',
    publicEndpoint: FIXTURE_ENDPOINT, listingId: 'seller-session-host-world', listingVersion: 1, title: 'Session host report',
    description: 'A paid report from the seller session host world.', category: 'services.market-report', tags: ['session'], priceDem, deadlineSecAfterCommit, notBefore: T0 - LISTING_LEAD_MS });
  delete draft.offering.deliverable.schemaUrl;
  const listingRef = { listingId: draft.listingId, version: draft.listingVersion, contentHash: contentHash(draft) };
  const sample = produce({ agreement: { jobId: '0'.repeat(26), listingRef }, listing: draft, settlementId: `demos:${'0'.repeat(64)}` });
  draft.offering.deliverable.expectedSizeBytes = Buffer.byteLength(canonicalize(sample));
  return attachListingSignature(draft, signWallet(listingSigningMessage(draft)));
}

// The buyer's Agreement readback: present for an Agreement the test buyer anchored in `anchored` (logical address to Agreement).
const agreementReadback = (anchored) => Object.freeze({ source: AGREEMENT_SOURCE, readAgreement: async ({ logicalAddress }) => {
  if (!anchored.has(logicalAddress)) return { disposition: 'absent', reason: 'TEST no Agreement is anchored' };
  const artifact = structuredClone(anchored.get(logicalAddress));
  return { disposition: 'present', artifact, ref: { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash: contentHash(artifact) },
    native: { source: AGREEMENT_SOURCE, evidenceMode: 'TEST-scripted', nativeAddress: 'TEST-native-agreement', txRef: { kind: 'demos', txHash: 'c3'.repeat(32), blockNumber: 1 } } };
} });

// What the port's revocation check reports for a Listing whose marker the node does not hold: no read, because the scripted node
// proves no absence.
const MARKER_NOT_HELD = 'name-index-miss';

/**
 * The port's admission reads, with its revocation check run as it is and only its answer for a missing marker read as an active
 * Listing at the seller's clock. A marker the check finds, and any other failure of it, come back unchanged.
 */
export const listingAdmissionOver = (port, now) => ({ ...port.sessionAdmission,
  readRevocationSurfaces: async (...inputs) => (await port.sessionAdmission.readRevocationSurfaces(...inputs)).map((surface) => (
    surface.status === 'active' && surface.readStatus === 'unavailable' && surface.readFailureReason === MARKER_NOT_HELD
      ? { kind: 'catalog', status: 'active', readStatus: 'ok', catalogObservedAt: now() } : surface)) });

// The demo artifact publication of the seller fixtures, also declaring SettlementEvidence.
function publicationsWithEvidence() {
  const publications = sellerPublications(), { demoArtifactPublication } = publications;
  return { ...publications, demoArtifactPublication: { ...demoArtifactPublication, artifactKinds: [...demoArtifactPublication.artifactKinds, 'SettlementEvidence'] } };
}

// The node's replies, asked in order until one answers; `add(reply, { first })` returns its removal.
function replyChain(node) {
  const prior = node.reply, replies = [];
  node.reply = async (row) => {
    for (const reply of [...replies]) {
      const answer = await reply(row);
      if (answer) return answer;
    }
    return prior?.(row);
  };
  return { add: (reply, { first = false } = {}) => { replies[first ? 'unshift' : 'push'](reply); return () => replies.splice(replies.indexOf(reply), 1); },
    restore: () => { node.reply = prior; } };
}

/** The buyer's paid state that outlives one host world: its transfers (as the node answers them) and each job's commitment evidence.
 * `saved` (an earlier paid state's `saved()`, JSON) opens it with that state's transfers and evidence, for a host in another process. */
export function paidState(saved = null) {
  const evidence = new Map((saved?.evidence ?? []).map(([jobId, files]) => [jobId, mapValues(files, (text) => Buffer.from(text, 'base64'))]));
  const payments = paymentFixture(saved?.payments);
  return { payments, evidence, saved: () => ({ payments: payments.saved(), evidence: [...evidence].map(([jobId, files]) => [jobId, mapValues(files, (bytes) => Buffer.from(bytes).toString('base64'))]) }) };
}
const mapValues = (object, change) => Object.fromEntries(Object.entries(object).map(([key, value]) => [key, change(value)]));

// The buyer's shared transfers, each answered on the node by its hash and its own block; `saved` holds an earlier fixture's `saved()`.
function paymentFixture(saved = null) {
  const transfers = new Map(saved?.transfers ?? []), blocks = new Map(saved?.blocks ?? []);
  const callOf = (row) => row.body?.params?.[0] ?? {};
  // The node's other blocks and these name each other's hashes.
  let blockHash;
  const joinBlocks = (node) => {
    const others = node.blockHash;
    node.blockHash = blockHash = (number) => (blocks.has(number) ? sha256Hex(`TEST-payment-block:${number}`) : others(number));
  };
  const isPaymentRead = (row) => {
    const { message, data } = callOf(row);
    return message === 'getBlockByNumber' ? blocks.has(data?.blockNumber) : TRANSFER_READS.has(message) && transfers.has(data?.hash);
  };
  const answer = (row) => {
    const { message, data } = callOf(row);
    if (message === 'getBlockByNumber') {
      const block = blocks.get(data?.blockNumber);
      return block && jsonResponse(ok({ number: block.number, status: 'confirmed', hash: blockHash(block.number),
        content: { timestamp: block.includedAt / 1000, previousHash: blockHash(block.number - 1), ordered_transactions: [block.txHash] }, validation_data: { simulated: true } }));
    }
    const transfer = TRANSFER_READS.has(message) ? transfers.get(data?.hash) : undefined;
    if (!transfer) return undefined;
    return jsonResponse(ok(message === 'getTransactionStatus' ? { state: 'included', blockNumber: transfer.blockNumber } : structuredClone(transfer)));
  };
  // One buyer transfer to `payee` for `amountOs`, included at `includedAt` (whole seconds) in a new block.
  const include = ({ payee, amountOs, includedAt }) => {
    const blockNumber = FIRST_PAYMENT_BLOCK + blocks.size;
    const content = { type: 'native', from: buyer.address, from_ed25519_address: buyer.address, to: payee, amount: amountOs,
      data: ['native', { nativeOperation: 'send', args: [payee, amountOs] }], nonce: transfers.size + 1, timestamp: includedAt,
      gcr_edits: nativeSendEdits({ payer: buyer.address, payee, amount: amountOs }) };
    const txHash = sha256Hex(JSON.stringify(content));
    transfers.set(txHash, { hash: txHash, content, signature: { type: 'ed25519', data: buyer.signBytes(Buffer.from(txHash)).toString('hex') }, status: 'confirmed', blockNumber });
    blocks.set(blockNumber, { number: blockNumber, includedAt, txHash });
    return txHash;
  };
  return { isPaymentRead, answer, include, joinBlocks, saved: () => ({ transfers: [...transfers], blocks: [...blocks] }) };
}

// Records each request of `node` before the hooks it replaces see it: `{ readIndex, message, kept, txHash, logicalAddress, row }`, where
// `kept` is false for a payment read, and `txHash` and `logicalAddress` are read from a confirmTx's or broadcastTx's transaction (else
// null). `listeners` are told of each record as it is made; `restore()` puts back the replaced hook.
function observeAddresses(node, isPaymentRead) {
  const replaced = node.intercept, records = [], listeners = new Set();
  node.intercept = (row) => {
    const call = row.body?.params?.[0];
    if (call) {
      const transaction = call.extra === 'confirmTx' ? call.data : call.extra === 'broadcastTx' ? call.data?.response?.data?.transaction : undefined;
      const logicalAddress = transaction?.content?.data?.[1]?.metadata?.logicalAddress;
      const record = { readIndex: records.length + 1, message: call.message || call.extra, kept: !isPaymentRead(row), row,
        txHash: typeof transaction?.hash === 'string' ? transaction.hash : null, logicalAddress: typeof logicalAddress === 'string' ? logicalAddress : null };
      records.push(record);
      for (const listener of [...listeners]) listener(record);
    }
    return replaced(row);
  };
  return { records, listeners, restore: () => { node.intercept = replaced; } };
}

const isAuthorityRead = (record) => record.kept && AUTHORITY_MESSAGES.has(record.message);
const isEffect = (event) => EFFECT_EVENTS.has(event);

// One hold of the kit's final authority read of a CREATE at `logicalAddress`: after that CREATE's confirmTx it counts the kept node
// requests, of any kind, and parks the reply to the one at `calibration.index`. `release({ ending })` un-parks it and runs the self-check.
function parkedRead({ logicalAddress, calibration: { index, length }, addresses, trace, assertTraceTie }) {
  let confirm = null, target = null, check = null, checked = null, ending = null, unpark, reach, refuse;
  const counted = [], further = [];
  const parked = new Promise((resolve) => { unpark = resolve; });
  const reached = new Promise((resolve, reject) => { reach = resolve; refuse = reject; });
  const tracePosition = (record) => {
    const ordinal = addresses.records.filter((entry) => entry.kept).indexOf(record);
    return trace.events().map((event, at) => (event.startsWith('node:') ? at : -1)).filter((at) => at >= 0)[ordinal];
  };
  const afterTarget = (record) => check?.(record);
  const select = (record) => {
    if (confirm === null) { if (record.message === 'confirmTx' && record.logicalAddress === logicalAddress) confirm = record; return; }
    if (!record.kept) return;
    counted.push(record);
    if (counted.length < index) return;
    addresses.listeners.delete(select);
    if (record.message !== 'getBlockByNumber' || counted[index - 2]?.message !== 'getNetworkInfo') {
      refuse(new TypeError(`authority read ${index} after the confirmTx of ${logicalAddress} is not a getBlockByNumber after the getNetworkInfo`));
      return;
    }
    target = record;
    addresses.listeners.add(afterTarget);
    reach({ logicalAddress, txHash: confirm.txHash, index });
  };
  addresses.listeners.add(select);
  const reply = (row) => (row === target?.row ? parked.then(() => undefined) : undefined);
  // The self-check of one released hold: resolves when its declared ending holds, rejects naming the failed step.
  const selfCheck = () => new Promise((resolve, reject) => {
    const done = () => { check = null; resolve({ ending, index, length }); };
    const fail = (step) => { check = null; reject(new TypeError(`the hold of ${logicalAddress} failed step ${step}`)); };
    const lastRead = () => further.at(-1) ?? target;
    check = (record) => {
      if (record.message === 'confirmTx' || (record.message === 'broadcastTx' && record.logicalAddress !== logicalAddress)) return fail('3: another CREATE was sent first');
      if (record.message === 'broadcastTx') {
        if (ending === 'refusal') return fail('3: the CREATE was sent although its ending is a refusal');
        if (further.length !== length - 1) return fail(`4: ${further.length + 1} authority reads reached the broadcastTx, the control had ${length}`);
        if (trace.events().slice(tracePosition(lastRead()) + 1).some(isEffect)) return fail('3: another effect came before the broadcastTx');
        return done();
      }
      if (!isAuthorityRead(record)) return undefined;
      if (record.message === 'getNetworkInfo') return fail('2: a getNetworkInfo followed the held read');
      if (further.length === length - 1) return fail('1: more getBlockByNumber reads followed the held read than in the control');
      further.push(record);
      return ending === 'refusal' && further.length === length - 1 ? done() : undefined;
    };
    if (ending === 'refusal' && length === 1) done();
  });
  const release = ({ ending: requested = 'broadcast' } = {}) => {
    if (!HOLD_ENDINGS.includes(requested)) throw new TypeError(`a hold ends with 'broadcast' or 'refusal', not ${String(requested)}`);
    if (checked) return checked;
    if (target === null) throw new TypeError(`the hold of ${logicalAddress} has not reached its read`);
    assertTraceTie();
    ending = requested;
    checked = selfCheck();
    unpark();
    return checked;
  };
  // Cleanup: un-park, and fail when a CREATE whose hold was released with a refusal was sent all the same.
  const end = () => {
    addresses.listeners.delete(select);
    addresses.listeners.delete(afterTarget);
    unpark();
    if (ending === 'refusal' && addresses.records.some((record) => record.message === 'broadcastTx' && record.logicalAddress === logicalAddress)) {
      throw new TypeError(`${logicalAddress} was sent although its hold was released with a refusal`);
    }
  };
  return { reached, release, reply, end };
}

// The positive `{ index, length }` a caller passed as a hold's calibration.
function checkedCalibration(calibration) {
  const positive = (value) => Number.isSafeInteger(value) && value > 0;
  if (!positive(calibration?.index) || !positive(calibration?.length)) throw new TypeError('a calibration is { index, length } with both positive integers');
  return { index: calibration.index, length: calibration.length };
}

// The world's authority holds over the address observer, the trace and the node's reply chain.
function authorityHolds({ addresses, trace, replies }) {
  const armed = new Set(), holds = [];
  const assertTraceTie = () => {
    const observed = addresses.records.filter((record) => record.kept).map((record) => `node:${record.message}`);
    const traced = trace.events().filter((event) => event.startsWith('node:'));
    if (observed.length !== traced.length || observed.some((event, at) => event !== traced[at])) throw new TypeError('trace and address observer disagree');
  };
  const noWindow = (logicalAddress) => new TypeError(`${logicalAddress} has no completed unheld window in this world; pass a calibration measured on that lane's unchanged control in another fresh world`);
  function authorityCalibration(logicalAddress) {
    if (armed.has(logicalAddress)) throw new TypeError(`${logicalAddress} was held in this world, so its window is not an unchanged control`);
    assertTraceTie();
    const { records } = addresses;
    const confirm = records.findIndex((record) => record.message === 'confirmTx' && record.logicalAddress === logicalAddress);
    const broadcast = confirm < 0 ? -1 : records.findIndex((record, at) => at > confirm && record.message === 'broadcastTx' && record.logicalAddress === logicalAddress
      && record.txHash === records[confirm].txHash);
    if (broadcast < 0) throw noWindow(logicalAddress);
    const window = records.slice(confirm + 1, broadcast);
    if (window.some((record) => ['confirmTx', 'broadcastTx'].includes(record.message) && record.logicalAddress !== logicalAddress)) {
      throw new TypeError(`another CREATE's request is inside the window of ${logicalAddress}`);
    }
    const kept = window.filter((record) => record.kept), messages = kept.map((record) => record.message), last = messages.lastIndexOf('getNetworkInfo');
    if (last < 0 || !messages.slice(0, last).includes('getBlockByNumber')) throw new TypeError(`no qualification is installed in the window of ${logicalAddress}`);
    if (messages[last + 1] !== 'getBlockByNumber') throw new TypeError(`no kit authority read follows the last getNetworkInfo in the window of ${logicalAddress}`);
    return { index: last + 2, length: kept.slice(last + 1).filter(isAuthorityRead).length };
  }
  function holdAuthority({ logicalAddress, calibration } = {}) {
    const controlRan = calibration === undefined;
    const measured = controlRan ? authorityCalibration(logicalAddress) : checkedCalibration(calibration);
    if (armed.has(logicalAddress)) throw new TypeError(`${logicalAddress} already has a hold in this world`);
    armed.add(logicalAddress);
    const hold = parkedRead({ logicalAddress, calibration: measured, addresses, trace, assertTraceTie });
    hold.removeReply = replies.add(hold.reply, { first: true });
    holds.push(hold);
    return { reached: hold.reached, release: hold.release, calibration: measured, controlRan };
  }
  // Un-parks every hold, removes their replies, then throws the first refusal-ending violation.
  const endAll = () => {
    const failures = [];
    for (const hold of holds) { try { hold.end(); } catch (error) { failures.push(error); } finally { hold.removeReply(); } }
    if (failures.length > 0) throw failures[0];
  };
  return { holdAuthority, authorityCalibration, endAll };
}

/**
 * B's deferred payment barrier, made before the world and given to it as `afterPaymentObservation`. `arm(jobId)` picks the one
 * job it holds; that job's payment claim resolves `entered` with `{ jobId, txHash }` once the production consumer's observation
 * returned, then waits until `release()`. Every other job passes at once. `t.after` releases it. Throws a TypeError for a second arm.
 */
export function createPaymentBarrier(t) {
  let armed = null, enter, open;
  const entered = new Promise((resolve) => { enter = resolve; });
  const opened = new Promise((resolve) => { open = resolve; });
  t.after(() => open());
  return Object.freeze({
    afterPaymentObservation: async ({ jobId, txHash }) => {
      if (jobId !== armed) return;
      enter({ jobId, txHash });
      await opened;
    },
    arm: (jobId) => {
      if (armed !== null) throw new TypeError('the payment barrier is already armed');
      armed = jobId;
    },
    entered,
    release: () => open(),
  });
}

const sellerStatePath = (dataDirectory) => join(dataDirectory, 'seller', 'seller-state.sqlite');
const transportStorePath = (dataDirectory) => join(dataDirectory, 'transport', 'transport.sqlite');

// The payload of a signed seller-state envelope, once its signature verifies for `seller`'s key.
function verifiedPayload(value, seller) {
  const { payload, signature } = JSON.parse(value);
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(seller.slice(CLAIM_PREFIX.length), 'hex').toString('base64url') }, format: 'jwk' });
  assert.ok(verify(null, Buffer.from(SELLER_STATE_SIGNING_DOMAIN + canonicalize(payload)), key, Buffer.from(signature, 'base64url')), 'the seller-state row is signed by the seller');
  return payload;
}

// A frame of the CREATE pass's own authorization check (`currentAuthorizationFor`), which runs the job's checks right before a
// CREATE is signed and sent. The answer builders and the routes never call through it.
const CREATE_CHECK_FRAME = /create-pass\.mjs:\d+:\d+/;

/**
 * Records the code and message of every SellerAgentError built inside a CREATE pass's authorization check from this call until
 * `stop()` or the end of `t`, in order. The journals and the routes keep an uncertain outcome for a CREATE refused after its
 * confirmTx (`outcome_unknown`) and no cause, so the cause is read where the check itself refuses. An error the seller builds
 * elsewhere while the CREATE ends, as its answer builder does, is not recorded. Returns `{ refusals, stop }`; `stop()` ends the
 * recording and returns the list.
 */
export function recordCreateCheckRefusals(t) {
  const refusals = [], { prototype } = SellerAgentError, limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 100;
  Object.defineProperty(prototype, 'code', { configurable: true, set(code) {
    Object.defineProperty(this, 'code', { value: code, writable: true, configurable: true, enumerable: true });
    if (CREATE_CHECK_FRAME.test(this.stack)) refusals.push({ code, message: this.message });
  } });
  const stop = () => { delete prototype.code; Error.stackTraceLimit = limit; return refusals; };
  t.after(stop);
  return { refusals, stop };
}

// The `seller_settlements` row of `settlementId` in the host's seller state, its signed envelope verified for `seller`, or null.
function readSettlementRow(dataDirectory, seller, settlementId) {
  const db = new DatabaseSync(sellerStatePath(dataDirectory), { readonly: true });
  try {
    const row = db.prepare('SELECT job, value FROM seller_settlements WHERE id = ?').get(settlementId);
    if (row === undefined) return null;
    const payload = verifiedPayload(row.value, seller);
    assert.deepEqual([payload.kind, payload.id, payload.seller, payload.body.job], ['settlement', settlementId, seller, row.job], 'the settlement row names its own settlement and job');
    return { job: payload.body.job, contested: payload.body.contested === true,
      claims: payload.body.claims.map(({ jobId, phaseIndex, claim }) => ({ jobId, phaseIndex, hasClaimBody: claim !== undefined && claim !== null })) };
  } finally { db.close(); }
}

// The number of `kit_reservations` rows of `jobId` in the host's transport store: one per request the accounting charged.
function countReservations(dataDirectory, jobId) {
  const db = new DatabaseSync(transportStorePath(dataDirectory), { readonly: true });
  try { return db.prepare('SELECT count(*) AS rows FROM kit_reservations WHERE jobId = ?').get(jobId).rows; } finally { db.close(); }
}

// Runs `work(db)` on a second, writing connection to the store at `path`, closed after it. The three moves below are test-only
// state changes a real caller's check reads; each is one statement, made once while that caller's CREATE is held.
function onSecondConnection(path, work) {
  const db = new DatabaseSync(path);
  try { return work(db); } finally { db.close(); }
}

// Replaces the owner of `jobId`'s seller-state lock row, so the seller's own fence no longer finds its holder there.
function replaceJobOwner(dataDirectory, jobId) {
  const changed = onSecondConnection(sellerStatePath(dataDirectory), (db) => db.prepare("UPDATE seller_locks SET owner = 'TEST-replaced' WHERE job = ?").run(jobId).changes);
  if (changed !== 1) throw new TypeError(`job ${jobId} has no seller-state lock row to replace`);
}

// The session field each lane's CREATE pass binds as its revision.
const BOUND_FIELD = Object.freeze({ commitment: ['agreementHash'], deliverable: ['deliveryAdapter', 'deliveryBinding', 'payloadHash'], evidence: ['deliveryEvidenceWork', 'evidenceHash'] });

// Re-signs `jobId`'s `seller_jobs` row with only `lane`'s bound hash changed, keeping the row's SQL and body revisions; reads the row
// back and verifies it. Returns `{ before, after }`, the old and new hash. A function as `lane` edits the stored session itself
// instead, and the call resolves undefined.
function replaceSignedJobRevision({ dataDirectory, seller, integritySigner }, jobId, lane) {
  const path = BOUND_FIELD[lane];
  if (path === undefined && typeof lane !== 'function') throw new TypeError(`the bound revision of lane ${String(lane)} is unknown; use commitment, deliverable, evidence or a function that edits the session`);
  return onSecondConnection(sellerStatePath(dataDirectory), (db) => {
    const read = () => db.prepare('SELECT revision, value FROM seller_jobs WHERE job = ?').get(jobId);
    const row = read();
    if (row === undefined) throw new TypeError(`job ${jobId} has no seller_jobs row`);
    const payload = verifiedPayload(row.value, seller);
    let result;
    if (path === undefined) {
      lane(payload.body.session);
    } else {
      const holder = path.slice(0, -1).reduce((at, key) => at?.[key], payload.body.session), field = path.at(-1);
      const before = holder?.[field];
      if (!/^[0-9a-f]{64}$/.test(before ?? '')) throw new TypeError(`job ${jobId} has no 64-hex ${path.join('.')} to move`);
      holder[field] = sha256Hex(`TEST-moved:${before}`);
      result = { before, after: holder[field] };
    }
    const signature = Buffer.from(integritySigner.sign(Buffer.from(SELLER_STATE_SIGNING_DOMAIN + canonicalize(payload)))).toString('base64url');
    const changed = db.prepare('UPDATE seller_jobs SET value = ? WHERE job = ? AND revision = ? AND value = ?').run(JSON.stringify({ payload, signature }), jobId, row.revision, row.value).changes;
    if (changed !== 1) throw new TypeError(`job ${jobId}'s seller_jobs row changed before the move`);
    const stored = read();
    assert.deepEqual([stored.revision, canonicalize(verifiedPayload(stored.value, seller))], [row.revision, canonicalize(payload)], 'the moved row reads back signed, with its revision kept');
    assert.equal(payload.body.revision, row.revision, 'the moved body keeps the row\'s revision');
    return result;
  });
}

// Increments the revision of `jobId`'s running K1 admission row, in its column and its record, leaving the attempt and its fence.
// Returns `{ oldRev, newRev, attempt, state }` as read back.
function replaceK1Revision(dataDirectory, jobId) {
  return onSecondConnection(transportStorePath(dataDirectory), (db) => {
    const read = () => db.prepare('SELECT rev, record FROM kit_context_admissions WHERE jobId = ?').get(jobId);
    const row = read(), record = row && JSON.parse(row.record);
    if (record?.state !== 'running' || record.rev !== row.rev) throw new TypeError(`job ${jobId} has no running K1 admission row`);
    const changed = db.prepare('UPDATE kit_context_admissions SET rev = ?, record = ? WHERE jobId = ? AND record = ?')
      .run(record.rev + 1, JSON.stringify({ ...record, rev: record.rev + 1 }), jobId, row.record).changes;
    if (changed !== 1) throw new TypeError(`job ${jobId}'s K1 admission row changed before the move`);
    const stored = JSON.parse(read().record);
    assert.deepEqual([stored.attempt, stored.attemptFence], [record.attempt, record.attemptFence], 'the move keeps the K1 attempt and its fence');
    return { oldRev: record.rev, newRev: stored.rev, attempt: stored.attempt, attemptFence: stored.attemptFence, state: stored.state };
  });
}

// The buyer's jobs over HTTP: `runTo(lane, { jobId })` starts a job and drives it to `lane`, `repeatCommit(jobId)` sends a job's
// commit request again, `payShared(jobs)` includes one transfer for the jobs, and each job handle's `runTo(lane)` drives it on.
async function jobDriver({ host, listing, signer, now, port, anchored, payments, addresses, evidence }) {
  const states = new Map();
  let sequence = 0;
  const http = await hostBuyer(host, listing, { buyer, seller: signer, clock: now });
  const wire = await wireBuyer({ buyer: { claim: buyer.claim, sign: buyer.signBytes }, seller: signer, listingPin: host.listingPin, clock: now,
    publicEndpoint: listing.seller.publicEndpoint, readCommitmentReceipt: port.readCommitmentReceipt, evidenceFor: async (path, jobId) => (path === PATHS.payments ? evidence.get(jobId) : {}) });
  const send = async (path, state, body) => {
    const answer = await http.post(path, await wire.signRequest(path, body, { jobId: state.jobId, agreementHash: state.agreementHash }));
    return { status: answer.status, body: answer.body, signed: answer.signed };
  };
  const refused = (step, answer) => Object.assign(new Error(`TEST the ${step} was refused: ${answer.status} ${answer.text ?? JSON.stringify(answer.body)}`),
    { answer: { status: answer.status, body: answer.body } });
  const commitRequest = async (state) => {
    state.commitSent = true;
    const outcome = await send(PATHS.commitments, state, { jobId: state.jobId });
    if (outcome.body.status === 'committed') state.committed = true;
    return outcome;
  };
  // The early commit request of a host with commitment on signature: the Agreement and the buyer's signed CREATE of it.
  const signatureRequest = (state) => send(PATHS.commitmentSignature, state, { jobId: state.jobId, agreement: state.agreement, signedProjection: agreementCreateProjection(state.agreement) });
  // Challenge, context, proposal and the buyer's Agreement anchoring, then the commit request (`onSignature`: the early one; `agreeOnly`:
  // none, resolving null); resolves the commit answer.
  async function commit(state, { onSignature, agreeOnly }) {
    const issued = await http.challenge(state.jobId);
    if (issued.status !== 200) throw refused('challenge', issued);
    const context = await http.context(state.jobId, issued.body.sessionNonce);
    if (context.status !== 200) throw refused('context request', context);
    const { input, scope } = context.body.value, plan = createFixedPriceAgreementSigningPlan(deriveFixedPriceAgreement(input));
    state.amountOs = scope.price.amountOs;
    const buyerContribution = await createFixedPriceAgreementSignatureContribution(plan, 'buyer', { party: buyer.claim, algorithm: 'ed25519', sign: buyer.signBytes });
    const material = { proposalVersion: '1', plan, buyerContribution }, proposal = { ...material, proposalHash: sha256Hex(canonicalize(material)) };
    state.agreementHash = plan.agreementHash;
    state.transportIdentity = { jobId: state.jobId, planHash: plan.planHash, agreementHash: plan.agreementHash, buyer: buyer.claim, seller: signer.claim, proposalHash: proposal.proposalHash };
    const proposed = await send(PATHS.proposals, state, { proposal, buyerIdentityBundle: input.buyer.identityBundle, transportIdentity: state.transportIdentity });
    if (proposed.body.disposition !== 'complete') throw refused('proposal', proposed);
    state.agreement = await finalizeFixedPriceAgreementContributions(plan, [buyerContribution, proposed.body.contribution], contributionVerifier);
    anchored.set(fixedPriceAgreementLogicalAddress(state.jobId), state.agreement);
    if (agreeOnly) return null;
    return onSignature ? signatureRequest(state) : commitRequest(state);
  }
  async function advance(state, lane, commitOptions) {
    const at = LANES.indexOf(lane);
    if (at < 0) throw new TypeError(`unknown lane ${String(lane)}`);
    if (at < state.reached) throw new TypeError(`job ${state.jobId} is already past the ${lane} lane`);
    if (at > 0 && !state.txHash) throw new TypeError(`job ${state.jobId} reaches the ${lane} lane only after payShared included its transfer`);
    state.reached = at;
    if (at > 0) return send(PATHS.payments, state, { jobId: state.jobId, txHash: state.txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
    return state.agreement ? commitRequest(state) : commit(state, commitOptions);
  }
  const handle = (state) => Object.freeze({ jobId: state.jobId, runTo: (lane) => advance(state, lane, {}) });
  async function runTo(lane, { jobId = `${JOB_STEM}${String(++sequence).padStart(6, '0')}`, onSignature = false, agreeOnly = false } = {}) {
    if (!states.has(jobId)) states.set(jobId, { jobId, reached: -1 });
    const state = states.get(jobId);
    return { job: handle(state), outcome: await advance(state, lane, { onSignature, agreeOnly }) };
  }
  // The commitment a payment request carries: the record and receipt the port reads back, and the CREATE that wrote them.
  async function commitmentEvidence(state) {
    const logicalAddress = finalityCommitmentAddress(state.jobId);
    const read = await port.artifactAnchor.readRetained({ logicalAddress, artifactKind: 'FinalityCommitmentRecord' });
    assert.equal(read.status, 'present', `the commitment of ${state.jobId} reads back`);
    const created = addresses.records.find((record) => record.message === 'broadcastTx' && record.logicalAddress === logicalAddress);
    const anchorTxRef = { kind: 'demos', txHash: created.txHash, blockNumber: Number(read.receipt.blockRef.height) };
    evidence.set(state.jobId, { commitment: Buffer.from(JSON.stringify({ record: read.artifact, nativeAddress: read.receipt.nativeAddress, anchorTxRef, anchorReceipt: read.receipt })),
      agreement: Buffer.from(JSON.stringify(state.agreement)), signedListing: Buffer.from(JSON.stringify(listing)) });
    return read.receipt.blockRef.timestamp;
  }
  async function payShared(jobs) {
    const paying = jobs.map((job) => states.get(job?.jobId));
    if (paying.length === 0 || paying.some((state) => !state?.committed)) throw new TypeError('payShared needs jobs of this world that have their commit answer');
    const [payout] = paying[0].agreement.terms.payoutBindings, { amountOs } = paying[0];
    const finalizedAt = [];
    for (const state of paying) {
      assert.deepEqual([state.agreement.terms.payoutBindings[0].payeeAddress, state.amountOs], [payout.payeeAddress, amountOs], 'the jobs share payee and price');
      finalizedAt.push(await commitmentEvidence(state));
    }
    const includedAt = Math.max(Math.floor(now() / 1000) * 1000, ...finalizedAt.map((at) => Math.ceil(at / 1000) * 1000));
    assert.ok(finalizedAt.every((at) => includedAt >= at), 'the transfer is included no earlier than every commitment');
    const txHash = payments.include({ payee: payout.payeeAddress, amountOs, includedAt });
    for (const state of paying) state.txHash = txHash;
    return { txHash, settlementId: `demos:${txHash}`, includedAt };
  }
  const secondJob = async () => {
    const second = await runTo('commitment');
    assert.equal(second.outcome.body.status, 'committed', `the second job commits: ${JSON.stringify(second.outcome.body)}`);
    return second;
  };
  // The same commit request of `jobId` once more, with a fresh request nonce; it changes nothing the first call reads.
  async function repeatCommit(jobId) {
    const state = states.get(jobId);
    if (!state?.commitSent) throw new TypeError(`job ${String(jobId)} has not sent its commit request in this world`);
    const { status, body } = await send(PATHS.commitments, state, { jobId: state.jobId });
    return { status, body };
  }
  // The buyer's own transport: `http` (hostBuyer), `wire` (wireBuyer) and each job's driven state by id.
  return { runTo, repeatCommit, secondJob, payShared, buyer: { http, wire, state: (jobId) => states.get(jobId) } };
}

// The session capabilities an afterFinalize hook supplies beside the production port.
const SESSION_HOOK_MEMBERS = Object.freeze(['agreementAnchor', 'demDeliveryContext', 'railAuthority', 'sessionAdmission', 'readCommitmentReceipt', 'nativeDemDelivery']);

// `capabilities` without its session capabilities, which its `afterFinalize(input)` resolves as `hook(input, members)` instead.
function withSessionHook(capabilities, hook) {
  const members = Object.fromEntries(SESSION_HOOK_MEMBERS.map((name) => [name, capabilities[name]]));
  const factory = Object.fromEntries(Object.entries(capabilities).filter(([name]) => !SESSION_HOOK_MEMBERS.includes(name)));
  return { ...factory, afterFinalize: async (input) => hook(input, members) };
}

/**
 * Starts the production seller host over a new registered wallet-session port on `node` and resolves the world:
 * - `port`, `node`, `signer` (the port's seller key, `{ claim, sign, signBytes }`) and `trace` (a new publish trace for `trace: true`,
 *   or the one given);
 * - `job.runTo(lane, { jobId, onSignature, agreeOnly })`: the job `jobId` (a new job with a generated canonical id by default, or this
 *   world's job of that id) driven over HTTP to `lane`, one of 'commitment' (context, proposal, the buyer's Agreement, then the commit
 *   request; for a new job, `onSignature` sends the early commit request on the signature route, which only a host with commitment on
 *   signature mounts, and `agreeOnly` sends none and resolves the outcome null),
 *   'deliverable' and 'evidence' (the payment request, which makes both CREATEs). Resolves `{ job: { jobId, runTo(lane) }, outcome:
 *   { status, body } }`, the outcome being the lane request's HTTP answer. Asking for the job's last lane again repeats that lane's
 *   request with a fresh request nonce. A lane that is unknown, before the job's last one, or a payment lane before `payShared` is a TypeError;
 * - `job.repeatCommit(jobId)`: the commit request of this world's job `jobId` sent once more over HTTP (same buyer, Agreement and
 *   body, a fresh request nonce), also while the first one is unanswered; it sends nothing else and changes no job state. Resolves
 *   `{ status, body }`, a refusal included; rejects with a TypeError for a job id whose commit request this world has not sent;
 * - `secondJob()`: another job driven to committed, `{ job, outcome }`;
 * - `payShared(jobs)`: one buyer transfer to the jobs' shared payee for their shared price, included in its own block no earlier than
 *   every job's commitment; resolves `{ txHash, settlementId, includedAt }`. Its reads are logged `pay:`;
 * - `settlementRow(settlementId)`: the verified `seller_settlements` row, `{ job, claims: [{ jobId, phaseIndex, hasClaimBody }],
 *   contested }`, or null; one read-only connection per call;
 * - `contestSettlement(jobId)`: contests the settlement the job holds with another payment phase of its own (`settlement-contest.mjs`),
 *   on its own connection, so also while the job's CREATE is held;
 * - `reservationCount(jobId)`: how many requests of that job the host's reservation accounting charged (its `kit_reservations`
 *   rows); one read-only connection per call;
 * - `authorityCalibration(logicalAddress)`: `{ index, length }` of the kit's final authority read in that address's completed unheld
 *   CREATE window: `index` counts the kept node requests after the confirmTx and names the getBlockByNumber right after the last
 *   getNetworkInfo, and `length` is the authority reads from it on; a TypeError for an address with no such window, a held address,
 *   or a window without qualification and a kit read;
 * - `holdAuthority({ logicalAddress, calibration })`: parks that read of the CREATE at `logicalAddress`, armed before its confirmTx.
 *   Without `calibration` it calls `authorityCalibration(logicalAddress)` first and throws its TypeError with nothing installed.
 *   Returns `{ reached, release({ ending }), calibration, controlRan }`; `reached` resolves `{ logicalAddress, txHash, index }`, and
 *   `release` (idempotent) un-parks the read and resolves `{ ending, index, length }` once the self-check of the ending
 *   ('broadcast' by default, or 'refusal') holds, or rejects naming the failed step;
 * - `addReply(reply)`: adds `reply(row)` first to the node's reply chain (a Response it resolves answers the request) and returns
 *   its removal; `driver`: the buyer's `{ http, wire, state(jobId) }`; `renewBuyer()`: starts the buyer again with a fresh
 *   discovery proof (earlier jobs' driven state is not kept); `url` (the host's own origin) and `listing` (its signed Listing), for a
 *   buyer that reaches the host by itself; `close()`: what `t.after` does, once;
 * - `withdrawBuyer(withdrawn = true)`: the buyer lookup answers no retained buyer for any job while `withdrawn`, so the anchor's
 *   buyer admission refuses (buyer_access_closed);
 * - `replaceJobOwner(jobId)`, `replaceSignedJobRevision(jobId, lane)` and `replaceK1Revision(jobId)`: test-only moves of the state a
 *   real caller's CREATE check reads, each one statement on its own second connection, made while that CREATE is held. The first
 *   replaces the owner of the job's seller-state lock row and resolves undefined. The second re-signs the job's `seller_jobs` row
 *   with only the hash `lane` binds changed ('commitment': the Agreement hash, 'deliverable': the delivery binding's payload hash,
 *   'evidence': the delivery evidence hash), keeping its revisions, and resolves `{ before, after }`; a function as `lane` edits the
 *   stored session in place instead and resolves undefined. The third increments the
 *   running K1 admission row's revision and resolves `{ oldRev, newRev, attempt, attemptFence, state }` as read back. Each rejects
 *   with a TypeError when its row is missing or changed under it.
 * A job step the host refuses rejects with an Error whose `answer` is the refused HTTP answer, `{ status, body }`.
 * `now` is the host's clock. The port's clock is fixed at `now()`'s first reading, so moving `now` moves only the host's clock and
 * leaves the session pass deadline alone, unless `movingPortClock` is true: then the port reads `now` at every call, for a caller
 * whose deployment evidence reader moves with the same clock. `readDeploymentEvidence` goes to the port; `receiptFeeCeilings` and
 * `afterPaymentObservation` go to the host unchanged, `null` included. `files` (`{ dataDirectory, vetDirectory, journalMode }`)
 * reopens a host over directories an earlier world left, `approval(dataDirectory)` answers `{ approve, approvalMode }` in place of
 * the policy double, `anchored` is the buyer's anchored Agreements, `railAuthority` the host's rail authority and `paid` (paidState())
 * the buyer's transfers and commitment evidence, each kept by a caller that restarts the host. `vetResume: true` composes the context
 * capability with the provider's withheldVet and resumeWithheldVet; a function `(provider) => resumeWithheldVet` composes that member
 * as the function returns it. `beforeProvider({ lease, port, vetStore })`, when given, is awaited inside the host's capability
 * factory once the port and the Vet store are open and registered, just before the context provider is made. `afterFinalize(input,
 * members)`, when given, makes the factory leave the six session capabilities (`members`) out of its result and pass an
 * afterFinalize hook that resolves what this function returns for the host's hook input. `resumeDeliverableCreate`, when given,
 * goes to the host in the factory's result, and so does `contextSessionState`. The fixture takes new orders for a week from T0.
 * An explicit `newOrdersUntil: undefined` omits the field. The host reads a supplied getter directly.
 * `producedText()` is the report text at each call. The host's own errors pass through unchanged.
 * `keyed(built)` gives each host's capabilities their seller key object; without it they keep the roles of this package's key.
 * `rowBuyers` (claims enrolled beside the test buyer's) opens buyer access to every buyer and reads each job's buyer from its admission
 * row through the host's lease, as the CLI's composition does; without it every job's buyer is the test buyer.
 * `onLease({ lease, startAnother })` is awaited first inside the factory, before the port opens, and
 * `onPortOpen({ lease, port, startAnother, listing, buyerAccess, signer })` right after the port is open and registered (`publications`, when given,
 * replace the port's publications; the world then leaves `nativeDemDelivery` to its `afterFinalize`). `startAnother()` starts one more host
 * over the same directory through the same factory and resolves that host, whose factory opens its own port (and which the world's
 * close() closes); `stopHost()` closes the host the world started and resolves once it has. The port and the Vet store open only inside the factory, after the host holds the state lock,
 * and are closed by the host (the port by a registered fallback until the factory returns it). `t.after` un-parks every hold
 * (failing the test when a CREATE released with a refusal was sent), closes the host and the node watch, and then holds the
 * client's purchases again.
 */
export async function createSellerSessionHostWorld(t, settings = {}) {
  const { startHost = startSellerHost, keyed = (built) => built, now = () => T0, node = replayNode(), endpoint = ENDPOINT, readDeploymentEvidence, trace = true, afterPaymentObservation = null,
    receiptFeeCeilings = HOST_RECEIPT_FEE_CEILINGS, movingPortClock = false, files = null, approval = null, anchored = new Map(), railAuthority = railSteward().railAuthority(), paid = paidState(), vetResume = false,
    deadlineSecAfterCommit, beforeProvider = null, afterFinalize = null, resumeDeliverableCreate = undefined, contextSessionState = undefined, rowBuyers = null, onLease = null, onPortOpen = null, publications = undefined,
    producedText = () => 'A report bought from the seller session host world.' } = settings;
  const orderLimit = Object.getOwnPropertyDescriptor(settings, 'newOrdersUntil') ?? { value: T0 + 7 * 86_400_000, enumerable: true };
  const publishTrace = trace === true ? createPublishTrace() : trace;
  let host = null, port = null, opens = 0, others = [], holds = null, addresses = null, replies = null, unwatch = () => {}, unregisterPayments = () => {}, closing = null;
  // The port and the Vet store belong to the host's lease: the host closes them, also after a start that failed.
  const close = () => closing ??= (async () => {
    try { holds?.endAll(); } finally {
      try { await Promise.all([host, ...others].map((running) => running?.close())); } finally { replies?.restore(); addresses?.restore(); unregisterPayments(); unwatch(); setPurchaseAdmission('held'); }
    }
  })();
  // Registered before the directories, so it runs before they are removed.
  t.after(close);
  setPurchaseAdmission('testnet-tp1');
  const { dataDirectory, vetDirectory, journalMode } = files ?? { dataDirectory: privateDataDirectory(t), vetDirectory: privateDataDirectory(t), journalMode: 'create' };
  await publishTrace.spySignatures(t.mock);
  // The trace, the payment reads and the address observer start together, at the node's first request.
  const { payments } = paid;
  unwatch = publishTrace.watchNode(node);
  unregisterPayments = publishTrace.payReads(payments.isPaymentRead);
  addresses = observeAddresses(node, payments.isPaymentRead);
  replies = replyChain(node);
  replies.add(payments.answer);
  payments.joinBlocks(node);
  node.blockOf = blockAfterPayments;
  const participantImplementations = enrollment([buyer.claim, ...rowBuyers ?? []]);
  let buyerWithdrawn = false, currentLease = null;
  const buyerAccess = rowBuyers === null
    ? createOperatorBuyerAccess({ openBuyerAccess: false, custodyBuyer: buyer.claim, buyerForJob: () => (buyerWithdrawn ? null : buyer.address) })
    : createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: (jobId) => currentLease?.admissionBuyerForJob(jobId) ?? null, buyerLookupReady: () => currentLease?.admissionBuyerLookupReady() === true });
  const chosen = approval?.(dataDirectory) ?? { approve: sellerApproval(), approvalMode: 'policy' };
  const portNow = now();
  const options = await portOptions(node, async () => keyRecordBytes(), { endpoint, approve: publishTrace.approval(chosen.approve), approvalMode: chosen.approvalMode, clock: movingPortClock ? { now } : { now: () => portNow }, readDeploymentEvidence,
    buyerAccess, participantImplementations, publications: publications ?? publicationsWithEvidence(), journalMode });
  const { signer } = options;
  const sign = publishTrace.wrapSigner(signer.sign), effectRole = { claim: signer.claim, sign }, integritySigner = integrityRoleOf(effectRole);
  const deliverableProducer = createDevnetPurchasedReportProducer({ producer: signer.claim, produce: () => producedText() });
  const listing = sellerListing(signer, deliverableProducer, deadlineSecAfterCommit, settings.priceDem);
  // Runs once the host holds the state lock. The port and the Vet store open here and are registered with the lease. Until the
  // factory returns the port, the registered fallback closes it; from the return on the host owns it, and the fallback does nothing.
  const buildCapabilities = async (lease) => {
    currentLease = lease;
    await onLease?.({ lease, startAnother });
    // Every start after the first reopens the journals the first one made.
    const opened = createSellerWalletSession(opens++ === 0 ? options : { ...options, journalMode: 'open' });
    let handedOff = false, portClosing = null;
    const closePort = () => portClosing ??= Promise.resolve().then(() => opened.close());
    lease.register(() => (handedOff ? undefined : closePort()));
    port = opened;
    try {
      assert.ok(isSellerWalletSession(opened), 'the host world starts the host over the registered production port');
      await onPortOpen?.({ lease, port: opened, startAnother, listing, buyerAccess, signer });
      const vetStore = openPartyVetStore({ path: join(vetDirectory, 'party-vet.sqlite'), mode: opens === 1 ? journalMode : 'open' });
      lease.register(() => vetStore.close());
      await beforeProvider?.({ lease, port: opened, vetStore });
      const provider = createDevnetDemoAgreementContextProvider({ anchor: opened.artifactAnchor, wallet: { claim: signer.claim, signBytes: sign }, listing, store: vetStore,
        runCreate: opened.runCreate, buyerAccess, vetMode: KIT_TP1_VET_MODE, now, log: () => {} });
      const demDeliveryContext = createDemDeliveryContext({ authority: CONTEXT_AUTHORITY, vetMode: provider.vetMode, resolveBuyer: provider.resolveBuyer, resolveSeller: provider.resolveSeller,
        release: provider.release, recoverBuyer: provider.recoverBuyer, resumableBuyer: provider.resumableBuyer, bindRetainedScope: provider.bindRetainedScope,
        ...(vetResume ? { withheldVet: provider.withheldVet, resumeWithheldVet: vetResume === true ? provider.resumeWithheldVet : vetResume(provider) } : {}) });
      const capabilities = keyed({ walletSession: opened, artifactAnchor: opened.artifactAnchor, listing, listener: proxyListener(),
        signer: { ...effectRole, integritySigner, readOnlyAnswerSigner: readOnlyRoleOf(effectRole) },
        buyerAccess, agreementAnchor: agreementReadback(anchored), deliverableProducer, demDeliveryContext, deliveryEvidenceEnabled: true,
        // With `publications` given the world's caller builds nativeDemDelivery in afterFinalize: a bound anchor authority needs a token.
        nativeDemDelivery: publications === undefined ? createDevnetDemoDeliveryCapability({ authority: opened.artifactAnchor.authority, anchor: opened.artifactAnchor, deliveryEvidenceEnabled: true }) : undefined,
        railAuthority, sessionAdmission: listingAdmissionOver(opened, now), participantImplementations, readCommitmentReceipt: opened.readCommitmentReceipt,
        receiptFeeCeilings, afterPaymentObservation, now, ...(resumeDeliverableCreate === undefined ? {} : { resumeDeliverableCreate }), ...(contextSessionState === undefined ? {} : { contextSessionState }) });
      const result = afterFinalize === null ? capabilities : withSessionHook(capabilities, afterFinalize);
      if (orderLimit.get || orderLimit.value !== undefined) Object.defineProperty(result, 'newOrdersUntil', orderLimit);
      handedOff = true;
      return result;
    } catch (error) {
      // A failed close is the registered fallback's to report; the construction error stays the start's.
      await closePort().catch(() => {});
      throw error;
    }
  };
  const startAnother = async () => {
    const another = await onWindowDeployment(startSellerHost, { dataDirectory, buildCapabilities });
    others.push(another);
    return another;
  };
  host = await onWindowDeployment(startHost, { dataDirectory, buildCapabilities });
  holds = authorityHolds({ addresses, trace: publishTrace, replies });
  const driverInputs = { host, listing, signer, now, port, anchored, payments, addresses, evidence: paid.evidence };
  // The buyer's jobs; renewBuyer() starts them again, with a fresh discovery proof, once the test clock has moved on.
  let driver = await jobDriver(driverInputs);
  return { port, node, signer, trace: publishTrace, settlementRow: (settlementId) => readSettlementRow(dataDirectory, signer.claim, settlementId),
    reservationCount: (jobId) => countReservations(dataDirectory, jobId),
    payShared: (jobs) => driver.payShared(jobs), job: { runTo: (lane, options) => driver.runTo(lane, options), repeatCommit: (jobId) => driver.repeatCommit(jobId) },
    secondJob: () => driver.secondJob(),
    stopHost: () => host.close(), startAnother, holdAuthority: holds.holdAuthority, authorityCalibration: holds.authorityCalibration, addReply: (reply) => replies.add(reply, { first: true }), close,
    get driver() { return driver.buyer; }, renewBuyer: async () => { driver = await jobDriver(driverInputs); }, url: host.url, listing,
    contestSettlement: (jobId) => contestSettlement({ path: sellerStatePath(dataDirectory), sign: integrityRoleOf(effectRole).sign }, jobId),
    replaceJobOwner: async (jobId) => { replaceJobOwner(dataDirectory, jobId); },
    replaceSignedJobRevision: async (jobId, lane) => replaceSignedJobRevision({ dataDirectory, seller: signer.claim, integritySigner: integrityRoleOf(effectRole) }, jobId, lane),
    replaceK1Revision: async (jobId) => replaceK1Revision(dataDirectory, jobId), withdrawBuyer: (withdrawn = true) => { buyerWithdrawn = withdrawn; } };
}
