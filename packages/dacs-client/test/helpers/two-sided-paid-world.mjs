// A paid purchase of the delegated buyer world that is two-sided on both sides, for an update after the payment. The order gets its mark from
// the buyer's own steps, the buyer signs the Vet record about the seller through `vetStep`, and the seller signs the one about the buyer. The
// seller's agent then verifies that signed pair before it signs the Agreement. The purchase service, the check, the stores, the host and the
// agent are the program's. The node, the recipes and the receipts of the two records are stand-ins, and no block of the node is signed.
// Select the profile before loading this module. One world at a time: the host's source reads its pair ports from this process.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { TP1_APPROVED_CHAIN_IDENTITY } from '../../../../dist/wire/node-endpoint.js';

const PORTS = Symbol.for('TEST-two-sided-paid-seller');
const ORDINARY_LISTING = 'export const LISTING_VET_MODE = SELLER_FULFILMENT_VET_MODES.tp1G3Orchestrator;';
const PIN_VERSION = 'dacs-demos-testnet-identity/2026-10-21';
const DECLARED = `declared: [{ id: PHASE1_PROFILE_ID, revision: PHASE1_PROFILE_REVISION, base: DACS_STANDARD_PIN, chainIdentity: '${TP1_APPROVED_CHAIN_IDENTITY}', pinVersion: '${PIN_VERSION}',
  modules: PHASE1_MODULE_VERSIONS, recordWrites: PHASE1_RECORD_WRITES }]`;
const RELEASED = `deepFreeze([{ genesisHash: '${TP1_APPROVED_CHAIN_IDENTITY}', approvedPolicyDigest: '${'c'.repeat(64)}' }])`;
// While Phase 1 is off the product declares no profile and has no release for its network, and without them it opens and pays no two-sided
// order. Only this process has its own, as in test/kit-client/seller-release-fixture.mjs.
const CHANGES = [['/dacs-seller/src/dacs/listing.mjs', ORDINARY_LISTING, ORDINARY_LISTING.replace('tp1G3Orchestrator', 'counterparty')], ['/dist/ingress/v1/profile/policy.js', 'declared: []', DECLARED],
  ['/dist/substrate/evidence/releaseBlocks.js', 'export const RELEASE_BLOCKS = deepFreeze([]);', `export const RELEASE_BLOCKS = ${RELEASED};`]];
const changed = new Set();
// The buyer world asks for its two-sided buyer by this name. The other one has no check ports, as it stops before the check. The seller's
// Listing is built for the two-sided check, so it demands what a two-sided seller demands of its buyer.
registerHooks({ resolve: (name, context, next) => (name === './two-sided-buyer.mjs' && context.parentURL?.endsWith('/delegated-buyer-world.mjs')
  ? { url: import.meta.url, shortCircuit: true } : next(name, context)),
load(url, context, next) {
  const loaded = next(url, context);
  const [path, from, to] = CHANGES.find(([end]) => url.endsWith(end)) ?? [];
  if (!path) return loaded;
  const text = Buffer.from(loaded.source).toString('utf8');
  assert.equal(text.split(from).length, 2, `expected once in ${path}: ${from}`);
  changed.add(path);
  return { ...loaded, source: text.replace(from, () => to) };
} });
const { approved, digestOf, policy } = await import('./approved-policy.mjs');

// Before any seller source: it hooks the start check of the host.
const { twoSidedHostSource } = await import('../../../dacs-seller/test/helpers/two-sided-own-run.mjs');
const { APPROVAL_MS, effectsOf, MINUTE, payloadOf, protocolOf, savedReport } = await import('./paid-access-world.mjs');
const { delegatedBuyerWorld } = await import('./delegated-buyer-world.mjs');
const { DEPLOYMENT_OBSERVED_AT } = await import('../../../dacs-seller/test/helpers/recorded-testnet-node.mjs');
const { testWallet } = await import('../../../dacs-seller/test/helpers/protocol-fixture.mjs');
const { nativePaymentContent, signedTransaction } = await import('../../../../test/helpers/node-transaction-answer.mjs');
const { createDemDeliveryContext } = await import('../../../dacs-seller/src/dacs/dem-delivery-context-consumer.mjs');
const { bindSellerProvider } = await import('../../../dacs-seller/src/dacs/two-sided-host.mjs');
const { checkAnswer } = await import('../../../dacs-seller/src/dacs/seller-presentation.mjs');
const { verifyComponent } = await import('../../../dacs-seller/src/dacs/listing.mjs');
const { createInMemoryPartyVetStore } = await import('../../../dacs-seller/src/devnet-demo/party-vet-store.mjs');
const dacs = await import('@kynesyslabs/dacs');
const { buildUnsignedIdentityBundle, attachIdentityPresentation } = await import('../../src/dacs/listing.mjs');
const { agreementInput } = await import('../../src/dacs/purchase-protocol.mjs');
const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../../src/dacs/dem-delivery-context-consumer.mjs');
const { createTwoSidedVet, joinTwoSidedVet, keepPolicyRecord } = await import('../../src/dacs/two-sided-vet.mjs');
const { bindBuyerPayments } = await import('../../src/dacs/wallet-release-reader.mjs');
const { composePurchaseChecks } = await import('../../src/host/purchase-checks.mjs');
const { createPurchaseOperations } = await import('../../src/host/purchase-ops.mjs');
const { walletLane, walletLaneKey } = await import('../../src/wallet/wallet-lane.mjs');
const { issuedTransfer, laneFor, intentFor } = await import('./unpaid-world.mjs');

const { BASE_REQUIREMENT, contentHash, sha256Hex } = dacs;
assert.equal(changed.size, CHANGES.length, 'load this module before the SDK and the seller');
assert.equal((await import('@kynesyslabs/dacs/wire')).TP1_APPROVED_IDENTITY_RECORD.pinVersion, PIN_VERSION);
const POLICY_DIGEST = sha256Hex('TEST two-sided paid seller policy');
// The keys of the native payment world.
const seller = testWallet(17), buyer = testWallet(12);
const clone = (value) => structuredClone(value);
const hexOf = (wallet, message) => '0x' + wallet.signBytes(Buffer.from(message)).toString('hex');
let current = null;

const receiptOf = (record, at) => ({ receiptVersion: '1', substrate: 'demos', finalityProfile: 'TEST-fixture', logicalAddress: dacs.compositeVerificationAddress(record.jobId, record.evaluatedParty),
  nativeAddress: 'stor-' + '0'.repeat(40), writer: record.signature.signer, contentHash: contentHash(record), transactionRef: { kind: 'transaction-hash', value: sha256Hex('TEST vet ' + contentHash(record)) },
  state: 'finalized', observationDisposition: 'established', observedAt: at, blockRef: { id: 'TEST-block', height: '1', timestamp: at }, evidence: { kind: 'local-only', value: 'b'.repeat(64) } });
const refOf = (record) => ({ anchor: { kind: 'storage-program', locator: dacs.compositeVerificationAddress(record.jobId, record.evaluatedParty) }, contentHash: contentHash(record), signer: record.signature.signer });

/** The recipes both sides use for one job, pinned under a lease of the in-memory session store. */
async function recipesOf(jobId, at) {
  const signature = { algorithm: 'ed25519', signer: seller.claim, value: 'A'.repeat(86) };
  const recipe = { recipeVersion: 1, scheme: 'did', defaultMethod: { kind: 'self-signed' }, defaultMaxAgeSec: 3600, parserRules: { format: 'raw', matcher: 'present' }, retryClass: 'permanent', availability: 'live',
    governance: { proposedBy: seller.claim, acceptedAt: 1, anchoring: 'in-code' }, signature };
  const inCode = await dacs.authenticateInCodeRecipeSnapshot({ list: { entries: [recipe], signature: { ...signature } }, signerKey: { signer: seller.claim, publicKey: dacs.canonicalDemosAgentPublicKey(seller.claim) }, verify: () => true });
  const store = dacs.createInMemoryFencedSessionStore();
  await store.create({ jobId, now: at });
  return { store, leaseToken: (await store.acquireLease({ jobId, owner: 'buyer', ttlMs: APPROVAL_MS, now: at })).lease, inCode };
}

/**
 * The seller's side of the check in this process. `retained` is what `retain()` gave in an earlier process. Returns:
 * - `host(paidHost)`: the options of the paid host world, with the two-sided host, its context provider and its pair ports added;
 * - `job(jobId)`: what both sides know of one order's check; `retain()`: every finished check, for the next process.
 */
export function twoSidedSeller({ retained } = {}) {
  const jobs = new Map(retained), side = { b: null, listing: null, clock: null };
  const job = (jobId) => {
    if (!jobs.has(jobId)) jobs.set(jobId, { arrived: Promise.withResolvers(), arrivals: [] });
    return jobs.get(jobId);
  };
  // The seller signs its record as soon as the buyer asks for the context and answers once the buyer's signed record is there.
  async function answerContext({ scope, buyerIdentityBundle }) {
    const kept = job(scope.jobId), { listing } = side;
    if (kept.answer) return clone(kept.answer);
    if (!kept.arrivals.length) {
      const body = { recordVersion: '1', jobId: scope.jobId, evaluatedParty: buyer.claim, bundleHash: dacs.identityBundleHash(buyerIdentityBundle), requirementHash: dacs.requirementHash(listing.buyerRequirement),
        freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'pass', generatedAt: side.clock() };
      kept.arrivals.push(await dacs.signComponentArtifact(body, dacs.ARTIFACT_SEPARATORS.CompositeVerificationRecord, { algorithm: 'ed25519', signer: seller.claim, sign: seller.signBytes }));
    }
    const own = kept.arrivals[0], theirs = await kept.arrived.promise;
    const input = agreementInput({ jobId: scope.jobId, listing, buyerBundle: buyerIdentityBundle, generatedAt: scope.generatedAt });
    input.buyer = { ...input.buyer, vetRecordRef: refOf(own) };
    input.seller = { identityBundle: clone(kept.sellerBundle), vetRecordRef: refOf(theirs) };
    kept.answer = { disposition: 'present', value: { scope: clone(scope), input } };
    return clone(kept.answer);
  }
  const provider = () => {
    const invocation = (ref, party, requirement, verifier) => ({ vetRecordRef: ref, evaluatedParty: party.claim, requirement: clone(requirement), verifier: verifier.claim, freshness: [], dealSpecific: [] });
    const context = createDemDeliveryContext({ authority: 'TEST-two-sided-paid', vetMode: 'counterparty', resolveBuyer: answerContext, resumableBuyer: async () => null,
      recoverBuyer: async ({ scope }) => clone(jobs.get(scope?.jobId)?.answer ?? null), bindRetainedScope: () => ({ sellerBundlePresentedBy: seller.claim }),
      resolveSeller: async ({ jobId }) => {
        const { input } = clone(job(jobId).answer.value);
        return { disposition: 'present', value: { input, vetRequirements: [invocation(input.buyer.vetRecordRef, buyer, side.listing.buyerRequirement, seller), invocation(input.seller.vetRecordRef, seller, BASE_REQUIREMENT, buyer)] } };
      } });
    bindSellerProvider(context, { policyDigest: POLICY_DIGEST });
    return context;
  };
  // The pair as the agent asks for it: both signed records, the two presentations they judge and the program's own verification.
  const pairPorts = ({ store, profile }) => ({ local: { profile, policyDigest: POLICY_DIGEST }, readSavedRequest: (jobId) => store.readSavedRequest(jobId),
    ownList: { read: () => [{ party: buyer.claim, pin: { base: profile.base, revision: profile.revision, modules: profile.modules }, addedAt: 0 }] },
    expectedEvaluations: dacs.expectedEvaluations, otherSide: dacs.otherSide, ownSide: dacs.ownSide, decidePair: dacs.decidePair,
    readVetPair({ jobId, evaluations, buyerBundle, sellerBundle, buyerChallenge }) {
      const { local, arrivals: [own], challenge, snapshotHash } = job(jobId);
      const answers = [checkAnswer(buyerBundle, { ...buyerChallenge, for: evaluations.sellerAboutBuyer }), checkAnswer(sellerBundle, { nonce: challenge.sessionNonce, until: challenge.expiresAt, for: evaluations.buyerAboutSeller })];
      const answerOf = (bundle) => answers.find(({ presented }) => dacs.canonicalize(presented.bundle) === dacs.canonicalize(bundle));
      const { signature, ...body } = own, unused = (name) => () => assert.fail('TEST the pair asks for ' + name);
      return { row: { body, signature, receipt: receiptOf(own, side.clock()) }, arrived: [{ from: 'chain', record: local }], vetRows: createInMemoryPartyVetStore(), sessionRecipeRegistrySnapshotHash: snapshotHash,
        receiptOf: (record) => ({ from: 'chain', receipt: receiptOf(record, side.clock()) }), presented: { sellerAboutBuyer: answers[0].presented, buyerAboutSeller: answers[1].presented },
        deps: { nowMs: side.clock, resolve: unused('a result'), resolveRecipe: unused('a recipe'), isRecipeSignerAuthorized: () => false, isVerifyResultSignerAuthorized: () => false, verifyAuthorityAttestation: () => 'unresolved',
          resolvePublicKey: ({ signer }) => signer, verify: verifyComponent, isSessionRecipeRegistrySnapshotAuthenticated: (hash) => hash === snapshotHash, verifyIdentityPresentation: ({ bundle }) => Boolean(answerOf(bundle)),
          isPresentedClaimControlled: ({ bundle, claim }) => answerOf(bundle)?.claims.some((c) => c.ref === claim.ref && c.standing === dacs.CONTROL_PROVED) } };
    } });
  const hostSource = (text) => {
    // `two-sided-own-run.mjs` leaves out the wait of a two-sided host for its sent payment record. Here the host has it, as the program's does.
    const [ahead, rest, ...others] = twoSidedHostSource(text).split('recordWait: counterparty ? { signal: lease.closeSignal } : null');
    assert.ok(rest && !others.length, 'the host names its record wait once');
    const changed = ahead + 'recordWait: { signal: lease.closeSignal }' + rest, [before, after, ...more] = changed.split('listed: async () => true })');
    assert.ok(after && !more.length, 'the host names its agent ports once');
    return before + 'listed: async () => true, ...globalThis[Symbol.for("TEST-two-sided-paid-seller")].pairPorts({ store, profile: binding.profile }) })' + after;
  };
  // The buyer's check dates its record by a clock that runs with real time, so the one clock of both sides runs too.
  const host = ({ capabilities = (built) => built, nativeOptions, ...options } = {}) => ({ deadlineSecAfterCommit: 3600, ticking: true, ...options, hostSource,
    nativeOptions: { ...nativeOptions, vetMode: 'counterparty', policyDigest: POLICY_DIGEST },
    capabilities(built) {
      side.listing = built.listing;
      side.clock = built.now;
      // The fixture's profile gate knows only the fixture's own profile. Without it the agent asks the program's gate.
      const sessionAdmission = { ...built.sessionAdmission };
      delete sessionAdmission.profileGate;
      return capabilities({ ...built, sessionAdmission, demDeliveryContext: provider() });
    } });
  // Only data goes to the next process: not the promise of the buyer's record, nor the store of the recipes.
  const retain = () => [...jobs].filter(([, { answer }]) => answer).map(([jobId, kept]) => {
    const saved = { ...kept };
    delete saved.arrived;
    delete saved.recipes;
    return [jobId, clone(saved)];
  });
  current = Object.assign(side, { job, host, pairPorts, retain });
  globalThis[PORTS] = side;
  return side;
}

/** The buyer's side: what `two-sided-buyer.mjs` gives the buyer world, with the ports of the check and of the payment's proof. */
export function twoSidedBuyer({ accountId, seller: sellerClaim, profile, now }) {
  const side = current;
  const join = ({ db, store, ops, journal, claimsKey, chain }) => {
    const { twoSidedPorts, purchaseChecks } = composePurchaseChecks({ db, store, ops, journal, claimsKey, now, accountId, chain, currentProfile: profile,
      finalResultFrom: 'not-active', credentialAges: () => undefined, networkName: 'testnet' });
    // The credential reader names the wallet of a `local:` account, which this world's account is not. The wallet has no linked identities.
    const { credentials } = composePurchaseChecks({ db, store, ops, journal, claimsKey, now, accountId: 'local:' + buyer.address, chain: { ...chain, getIdentities: async () => [] }, currentProfile: profile,
      finalResultFrom: 'not-active', credentialAges: () => undefined, networkName: 'testnet' }).twoSidedPorts;
    const twoSidedVet = createTwoSidedVet({ ...twoSidedPorts, credentials, clock: () => ({ now: now(), uncertainty: 0 }),
      registry: async ({ jobId }) => (side.job(jobId).recipes ??= await recipesOf(jobId, now())),
      signatures: { resolvePublicKey: ({ signer }) => signer, verify: verifyComponent },
      write: async ({ record, lastCheck }) => {
        lastCheck();
        const kept = side.job(record.jobId);
        kept.local = record;
        kept.arrived.resolve(record);
        return receiptOf(record, now());
      },
      records: { fetch: async (jobId) => ({ copies: side.job(jobId).arrivals.map((record) => ({ from: 'chain', record })), receiptOf: async (record) => ({ from: 'chain', receipt: receiptOf(record, now()) }) }),
        // Stands in for the storage proof: the node itself included the CREATE of the receipt.
        agreementStored: async ({ receipt }) => side.b.native.node.transactionState(receipt.transactionRef.value) === 'applied' },
      async replies({ operation, presentation, signedRecord }) {
        const { jobId } = operation.terms.protocol, kept = side.job(jobId);
        if (!presentation.accepted(jobId)) {
          const request = (body) => ({ connection: 'TEST-paid', sender: () => seller.claim, bytes: Buffer.from(JSON.stringify({ jobId, ...body })) });
          const { challenge } = await presentation.issue(request({ buyer: buyer.claim, seller: seller.claim, idempotencyKey: operation.state.protocol.contextAcceptance.requestId }));
          const identity = buildUnsignedIdentityBundle({ address: seller.address, presentedAt: now(), sessionNonce: challenge.sessionNonce });
          Object.assign(kept, { challenge, sellerBundle: attachIdentityPresentation(identity, hexOf(seller, identity.message)) });
          assert.equal((await presentation.receive(request({ identityBundle: kept.sellerBundle }))).refusal, null);
        }
        return signedRecord();
      } });
    keepPolicyRecord(twoSidedVet, policy);
    const node = async (message, data, signal) => {
      const reply = await side.source.readRpc('/', { method: 'nodeCall', params: [{ message, data }] }, { signal });
      return reply?.result === 200 ? reply.response : null;
    };
    // The scripted node's blocks carry no signatures, so its own block that lists the transfer stands for the proven one.
    const provePayment = async ({ txHash, blockNumber, signal }) => {
      const block = await node('getBlockByNumber', { blockNumber }, signal);
      return block?.content.ordered_transactions.includes(txHash) ? { state: 'listed', txHash, block: { height: block.number, hash: block.hash } } : { state: 'not-checked', reason: 'evidence-unavailable' };
    };
    const chainIdentity = chain.pinnedIdentity, proofStart = () => {
      const height = side.b.native.node.blockHeight(), hash = 'c'.repeat(64), refreshBlocks = [];
      return { height, hash, genesisHash: chainIdentity, refreshBlocks, digest: sha256Hex(JSON.stringify(['dacs-saved-start-v1', chainIdentity, height, hash, refreshBlocks])) };
    };
    return { twoSidedVet, purchaseChecks: bindBuyerPayments(chain, { ...purchaseChecks, proofStart, provePayment }, node, accountId, { chainIdentity, network: chain.network }) };
  };
  const prepare = async (parts, listing) => {
    const { twoSidedVet, twoSidedPorts } = { ...join(parts), ...composePurchaseChecks({ ...parts, now, accountId, currentProfile: profile, finalResultFrom: 'not-active', credentialAges: () => undefined, networkName: 'testnet' }) };
    twoSidedPorts.ownList.add(sellerClaim, now());
    const joined = joinTwoSidedVet(twoSidedVet, { ...parts, transaction: parts.store.transaction, binding: { profile }, now, freeEndedPlans: () => [] });
    await joined.usePaymentClock(now);
    const { terms, forJob } = await joined.prepareTerms(accountId, sellerClaim, listing);
    assert.equal(terms.partyCheck, 'two-sided');
    return (jobId) => ({ terms: clone(terms), state: { ...forJob(jobId), session: 'vet-pending' } });
  };
  return { join, prepare, orders: (options) => createPurchaseOperations({ ...options, now }) };
}

/** Both wall clocks of this process run on from `at`: the program's and the one of the native world. */
export function runClocks(t, native, at) {
  const real = performance.now.bind(performance), from = real(), now = () => at + Math.ceil(real() - from);
  t.mock.method(Date, 'now', now);
  native.setClock(now());
}

/** The buyer world over the two-sided host. `side` is `twoSidedSeller()`; the other options are those of `delegatedBuyerWorld`. */
export async function twoSidedBuyerWorld(t, side, { paidHost, ...options } = {}) {
  const digest = digestOf(policy);
  if (!approved.includes(digest)) approved.push(digest);
  side.b = await delegatedBuyerWorld(t, { paid: true, sessionLifetimeMs: APPROVAL_MS, twoSided: true, ...options, paidHost: side.host(paidHost),
    configure: (composed) => { side.source = composed.walletAgreement.sourceCapability; side.journal = composed.walletAgreement.journal; return composed; } });
  return side.b;
}

/** Takes a two-sided order through both Vet checks to its signed Agreement plan. */
export async function planTwoSidedPurchase(world, side, p = world.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE })) {
  const begin = await p.call('agreementBeginRequest', { address: world.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: world.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: world.address });
  const delegation = await p.call('agreementDelegation', { delegationSignature: world.walletSign(identity.delegation.message) });
  const signature = world.walletSign(delegation.message);
  await p.call('agreementIdentityAccept', { presentationSignature: signature });
  // The context waits for the buyer's record, so the buyer signs it between the two calls.
  await p.call('agreementContextAccept');
  const { message } = await p.call('vetStep');
  await p.call('vetStep', { signature: world.walletSign(message) });
  if (!protocolOf(world, p).contextAcceptance.resolved) await p.call('agreementContextAccept');
  assert.equal(protocolOf(world, p).contextAcceptance.resolved?.disposition, 'present', protocolOf(world, p).attempts.at(-1)?.reason);
  side.job(p.jobId).snapshotHash = protocolOf(world, p).recipeSnapshotHash;
  const { request } = await p.call('agreementPlan', { signature });
  return { p, request, signature: { agreementSignature: world.walletSign(request.agreementMessage) } };
}

/**
 * `committedPurchase` of `paid-access-world.mjs` for a two-sided order: both sides signed their Vet record and the seller committed at minute
 * 0. Returns `{ b, p, minute, side }`. `b.buyerPays` also keeps the wallet's record of the payment, as a wallet does before the node has it.
 */
export async function committedTwoSidedPurchase(t, { paidHost } = {}) {
  const real = performance.now.bind(performance), opened = real(), passed = () => Math.ceil(real() - opened);
  const side = twoSidedSeller(), world = await twoSidedBuyerWorld(t, side, { paidHost: { ...paidHost, capabilities: (built) => (paidHost?.capabilities ?? ((same) => same))({ ...built, maxStartsPerHour: 8 }) } });
  // The buyer's payment clock ran while the world stood still. Take the order clock past it and let the wall clock run from here on.
  const at = world.now();
  t.mock.method(Date, 'now', () => DEPLOYMENT_OBSERVED_AT + passed());
  world.native.setClock(at + passed());
  world.advanceBoth(Math.ceil((Date.now() + MINUTE) / 1000) * 1000 - world.now());
  const start = world.now(), p = world.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  // The world approves for four hours; the row gets the 30 minutes that `prepare` writes.
  const approvalExpiresAt = new Date(start + APPROVAL_MS).toISOString(), limited = { ...world.stored(p.id).terms, approvalExpiresAt };
  world.writeStore('UPDATE operations SET terms = ?, terms_hash = ?, expires_at = ? WHERE id = ?', JSON.stringify(limited), contentHash(limited), approvalExpiresAt, p.id);

  const { signature } = await planTwoSidedPurchase(world, side, p);
  await p.call('agreementSubmit', signature);
  for (let turn = 0; turn < 10 && world.stored(p.id).status === 'agreement_pending'; turn++) { await new Promise((resolve) => { setTimeout(resolve, 1000); }); await p.call('protocolRecheck'); }
  const { stage, attempts, agreement } = protocolOf(world, p), { status, terms } = world.stored(p.id);
  assert.deepEqual([status, stage, terms.protocol.partyCheck], ['awaiting_approval', 'seller-committed', 'two-sided'], `the seller committed (last result was ${attempts.at(-1)?.reason ?? stage})`);

  // The wallet that sent the Agreement CREATE keeps it as the last write of its lane.
  const keep = async (row) => {
    const lane = walletLane({ network: terms.network, chainIdentity: terms.domain.chainIdentity, address: terms.buyer.wallet });
    for (const [key, value] of [[intentFor(row), row], [laneFor(row), row], [walletLaneKey(lane), { ...row, lane }]]) await side.journal.put(key, value);
  };
  const issued = (transaction, binding) => issuedTransfer('broadcast-accepted', { ...transaction, status: '', blockNumber: null }, binding);
  const { authorizedTransaction } = await side.journal.get(`sr2/adapter/${agreement.anchorReceipt.transactionRef.value}`);
  await keep(issued(authorizedTransaction, await side.source.observeBinding()));
  let binding = null;
  const b = Object.create(world, {
    handOff: { value: async (order) => { const handoff = await world.handOff(order); binding = await side.source.observeBinding(); return handoff; } },
    buyerPays: { value: (order) => {
      const { from, target, amountOs, payload } = world.coordinates(order.id), { node, buyerKey } = world.native;
      const transfer = signedTransaction(nativePaymentContent({ from, to: target, amount: amountOs, nonce: node.accountNonce(from) + 1, timestamp: payload.content.timestamp }), buyerKey.signWallet);
      keep(issued(transfer, binding));
      node.apply(transfer);
      return transfer.hash;
    } },
  });
  const minute = (at) => { const ms = start + Math.round(at * MINUTE) - b.now(); assert.ok(ms >= 0, `minute ${at} is not in the past`); b.advanceBoth(ms); };
  return { b, p, start, minute, side };
}

/**
 * `recordPayment` of `paid-access-world.mjs` for `committedTwoSidedPurchase`: the buyer reports its payment at minute `at` while the node does
 * not answer for the payment evidence. It does not wait for the end of the seller's wire attempt: a two-sided order keeps that open for up to
 * 180 s while it looks for the sent record (payment-record-wait.mjs), and only the node's answer or the host's close ends it sooner.
 */
export async function recordTwoSidedPayment(world, at = 3) {
  const { b, p, minute } = world, { script } = b.native.node;
  minute(at);
  await b.handOff(p);
  script.programRead = (record) => { if (record?.metadata.logicalAddress.startsWith('dacs4:payment:')) throw new Error('TEST the node does not answer'); return record; };
  const txHash = b.buyerPays(p);
  await p.call('reportWalletResult', { txHash });
  assert.deepEqual([b.stored(p.id).status, b.host.agent().retainsPaymentClaim(p.jobId, { txHash, payerPayingKey: payloadOf(savedReport(b)).payerPayingKey }), effectsOf(b, p).deliverable], ['settled_verified', true, 1],
    'delivered before payment evidence');
  assert.equal(protocolOf(b, p).stage, 'delivered-evidence-pending');
  return { ...world, txHash };
}
