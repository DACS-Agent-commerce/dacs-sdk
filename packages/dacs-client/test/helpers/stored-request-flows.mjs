import * as moduleApi from 'node:module';
import { sellerSessionDelegationSigningBytes } from '@kynesyslabs/dacs/wire';
import { canonicalize, contentHash, finalityCommitmentAddress, fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { storedWorld, PATHS, bodyFor } from './stored-request-fixture.mjs';
import { FIXTURE_RECEIPT_LIMITS, JOB, party } from './wire-client-fixture.mjs';
import { commitmentFixtureNode, signedCreate, STORED_BLOCK_SECONDS } from './commitment-fixture-node.mjs';
import { anchoredTupleMembers } from '../../src/dacs/continuation-evidence.mjs';
import { createSqlitePurchaseStore } from '../../src/seams/purchase-store-not-wired.mjs';
import { agreementTerms } from '../../src/dacs/purchase-protocol.mjs';
import { signatureCommitmentAnchor } from '../../src/dacs/commit-on-signature.mjs';
import { resolve } from './stored-request-flow-loader.mjs';
if (moduleApi.registerHooks) moduleApi.registerHooks({ resolve });
else moduleApi.register(new URL('./stored-request-flow-loader.mjs', import.meta.url));
const { createProtocolPurchases } = await import('../../src/dacs/protocol-purchases.mjs?stored-flow');

const FLOW_PATHS = { agreement: PATHS.proposals, commit: PATHS.commitments, signature: PATHS.commitmentSignature, payment: PATHS.payments, replay: PATHS.commitments };

/**
 * Runs one of the five seller flows, or `route`, through the real protocol service: `sellerFor`, the request records, wire
 * verification, SQLite saves and the note reducers. The coordinator and the authenticated source readbacks are
 * supplied at their existing seams. `configOverrides` adds to or replaces the protocol config; it may be an async function of
 * the stored world that returns them. `factoryOptions` adds to or replaces the protocol factory's options: `stopped`, and the
 * per-write fee ceiling (50 DEM) and fee-reading chain (a 1 OS fee) it is given by default. `termsPatch` adds members to the
 * purchase's saved terms, such as the `network` a prepared purchase saves.
 * `route` keeps the purchase uncommitted (no retained commitment) and submits its Agreement, whose exchange `beforeRun` sets on the
 * state: it receives the service's own seller client. `rebuild(configPatch)` builds the same service again, as after a clean
 * restart, with `configPatch` added to the protocol config.
 * Every other kind is committed: its purchase keeps the commitment a fixture node (`s.node`, also returned as `node`) serves with the
 * stored world's pins, and the service reads that node through its own buyer chain readback; `state.readCommitment` answers that
 * readback's `readCommitment`. `configOverrides.listingValidity`, when given, is the signed Listing's window, and
 * `configOverrides.effectClock` the effect boundary's clock. With `delegated`, the purchase sends its seller commands through the
 * delegated adapter, keeps its saved Agreement binding, and the seller answers each command `complete` through the command-client
 * stand-in unless the test sets the flow's `answer(route, payload)`.
 */
export async function sellerFlow(t, kind, beforeRun = () => {}, configOverrides = {}, factoryOptions = {}, termsPatch = {}, { delegated = false } = {}) {
  const { listingValidity, effectClock, ...overrides } = typeof configOverrides === 'function' ? {} : configOverrides;
  const s = await storedWorld(t, { paid: true, delegated, listingValidity, effectClock, configureTerms(terms, listing) {
    Object.assign(terms, termsPatch);
    const unsigned = { ...listing };
    delete unsigned.signature;
    terms.listing = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(unsigned) };
    terms.price = { amount: '1', currency: 'DEM', amountOs: '1000000000' };
    terms.seller.payee = terms.seller.claim.slice('did:demos:agent:'.length);
    if (kind === 'commit') delete terms.protocol.sellerAgreementProjection;
  } });
  return run(s, kind, beforeRun, typeof configOverrides === 'function' ? configOverrides : overrides, factoryOptions, delegated);
}

// The committed purchase's commitment as a fixture node serves it with the stored world's own source pins: the record the stored
// world's seller signed, its CREATE at the job's commitment address, and the anchored tuple the node offers for it. `retainCreate`
// keeps that CREATE as authenticated; the replay flow leaves it out, since retaining it is what its commit answer replay does.
async function seedCommitment(s, { retainCreate }) {
  const { w, made } = s;
  const pins = { network: 'testnet', chainIdentity: w.binding.profile.chainIdentity, pinVersion: w.binding.profile.pinVersion, endpoint: w.local.endpoint, transportAuthority: w.local.transportAuthority };
  const seller = party(2), record = made.anchored.record;
  const projection = signedCreate(record, { writer: { owner: seller.address, sign: seller.sign }, logicalAddress: finalityCommitmentAddress(JOB), pins });
  const node = await commitmentFixtureNode({ record, projection, settlement: true, pins, transportOwner: s.w.requests.owner });
  if (STORED_BLOCK_SECONDS * 1000 !== made.summary.committedAt) throw new TypeError('the fixture node block is not the stored commitment time');
  if (canonicalize(node.sourceCapability.transportBinding) !== canonicalize(s.p.config.walletAgreement.sourceCapability.transportBinding)) throw new TypeError('the fixture node source is not the stored world source');
  const anchored = await node.offer();
  s.node = node;
  return { commitment: { ...made.summary, ...anchoredTupleMembers(anchored) }, ...(retainCreate ? { chainReadback: { [finalityCommitmentAddress(JOB)]: node.projection } } : {}) };
}

async function run(s, kind, beforeRun, configOverrides, factoryOptions, delegated) {
  const { p, w, made } = s, jobId = w.job.jobId, address = fixedPriceAgreementLogicalAddress(jobId), committed = kind !== 'route';
  const agreement = { artifact: made.agreement, hash: made.agreementHash,
    ref: { anchor: { kind: 'storage-program', locator: address }, contentHash: made.agreementHash },
    anchorReceipt: { logicalAddress: address }, terms: agreementTerms(made.agreement) };
  if (kind === 'replay') agreement.signedProjection = { version: 'TEST-approved-create' };
  const payload = { ...w.delegation.payload, expiresAt: made.agreement.terms.deadline };
  const delegation = { payload, signature: w.buyer.sign(await sellerSessionDelegationSigningBytes(payload, w.binding, w.local)).toString('base64url') };
  s.patch({ planned: { plan: { agreementHash: made.agreementHash }, draft: made.agreement, anchorAddress: address },
    agreement, sessionDelegation: delegation, signatures: { agreement: 'TEST-retained-contribution' }, ...(committed ? await seedCommitment(s, { retainCreate: kind !== 'replay' }) : {}),
    paymentEvidence: null, ...(delegated ? { agreementBinding: { agreementHash: made.agreementHash } } : {}) });
  const pendingReadback = async () => ({ status: 'indeterminate', reason: 'TEST-readback-pending' });
  const state = globalThis[Symbol.for('TEST-stored-request-flows')] = {
    signature: null,
    ...(delegated ? { answer: async () => ({ status: 'complete' }) } : {}),
    payment: { unresolved() {}, withWorkflow: (_op, work) => work(), verifyAgreement: async () => {} },
    evidence: { rpcOrigin: new URL(p.config.walletAgreement.rpcUrl).origin, readEvidence: async () => ({ disposition: 'indeterminate', reason: 'TEST-readback-pending' }) },
    ...(committed ? { readCommitment: pendingReadback } : { chain: { readCommitment: pendingReadback } }),
    async fetch(_url, init) { s.fetches.push(init); return s.reply(init); },
    exchange: async ({ seller }) => { await seller.propose(bodyFor(PATHS.proposals)); return { disposition: 'indeterminate', stage: 'proposal', reason: 'TEST-retained' }; },
  };
  const overrides = typeof configOverrides === 'function' ? await configOverrides(s) : configOverrides;
  // A committed purchase's service reads the fixture node through its own readback; a caller's own wallet members still win.
  const source = committed ? { sourceCapability: s.node.sourceCapability } : {};
  const config = { ...p.config, ...overrides, walletAgreement: { ...p.config.walletAgreement, ...source, ...overrides.walletAgreement } };
  if (kind === 'commit') {
    state.exchange = async () => ({ disposition: 'anchored', result: { agreement: made.agreement, agreementHash: made.agreementHash,
      agreementRef: agreement.ref, anchorReceipt: agreement.anchorReceipt } });
  }
  if (kind === 'signature') {
    config.commitOnSignature = true;
    config.walletAgreement.onCreateAuthorized = (_id, notify) => notify({ version: 1 });
    config.walletAgreement.bridgeFor = () => ({ anchor: async () => ({ status: 'indeterminate' }) });
    state.exchange = async ({ seller, anchorAdapter }) => {
      await signatureCommitmentAnchor(anchorAdapter, seller, true).anchorAgreement({ artifact: made.agreement, agreementHash: made.agreementHash, logicalAddress: address });
      await state.signature;
      return { disposition: 'indeterminate', stage: 'agreement-anchor', reason: 'TEST-retained' };
    };
  }
  const rebuild = (configPatch = {}) => createProtocolPurchases({ db: p.db, ops: p.ops, dacsProtocol: { ...config, ...configPatch }, admission: w.admission,
    coordinates: { unresolvedForSender: () => [] }, buyerAccess: { assertWallet() {} }, store: createSqlitePurchaseStore(), now: () => w.state.time,
    feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n }, ...FIXTURE_RECEIPT_LIMITS, ...p.factory, ...factoryOptions });
  const service = rebuild();
  await beforeRun(s, state, service);
  let result;
  if (kind === 'payment') {
    s.patch({ stage: 'payment-observed' }, 'settled_verified');
    result = await service.recheck(p.get(), { verifiedAt: 'TEST-verified', reportedTxHash: 'a'.repeat(64), observation: { observation: { blockNumber: 1 } } });
  } else if (kind === 'replay') {
    s.patch({ stage: 'seller-committed' }, 'awaiting_approval');
    state.readCommitment = async () => ({ status: 'verified', ...made.summary, chainSignedCreate: { version: 'TEST-verified-create' } });
    await service.recheckCommitment(p.get());
    result = p.get();
  } else result = await service.submitAgreement(p.get());
  return { s, result, path: FLOW_PATHS[kind], service, rebuild, commitmentAddress: finalityCommitmentAddress(jobId), node: s.node };
}

/** The 'commit' flow whose Agreement exchange runs `drive(seller, s, state)` with the service's own seller client of the committed purchase. */
export const committedRequests = (t, drive, configOverrides) => sellerFlow(t, 'commit', (s, state) => {
  state.exchange = async ({ seller }) => { await drive(seller, s, state); return { disposition: 'indeterminate', stage: 'proposal', reason: 'TEST-committed-requests' }; };
}, configOverrides);

/** The payment recheck the 'payment' flow makes; a test makes it again to send the committed payment request once more. */
export const PAYMENT_RECHECK = Object.freeze({ verifiedAt: 'TEST-verified', reportedTxHash: 'a'.repeat(64), observation: { observation: { blockNumber: 1 } } });

/** The four members of a signed wire request's payload that its proof request names. */
export const requestMembers = ({ path, jobId, agreementHash, buyer }) => ({ path, jobId, agreementHash, buyer });

/**
 * From now on, each seller client the flow's service builds records the route preparations it asks for: `{ path, request,
 * expired }`, where `expired` says whether a session was refreshed. Returns that list. The one expiry refetch runs inside
 * the seller client, so the prepared session's own `refresh` is recorded too: both the initial selection and the refetch
 * name their path and four request members (`expired: true` for the refresh).
 */
export function recordPreparations(state) {
  const prepared = [];
  state.authentication = (authentication) => {
    let lastRequest;
    return { ...authentication,
      committedRequest(path, text) {
        lastRequest = authentication.committedRequest(path, text);
        return lastRequest;
      },
      prepareRoute(path, options = {}) {
        const route = authentication.prepareRoute(path, options);
        if (options.expired !== undefined) return route;
        return Promise.resolve(route).then((resolved) => {
          prepared.push({ path, request: options.request, expired: false });
          const session = resolved?.session;
          if (typeof session?.refresh !== 'function') return resolved;
          const { refresh } = session;
          return { ...resolved, session: Object.freeze({ ...session, refresh: () => {
            prepared.push({ path, request: lastRequest, expired: true });
            return refresh();
          } }) };
        });
      } };
  };
  return prepared;
}

/** Moves the stored purchase's row on with one request-only write on another route, as a competing request does. */
export function competingWrite(s) {
  s.records({ get: () => s.p.get(), set() {} }).start(PATHS.bundleCountersignature, bodyFor(PATHS.bundleCountersignature));
}

/**
 * Wins a competing reservation of `path` with `body`: the same request-only `preview` and `reserve` a seller client
 * makes, taken from the row as it is now. `body` may be a different serialization of the same JSON value, as another
 * caller's request would be, so the stored bytes are that serialization. Returns the winning attempt with its stored
 * `text`; throws a TypeError when the row moved between the preview and the reserve, so a test's reservation cannot
 * quietly lose.
 */
export function competingReservation(s, path, body) {
  const records = s.records({ get: () => s.p.get(), set() {} }), reserved = records.reserve(path, body, records.preview(path, body));
  if (reserved?.conflict) throw new TypeError('the competing reservation did not win the row');
  return reserved;
}
