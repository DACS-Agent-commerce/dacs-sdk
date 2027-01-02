// Unshipped test helper: an agreed price in the seller's real store, and the real talk host that commits it over the seller's
// real wallet session, anchor, journals, effect boundary and manual approver. The node is the scripted one, the buyer is a
// second lifecycle client in this process, and the keys are test keys. Stand-ins: the live facts of the checks (`live`), the
// agent's range record (`agent`, which another piece supplies) and the capability row.
import assert from 'node:assert/strict';
import { createPrivateKey, sign as signRaw } from 'node:crypto';
import './kit-guard-fixture.mjs';

const { mnemonicSigner, PASS_WINDOW_MS, walletSessionWorld } = await import('./seller-wallet-session-world.mjs');
const { jsonResponse, ok: answer, privateDataDirectory, T0 } = await import('./seller-node-wallet-world.mjs');
const { canonicalize, compositeVerificationAddress, contentHash, DACS_STANDARD_PIN, identityBundleHash, sha256Hex, signedBytes } = await import('@kynesyslabs/dacs');
const { createDurableRfqLifecycleClient, createFixedPriceAgreementSigningPlan, createInMemoryDurableRfqLifecycleStore, createInMemoryRfqLifecycleNetwork,
  deriveRfqAgreement } = await import('@kynesyslabs/dacs/negotiate');
const { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/ingress/v1');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { boundedArtifactReads } = await import('../../src/bounded-artifact-reads.mjs');
const { createSellerApprovers } = await import('../../src/cli/seller-approvers.mjs');
const { addressForClaim } = await import('../../src/dacs/demos-claims.mjs');
const { DEM_RAIL } = await import('../../src/dacs/listing.mjs');
const { openSellerNegotiation } = await import('../../src/dacs/negotiation/host.mjs');
const { buildAdoptedSessionPatch, buildSessionRecord } = await import('../../src/dacs/negotiation/purchase-checks.mjs');
const { createTalkStore } = await import('../../src/dacs/negotiation/store.mjs');
const { contributionVerifier } = await import('../../src/dacs/purchase-protocol.mjs');
const { SELLER_PROFILE } = await import('../../src/dacs/session-admission.mjs');
const { createOperatorBuyerAccess } = await import('../../src/devnet-demo/buyer-access.mjs');
const { bindCommitmentWindow } = await import('../../src/devnet-demo/commitment-window.mjs');
const { createRangeRecord } = await import('../../src/dacs/seller-range-record.mjs');

export { T0 };
export const jobId = '01J8ME0SXKQ4T9V2RC5HJ6WX7E';
const relay = { origin: 'wss://relay.purchase.test', nodeKey: 'ab'.repeat(32), l2psUid: 'dacs-p2-testnet' };
const start = T0 - 120_000, sessionEnd = start + 7_200_000, B = sessionEnd - 1_800_000;
const hash = value => sha256Hex(canonicalize(value));
const ok = value => ({ ok: true, value });
const base64 = raw => Buffer.from(raw).toString('base64url');
const buyerKey = createPrivateKey({ format: 'der', type: 'pkcs8', key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 9)]) });
const buyer = { claim: 'did:demos:agent:' + Buffer.from(buyerKey.export({ format: 'jwk' }).x, 'base64url').toString('hex'), sign: bytes => new Uint8Array(signRaw(null, bytes, buyerKey)) };
const signatureBy = (author, domain, value) => ({ signatureVersion: '1', signer: author.claim, algorithm: 'ed25519', value: base64(author.sign(signedBytes(domain, hash(value)))) });

function listingOf(seller, bundle) {
  const unsigned = {
    dacsVersion: '1', listingVersion: 1, listingId: 'TEST-range-report',
    seller: { identity: bundle, displayName: 'Shop', publicEndpoint: 'https://shop.example' },
    offering: { title: 'Report', description: 'Report', category: 'data.test', tags: ['report'], deliverable: { kind: 'storage-program', accessModel: 'public' } },
    buyerRequirement: { requirementVersion: '1', required: [] },
    pricing: { kind: 'negotiable', bandCenter: { amount: '10', currency: 'DEM' }, minPct: 20, maxPct: 20 }, acceptedRails: [DEM_RAIL],
    pipeline: [{ kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } }, { kind: 'commit-payee-bound-agreement' },
      { kind: 'pay-dem', parameters: { rail: DEM_RAIL.railId } }, { kind: 'deliver-storage-program' }],
    terms: { deadlineSecAfterCommit: 21_600 }, validity: { notBefore: start - 1000, notAfter: start + 90_000_000 },
  };
  return { ...unsigned, signature: { algorithm: 'ed25519', signer: seller.claim, value: base64(seller.sign(signedBytes('dacs-listing:v1:', contentHash(unsigned)))) } };
}

/** What both checks proved and saved for this purchase, and the live reading of the same facts. */
function checkedFacts(seller, pinVersion = 'set with the session') {
  const chainIdentity = TP1_APPROVED_IDENTITY_RECORD.chainIdentity, parties = { buyer: buyer.claim, seller: seller.claim };
  const bundle = ref => ({ bundleVersion: '1', presentedBy: ref, presentedAt: start - 2000, claims: [{ ref }], presentation: { kind: 'per-claim', signatures: [{ ref, signature: 'proof' }] } });
  const bundles = { buyer: bundle(buyer.claim), seller: bundle(seller.claim) }, listing = listingOf(seller, bundles.seller);
  const listingPin = { listingId: listing.listingId, version: 1, contentHash: contentHash(listing) }, requirement = hash('check');
  const pass = (subject, evaluator, bundleHash) => {
    const record = { recordVersion: '1', jobId, evaluatedParty: subject, bundleHash, requirementHash: requirement, freshness: [], supplementary: [], dealSpecific: [],
      overallDecision: 'pass', generatedAt: start, signature: { algorithm: 'ed25519', signer: evaluator, value: base64(Buffer.alloc(64, 3)) } };
    return { for: { session: { job: jobId, parties }, subject, evaluator, requirement }, state: 'recorded', record, checked: 'nothing',
      receipt: { anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, subject) }, contentHash: contentHash(record), signer: evaluator } };
  };
  const buyerBundleHash = identityBundleHash(bundles.buyer), sellerBundleHash = identityBundleHash(bundles.seller), payee = addressForClaim(seller.claim);
  const mutual = { sellerAboutBuyer: pass(buyer.claim, seller.claim, buyerBundleHash), buyerAboutSeller: pass(seller.claim, buyer.claim, sellerBundleHash) };
  const pin = { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS };
  const versions = { ...pin, id: 'dacs-testnet-tp1', chainIdentity, pinVersion };
  const saved = { bytes: Buffer.from('signed request'), hash: sha256Hex('signed request'), policyDigest: hash('policy') };
  const binding = { jobId, role: 'seller', ...parties, account: payee.slice(2), operationId: 'local', item: listing.offering.title, buyerBundleHash, sellerBundleHash, listingPin,
    listingBytes: canonicalize(listing), contextScopeHash: hash('context'), wallet: addressForClaim(buyer.claim), session: { id: 'both', expiresAt: sessionEnd }, checkDeadline: sessionEnd - 100_000,
    versions, policyDigest: saved.policyDigest, requestHash: saved.hash, chain: chainIdentity, rail: DEM_RAIL, payee, payFeeCeilingOs: '3000000000' };
  const admission = { jobId, party: buyer.claim, role: 'buyer', pin, admittedAt: start };
  const sessionAdmission = { jobId, buyer: buyer.claim, buyerBundleHash, listingPin, disposition: 'admitted',
    participants: [{ role: 'seller', claim: seller.claim, ...SELLER_PROFILE }, { role: 'buyer', claim: buyer.claim, ...SELLER_PROFILE }] };
  const authority = { verifiedListing: { disposition: 'verified', listing, pin: listingPin }, buyer: { identityBundle: bundles.buyer, vetRecordRef: mutual.sellerAboutBuyer.receipt },
    seller: { identityBundle: bundles.seller, vetRecordRef: mutual.buyerAboutSeller.receipt }, selectedRail: DEM_RAIL, payoutBindings: [{ railId: DEM_RAIL.railId, phaseIndex: 2, payeeAddress: payee }] };
  const live = { binding, facts: { jobSaved: true, saved, admission, payment: { started: null, proof: null } }, local: { profile: versions, policyDigest: saved.policyDigest }, peer: { bytes: saved.bytes },
    settled: true, authenticated: true, bundlesVerified: true, listingVerified: true, requestVerified: true, sessionAdmission, liveChain: chainIdentity,
    decision: { job: 'goes-on', mutual, pair: mutual, refusal: null }, revoked: false, sellerListed: true, otherExecution: false, commitment: false, kill: false, shutdown: false, stop: false, purchaseStop: false };
  const profileGate = { enable: ok, verify: ({ jobId: id, role, admission: row }) => (row?.party === buyer.claim ? ok({ scope: 'admit', jobId: id, role, profile: versions }) : { ok: false, error: { code: 'denied' } }) };
  return { live, authority, listing, evidence: { admission, sessionAdmission, mutual }, profileGate, ownList: { read: () => [{ party: buyer.claim, pin, addedAt: start }] } };
}

/** Runs the price talk to its final Agreement: 9 DEM offered by the buyer and accepted, both signatures, saved in the seller's store. */
async function agree({ talk, lifecycle }, seller, f) {
  let at = start;
  const { binding } = f.live, party = (role, side) => ({ role, primaryClaim: binding[role], bundleHash: binding[role + 'BundleHash'], vetRecordRef: side.vetRecordRef });
  const entry = { entryVersion: '1', jobId, buyer: buyer.claim, seller: seller.claim, listingRef: binding.listingPin, ...relay, entryKey: '7'.repeat(64), expiresAt: start + 300_000 };
  const signedEntry = { ...entry, signature: signatureBy(seller, 'dacs-x-rfq-entry:v1:', entry) };
  const contextHash = hash({ contextVersion: '1', entryHash: hash(signedEntry), parties: [party('buyer', f.authority.buyer), party('seller', f.authority.seller)] });
  const opening = (author, role, prior, fill) => {
    const unsigned = { openVersion: '1', contextHash, role, prior, fresh: fill.repeat(64), lockKey: fill.repeat(64) };
    return { ...unsigned, signature: signatureBy(author, 'dacs-x-rfq-open:v1:', unsigned) };
  };
  const buyerOpening = opening(buyer, 'buyer', null, '4'), sellerOpening = opening(seller, 'seller', hash(buyerOpening), '5');
  const nonces = { buyerNonce: hash(buyerOpening), sellerNonce: hash(sellerOpening) };
  const first = { storeVersion: 1, revision: 0, role: 'seller', jobId, binding, reservation: { at: start }, settings: { answerMode: 'rules', lowestPrice: '8' }, settingsRevision: 'one', B,
    lastClock: start, paused: false, stopped: false, signatureSlots: {} };
  assert.equal((await talk.create(first)).status, 'created');
  const network = createInMemoryRfqLifecycleNetwork(), timed = result => ('verifiedAt' in result ? { ...result, verifiedAt: at } : result);
  const transport = { publish: async packet => timed(await network.transport.publish(packet)), reconcile: async packet => timed(await network.transport.reconcile(packet)) };
  const client = (role, author, store) => createDurableRfqLifecycleClient({ role, store, transport, nowMs: () => at, mayCosign: () => true, verifyAgreementContribution: contributionVerifier,
    signChannelMessage: ({ signedBytes: bytes }) => ({ signatureVersion: '1', signer: author.claim, algorithm: 'ed25519', value: base64(author.sign(bytes)) }),
    agreementSigner: { party: author.claim, algorithm: 'ed25519', sign: author.sign } });
  const theirs = client('buyer', buyer, createInMemoryDurableRfqLifecycleStore()), ours = client('seller', seller, lifecycle);
  const ready = result => { assert.equal(result.status, 'ready', JSON.stringify(result.reason ?? result.code ?? result.status)); at += 1000; return result.record; };
  for (const side of [theirs, ours]) ready(await side.open({ ...structuredClone(f.authority), jobId, ...nonces }));
  ready(await theirs.sendOffer(jobId, { rfqProposalVersion: '1', price: { amount: '9', currency: 'DEM' } }));
  ready(await ours.receive(network.take(seller.claim)));
  ready(await ours.sendAccept(jobId));
  const accepted = ready(await theirs.receive(network.take(buyer.claim)));
  const { agreementHash } = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...accepted.authority, session: accepted.session, generatedAt: at }));
  const generatedAt = at;
  ready(await theirs.startAgreement(jobId, { generatedAt, approvedAgreementHash: agreementHash }));
  const life = ready(await ours.receive(network.take(seller.claim))), agreement = life.agreement.finalized, target = { generatedAt, agreementHash };
  assert.equal(contentHash(agreement), agreementHash);
  const slot = (domain, value, bytes, approval, signature) => ({ domain, target: value, bytes: Buffer.from(bytes).toString(), signer: seller.claim, approval, signature });
  const closed = { ...first, revision: 1, lastClock: at, admission: f.evidence, entry: { identity: 'request', bindingIdentity: 'binding', requestExpiresAt: start + 60_000, issuedAt: start, unsigned: entry },
    openings: { buyer: buyerOpening, seller: sellerOpening }, channelId: life.channelId, ...nonces, agreementApproval: target, closedAt: at, boundHash: agreementHash, boundGeneration: 1,
    purchase: { jobId, operationId: jobId, agreementHash }, signatureSlots: {
      entry: slot('dacs-x-rfq-entry:v1:', entry, signedBytes('dacs-x-rfq-entry:v1:', hash(entry)), { entryHash: hash(entry) }, signedEntry.signature.value),
      agreement: slot('dacs-payee-bound-agreement:v1:', target, 'dacs-payee-bound-agreement:v1:' + agreementHash, target, agreement.signatures[1].value) } };
  assert.equal((await talk.compareAndSwap('seller', jobId, 0, closed)).status, 'written');
  return { agreement, agreementHash };
}

/**
 * `w.open()` opens the talk host over the current session, `w.stop()` ends it, `w.restart()` is a new process over the same files.
 * `w.operator(ask)` answers each question of the approver, `w.asks` lists the artifact kinds asked, `w.commit()` sends the buyer's
 * commitment request, `w.advance(ms)` moves the seller's clock.
 */
export async function talkCommitmentWorld(t) {
  const time = { now: T0 }, now = () => time.now;
  // The host's clock follows the test's clock alone.
  t.mock.getter(performance, 'timeOrigin', () => 0);
  const w = { asks: [], signed: [], renewals: 0, sessions: new Map(), sessionSaves: true, operator: () => true, live: null, capability: true, errors: [], advance(ms) { time.now += ms; } };
  let approvers, host, abort;
  let record;
  const agent = { listingPin: null, durableSessionOf: id => structuredClone(w.sessions.get(id)) ?? null, readAdoptedSession: async id => record.readAdoptedSession(id),
    saveFinalizedSession: async (id, session) => (w.sessionSaves ? record.saveFinalizedSession(id, session) : { ok: false }) };
  const buyerAccess = createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: id => (id === jobId ? addressForClaim(buyer.claim) : null) });
  const makeApprovers = async (dataDirectory, claim, listing) => {
    abort = new AbortController();
    approvers = await createSellerApprovers({ config: { sellerApproval: { mode: 'manual' } }, dataDirectory, claim, listing, buyerAccess,
      sellerSessions: agent, observePayment: () => null, artifactAuthority: 'TEST-RUN-seller-node-wallet-0001', manualApprovalSignal: abort.signal, now,
      openChannel: async () => ({ endSignal: abort.signal, close() {}, authorize: async ({ request }) => { w.asks.push(request.content?.artifactKind ?? request.method); return w.operator(request); } }) });
    return approvers.approve;
  };
  const directory = privateDataDirectory(t), signer = await mnemonicSigner(), f = checkedFacts(signer);
  w.world = await walletSessionWorld(t, { directory, approve: await makeApprovers(directory, signer.claim, f.listing), options: { approvalMode: 'manual', clock: { now }, signer, buyerAccess } });
  const { node } = w.world;
  f.live.binding.versions.pinVersion = w.world.stages.binding.profile.pinVersion;
  node.reply = row => (row.body?.params[0].message === 'getAddressInfo' ? jsonResponse(answer({ balance: w.balance ?? '1000000000000' })) : w.reply?.(row));
  Object.assign(w, { live: f.live, listing: f.listing, node });
  agent.listingPin = f.live.binding.listingPin;
  const store = await createTalkStore({ dataDirectory: w.world.directory });
  Object.assign(w, await agree(store, signer, f));
  const patch = buildAdoptedSessionPatch({ agreement: w.agreement, agreementHash: w.agreementHash, valuesDigest: 'd'.repeat(64) });
  assert.equal(patch.ok, true);
  // The seller agent's own record of the deal, over a map instead of its files.
  record = createRangeRecord({ seller: signer.claim, listingPin: agent.listingPin, vetted: true, load: id => w.sessions.get(id), withJob: (id, work) => work(structuredClone(w.sessions.get(id))),
    start: async session => session, save: async session => { w.sessions.set(session.jobId, structuredClone(session)); } });
  const { agreement, agreementHash } = w, sessionRecord = buildSessionRecord(jobId, f.authority.buyer.identityBundle, f.live.binding.buyerBundleHash);
  assert.deepEqual([await record.retainTalkAgreement({ jobId, sessionRecord, agreement, agreementHash }), await record.saveTalkBinding({ jobId, agreementHash, generation: 1 }),
    await record.saveAdoptedSession(jobId, patch.value)], [{ ok: true }, { ok: true }, { ok: true }]);
  w.creates = () => node.broadcasts.filter(tx => tx.content.data[1]?.metadata?.artifactKind === 'FinalityCommitmentRecord').length;
  w.row = async () => (await (await createTalkStore({ dataDirectory: w.world.directory })).talk.load('seller', jobId)).record;

  w.open = async ({ bindApprover = true } = {}) => {
    const { effectBoundary, session } = w.finalized, { stages, port } = w.world, state = { ended: false };
    approvers.bindSourceBinding(session.transport.transportBinding);
    bindCommitmentWindow(session.artifactJournal, agent.durableSessionOf, now);
    const sign = bytes => { w.signed.push(Buffer.from(bytes).toString().split(':')[0]); return signer.sign(bytes); };
    const wire = { range: true, now, stopped: () => state.ended, binding: stages.binding, signer: { ...signer, sign, signBytes: sign } };
    const { anchor: bounded } = boundedArtifactReads(port.artifactAnchor, { signal: abort.signal, timeoutMs: PASS_WINDOW_MS });
    // The commitment answers a plain code; the anchor's own refusal is kept for the test to read.
    const anchor = { ...bounded, publish: input => bounded.publish(input).then(sent => { w.sent = sent; return sent; }, error => { w.errors.push(error); throw error; }) };
    host = await openSellerNegotiation({ lease: { dataDirectory: directory, manualApprovalSignal: abort.signal }, wire, effectBoundary, capabilityOf: () => ({}), ordinary: () => null, cleanup: () => null,
      config: { relay, settings: { answerMode: 'rules', lowestPrice: '8' }, maxOpenTalks: 2, maxOpenPerBuyer: 1 },
      commitment: { session, anchor, agent, listing: f.listing, ...(bindApprover && { approver: approvers.talk }),
        readCapabilityJob: id => (w.capability && id === jobId ? { jobId, agreementHash: w.agreementHash, expiresAt: sessionEnd, delegationExpiresAt: sessionEnd } : null) },
      openPorts: () => ({ profileGate: f.profileGate, ownList: f.ownList, readPayment: () => f.live.facts.payment, readSavedRequest: () => f.live.facts, renew: async () => { w.renewals += 1; return true; },
        readBinding: () => ok(f.live.binding), inspect: () => ok({ noIssue: true, openAttempt: false, commitmentWork: false, payment: false }), current: () => (w.live ? ok(w.live) : { ok: false, code: 'runtime' }),
        connectSocket: async () => ({ ok: false, code: 'offline' }), onError: error => w.errors.push(error) }) });
    assert.equal(host.runtime.start(abort.signal).ok, true);
    // The next start reads each saved talk before it serves. Another piece does this for a talk with a purchase.
    w.end = async () => { state.ended = true; abort.abort(); await host.runtime.stop(); await approvers.stop(); };
    w.host = host;
    w.approve = approvers.talk;
    return host;
  };
  w.commit = change => host.commitTalk(jobId, { authenticated: true, body: { jobId }, agreementHash: w.agreementHash, sessionId: 'both', generation: 1,
    contextScopeHash: f.live.binding.contextScopeHash, admittedAt: now(), ...change });
  w.restart = async options => {
    await w.end();
    w.world.options.approve = await makeApprovers(directory, signer.claim, f.listing);
    w.finalized = await w.world.restart();
    return w.open(options);
  };
  w.finalized = await w.world.finalize();
  t.after(() => w.end?.());
  return w;
}
