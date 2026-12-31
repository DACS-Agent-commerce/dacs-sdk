import { onWindowDeployment } from './order-deployment.mjs';
// A native-profile seller behind the wire handler, run by the real standalone host. The artifact anchor is the shipped one, the delivery
// capability is the shipped devnet capability with its evidence reader on, and the payment evidence goes through the shipped wallet journal.
// The Demos node is scripted (native-payment-node.mjs). Test stand-ins besides the node: the Agreement readback (an in-memory map, so an
// Agreement is served without an Agreement transaction on the node), the finality reader and its test finality oracle for the commitment
// record, the anchor's source and request functions, session admission and the vet records, the buyer's context answer and the vet input
// the delivery context resolves, and the rail authority. Nothing prefills a payment: grants, signatures, CREATEs and deliveries are the seller's own steps, counted here.
import { mkdtempSync, realpathSync, rmSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import DatabaseSync from 'better-sqlite3';
import * as core from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_DOMAINS, DACS_SELLER_HTTP_HEADER, TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile, inspectWireOperation, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { createDevnetAgreementTransport, createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } from '../../../dacs-client/src/wallet/devnet-native-transport.mjs';
import { readOnlyBoundary } from '../../../dacs-client/test/helpers/read-only-boundary.mjs';
import { RECEIPT_FEE_CEILINGS, testWallet } from './protocol-fixture.mjs';
import { integrityRoleOf, readOnlyRoleOf } from './agent-signing.mjs';
import { T0 } from './reservation-accounting-fixture.mjs';
import { sellerApi as seller } from './seller-internal-api.mjs';
import { anchorFixture, signSdkCreate } from './anchor-isolated-fixture.mjs';
import { scriptedDemosNode } from './native-payment-node.mjs';
import { DEMOS_SR2_FIXTURE_CHAIN_IDENTITY } from '../../src/dacs/demos-sr2-adapter.mjs';
import { INACTIVE_FORK_NETWORK_INFO, readInactiveForkNetworkInfo } from './network-info.mjs';
import { createSessionAdmissionFixture } from './session-admission-fixture.mjs';
import { presentContextAnswer } from './host-context-callbacks.mjs';
import { hostBuyer } from './host-context-client.mjs';
import { wireAuthentication, wireBuyer } from './wire-buyer.mjs';
import { signedBuyerClient } from './signed-buyer-driver.mjs';
import { fetchAsHost, proxyListener } from './listener-host.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../../src/dacs/seller-transport-auth.mjs';
import { createPurchaseCapacity } from '../../src/dacs/seller-purchase-capacity.mjs';
import { finalizedCommitmentReader } from './finalized-commitment-reader.mjs';
import { createNativeRetrySeam } from './native-retry-seam.mjs';
import { demToOs, identityFor } from './party-identity.mjs';
import { railSteward } from './rail-authority-fixture.mjs';
import { enrolled, hostAuthority } from './kit-wallet-session.mjs';
import { FIXTURE_PROFILE, ORDINARY_PROFILE, PUBLIC_PROFILE, authorityReader } from './wire-authority-fixture.mjs';
import { createSellerDurableState } from '../../src/dacs/seller-durable-state.mjs';
import { killState } from '../../src/kill-switch.mjs';
import { createDemDeliveryContext } from '../../src/dacs/dem-delivery-context-consumer.mjs';
import { bindSellerProvider } from '../../src/dacs/two-sided-host.mjs';
import { startSellerHost } from '../../src/host.mjs';
import { KIT_TP1_VET_MODE } from './seller-vet-mode.mjs';
import { createNativePaymentEvidenceConsumer, NATIVE_PAYMENT_EVIDENCE } from '../../src/dacs/native-payment-evidence-consumer.mjs';
import { createDevnetDemoDeliveryCapability } from '../../src/devnet-demo/native-delivery.mjs';
import { createDevnetPurchasedReportProducer } from '../../src/devnet-demo/deliverable.mjs';
import { addressForClaim } from '../../src/dacs/demos-claims.mjs';
import { SELLER_REQUIREMENT } from '../../src/devnet-demo/agreement-context.mjs';

const AUTHORITY = 'TEST-native-payment-wire';
const PAYMENTS_PATH = '/dacs/v1/payments';
const COMMITMENTS_PATH = '/dacs/v1/commitments';
const CLIENT_TIMEOUT_MS = 60_000;
const JOURNAL_LEASE_MS = 300_000;
const DELEGATION_MS = 21_600_000;
const SESSION_NOT_BEFORE_SKEW_MS = 30_000;
const PRICE_DEM = '2.5';
const ACCOUNTING_TABLES = ['peer_effects', 'kit_reservations'];
/** The world's clock starts here; a session delegation lasts `DELEGATION_MS` from it, and the Agreement deadline is later still. */
export { T0, DELEGATION_MS };
const clone = (value) => structuredClone(value);
const walletOf = (tag) => { const wallet = testWallet(tag); return { ...wallet, sign: wallet.signBytes, signWallet: (message) => `0x${wallet.signBytes(Buffer.from(message)).toString('hex')}` }; };
// The same shape for a signer `{ claim, signBytes }` the caller holds.
const keyOf = ({ claim, signBytes }) => ({ claim, address: addressForClaim(claim), signBytes, sign: signBytes, signWallet: (message) => `0x${Buffer.from(signBytes(Buffer.from(message))).toString('hex')}` });
let jobSequence = 0;

/**
 * One native seller on its own directories, with its clock at `T0` and the host's own 300000 ms journal lease. `advance(ms)` moves the clock
 * (and what `performance.now` reads, which the wire times its admissions with). Unless a request opts out, it first moves the clock to the end of
 * the open attempt's lease.
 *
 * `purchase()` returns a signed, committed Agreement with its payment ready: `p.pay()` makes the buyer's transfer; `p.claim(txHash)` sends the
 * payment request through the client library; `p.sign(txHash, options)` signs one request and `p.post(signed)` sends exactly those bytes, so
 * the same signed request can go twice; `p.send(txHash, options)` does both. `restart()` closes and reopens the seller over the same stores.
 *
 * `faults.walletSignature`, `faults.walletBroadcast` and `faults.responseSignature` each fail that many next steps
 * (the wallet faults fail before the step, so nothing is signed or sent), and with `vettedContext` `faults.identityWrite` leaves that many next
 * identity record writes undecided, with nothing written. `hold(point)` stops the seller after that step until `release()`.
 * The wallet journal gives a wallet call 10 seconds; `walletTimeoutMs` sets another limit, for a hold of a wallet step that lasts longer.
 *
 * What the seller really did: `counts` (evidence, wallet, broadcast and response signatures, plus `resends` of an accepted CREATE the node
 * does not show yet and the `rpcSignatures` that authenticated each resend), `evidenceCreates`, `deliverableWrites`,
 * `deliveryEvidenceWrites`, `work`, `wireState`, `steps` (each node read and wallet step in order, with the jobs whose durable lock
 * was held), `transferReads()`, `lockedJobs()`, `grantedReceipts()`, `leaseUntil()` and `snapshot(p)`, which holds what a repeated request must
 * leave as it was.
 *
 * A world for a real process kill takes `directories` (`{ data, wallet }`, real paths made by the caller, who removes them) and
 * `onEvent(name, detail)`, which the world calls as the seller reaches each step: `workSaved` (the work is saved and the wallet is asked to
 * sign), `walletSigned` (the wallet signed a CREATE, with the `bytesHash` of its exact bytes), `evidenceSigned` (the signed CREATE is kept and its
 * broadcast starts) and `write` (the node applied a CREATE, with its `address` and, for a broadcast, the `bytesHash` of the exact bytes it
 * received). A process that starts over directories an earlier process used passes `retained`, the `retain()` of that process: the node's
 * records, the artifact anchor's journals, the finality and Vet records and the Agreements, which the new process rebuilds its sources from.
 * `purchase({ resume: jobId })` returns the handle of a purchase that process made.
 *
 * `contextSessionState`, when given, is the host's session-state capability (by default the host has none). `closeJob(p, state)` stops the
 * host, has the transport store observe `state` for the job through its own reader, which writes the job's terminal closure, and starts
 * the host again; it returns the store's answer. `closure(p)` is the closure the store keeps for the job, or `null`.
 *
 * `publishSignedCreates` is passed to the host as given; a world that does not name it starts the host with `true`, and a named
 * `undefined` leaves the host option out. `answers` logs every host answer as `{ path, status, text }`. `purchase({ commit: false })` stops
 * after the Agreement; `p.commit({ lapse })` sends one signed commit request (after the open attempt's lease unless `lapse: false`) and
 * returns `{ status, text, body }`; `p.committed` is the commit answer the client parsed in `purchase()`; `p.storedCommitAnswer()` is the
 * text the wire journal keeps as the job's completed commit answer, or `null`, and `p.storedPaymentAnswer()` the same for its payments
 * answer. `lookupWith(fn)` answers the host anchor's
 * `retainedSignedCreate` with `fn` from now on, `lookupWith(false)` leaves the method off the anchor from the next start, and
 * `lookupWith(null)` gives back the real one; the world's own reads keep the real anchor. `buyerReader` is the finalized reader a buyer's
 * commitment readback can use, and `createsAt(address)` counts the CREATEs the node applied at an address.
 *
 * `hostAdvancedMs()` is the total of every `advance`. `p.claimOnWire(txHash, { delegated, lapse, lifetimeMs, delegationEndsAt })` and
 * `p.commitOnWire({ lapse, lifetimeMs, onSigned })` send one signed payment or commit request and resolve `{ status, code, body, text,
 * request, resend }` once the buyer has authenticated the answer: `code` is the refusal code or null, `request` the one signed request,
 * and `resend()` posts its exact bytes again. `onSigned({ request, expiresAt })` runs once after signing and before the POST.
 * `delegationEndsAt` ends the claim's delegation there in place of `DELEGATION_MS` after the start; `lifetimeMs` is the request's life.
 * `startAt` (default `T0`) is the clock's first reading and the time the Listing and the session delegation start from; with
 * `ticking` the clock also moves with real time from the world's start.
 *
 * With `stampedAt(kind, now)` each block carries that time (see `scriptedDemosNode`) and the host's clock no longer follows the
 * blocks. `setClock(ms)` sets the host's clock, also back; what `performance.now` reads stays as it is. `deadlineSecAfterCommit` is the
 * Listing's term, by default a second longer than the delegation.
 *
 * With `walletSession` (`{ signer, roles, open, pay, startHost, buyer }`) the seller is the production wallet-session port: `signer`
 * is the port's key for the purchase side and `roles` that key's roles for the host. Each host start awaits `open({ buyerAccess, now,
 * hostAdvancedMs, listing })` for a new port, inside the capability factory that it passes to `startHost({ dataDirectory, buildCapabilities })`;
 * the capabilities carry the port and its own artifact anchor and no payment-evidence pair, so the host takes the session's. The world then has no wallet journal or anchor of its own, `pay()` is `walletSession.pay`,
 * and `lookupWith` throws. `buyer` (`{ claim, signBytes }`, optional) replaces the fixture's buyer key.
 *
 * Without `walletSession`, `startHost({ dataDirectory, buildCapabilities })` (default `startSellerHost`) starts each host. With
 * `listingNotAfterMs` the Listing's validity ends `listingNotAfterMs` after `startAt`; without it the Listing has no end. `priceDem`
 * (default `'2.5'`) is the Listing's price. With
 * `vettedContext` (`'seller'` or `'independent'`) the seller's context provider answers a buyer's context request with the full
 * Agreement input over the presentation the request carries and both parties' Vet records, the seller's own record signed by the seller
 * or by a separate verifier; without it, with a fixed present answer. A buyer that
 * reaches the host through another route than its direct challenge route hands the identity bundle it presented to
 * `takeBuyerBundle(jobId, bundle)`, and the Agreement it finalized with the seller to `takeAgreement(jobId, plan, contributions)`,
 * which finalizes it as `purchase()` does, keeps it under the job's Agreement address and resolves with a copy. Each refuses, with a
 * `TEST` error and no change, a second, different value for the job; `takeAgreement` also refuses contributions the finalize refuses
 * or an Agreement whose hash is not the plan's. `inputOf(jobId)` resolves with a copy of the job's vetted Agreement input, and
 * `agreementOf(jobId)` is a copy of the Agreement kept for the job, or undefined.
 *
 * With `sourceBinding` (`{ network, chainIdentity, transportBinding }`, without `walletSession`) the seller's artifact anchor and its
 * payment-evidence CREATEs name that network and chain and bind that source, so a buyer whose source has those pins can verify them;
 * without it the anchor keeps its local-only pins and the evidence CREATEs carry no binding.
 *
 * `ordinaryOrders`, a Set of job ids, names orders an earlier process saved as ordinary: their buyer signs under the ordinary profile
 * and the enrollment names it under that profile, whatever this process's build is.
 */
export async function nativePaymentWorld(t, worldOptions = {}) {
  const { directories = null, retained = null, onEvent = () => {}, contextSessionState = null, walletSession = null, startAt = T0, ticking = false,
    startHost = startSellerHost, listingNotAfterMs, vettedContext = null, sourceBinding = null, stampedAt = null, deadlineSecAfterCommit = DELEGATION_MS / 1000 + 1,
    priceDem = PRICE_DEM, vetMode = KIT_TP1_VET_MODE, ordinaryOrders = new Set() } = worldOptions;
  const orderBuyer = (jobId) => (ordinaryOrders.has(jobId) ? { orderProfile: ORDINARY_PROFILE, readAuthority: authorityReader({ ordinary: true }) } : {});
  const partyAuthority = () => {
    const { walletSession: port, participantImplementations } = parties();
    return { walletSession: port, participantImplementations: { entriesFor: (claim, { sessionId } = {}) => participantImplementations.entriesFor(claim)
      .map((entry) => (ordinaryOrders.has(sessionId) ? { ...entry, profile: { ...ORDINARY_PROFILE } } : entry)) } };
  };
  const publishSignedCreates = Object.hasOwn(worldOptions, 'publishSignedCreates') ? worldOptions.publishSignedCreates : true;
  let afterPaymentObservation = worldOptions.afterPaymentObservation ?? null;
  const sellerKey = walletSession === null ? walletOf(17) : keyOf(walletSession.signer);
  const buyerKey = walletSession?.buyer ? keyOf(walletSession.buyer) : walletOf(12);
  const sessionKey = walletOf(3);
  let wallClock = startAt, advancedMs = 0;
  // The host's clock is wall time and never behind the node's latest block, which the node stamps two seconds apart. A ticking clock
  // also moves with real time from the world's start.
  let node = null;
  const realStart = Date.now(), elapsed = () => (ticking ? Date.now() - realStart : 0);
  const clock = () => Math.max(wallClock + elapsed(), stampedAt === null ? node?.latestBlockMs() ?? 0 : 0);
  const chainIdentity = sourceBinding?.chainIdentity ?? DEMOS_SR2_FIXTURE_CHAIN_IDENTITY;
  const readerBinding = chainIdentity === TP1_APPROVED_IDENTITY_RECORD.chainIdentity && sourceBinding?.transportBinding
    ? await bindTp1Profile({
      record: TP1_APPROVED_IDENTITY_RECORD,
      local: { endpoint: sourceBinding.transportBinding.endpoint, transportAuthority: sourceBinding.transportBinding.transportAuthority, connectionId: 'TEST-node-reader' },
      readAuthority: authorityReader({ chainIdentity }),
    })
    : null;
  let readerSource = null, settlementSource = null;
  const createReaderOptions = readerBinding
    ? ({ fetchImpl, now }) => {
      const { network, pinVersion, endpoint, transportAuthority } = sourceBinding.transportBinding;
      const expected = { network, chainIdentity, pinVersion, endpoint, transportAuthority };
      const context = { network, endpoint, transportAuthority, connectionId: 'TEST-node-reader' };
      const records = new Map(), locks = new Map();
      const journal = {
        get: async (key) => structuredClone(records.get(key)),
        entries: async () => structuredClone([...records]),
        put: async (key, value) => { records.set(key, structuredClone(value)); },
        withWalletLock: async (key, work) => {
          const prior = locks.get(key) ?? Promise.resolve();
          let release;
          const gate = new Promise((resolve) => { release = resolve; });
          locks.set(key, prior.then(() => gate));
          await prior;
          try { return await work(); } finally { release(); }
        },
      };
      const transportOwner = { getContext: () => ({ ...context }), acquireConnectionFence: async () => ({ context: { ...context }, release() {} }) };
      readerSource = createDevnetAgreementTransport({ boundary: readOnlyBoundary, expected, journal, now, fetchImpl, transportOwner });
      const evidenceJournal = { get: async () => null, entries: async () => [], put: async () => { throw new Error('TEST the evidence source writes nothing'); }, withWalletLock: (_key, work) => work() };
      settlementSource = createDevnetSettlementTransport({ boundary: readOnlyBoundary, expected, journal: evidenceJournal, now, fetchImpl, transportOwner,
        settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: 'TEST-delegated-buyer-settlement' } });
      return { rpcUrl: endpoint, sourceCapability: readerSource, binding: readerBinding, observeIdentity: async () => chainIdentity };
    }
    : null;
  node = scriptedDemosNode(clock, { buyer: buyerKey, stampedAt, chainIdentity, createReaderOptions, onApply: (entry, bytes) => onEvent('write', { address: entry.logicalAddress, ...(bytes === null ? {} : { bytesHash: core.sha256Hex(bytes) }) }) });
  t.after(() => { readerSource?.close(); settlementSource?.close(); });
  const advance = (milliseconds) => { wallClock = clock() - elapsed() + milliseconds; advancedMs += milliseconds; };
  const setClock = (milliseconds) => { wallClock = milliseconds - elapsed(); };
  // The wire times an admission with `performance.now`, which moves forward with the world's clock.
  const monotonicNow = performance.now.bind(performance);
  mock.method(performance, 'now', () => monotonicNow() + advancedMs);
  // A mock that stays installed or listed keeps every call it records, and with it each caller's stack. So the world forgets
  // the tracker's mocks and hands back the process clock, also when another world of the same test mocked it on top of this one.
  t.after(() => { mock.reset(); delete performance.now; });
  const admission = createSessionAdmissionFixture({ seller: sellerKey, buyer: buyerKey, now: clock });
  const { storedClaimMetadata } = worldOptions;
  const build = storedClaimMetadata === undefined ? seller.buildListingDraft : seller.rebuildListingDraft;
  const draft = build({ identityBundle: identityFor(sellerKey, startAt - 1000, 'native-payment-wire', storedClaimMetadata), displayName: 'Native payment seller', publicEndpoint: 'https://seller.invalid',
    listingId: 'native-payment-wire', listingVersion: 1, title: 'Native payment report', description: 'A paid report delivered through the wire handler.',
    category: 'services.market-report', tags: ['native'], priceDem, notBefore: startAt - 60000, deadlineSecAfterCommit,
    ...(listingNotAfterMs === undefined ? {} : { notAfter: startAt + listingNotAfterMs }) });
  delete draft.offering.deliverable.schemaUrl;
  const pinOf = (listing) => ({ listingId: listing.listingId, version: listing.listingVersion, contentHash: core.contentHash(listing) });
  const produceText = typeof worldOptions.reportText === 'function' ? worldOptions.reportText : () => worldOptions.reportText ?? 'A report bought through the wire handler.';
  const produce = createDevnetPurchasedReportProducer({ producer: sellerKey.claim, produce: produceText });
  const sample = produce({ agreement: { jobId: '0'.repeat(26), listingRef: pinOf(draft) }, listing: draft, settlementId: `demos:${'0'.repeat(64)}` });
  draft.offering.deliverable.expectedSizeBytes = Buffer.byteLength(core.canonicalize(sample));
  if (worldOptions.storedTitle !== undefined) draft.offering.title = worldOptions.storedTitle;
  const message = worldOptions.storedTitle === undefined && storedClaimMetadata === undefined ? seller.listingSigningMessage(draft) : seller.storedListingMessage(draft);
  // A seller keeps its published Listing across a restart; a new one under another build could differ.
  const listing = retained?.listing ?? seller.attachListingSignature(draft, sellerKey.signWallet(message)), pin = seller.listingPin(listing);

  const counts = { evidenceSignatures: 0, walletSignatures: 0, walletBroadcasts: 0, responseSignatures: 0, resends: 0, rpcSignatures: 0 };
  const faults = { walletSignature: 0, walletBroadcast: 0, responseSignature: 0, identityWrite: 0 };
  // `hold(point)` stops the next step at that point once the step has happened and counted, until the test calls `release()`. It returns
  // `reached`, which settles when the seller is stopped there. The points are `responseSignature`, `walletSignature`, `walletSend`
  // (before the node receives anything), `walletBroadcast`, `deliverableApproval` and `deliverableBlock`.
  let crashed = false;
  const stopWrites = () => { crashed = true; return () => { crashed = false; }; };
  const holds = new Map();
  const hold = (point) => {
    const held = {};
    held.reached = new Promise((resolve) => { held.reach = resolve; });
    held.released = new Promise((resolve) => { held.release = resolve; });
    holds.set(point, held);
    return { reached: held.reached, release: held.release };
  };
  const holdHere = async (point) => {
    const held = holds.get(point);
    if (!held) return;
    holds.delete(point);
    held.reach();
    await held.released;
  };
  const sellerSigner = { claim: sellerKey.claim, sign: (bytes) => {
    const text = Buffer.from(bytes).toString('utf8');
    if (text.startsWith(core.ARTIFACT_SEPARATORS.SettlementEvidence)) {
      counts.evidenceSignatures++;
    }
    if (text.startsWith(DACS_SELLER_HTTP_DOMAINS.response)) {
      // The wire awaits its signer, so a response signature may wait for the test.
      if (faults.responseSignature > 0) { faults.responseSignature--; throw new Error('TEST the response signer failed'); }
      counts.responseSignatures++;
      return holds.has('responseSignature') ? holdHere('responseSignature').then(() => sellerKey.sign(bytes)) : sellerKey.sign(bytes);
    }
    return sellerKey.sign(bytes);
  } };
  // The host takes the key's roles: the effect signer above and a journal-only integrity role over it. Over the production port the
  // key's own roles sign read answers and journal records, so the counts, faults and holds above see only what the effect role signs.
  sellerSigner.integritySigner = walletSession ? walletSession.roles.integritySigner : integrityRoleOf(sellerSigner);
  sellerSigner.readOnlyAnswerSigner = walletSession ? walletSession.roles.readOnlyAnswerSigner : readOnlyRoleOf(sellerSigner);

  const buyerBundles = new Map(), inputs = new Map(), agreements = new Map();
  // The buyer asks the host's challenge route for the job's challenge and presents it on the context route, which admits the session.
  const buyerBundleFor = async (jobId) => {
    if (!buyerBundles.has(jobId)) {
      buyerBundles.set(jobId, await (await hostBuyer(host, listing, { jobId, buyer: buyerKey, seller: sellerKey, clock })).admit(jobId));
    }
    return buyerBundles.get(jobId);
  };
  const directVerifier = vetMode === 'counterparty' ? buyerKey : sellerKey;
  const vettedInput = async (jobId) => {
    if (!inputs.has(jobId)) {
      const buyerBundle = await buyerBundleFor(jobId), input = seller.agreementInput({ jobId, listing, buyerBundle, generatedAt: clock() });
      inputs.set(jobId, { ...input, buyer: { ...input.buyer, vetRecordRef: await admission.vetRecord(jobId, buyerKey.claim, buyerBundle, { requirement: listing.buyerRequirement }) },
        seller: { identityBundle: listing.seller.identity, vetRecordRef: await admission.vetRecord(jobId, sellerKey.claim, listing.seller.identity, { requirement: SELLER_REQUIREMENT, verifier: directVerifier }) } });
    }
    return clone(inputs.get(jobId));
  };
  // Keeps `value` under `key` in `records` once; another value for the same key is refused with `TEST` and changes nothing.
  const keepOnce = (records, key, value, what) => {
    if (records.has(key) && core.canonicalize(records.get(key)) !== core.canonicalize(value)) throw new Error(`TEST another ${what} is already kept for ${key}`);
    records.set(key, clone(value));
    return clone(value);
  };
  const takeBuyerBundle = (jobId, bundle) => { keepOnce(buyerBundles, jobId, bundle, 'buyer bundle'); };
  const takeAgreement = async (jobId, plan, contributions) => {
    let finalized;
    try { finalized = await core.finalizeFixedPriceAgreementContributions(plan, contributions, seller.contributionVerifier); } catch (cause) {
      throw new Error('TEST the Agreement contributions do not finalize', { cause });
    }
    if (core.contentHash(finalized) !== plan.agreementHash) throw new Error('TEST the finalized Agreement is not the plan\'s');
    return keepOnce(agreements, core.fixedPriceAgreementLogicalAddress(jobId), finalized, 'Agreement');
  };
  const agreementOf = (jobId) => { const kept = agreements.get(core.fixedPriceAgreementLogicalAddress(jobId)); return kept === undefined ? undefined : clone(kept); };
  // A test stand-in: Agreements are read back from `agreements`, not from the node, and carry a made-up transaction reference.
  // While `agreementReads.hide` is set, a read of a logical address it accepts finds nothing.
  const agreementReads = { hide: null };
  const agreementAnchor = { source: 'TEST-native-payment-wire/agreement',
    readAgreement: async ({ logicalAddress }) => (agreements.has(logicalAddress) && !agreementReads.hide?.(logicalAddress)
      ? { disposition: 'present', artifact: clone(agreements.get(logicalAddress)), ref: { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash: core.contentHash(agreements.get(logicalAddress)) },
        native: { source: 'TEST-native-payment-wire/agreement', evidenceMode: 'TEST-scripted', nativeAddress: 'TEST-native-agreement', txRef: { kind: 'demos', txHash: 'c3'.repeat(32), blockNumber: 1 } } }
      : { disposition: 'absent', reason: 'TEST not anchored' }) };

  const finalized = finalizedCommitmentReader(node.reader, sellerKey, { substrate: 'demos' });
  // A buyer offers only the signed fields of a CREATE (hash, content and signatures); the finality oracle keeps the whole projection the
  // seller's anchor retained, unsigned extras included. The buyer's reader reads with that projection when the signed fields are the same.
  const signedFields = ({ hash, content, signature, ed25519_signature: dual }) => core.canonicalize({ hash, content, signature, dual: dual === undefined || dual === '' ? null : dual });
  const observedAs = (logicalAddress, offered) => {
    const row = new Map(finalized.retain()).get(logicalAddress);
    return row !== undefined && signedFields(row.signedProjection) === signedFields(offered) ? row.signedProjection : offered;
  };
  const buyerReader = { read: (address, options) => finalized.read(address, { ...options, signedProjection: observedAs(address, options.signedProjection) }),
    verifyReceipt: (input) => finalized.verifyReceipt({ ...input, signedProjection: observedAs(input.logicalAddress, input.signedProjection) }) };
  // The shipped artifact anchor over the scripted node, with its source, binding, request and reader functions replaced by test ones. The
  // commitment record's finality comes from the test finality reader, which the test records into when the node applies its CREATE.
  // Only the payment evidence CREATE goes through the shipped wallet journal below; the fixture's request control signs and applies the
  // Deliverable and delivery evidence CREATEs.
  // Over the production port the port's own anchor does all of this, and none of it is built.
  let anchors, anchorJournals = [], artifactAnchor = null;
  if (walletSession === null) {
    const pinned = sourceBinding === null ? {} : { pins: { network: sourceBinding.network, chainIdentity: sourceBinding.chainIdentity }, transportBinding: sourceBinding.transportBinding };
    anchors = await anchorFixture({ writer: { claim: sellerKey.claim, sign: sellerKey.sign }, now: clock, ...pinned,
      artifactKinds: ['FinalityCommitmentRecord', 'CompositeVerificationRecord', 'Deliverable', 'SettlementEvidence'],
      signRpc: async () => { counts.rpcSignatures++; return 'TEST rpc authentication'; } });
    // The one resend of an accepted CREATE the node does not show yet: the stored bytes go to the node again, which keeps them once per nonce.
    anchors.source.recoverStorageWrite = async ({ signedTransaction, signRpc }) => {
      await signRpc();
      counts.resends++;
      node.receive(JSON.stringify(signedTransaction));
    };
    const readerFor = (kind) => (kind === 'FinalityCommitmentRecord' ? finalized : node.reader);
    anchors.controls.reader = { read: (address, options) => readerFor(options?.expectedArtifactKind).read(address, options),
      verifyReceipt: (input) => readerFor(input.artifactKind).verifyReceipt(input) };
    anchors.source.readRpc = async (_path, body) => ({ result: 200, response: body.params[0].message === 'getNetworkInfo' ? INACTIVE_FORK_NETWORK_INFO : node.accountNonce(sellerKey.address),
      require_reply: false, extra: null });
    anchors.source.binding = async ({ hash }) => (node.hasTransaction(hash) ? { disposition: 'included' } : { disposition: 'pending', tries: { count: 0, nextAt: 0 } });
    anchors.source.observeBinding = async () => anchors.source.transportBinding;
    const approvals = [];
    anchors.controls.approvals = approvals;
    anchors.controls.approvedCreateRequests = () => structuredClone(approvals);
    if (worldOptions.runCreate) anchors.controls.runCreate = worldOptions.runCreate;
    anchors.controls.request = async ({ transaction }) => {
      const { logicalAddress, artifactKind } = transaction.content.data[1].metadata;
      if (artifactKind === 'Deliverable' && holds.has('deliverableApproval')) {
        await holdHere('deliverableApproval');
        if (crashed) throw new Error('TEST process stopped before signing');
      }
      approvals.push({ request: { content: { logicalAddress } } });
      const signed = await signSdkCreate(transaction, { writer: sellerKey });
      await anchors.sourceJournal.put(`source/${signed.hash}`, { stage: 'observed', hash: signed.hash, signedTransaction: signed });
      node.apply(signed);
      if (signed.content.data[1].metadata.artifactKind === 'Deliverable') await holdHere('deliverableBlock');
      await node.committed(signed.hash);
      const { metadata, data } = signed.content.data[1];
      if (metadata.artifactKind === 'FinalityCommitmentRecord') {
        const included = node.inclusion(signed.hash);
        finalized.record({ logicalAddress: metadata.logicalAddress, artifact: data, signedProjection: signed,
          blockRef: { id: core.sha256Hex(`TEST-finalized-block:${included.blockNumber}`), height: String(included.blockNumber), timestamp: included.includedAt } });
      }
      return { success: true, data: { hash: signed.hash, writeProof: { disposition: 'included' } } };
    };
    anchorJournals = [anchors.journal, anchors.sourceJournal];
  }
  if (retained !== null) {
    node.restore(retained.node);
    finalized.restore(retained.finalized);
    admission.restore(retained.admission);
    retained.journals.forEach((rows, index) => { for (const [key, value] of rows) anchorJournals[index].rows.set(key, value); });
    for (const [name, records] of [['agreements', agreements], ['inputs', inputs], ['buyerBundles', buyerBundles]]) for (const [key, value] of retained[name]) records.set(key, value);
  }
  if (walletSession === null) artifactAnchor = anchors.open();

  // What the seller did around the wallet and the node, in order, each with the jobs whose durable lock was held at that moment.
  const steps = [];
  node.script.onRead = ({ message, hash }) => steps.push({ step: message, hash, locks: lockedJobs() });
  const walletDirectory = walletSession !== null ? null : directories?.wallet ?? realpathSync(mkdtempSync(join(tmpdir(), 'TEST-native-payment-wallet-')));
  const openWallet = () => seller.createPaymentEvidenceWalletJournal({ path: join(walletDirectory, 'wallet-journal.sqlite'),
    now: worldOptions.walletNow,
    ...(worldOptions.walletTimeoutMs ? { readTimeoutMs: worldOptions.walletTimeoutMs } : {}),
    // `walletApprovals`, `{ approveAhead, approveSendAhead }`, makes the journal ask for an approval before each signature and send.
    ...worldOptions.walletApprovals,
    signCreate: async ({ logicalAddress, artifact, artifactKind }) => {
      const approval = onEvent('workSaved');
      if (approval) await approval;
      // A wallet that fails before it signs: nothing is signed and nothing is sent.
      if (faults.walletSignature > 0) { faults.walletSignature--; throw new Error('TEST wallet failed before signing'); }
      if (killState(dataDirectory).present) throw new Error('seller_stopped');
      counts.walletSignatures++;
      const evidenceBinding = settlementSource ? { network: settlementSource.pins.network, chainIdentity: settlementSource.pins.chainIdentity, transportBinding: settlementSource.transportBinding } : sourceBinding;
      const signed = node.create(sellerKey, { logicalAddress, artifact, artifactKind }, evidenceBinding), signedTransaction = JSON.stringify(signed);
      onEvent('walletSigned', { bytesHash: core.sha256Hex(signedTransaction) });
      await holdHere('walletSignature');
      return { signedTransaction, txHash: signed.hash, nonce: signed.content.nonce };
    },
    readAccountNonce: async () => ({ nonce: node.accountNonce(sellerKey.address), blockHeight: node.blockHeight() }),
    readTransactionState: async ({ txHash }) => {
      steps.push({ step: 'walletRead', locks: lockedJobs() });
      const state = node.transactionState(txHash);
      return typeof state === 'string' ? { state, checkedThroughBlock: node.blockHeight() } : state;
    },
    broadcast: async ({ signedTransaction, txHash }) => {
      steps.push({ step: 'walletBroadcast', locks: lockedJobs() });
      if (killState(dataDirectory).present) throw new Error('seller_stopped');
      counts.walletBroadcasts++;
      onEvent('evidenceSigned');
      // A broadcast that fails before the node receives anything: the signed CREATE stays in the wallet journal.
      if (faults.walletBroadcast > 0) { faults.walletBroadcast--; throw new Error('TEST wallet broadcast failed'); }
      await holdHere('walletSend');
      if (JSON.parse(signedTransaction).hash === txHash) node.receive(signedTransaction);
      // Acceptance precedes inclusion when the node has queued the transaction for a later block.
      onEvent('broadcastAccepted', { txHash });
      // A test driving nextBlock itself needs the send to return before it supplies the block.
      if (node.periodicBlocks) await node.included(txHash);
      await holdHere('walletBroadcast');
    },
    readNetworkInfo: async () => {
      onEvent('walletNetworkInfo');
      return readInactiveForkNetworkInfo();
    } });
  let wallet = walletSession === null ? openWallet() : null;
  // The full derive input over the presentation the buyer's context request carries, with both parties' Vet records; the seller's
  // own record is signed by the buyer in counterparty mode, otherwise by the seller, or with `vettedContext: 'independent'` by a separate verifier.
  // Each job's answer is kept, and a passive read of the job's retained records gives it back, so the seller can read its planned
  // Agreement for a state read before the proposal.
  const sellerVerifier = vettedContext === 'independent' ? walletOf(19) : directVerifier, vettedAnswers = new Map(retained?.vettedAnswers);
  const vettedContextAnswer = async ({ scope, buyerIdentityBundle }) => {
    // An identity record write whose outcome the writer does not know yet: the provider fails with that cause.
    if (faults.identityWrite > 0) { faults.identityWrite--; throw Object.assign(new Error('TEST the identity record write is not known yet'), { code: 'indeterminate' }); }
    const input = seller.agreementInput({ jobId: scope.jobId, listing, buyerBundle: buyerIdentityBundle, generatedAt: scope.generatedAt });
    const buyerRef = await admission.vetRecord(scope.jobId, buyerKey.claim, buyerIdentityBundle, { requirement: listing.buyerRequirement });
    const sellerRef = await admission.vetRecord(scope.jobId, sellerKey.claim, listing.seller.identity, { requirement: SELLER_REQUIREMENT, verifier: sellerVerifier });
    const answer = { disposition: 'present', value: { scope: clone(scope), input: { ...input, buyer: { ...input.buyer, vetRecordRef: buyerRef }, seller: { identityBundle: listing.seller.identity, vetRecordRef: sellerRef } } } };
    vettedAnswers.set(scope.jobId, answer);
    return clone(answer);
  };
  const demDeliveryContext = createDemDeliveryContext({ authority: AUTHORITY, vetMode,
    resolveBuyer: async (input) => (vettedContext ? vettedContextAnswer(input) : presentContextAnswer(input)),
    recoverBuyer: async ({ scope }) => (vettedAnswers.has(scope?.jobId) ? clone(vettedAnswers.get(scope.jobId)) : null), resumableBuyer: async () => null,
    bindRetainedScope: () => ({ sellerBundlePresentedBy: sellerKey.claim }),
    // A job whose context the provider answered proposes over that answer's input and Vet records.
    resolveSeller: async ({ jobId }) => {
      const vetted = vettedAnswers.has(jobId), input = vetted ? clone(vettedAnswers.get(jobId).value.input) : await vettedInput(jobId);
      const invocation = (party, claim, verifier) => ({ vetRecordRef: input[party].vetRecordRef, evaluatedParty: claim, requirement: clone(party === 'buyer' ? listing.buyerRequirement : SELLER_REQUIREMENT),
        verifier, freshness: [], dealSpecific: [] });
      return { disposition: 'present', value: { input, vetRequirements: [invocation('buyer', buyerKey.claim, sellerKey.claim), invocation('seller', sellerKey.claim, vetted ? sellerVerifier.claim : directVerifier.claim)] } };
    } });
  // With a policy digest the host keeps each order's opening request, as a two-sided order needs.
  if (worldOptions.policyDigest !== undefined) bindSellerProvider(demDeliveryContext, { policyDigest: worldOptions.policyDigest });
  const readCommitmentReceipt = Object.assign(async (commitment) => artifactAnchor.verifyReceipt({
    logicalAddress: commitment.anchorReceipt.logicalAddress, artifact: commitment.record, artifactKind: 'FinalityCommitmentRecord', receipt: commitment.anchorReceipt,
    signedProjection: await artifactAnchor.retainedSignedCreate({ logicalAddress: commitment.anchorReceipt.logicalAddress, artifactKind: 'FinalityCommitmentRecord' }) }), { chainIdentity: FIXTURE_PROFILE.chainIdentity });
  const dataDirectory = directories?.data ?? realpathSync(mkdtempSync(join(tmpdir(), 'TEST-native-payment-seller-')));
  // Reads one of the host's SQLite stores while it runs. A store that does not exist yet reads as `empty`.
  const readStore = (file, empty, read) => {
    const path = join(dataDirectory, file);
    if (!existsSync(path)) return empty;
    const db = new DatabaseSync(path, { readonly: true });
    try { return read(db); } finally { db.close(); }
  };
  const lockedJobs = () => readStore(join('seller', 'seller-state.sqlite'), [], (db) => db.prepare('SELECT job FROM seller_locks ORDER BY job').all().map((row) => row.job));
  const rails = { authority: railSteward(worldOptions.stewardTag).railAuthority() };
  const hosts = [];
  // Every request reaches the host under the Host its Listing's endpoint names, and every answer is logged.
  const listingFetch = fetchAsHost({ authority: new URL(listing.seller.publicEndpoint).host });
  const answers = [];
  const hostFetch = async (input, init) => {
    if (worldOptions.onPaymentRequest && new URL(input).pathname === PAYMENTS_PATH) {
      const header = new Headers(init.headers).get(DACS_SELLER_HTTP_HEADER);
      const { payload } = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
      worldOptions.onPaymentRequest(payload, init.body);
    }
    const response = await listingFetch(input, init);
    answers.push({ path: new URL(input).pathname, status: response.status, text: await response.clone().text() });
    return response;
  };
  // The anchor the host is given: the real one, except for its `retainedSignedCreate` while a test replaces or removes it.
  let lookup = null;
  const hostAnchor = () => {
    const real = artifactAnchor;
    const { retainedSignedCreate, ...rest } = real;
    if (lookup === false) return Object.freeze(rest);
    return Object.freeze({ ...rest, retainedSignedCreate: (input) => (typeof lookup === 'function' ? lookup(input) : retainedSignedCreate(input)) });
  };
  t.after(async () => {
    try { for (const running of hosts) await running.close(); } finally {
      wallet?.close();
      if (directories === null) { rmSync(dataDirectory, { recursive: true, force: true }); if (walletDirectory !== null) rmSync(walletDirectory, { recursive: true, force: true }); }
    }
  });
  // One buyer access for every host start and, over the production port, every port, so the port's anchor admits the world's jobs.
  let buyerAccess = seller.createOperatorBuyerAccess({ buyerForJob: (jobId) => (buyerBundles.has(jobId) ? buyerKey.address : null), openBuyerAccess: true });
  // Over the production port the host takes the payment-evidence pair from the session, so none is built here.
  const evidencePair = () => (walletSession !== null ? {} : { reconcilePaymentEvidence: wallet.reconcilePaymentEvidence,
    nativePaymentEvidence: createNativePaymentEvidenceConsumer(settlementSource
      ? { rpcUrl: settlementSource.pins.endpoint, sourceCapability: settlementSource, binding: readerBinding, observeIdentity: async () => chainIdentity, anchorEvidence: wallet.anchorEvidence, now: clock }
      : { rpcUrl: node.rpcUrl, fetchImpl: node.fetchImpl, anchorEvidence: wallet.anchorEvidence, now: clock }) });
  // The build's own profile: on the private build it also names the record rule, which the shared enrollment does not carry.
  const parties = () => {
    const host = hostAuthority(), { modules, ...profile } = PUBLIC_PROFILE;
    if (modules !== undefined) host.participantImplementations.entries.set(buyerKey.claim, [enrolled(buyerKey.claim, { profile })]);
    return host;
  };
  const capabilities = () => ({ ...(contextSessionState === null ? {} : { contextSessionState }), readCommitmentReceipt, signer: sellerSigner, listing, buyerAccess,
    agreementAnchor, deliverableProducer: produce, deliveryEvidenceEnabled: true, ...evidencePair(), demDeliveryContext,
    nativeDemDelivery: createDevnetDemoDeliveryCapability({ authority: AUTHORITY, anchor: { ...artifactAnchor, authority: AUTHORITY }, deliveryEvidenceEnabled: true }),
    railAuthority: rails.authority, sessionAdmission: admission.sessionAdmission, ...partyAuthority(), listener: proxyListener({ publicOrigin: listing.seller.publicEndpoint }), now: clock,
    artifactAnchor: walletSession === null ? hostAnchor() : artifactAnchor,
    receiptFeeCeilings: RECEIPT_FEE_CEILINGS, ...(publishSignedCreates === undefined ? {} : { publishSignedCreates }),
    ...(afterPaymentObservation === null ? {} : { afterPaymentObservation }) });
  // The host calls the factory once it holds the state lock, so the capabilities are built under it. Over the production port the
  // factory opens a new port first, and the host requires exactly that port's anchor; the host owns the port once the factory returns it.
  const buildCapabilities = async (lease) => {
    if (walletSession === null) return capabilities();
    const port = await walletSession.open({ buyerAccess, now: clock, hostAdvancedMs: () => advancedMs, listing });
    let handedOff = false;
    lease.register(() => (handedOff ? undefined : port.close()));
    artifactAnchor = port.artifactAnchor;
    // The test clock may predate the packaged deployment. The host also caps admission at its last safe order time.
    const { observedAt } = JSON.parse(readFileSync(new URL('../../vectors/testnet-records/deployment-record.json', import.meta.url), 'utf8')).payload;
    const built = { ...capabilities(), walletSession: port, newOrdersUntil: Math.max(startAt, observedAt) + DELEGATION_MS };
    handedOff = true;
    return built;
  };
  const start = async () => {
    const running = await onWindowDeployment(walletSession === null ? startHost : walletSession.startHost, { dataDirectory, buildCapabilities });
    hosts.push(running);
    return running;
  };
  let host = await start();
  // The commitment over the production port, as its anchor retained it: the record, its finalized receipt and the CREATE's hash.
  const retainedCommitment = async (logicalAddress) => {
    const signed = await artifactAnchor.retainedSignedCreate({ logicalAddress, artifactKind: 'FinalityCommitmentRecord' });
    const row = await artifactAnchor.readRetained({ logicalAddress, artifactKind: 'FinalityCommitmentRecord', writer: sellerKey.claim });
    assert.equal(row.status, 'present', `the commitment ${logicalAddress} reads back: ${JSON.stringify(row)}`);
    assert.equal(row.artifact.jobId, logicalAddress.slice('dacs3:commit:'.length));
    assert.equal(row.receipt.logicalAddress, logicalAddress);
    assert.equal(row.receipt.state, 'finalized');
    assert.equal(row.receipt.transactionRef.value, signed.hash);
    assert.match(row.receipt.blockRef.height, /^\d+$/);
    assert.ok(typeof row.receipt.blockRef.id === 'string' && row.receipt.blockRef.id.length > 0);
    assert.ok(Number.isSafeInteger(row.receipt.blockRef.timestamp) && row.receipt.blockRef.timestamp >= 0);
    return { row, anchorTxRef: { kind: 'demos', txHash: signed.hash, blockNumber: Number(row.receipt.blockRef.height) } };
  };
  // The commitment as the scripted node and the test finality reader show it.
  const finalizedCommitment = async (logicalAddress) => {
    const signed = await artifactAnchor.retainedSignedCreate({ logicalAddress, artifactKind: 'FinalityCommitmentRecord' });
    const row = await finalized.read(logicalAddress, { expectedWriter: sellerKey.claim, expectedArtifactKind: 'FinalityCommitmentRecord', signedProjection: signed });
    return { row, anchorTxRef: { kind: 'demos', txHash: signed.hash, blockNumber: node.inclusion(signed.hash).blockNumber } };
  };
  // The commitment the buyer attaches to a request: the seller's CREATE as the node and its finality reader show it.
  const evidenceFor = async (path, jobId) => {
    if (!['/dacs/v1/payments', '/dacs/v1/bundles/request', '/dacs/v1/bundles/countersignature', '/dacs/v1/bundles/buyer-copy'].includes(path)) return {};
    const logicalAddress = `dacs3:commit:${jobId}`;
    const { row, anchorTxRef } = await (walletSession === null ? finalizedCommitment : retainedCommitment)(logicalAddress);
    return { commitment: Buffer.from(JSON.stringify({ record: row.artifact, nativeAddress: row.receipt.nativeAddress, anchorTxRef, anchorReceipt: row.receipt })),
      agreement: Buffer.from(JSON.stringify(agreements.get(core.fixedPriceAgreementLogicalAddress(jobId)))), signedListing: Buffer.from(JSON.stringify(listing)) };
  };
  const openLeaseUntil = () => {
    const directory = join(dataDirectory, 'wire-journal');
    if (!existsSync(directory)) return null;
    const names = readdirSync(directory);
    const leases = names.filter((name) => /^o-[0-9a-f]+-\d+$/.test(name) && !names.includes(`${name}.end`)).map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')).leaseUntil);
    return leases.length === 0 ? null : Math.max(...leases);
  };
  const retrySeam = createNativeRetrySeam({ wallNow: clock, monotonicNow: () => advancedMs, advance, leaseUntil: openLeaseUntil, mode: 'wire', establishCut: async () => {} });
  const delegationFor = (jobId, profile, expiresAt = startAt + DELEGATION_MS) => {
    const payload = { version: '1', kind: 'seller-session-delegation', buyer: buyerKey.claim, seller: sellerKey.claim, sessionPublicKey: sessionKey.claim.replace(/^did:demos:agent:/, ''), listingPin: pin, jobId,
      notBefore: startAt - SESSION_NOT_BEFORE_SKEW_MS, expiresAt, profile };
    return { payload, signature: buyerKey.sign(Buffer.from(DACS_SELLER_HTTP_DOMAINS.delegation + core.canonicalize(payload))).toString('base64url') };
  };
  // The text the wire journal keeps as the completed answer of the job's operation at `path`, or null.
  const storedAnswer = (jobId, path) => {
    const view = inspectWireOperation(openWireRequestJournal(join(dataDirectory, 'wire-journal'), { leaseMs: JOURNAL_LEASE_MS, clock }), { seller: sellerKey.claim, jobId, path });
    return view.state === 'completed' ? view.outcome.text : null;
  };
  // Sends the exact bytes of a signed request to `path` and returns the status, the body the seller signed and its signature header.
  const postTo = async (path, { header, text }) => {
    const response = await hostFetch(`${host.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', [DACS_SELLER_HTTP_HEADER]: header }, body: text });
    const answerText = await response.text();
    return { status: response.status, text: answerText, body: JSON.parse(answerText), header: response.headers.get(DACS_SELLER_HTTP_HEADER) };
  };
  // Posts one signed request's exact bytes to `path` and resolves the answer once the buyer authenticated it; `resend()` posts them again.
  const wireCall = async (path, request) => {
    const answered = async () => {
      const answer = await postTo(path, request);
      await request.verify({ header: answer.header, status: answer.status, responseBytes: Buffer.from(answer.text) });
      return { status: answer.status, code: typeof answer.body.error === 'string' ? answer.body.error : null, body: answer.body, text: answer.text, request };
    };
    return { ...await answered(), resend: answered };
  };
  const purchase = async ({ resume = null, commit = true } = {}) => {
    const jobId = resume ?? `01J8N4YV7YVYQ4DB7M8T${String(++jobSequence).padStart(6, '0')}`;
    const plan = core.createFixedPriceAgreementSigningPlan(core.deriveFixedPriceAgreement(await vettedInput(jobId)));
    const client = () => signedBuyerClient({ url: host.url, timeoutMs: CLIENT_TIMEOUT_MS, fetchImpl: hostFetch, authentication: wireAuthentication(
      { buyer: buyerKey, seller: sellerKey, listingPin: pin, clock, evidenceFor, readCommitmentReceipt, publicEndpoint: listing.seller.publicEndpoint, ...orderBuyer(jobId) }, () => plan.agreementHash) });
    let committed;
    if (resume === null) {
      const buyerContribution = await core.createFixedPriceAgreementSignatureContribution(plan, 'buyer', { party: buyerKey.claim, algorithm: 'ed25519', sign: buyerKey.sign });
      const material = { proposalVersion: '1', plan, buyerContribution }, proposal = { ...material, proposalHash: core.sha256Hex(core.canonicalize(material)) };
      const transportIdentity = { jobId, planHash: plan.planHash, agreementHash: plan.agreementHash, buyer: buyerKey.claim, seller: sellerKey.claim, proposalHash: proposal.proposalHash };
      const answer = await client().propose({ proposal, transportIdentity, buyerIdentityBundle: await buyerBundleFor(jobId) });
      assert.equal(answer.disposition, 'complete', `the seller signs the vetted Agreement: ${JSON.stringify(answer)}`);
      agreements.set(core.fixedPriceAgreementLogicalAddress(jobId), await core.finalizeFixedPriceAgreementContributions(plan, [buyerContribution, answer.contribution], seller.contributionVerifier));
      if (commit) {
        committed = await client().commit(jobId);
        assert.equal(committed.status, 'committed');
      }
    }
    const agreement = agreements.get(core.fixedPriceAgreementLogicalAddress(jobId));
    const payout = agreement.terms.payoutBindings[0], amountOs = demToOs(agreement.terms.price.amount);
    // A signed payment request without the client library. By default the open attempt's lease ends first, as for a retry; `lapse: false` keeps
    // it live. `delegated` signs with a session key the buyer delegated for `DELEGATION_MS` from the start of the clock, or until
    // `delegationEndsAt`. `verify(response)` authenticates an answer to this request as the buyer does.
    const sign = async (txHash, { lapse = true, delegated = false, lifetimeMs, delegationEndsAt } = {}) => {
      if (lapse) retrySeam.beforeRetry();
      const body = { jobId, txHash, payerPayingKey: buyerKey.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE }, text = JSON.stringify(body);
      const buyerWire = await wireBuyer({ buyer: buyerKey, seller: sellerKey, listingPin: pin, clock, evidenceFor, readCommitmentReceipt, publicEndpoint: listing.seller.publicEndpoint, ...orderBuyer(jobId) });
      const delegation = delegated ? delegationFor(jobId, buyerWire.binding.profile, delegationEndsAt) : null;
      const { header, payload } = await buyerWire.signRequest(PAYMENTS_PATH, body, { jobId, agreementHash: plan.agreementHash, text, delegation, signer: delegated ? sessionKey : buyerKey, lifetimeMs });
      return { header, text, delegation, payload, verify: (response) => buyerWire.authentication(() => plan.agreementHash).verifyResponse(payload, response) };
    };
    // Sends the exact bytes of a signed request, as often as it is called, and returns the status and the body the seller signed.
    const post = (signed) => { steps.push({ step: 'request' }); return postTo(PAYMENTS_PATH, signed); };
    // One signed commit request, by default after the open attempt's lease.
    const signCommit = async ({ lapse = true, lifetimeMs } = {}) => {
      if (lapse) retrySeam.beforeRetry();
      const body = { jobId }, text = JSON.stringify(body);
      const buyerWire = await wireBuyer({ buyer: buyerKey, seller: sellerKey, listingPin: pin, clock, evidenceFor, readCommitmentReceipt, publicEndpoint: listing.seller.publicEndpoint, ...orderBuyer(jobId) });
      const { header, payload } = await buyerWire.signRequest(COMMITMENTS_PATH, body, { jobId, agreementHash: plan.agreementHash, text, lifetimeMs });
      return { header, text, payload, verify: (response) => buyerWire.authentication(() => plan.agreementHash).verifyResponse(payload, response) };
    };
    const commitRequest = async (options) => postTo(COMMITMENTS_PATH, await signCommit(options));
    const commitOnWire = async ({ onSigned = () => {}, ...options } = {}) => {
      const request = await signCommit(options);
      onSigned({ request, expiresAt: request.payload.expiresAt });
      return wireCall(COMMITMENTS_PATH, request);
    };
    const claimOnWire = async (txHash, options) => {
      const request = await sign(txHash, options);
      steps.push({ step: 'request' });
      return wireCall(PAYMENTS_PATH, request);
    };
    return { jobId, agreement, agreementHash: plan.agreementHash, payout, amountOs, sign, post, send: async (txHash, options) => post(await sign(txHash, options)),
      commit: commitRequest, commitOnWire, claimOnWire, committed, storedCommitAnswer: () => storedAnswer(jobId, COMMITMENTS_PATH), storedPaymentAnswer: () => storedAnswer(jobId, PAYMENTS_PATH),
      pay: () => (walletSession === null ? node.pay : walletSession.pay)({ from: buyerKey.address, to: payout.payeeAddress, amountOs }),
      claim: async (txHash) => { retrySeam.beforeRetry(); steps.push({ step: 'request' }); try { return await client().submitPayment({ jobId, txHash, payerPayingKey: buyerKey.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE }); }
        catch (error) { return { error: error.code, status: error.status, causeCode: error.causeCode }; } } };
  };
  // A restart closes the host and reopens the wallet journal and the artifact anchor over the same stores, as a new process would.
  const restart = async () => {
    await host.close();
    hosts.splice(hosts.indexOf(host), 1);
    // Over the production port the next start opens a new port over the same directory and node instead.
    if (walletSession === null) {
      wallet.close();
      wallet = openWallet();
      artifactAnchor = anchors.open();
    }
    host = await start();
  };
  // The seller's durable state with the host stopped, then the host started again over it.
  const inDurableState = async (work) => {
    await host.close();
    hosts.splice(hosts.indexOf(host), 1);
    const state = await createSellerDurableState({ dir: join(dataDirectory, 'seller'), integritySigner: walletSession ? walletSession.roles.integritySigner : sellerSigner, listingPin: pin });
    try { return await work(state); } finally { state.close(); host = await start(); }
  };
  const transportFile = join('transport', 'transport.sqlite');
  // The job's terminal closure, written as a process that saw `state` writes it, with the host stopped; then the host starts again.
  const closeJob = async (p, state) => {
    await host.close();
    hosts.splice(hosts.indexOf(host), 1);
    const store = createSellerTransportStore({ path: join(dataDirectory, transportFile), now: clock, contextSessionState: () => state });
    try {
      createPurchaseCapacity({ store, now: clock, sessionState: sellerStoreInternals(store).sessionState });
      return sellerStoreInternals(store).terminalSession(p.jobId);
    } finally { store.close(); host = await start(); }
  };
  const closure = (p) => readStore(transportFile, null, (db) => db.prepare('SELECT state FROM kit_terminal_closures WHERE jobId = ?').get(p.jobId)?.state ?? null);
  const createsAt = (logicalAddress) => node.applied.filter((entry) => entry.logicalAddress === logicalAddress).length;
  const receiptsFile = join(dataDirectory, 'seller', 'sdk-receipts', 'seller-receipts.json');
  const grantedReceipts = () => (existsSync(receiptsFile) ? Object.keys(JSON.parse(readFileSync(receiptsFile, 'utf8')).records).length : 0);
  const journalHash = () => {
    const directory = join(dataDirectory, 'wire-journal');
    return core.sha256Hex(readdirSync(directory).sort().map((name) => `${name}:${readFileSync(join(directory, name), 'utf8')}`).join('\n'));
  };
  // Everything a repeated request must leave as it was: the receipts granted, the wire journal's bytes, the transactions the node holds for
  // the job's three artifacts, the transport store's accounting rows, job holds and releases, and the job's allocation id, state and revision.
  const snapshot = (p) => ({ receipts: grantedReceipts(), journal: journalHash(),
    sources: [core.paymentEvidenceAddress(p.jobId, p.payout.railId, p.payout.phaseIndex), `dacs4:deliverable:${p.jobId}`, `dacs4:evidence:${p.jobId}`]
      .map((address) => node.applied.filter((entry) => entry.logicalAddress === address).map((entry) => entry.hash)),
    ...readStore(join('transport', 'transport.sqlite'), {}, (db) => ({
      rows: Object.fromEntries(ACCOUNTING_TABLES.map((table) => [table, db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n])),
      holds: db.prepare('SELECT count(*) AS n FROM kit_job_holds').get().n,
      releases: db.prepare('SELECT count(*) AS n FROM kit_slot_retirements WHERE job_retired = 1').get().n,
      allocations: db.prepare('SELECT allocationId, state, rev FROM kit_allocations WHERE jobId = ?').all(p.jobId) })) });
  const retain = () => ({ listing, node: node.retain(), finalized: finalized.retain(), admission: admission.retain(), journals: anchorJournals.map(({ rows }) => [...rows]),
    agreements: [...agreements], inputs: [...inputs], buyerBundles: [...buyerBundles], vettedAnswers: [...vettedAnswers] });
  return { node, agreementReads, anchors, artifactAnchor, purchase, restart, closeJob, closure, retain, faults, counts, dataDirectory, listing, sellerKey, buyerKey, advance, setClock, host: () => host,
    hold, stopWrites, steps, lockedJobs, snapshot, inputOf: vettedInput, agreementOf, takeBuyerBundle, takeAgreement, leaseMs: JOURNAL_LEASE_MS, leaseUntil: openLeaseUntil, clock, hostAdvancedMs: () => advancedMs, grantedReceipts, answers, buyerReader, createsAt,
    lookupWith: (replacement) => {
      if (walletSession !== null) throw new TypeError('TEST-lookupWith-not-with-walletSession');
      lookup = replacement;
    },
    /** Sets the host's post-observation callback from the next start; `null` removes it. */
    observeWith: (callback) => { afterPaymentObservation = callback; },
    /** Sets the host's buyer access from the next start. */
    accessWith: (access) => { buyerAccess = access; },
    /** For each payment request sent so far, the jobs whose durable lock was held at each read of the transfer the seller made for it. */
    transferReads: () => steps.reduce((requests, entry) => {
      if (entry.step === 'request') requests.push([]);
      else if (entry.step === 'getTransactionStatus' && !node.applied.some((create) => create.hash === entry.hash)) requests.at(-1)?.push(entry.locks);
      return requests;
    }, []),
    work: (p) => inDurableState((state) => state.withJob(p.jobId, (session) => clone(session.nativeEvidenceWork))),
    /** Saves the job's payment work as an earlier version did, without `field`; the host starts again after it. */
    workWithout: (p, field) => inDurableState((state) => state.withJob(p.jobId, (session) => { delete session.nativeEvidenceWork[field]; state.saveSession(session); })),
    /** Keep an order's claim for a payment awaiting a readable amount. */
    keepPaymentClaim: (p, txHash) => inDurableState((state) => state.withJob(p.jobId, () =>
      state.bindSettlement(core.canonicalSellerSettlementId({ kind: 'demos', txHash }), p.jobId, { jobId: p.jobId, phaseIndex: p.payout.phaseIndex }))),
    /** Another payment phase of the job claims the transfer's settlement too, so the job loses its settlement credit. */
    withdrawCredit: (p) => inDurableState((state) => state.withJob(p.jobId, (session) =>
      state.bindSettlement(session.nativeEvidenceWork.intake.settlementId, p.jobId, { jobId: p.jobId, phaseIndex: p.payout.phaseIndex + 1 }))),
    receiptsFile, walletFile: walletDirectory && join(walletDirectory, 'wallet-journal.sqlite'),
    wireState: (p) => { const journal = openWireRequestJournal(join(dataDirectory, 'wire-journal'), { leaseMs: JOURNAL_LEASE_MS, clock }); return inspectWireOperation(journal, { seller: sellerKey.claim, jobId: p.jobId, path: PAYMENTS_PATH }); },
    evidenceCreates: (p) => createsAt(core.paymentEvidenceAddress(p.jobId, p.payout.railId, p.payout.phaseIndex)),
    deliverableWrites: (p) => createsAt(`dacs4:deliverable:${p.jobId}`), deliveryEvidenceWrites: (p) => createsAt(`dacs4:evidence:${p.jobId}`) };
}
