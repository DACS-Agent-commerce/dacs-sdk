import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';
import { world, purchase, JOB, PUBLIC_ENDPOINT, T0, validReceipt } from './wire-client-fixture.mjs';
import { committedPurchase } from './wire-committed-purchase.mjs';
import { fetchClient } from './seller-https-rig.mjs';
const { contextScope } = await import('../../../../test/kit-client/fixtures.mjs');
const { createSellerRequestRecords } = await import('../../src/dacs/protocol-purchases.mjs');
const { createSqlitePurchaseStore } = await import('../../src/seams/purchase-store-not-wired.mjs');
const { createHostStop } = await import('../../src/host-stop.mjs');
const { createSellerHttpsClient } = await import('../../src/dacs/seller-http.mjs');
const { createPurchaseService } = await import('../../src/purchases.mjs');
const clientOverFetch = fetchClient(createSellerHttpsClient);

export const PATHS = wire.DACS_SELLER_HTTP_PATHS;
const READS = new Set([PATHS.state, PATHS.bundleBuyerCopy]);
/** Every client route whose exact body is stored (the two read routes keep no record). */
export const STORED_PATHS = Object.values(PATHS).filter(path => !READS.has(path));
export const errorCode = code => error => error.code === code;

/** The seller suspension recorded on the stored world's purchase, or undefined. */
export const suspension = s => s.p.get().state.protocol.sellerSuspension;

/**
 * The purchase service over the stored world `s` and the real public protocol object (or `protocol`), which supplies
 * admission and the request guards. Returns `{ service, counters, request }`: `counters.broadcasts` counts chain
 * broadcasts, and `request` names the purchase, its handoff token and the current suspension's id.
 */
export function reader(s, protocol = s.p.service) {
  s.p.db.prepare('UPDATE operations SET handoff_expires_at = expires_at WHERE id = ?').run(s.p.op.id);
  const counters = { broadcasts: 0 };
  const service = createPurchaseService({ db: s.p.db, ops: s.p.ops, coordinates: { get: () => null }, protocol,
    chain: { broadcastTransaction() { counters.broadcasts++; } }, config: {}, store: createSqlitePurchaseStore(), now: () => s.w.state.time, purposes: { APPROVE_PURCHASE: 'TEST-approve' } });
  return { service, counters, request: { accountId: s.p.op.accountId, operationId: s.p.op.id, token: s.p.ops.handoffTokenFor(s.p.op.id), resumeSuspensionId: suspension(s)?.id } };
}

/**
 * A purchase row with a retained Agreement plan, the test wire authentication and an in-process seller that
 * signs with the wire's `signWireResponse`. `clock` is injected, and `advance(ms)` moves it and the purchase clock.
 * `records(holder, transaction, hostStop, readbackReplay)` and `client({ readbackReplay: true })` make the request records of a
 * readback replay, which may send a held route's stored bytes again. `listingValidity`, when given, is the signed Listing's window,
 * and `effectClock` the effect boundary's clock. `delegated` gives the purchase the transport's delegated resolver and the saved
 * session capability, wallet-signed delegation and begin scope a delegated command needs. `walletJournal` is a paid purchase's wallet journal.
 */
export async function storedWorld(t, { stage = 'agreement-signing', accepted = true, status = 'agreement_pending', paid = false, configureTerms, listingValidity, effectClock, delegated = false, walletJournal } = {}) {
  const made = await committedPurchase({ jobId: JOB, publicEndpoint: PUBLIC_ENDPOINT, ...(listingValidity ? { validity: listingValidity } : {}) });
  const w = await world(t, { pin: made.pin, agreementHash: made.agreementHash, readCommitmentReceipt: validReceipt, effectClock });
  const delegatedPatch = delegated ? { sessionCommandCapability: { token: 'TEST-session-capability', scope: {}, generation: 1, expiresAt: T0 + 1_800_000 },
    sessionDelegation: w.delegation, sessionBegin: { scope: { jobId: JOB, buyer: w.buyer.claim, seller: w.seller.claim, listingPin: w.pin,
      contextScopeHash: 'c'.repeat(64), agreementHash: null, route: '/dacs/v1/sessions/begin', expiresAt: T0 + 1_800_000 } } } : {};
  const p = await purchase(t, w, { status, paid, configureTerms, walletJournal, signedListing: paid ? made.listing : undefined,
    ...(delegated ? { delegatedCommandsFor: (operation, approval) => ({ endpoint: w.publicEndpoint, approval }) } : {}),
    protocolPatch: { stage, ...(accepted ? { planned: { draft: made.agreement } } : {}), paymentEvidence: { retained: true }, ...delegatedPatch } });
  const bytes = value => Buffer.from(canonicalize(value));
  const evidence = async () => ({ commitment: bytes(made.anchored), agreement: bytes(made.agreement), signedListing: bytes(made.listing) });
  const auth = w.signedPeerAuthentication({ ...w.options, evidence });
  const { transaction } = createSqlitePurchaseStore();
  let current = p.get(), time = 0;
  const holder = { get: () => current, set: next => { current = next; } };
  const records = (target = holder, recordTransaction = transaction, hostStop, readbackReplay = false) => createSellerRequestRecords({ db: p.db, ops: p.ops,
    transaction: recordTransaction, holder: target, now: () => w.state.time, hostStop, readbackReplay });
  const fetches = [];
  const clock = { now: () => time };
  const reply = async (init, status = 200, body = { status: 'complete' }) => {
    const { payload } = JSON.parse(Buffer.from(init.headers[wire.DACS_SELLER_HTTP_HEADER], 'base64url'));
    const text = JSON.stringify(body);
    const header = await wire.signWireResponse(payload, status, text, { signer: w.seller, binding: w.binding, local: w.local, purchaseProfile: w.binding.profile, now: w.state.time });
    return new Response(text, { status, headers: { 'content-type': 'application/json', [wire.DACS_SELLER_HTTP_HEADER]: header } });
  };
  // `stopped` gives the client the host stop check on its request records and its wire signer, as the protocol factory does.
  const client = ({ respond = init => reply(init), stopped, readbackReplay = false, requestRecords = records(holder, transaction, createHostStop(stopped), readbackReplay), ...options } = {}) => clientOverFetch({
    url: PUBLIC_ENDPOINT, requestRecords, clock, commitOnSignature: true,
    authentication: stopped ? w.signedPeerAuthentication({ ...w.options, evidence, assertNotStopped: requestRecords.assertNotStopped }) : auth,
    fetchImpl: async (_url, init) => { fetches.push(init); return respond(init); }, ...options
  });
  const patch = (protocol = {}, nextStatus = p.get().status) => {
    const saved = p.get();
    return p.ops.transition(saved.id, saved.status, nextStatus, { state: { protocol: { ...saved.state.protocol, ...protocol, revision: (saved.state.protocol.revision ?? 0) + 1, progressGeneration: (saved.state.protocol.progressGeneration ?? saved.state.protocol.revision ?? 0) + 1 } }, event: 'test_progress', data: {} });
  };
  return { w, p, made, holder, records, client, auth, reply, fetches, clock, patch,
    advance(ms) { time += ms; w.state.time += ms; },
    restart() { p.reopen(); current = p.get(); },
    record(path) { return p.get().state.protocol.sellerRequests?.[path]; } };
}

/** A request body for each client route. */
export function bodyFor(path) {
  if (path === PATHS.state) return { transportIdentity: { jobId: JOB } };
  if ([PATHS.context, PATHS.contextChallenge].includes(path)) return { jobId: JOB, scope: structuredClone(contextScope) };
  if (path === PATHS.payments) return { jobId: JOB, txHash: 'a'.repeat(64), payerPayingKey: contextScope.buyer, nativePaymentEvidence: 'TEST-evidence' };
  if (path === PATHS.commitments) return { jobId: JOB, signedProjection: { hash: 'b'.repeat(64) } };
  if (path === PATHS.commitmentSignature) return { jobId: JOB, agreement: { jobId: JOB }, signedProjection: { hash: 'b'.repeat(64) } };
  if (path === PATHS.bundleCountersignature) return { jobId: JOB, buyerSignature: 'TEST-signature' };
  if (path === PATHS.proposals) return { jobId: JOB, transportIdentity: { jobId: JOB, agreementHash: 'c'.repeat(64) } };
  return { jobId: JOB };
}
export const nonce = init => JSON.parse(Buffer.from(init.headers[wire.DACS_SELLER_HTTP_HEADER], 'base64url')).payload;
/** Every fetch carried the same body bytes and each carried its own nonce. */
export function sameBodies(fetches) {
  assert.ok(fetches.length > 0);
  assert.equal(new Set(fetches.map(init => init.body)).size, 1);
  assert.equal(new Set(fetches.map(init => nonce(init).nonce)).size, fetches.length);
}
