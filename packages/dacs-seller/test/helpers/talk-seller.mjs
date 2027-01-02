// One seller process and one buyer on the local relay stand-in. The seller runs its real store, host module, connection
// and worker; its two test keys are the stand-in's own. No socket leaves this process. The saved facts of the checks,
// which another part supplies, come from `current` here.
import assert from 'node:assert/strict';
import { createPrivateKey, randomBytes, sign as signRaw, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const { rules: example } = JSON.parse(readFileSync(new URL('../../../../test/fixtures/talkWire/examples.json', import.meta.url)));
export const relay = { origin: 'wss://relay.purchase.test', nodeKey: example.entry.nodeKey, l2psUid: example.entry.l2psUid };
const hook = registerHooks({ load(url, context, next) {
  if (url.endsWith('/test/support/talkRelay.ts')) {
    return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'), { mode: 'transform' }) };
  }
  const result = next(url, context);
  if (!url.endsWith('/dist/wire/talkRelay.js')) return result;
  const source = Buffer.from(result.source).toString(), empty = 'export const installedRelays = deepFreeze([]);';
  assert.ok(source.includes(empty));
  return { ...result, source: source.replace(empty, 'export const installedRelays = deepFreeze([{ chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, chainId: 1, relay: '
    + JSON.stringify(relay) + ' }]);') };
} });
const { createRelayStandIn } = await import('../../../../test/support/talkRelay.ts');
const sdk = await import('@kynesyslabs/dacs');
const negotiate = await import('@kynesyslabs/dacs/negotiate');
const { installedRelays, seal, unseal } = await import('@kynesyslabs/dacs/wire');
hook.deregister();
const { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/ingress/v1');
const { addressForClaim } = await import('../../src/dacs/demos-claims.mjs');
const { DEM_RAIL } = await import('../../src/dacs/listing.mjs');
const { createSellerAuthority } = await import('../../src/dacs/negotiation/authority.mjs');
const { openSellerNegotiation, sellerNegotiation } = await import('../../src/dacs/negotiation/host.mjs');
const { provenEnd } = await import('../../src/dacs/negotiation/proven-end.mjs');
const { createTalkReservations } = await import('../../src/dacs/negotiation/reservations.mjs');
const { createTalkStore } = await import('../../src/dacs/negotiation/store.mjs');
const { SELLER_PROFILE } = await import('../../src/dacs/session-admission.mjs');
const { lifecycleRecord } = await import('./negotiation-store.mjs');

const { canonicalize, sha256Hex, signedBytes, contentHash, identityBundleHash, compositeVerificationAddress, DACS_STANDARD_PIN } = sdk;
const { subtle } = webcrypto;
const hash = value => sha256Hex(canonicalize(value));
const ok = value => ({ ok: true, value });
const base64 = raw => Buffer.from(raw).toString('base64url');
export const jobId = '01J8ME0SXKQ4T9V2RC5HJ6WX7E';
const chainIdentity = installedRelays[0].chainIdentity;

function keyOf(seed) {
  const key = createPrivateKey({ format: 'der', type: 'pkcs8',
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed, 'hex')]) });
  return bytes => new Uint8Array(signRaw(null, bytes, key));
}
export const keys = { buyer:keyOf(example.seeds.buyer), seller: keyOf(example.seeds.seller) };

async function boxKey() {
  const { privateKey } = await subtle.generateKey('X25519', true, ['deriveBits']);
  const { x, d } = await subtle.exportKey('jwk', privateKey);
  return { privateKey, d, key: Buffer.from(x, 'base64url').toString('hex') };
}

export async function until(check, text = 'state', ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail('no ' + text + ' in time');
    await wait(20);
  }
}

const TIMED = 7_200_000;

/** The saved facts of one admitted purchase, with this process's two real account keys. */
async function facts(buyer, seller, start, initiator) {
  const { authority } = structuredClone(await lifecycleRecord());
  const move = value => JSON.parse(JSON.stringify(value).replaceAll('did:demos:agent:' + 'a'.repeat(64), buyer).replaceAll('did:demos:agent:' + 'b'.repeat(64), seller));
  const { verifiedListing: { listing }, buyer: b, seller: s } = move(authority);
  Object.assign(listing, { acceptedRails: [DEM_RAIL], validity: { notBefore: start - 1000, notAfter: start + 9_000_000 } });
  listing.offering.deliverable = { kind: 'storage-program', accessModel: 'public' };
  listing.seller.publicEndpoint = 'https://shop.example';
  if (initiator) listing.pipeline[0].parameters.rfqInitiator = initiator;
  listing.pipeline.splice(1, 2, { kind: 'commit-payee-bound-agreement' }, { kind: 'pay-dem', parameters: { rail: DEM_RAIL.railId } }, { kind: 'deliver-storage-program' });
  // The two bundles and the Listing carry real signatures of the test keys: the Agreement and the agent check them.
  for (const [bundle, key] of [[b.identityBundle, 'buyer'], [s.identityBundle, 'seller'], [listing.seller.identity, 'seller']]) {
    bundle.presentation.signatures[0].signature = base64(keys[key](signedBytes('dacs-bundle-presentation:v1:', identityBundleHash(bundle))));
  }
  listing.signature.value = base64(keys.seller(signedBytes('dacs-listing:v1:', contentHash(listing))));
  const listingPin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  listing.signature = { algorithm: 'ed25519', signer: seller, value: base64(keys.seller(signedBytes('dacs-listing:v1:', listingPin.contentHash))) };
  const session = { job: jobId, parties: { buyer, seller } }, requirement = hash('check');
  const pass = (subject, evaluator, bundleHash) => {
    const record = { recordVersion: '1', jobId, evaluatedParty: subject, bundleHash, requirementHash: requirement, freshness: [], supplementary: [],
      dealSpecific: [], overallDecision: 'pass', generatedAt: start, signature: { algorithm: 'ed25519', signer: evaluator, value: base64(Buffer.alloc(64, 3)) } };
    const receipt = { anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, subject) }, contentHash: contentHash(record), signer: evaluator };
    return { for: { session, subject, evaluator, requirement }, state: 'recorded', record, checked: 'nothing', receipt };
  };
  const buyerBundleHash = identityBundleHash(b.identityBundle), sellerBundleHash = identityBundleHash(s.identityBundle);
  const mutual = { sellerAboutBuyer: pass(buyer, seller, buyerBundleHash), buyerAboutSeller: pass(seller, buyer, sellerBundleHash) };
  const pin = { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS };
  const versions = { ...pin, id: 'dacs-testnet-tp1', chainIdentity, pinVersion: 'one' };
  const saved = { bytes: Buffer.from('signed request'), hash: sha256Hex('signed request'), policyDigest: hash('policy') };
  const payee = addressForClaim(seller), account = payee.slice(2);
  const binding = { jobId, role: 'seller', buyer, seller, account, operationId: 'local', item: listing.offering.title, buyerBundleHash, sellerBundleHash,
    listingPin, listingBytes: canonicalize(listing), contextScopeHash: hash('context'), wallet: addressForClaim(buyer), session: { id: 'both', expiresAt: start + TIMED },
    checkDeadline: start + TIMED - 100_000, versions, policyDigest: saved.policyDigest, requestHash: saved.hash, chain: chainIdentity, rail: DEM_RAIL, payee, payFeeCeilingOs: '100' };
  const admission = { jobId, party: buyer, role: 'buyer', pin, admittedAt: start };
  const participants = [{ role: 'seller', claim: seller, ...SELLER_PROFILE }, { role: 'buyer', claim: buyer, ...SELLER_PROFILE }];
  const parties = { verifiedListing: { disposition: 'verified', listing, pin: listingPin }, buyer: { ...b, vetRecordRef: mutual.sellerAboutBuyer.receipt },
    seller: { ...s, vetRecordRef: mutual.buyerAboutSeller.receipt }, selectedRail: DEM_RAIL, payoutBindings: [{ railId: DEM_RAIL.railId, phaseIndex: 2, payeeAddress: payee }] };
  const live = { binding, facts: { jobSaved: true, saved, admission, payment: { started: null, proof: null } }, local: { profile: versions, policyDigest: saved.policyDigest },
    peer: { bytes: saved.bytes }, settled: true, authenticated: true, bundlesVerified: true, listingVerified: true, requestVerified: true,
    sessionAdmission: { jobId, buyer, buyerBundleHash, listingPin, disposition: 'admitted', participants }, liveChain: chainIdentity,
    decision: { job: 'goes-on', mutual, pair: mutual, refusal: null }, revoked: false, sellerListed: true, otherExecution: false, commitment: false,
    kill: false, shutdown: false, stop: false, purchaseStop: false, authority: parties };
  const profileGate = {
    verify: ({ jobId: id, role, peer, admission: row }) => peer && row?.party === buyer ? ok({ scope: 'admit', jobId: id, role, profile: versions }) : { ok: false, error: { code: 'denied' } },
    enable: ok,
  };
  return { live, account, listing, listingPin, versions, profileGate, ownList: { read: () => [{ party: buyer, pin, addedAt: start }] } };
}

export const RULES = { answerMode: 'rules', lowestPrice: '8', aimPrice: '10' };

const count = value => Object.keys(value ?? {}).length;
/** The plain name of one save: what the new row holds that the row before did not. */
export function stepOf(store, next, last) {
  if (store === 'lifecycle') {
    if (!last) return 'record of the talk';
    if (next.draft && !last.draft) return 'draft answer';
    if (next.agreement && !last.agreement) return 'final Agreement';
    if (next.agreementProposal && !last.agreementProposal) return 'proposal of the buyer';
    if (count(next.outbox) > count(last.outbox)) return 'signed answer';
    if (next.outbox.some((item, i) => item.state !== last.outbox[i].state)) return next.outbox.every(item => item.state === 'acknowledged') ? 'answer received' : 'other';
    return 'message of the buyer';
  }
  for (const [id, slot] of Object.entries(next.signatureSlots)) {
    const kind = id.split(':')[0], before = last.signatureSlots[id];
    if (!before) return 'number for ' + kind;
    if (slot.signature && !before.signature) return 'signature of ' + kind;
  }
  if (next.closedAt !== undefined && last.closedAt === undefined) return 'closing time';
  if (next.openings && !last.openings) return 'draft opening';
  if (next.entry.sealedReply && !last.entry.sealedReply) return 'sealed opening';
  if (next.channelId && !last.channelId) return 'channel';
  if (count(next.submissions) > count(last.submissions)) return 'time of sending';
  if (count(next.staged) > count(last.staged)) return 'box of the buyer';
  if (count(next.processedMessages) > count(last.processedMessages)) return 'message taken';
  if (count(next.proofs) > count(last.proofs)) return 'receipt of the buyer';
  if (next.reviewTarget?.approval && next.reviewTarget.approved && !last.reviewTarget?.approved) return 'approval';
  if (canonicalize(next.answerReview ?? null) !== canonicalize(last.answerReview ?? null)) return 'decision';
  return 'other';
}

/**
 * `w.open()` starts the seller, `w.stop()` ends it, and `w.open()` again is a restart on the same files. `w.cut(name)`
 * ends the seller around one named save: every later write, signature and frame of that run is refused.
 */
// The relay code keeps the latest time of the whole process, so the next world in a file starts after the last one.
let used = 0;
export async function talkWorld(t, { settings = RULES, initiator } = {}) {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'TEST-talk-seller-'));
  const local = createRelayStandIn({ ...example, entry: relay }, 1);
  const buyerPeer = local.host('buyer');
  const first = buyerPeer.now();
  local.advance(used);
  const buyer = 'did:demos:agent:' + buyerPeer.account, seller = 'did:demos:agent:' + local.host('seller').account;
  const start = buyerPeer.now();
  const f = await facts(buyer, seller, start, initiator);
  // The test's time starts with the stand-in's and runs on. `w.advance` moves both.
  const began = performance.now();
  let skipped = 0;
  t.mock.getter(performance, 'timeOrigin', () => start + skipped - began);
  const w = { local, live: f.live, buyer, seller, start, settings, dataDirectory, listing: f.listing, signed: [], sent: [], errors: [], writes: [], sockets: 0, offline: false,
    // What the seller's other parts supply: the ends of the command key. A test that hands the final over sets `w.deal` itself.
    ends: { session: start + TIMED, delegation: start + TIMED, command: start + TIMED },
    now: () => Math.floor(performance.timeOrigin + performance.now()), advance(ms) { skipped += ms; local.advance(ms); },
    sync: () => local.advance(Math.max(0, w.now() - buyerPeer.now())) };
  const WebSocketBefore = globalThis.WebSocket;
  const negotiation = () => ({ relay, settings: w.settings, maxOpenTalks: 2, maxOpenPerBuyer: 1 });
  let run = null;

  const common = active => ({
    profileGate: f.profileGate, ownList: f.ownList, readPayment: () => f.live.facts.payment, readSavedRequest: () => f.live.facts,
    effectBoundary: { signPass: async (_op, inner) => { active(); return { bytes: inner() }; } },
    effectSigner: { claim: seller, sign(bytes) { active(); w.signed.push(Buffer.from(bytes).toString()); return keys.seller(bytes); } },
  });

  // The steps before this part: reservation, admission and the signed entry.
  async function prepare() {
    const { talk, lifecycle } = await createTalkStore({ dataDirectory });
    const row = async () => (await talk.load('seller', jobId)).record;
    const places = createTalkReservations(() => null, { now: w.now, talk, settings: w.settings, settingsRevision: 'one', maxOpenTalks: 2, maxOpenPerBuyer: 1,
      readBinding: () => ok(f.live.binding), inspect: () => null, cleanup() {} });
    assert.equal(await places.reserveTalk({ buyer, seller, jobId, listingPin: f.listingPin, contextScopeHash: f.live.binding.contextScopeHash, continuation: false }), true);
    let last = await row();
    const authority = createSellerAuthority({ account: f.account, talk, lifecycle, now: w.now, pinVersion: 'one', read: () => last, ...common(() => {}),
      current: () => ok({ ...f.live, settings: last.settings, settingsRevision: last.settingsRevision, revision: { talk: last.revision, lifecycle: null } }),
      authorize: () => ok({ through: last.B, approval: { entryHash: hash(last.entry.unsigned) } }) });
    const { compareAndSwap } = talk;
    talk.compareAndSwap = async (...args) => { const r = await compareAndSwap(...args); if (r.status === 'written') last = await row(); return r; };
    assert.deepEqual(await authority.admit(jobId), ok(true));
    const entrySecret = await boxKey();
    const unsigned = { entryVersion: '1', jobId, buyer, seller, listingRef: f.listingPin, ...relay, entryKey: entrySecret.key, expiresAt: start + 300_000 };
    const next = { ...last, revision: last.revision + 1, secrets: { entrySecret: entrySecret.d },
      entry: { identity: 'request', bindingIdentity: 'binding', requestExpiresAt: start + 60_000, issuedAt: start, unsigned } };
    assert.equal((await talk.compareAndSwap('seller', jobId, last.revision, next)).status, 'written');
    const signed = await authority.maySellerSign(jobId, { talk: last.revision, lifecycle: null }, 'entry', signedBytes('dacs-x-rfq-entry:v1:', hash(unsigned)), { entryHash: hash(unsigned) });
    assert.ok(signed.ok, JSON.stringify(signed));
    w.entry = { ...unsigned, signature: { signatureVersion: '1', signer: seller, algorithm: 'ed25519', value: base64(signed.value) } };
    w.signed.length = 0;
  }

  w.open = async () => {
    const peer = local.host('seller');
    const abort = new AbortController(), state = { ended: false };
    const active = () => { if (state.ended) throw new Error('ended'); };
    globalThis.WebSocket = function (url) {
      if (w.offline) throw new Error('offline');
      const socket = peer.socket(url);
      w.sockets += 1;
      w.socket = socket;
      const { send } = socket;
      socket.send = text => { const { type, payload } = JSON.parse(text); if (type === 'send') w.sent.push(payload); return send.call(socket, text); };
      queueMicrotask(w.sync);
      return socket;
    };
    const { effectBoundary, effectSigner, ...given } = common(active);
    const fetchImpl = async (_url, { body, signal }) => {
      const answer = await peer.config.read(body, signal);
      // The stand-in's chain stands still. The relay check wants one that grows, so the height follows the test's time.
      const text = (await new Response(answer.body).text()).replaceAll('"currentHeight":10', '"currentHeight":' + Math.floor(w.now() / 1000));
      return new Response(text, { status: answer.status, headers: { 'content-length': String(Buffer.byteLength(text)) } });
    };
    const wire = { range: true, now: w.now, stopped: () => state.ended, signer: effectSigner, binding: { profile: { chainIdentity, pinVersion: 'one' } } };
    const watch = (name, store) => {
      const { compareAndSwap, create, load } = store;
      const around = step => async (...args) => {
        active();
        const record = args.at(-1);
        const label = stepOf(name, record, (await load('seller', jobId)).record);
        if (w.cutAt === 'before ' + label) { end(); throw new Error('ended'); }
        const result = await step(...args);
        if (['written', 'created'].includes(result.status)) w.writes.push(label);
        if (name === 'talk' && result.status === 'written') f.live.stop = record.stopped; // As the product's port reads it.
        await w.afterStep?.(label);
        if (w.cutAt === 'after ' + label) { end(); throw new Error('ended'); }
        return result;
      };
      Object.assign(store, { compareAndSwap: around(compareAndSwap), create: around(create) });
    };
    const end = () => { w.cutAt = null; state.ended = true; w.wasCut = true; abort.abort(); };
    const config = await sellerNegotiation(f.listing, negotiation(), { chainIdentity });
    const host = await openSellerNegotiation({
      lease: { dataDirectory, manualApprovalSignal: abort.signal }, config, wire, effectBoundary,
      node: w.node === null ? undefined : { rpcUrl: peer.config.rpcUrl, fetchImpl },
      capabilityOf: () => w.capabilities ?? {}, ordinary: () => null, cleanup: () => 'negotiate-failed',
      openPorts({ talk, lifecycle }) {
        watch('talk', talk);
        watch('lifecycle', lifecycle);
        return { ...given, readBinding: () => ok(f.live.binding),
          // The end is read from the saved records by the product's own rule. Payment work stays out of this world.
          async inspect(row) {
            const terminalCause = provenEnd(row, (await lifecycle.load('seller', jobId)).record ?? null, w.now());
            return ok({ noIssue: true, openAttempt: false, commitmentWork: false, payment: false, ...(terminalCause && { terminalCause }) });
          },
          readEnds: () => w.ends, deal: w.deal,
          current: () => (w.live ? ok(w.live) : { ok: false, code: 'runtime' }), onError: error => w.errors.push(error) };
      },
    });
    run = { host, abort, end };
    w.host = host;
    assert.equal(host.runtime.start(abort.signal).ok, true);
    host.runtime.wake(jobId);
    return host;
  };
  w.stop = async () => {
    if (!run) return;
    const { host, end } = run;
    run = null;
    end();
    w.wasCut = false;
    await host.runtime.stop();
  };
  w.row = async () => (await (await createTalkStore({ dataDirectory })).talk.load('seller', jobId)).record;
  w.life = async () => { const r = await (await createTalkStore({ dataDirectory })).lifecycle.load('seller', jobId); return r.status === 'ok' ? r.record : null; };
  w.cut = name => { w.cutAt = name; w.wasCut = false; };
  await prepare();
  w.peer = await buyerSide(w, buyerPeer, f);
  t.after(async () => {
    await w.stop();
    w.peer.close();
    globalThis.WebSocket = WebSocketBefore;
    used = w.now() - first + 1000;
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return w;
}

/** The buyer on its own socket: it opens the talk, sends its turns and keeps everything the seller sent. */
async function buyerSide(w, peer, { live: { authority } }) {
  const member = claim => ({ claim, keyType: 'ed25519', publicKey: Uint8Array.from(Buffer.from(claim.slice(-64), 'hex')) });
  const parties = [['buyer', authority.buyer], ['seller', authority.seller]]
    .map(([role, side]) => ({ role, primaryClaim: w[role], bundleHash: identityBundleHash(side.identityBundle), vetRecordRef: side.vetRecordRef }));
  const contextHash = hash({ contextVersion: '1', entryHash: hash(w.entry), parties });
  const pair = await boxKey();
  const unsigned = { openVersion: '1', contextHash, role: 'buyer', prior: null, fresh: randomBytes(32).toString('hex'), lockKey: pair.key };
  const signature = (domain, value) => ({ signatureVersion: '1', signer: w.buyer, algorithm: 'ed25519', value: base64(keys.buyer(signedBytes(domain, hash(value)))) });
  const opening = { ...unsigned, signature: signature('dacs-x-rfq-open:v1:', unsigned) };
  const base = { role: 'buyer', buyer: member(w.buyer), seller: member(w.seller), contextHash, entryKey: w.entry.entryKey, buyerKey: pair.key, otherJobKeys: new Set(), privateKey: pair.privateKey };
  const from = w.seller.slice(-64);
  const b = { boxes: [], openings: [], turns: [], receipts: [], other: [], channelId: null, client: null, silent: false };
  let socket, session, lock = null, serial = 0, chain = Promise.resolve(), initBox;

  const proposeBytes = (draft, contribution) => Buffer.from(canonicalize({ directVersion: '1', channelId: lock.channelId, kind: 'propose', agreement: { ...draft, signatures: [contribution] } }));
  async function planOf(change = value => value) {
    const { record } = await b.client.getStatus(jobId), generatedAt = w.now();
    return { generatedAt, plan: negotiate.createFixedPriceAgreementSigningPlan(change(structuredClone(negotiate.deriveRfqAgreement({ ...record.authority, session: record.session, generatedAt })))) };
  }

  async function read(box) {
    b.boxes.push(box);
    if (!lock) {
      const inner = await unseal({ ...base, stage: 'reply', sellerKey: box.encrypted.ephemeralKey, buyerNonce: hash(opening) }, { from, ...box });
      assert.equal(inner?.kind, 'opening', 'the first box is the seller\'s signed opening');
      b.openings.push(inner.value);
      const nonces = { buyerNonce: hash(opening), sellerNonce: hash(inner.value) };
      const channelId = negotiate.negotiationChannelId({ jobId, listingRef: authority.verifiedListing.pin, buyer: w.buyer, seller: w.seller, ...nonces });
      b.client = negotiate.createDurableRfqLifecycleClient({ role: 'buyer', store: negotiate.createInMemoryDurableRfqLifecycleStore(), nowMs: w.now,
        transport: { reconcile: async () => ({ disposition: 'acknowledged', verifiedAt: w.now() }),
          publish: async packet => { if (packet.kind === 'agreement-proposal') { b.proposal = packet; if (w.holdProposal) return { disposition: 'indeterminate', reason: 'handed to the test' }; }
            b.last = packet.kind === 'turn' ? Buffer.from(packet.message, 'base64url') : proposeBytes(packet.plan.draft, packet.buyerContribution.signature); await b.post(b.last); return { disposition: 'acknowledged', verifiedAt: w.now() }; } },
        signChannelMessage: ({ signedBytes: bytes }) => ({ signatureVersion: '1', signer: w.buyer, algorithm: 'ed25519', value: base64(keys.buyer(bytes)) }),
        agreementSigner: { party: w.buyer, algorithm: 'ed25519', sign: keys.buyer }, verifyAgreementContribution: () => 'valid' });
      lock = { ...base, stage: 'data', sellerKey: box.encrypted.ephemeralKey, buyerNonce: nonces.buyerNonce, channelId };
      const opened = await b.client.open({ ...structuredClone(authority), jobId, ...nonces });
      assert.equal(opened.status, 'ready', JSON.stringify(opened));
      b.channelId = channelId;
      return;
    }
    if (box.encrypted.ephemeralKey === lock.sellerKey) {
      const inner = await unseal(lock, { from, ...box });
      if (inner) {
        if (inner.kind === 'receipt') b.receipts.push(inner.value);
        else b.turns.push({ bytes: Buffer.from(inner.bytes).toString(), value: inner.value });
        return;
      }
      const again = await unseal({ ...base, stage: 'reply', sellerKey: lock.sellerKey, buyerNonce: hash(opening) }, { from, ...box });
      if (again) { b.openings.push(again.value); return; }
    }
    b.other.push(box);
  }

  const raw = (type, payload, timestamp = w.now()) => socket.send(JSON.stringify({ type, payload, requestId: String(++serial), timestamp }));
  b.connect = async () => {
    socket = peer.socket(relay.origin + '/?hello=' + randomBytes(16).toString('hex'));
    const ready = Promise.withResolvers();
    socket.addEventListener('message', ({ data }) => {
      const frame = JSON.parse(data);
      if (frame.type === 'hello') {
        ({ session } = frame.payload);
        const { l2psUid } = relay, timestamp = w.now();
        raw('register', { publicKey: peer.account, l2psUid, proof: peer.proof('register', session, peer.account, timestamp) }, timestamp);
      }
      if (frame.type === 'registered') ready.resolve();
      if (frame.type === 'message' && !b.silent) chain = chain.then(() => read({ encrypted: frame.payload.encrypted, messageHash: frame.payload.messageHash }))
        .catch(error => w.errors.push(error));
    });
    w.sync();
    await ready.promise;
  };
  const put = box => raw('send', { to: from, encrypted: box.encrypted, messageHash: box.messageHash });
  b.sendOpening = async () => { initBox ??= await seal({ ...base, stage: 'init' }, Buffer.from(canonicalize(opening))); put(initBox); };
  b.stray = async () => {
    const other = { ...unsigned, contextHash: hash('another talk') };
    put(await seal({ ...base, stage: 'init', contextHash: other.contextHash }, Buffer.from(canonicalize({ ...other, signature: signature('dacs-x-rfq-open:v1:', other) }))));
  };
  b.post = async bytes => { const box = await seal(lock, bytes); assert.ok(box); put(box); };
  b.receipt = async ({ value }) => {
    const message = { ...value };
    delete message.signature;
    const target = { channelReceiptVersion: '1', channelId: lock.channelId, sequence: message.sequence, messageHash: hash(message), receiver: w.buyer };
    await b.post(Buffer.from(canonicalize({ ...target, signature: signature('dacs-channel-receipt:v1:', target) })));
  };
  b.decline = () => b.client.sendReject(jobId, 'price');
  b.stop = () => b.client.sendAbort(jobId, 'withdrawn');
  b.offer = async amount => { const r = await b.client.sendOffer(jobId, { rfqProposalVersion: '1', price: { amount, currency: 'DEM' } }); assert.equal(r.status, 'ready', JSON.stringify(r)); };
  /** The buyer's own client signs and sends its proposal. */
  b.propose = async () => {
    const { generatedAt, plan } = await planOf();
    const r = await b.client.startAgreement(jobId, { generatedAt, approvedAgreementHash: plan.agreementHash });
    assert.equal(r.record?.agreement?.plan.agreementHash, plan.agreementHash, JSON.stringify(r));
    return { bytes: b.last, plan };
  };
  /** A proposal made by hand, with another text or another key. The relay code seals none with a wrong signature. */
  b.forge = async ({ change, key = 'buyer' } = {}) => {
    const { plan } = await planOf(change);
    const bytes = proposeBytes(plan.draft, { party: w.buyer, algorithm: 'ed25519', value: base64(keys[key](Uint8Array.from(plan.signedBytes))) });
    if (key === 'buyer') await b.post(bytes);
    return { bytes, plan };
  };
  b.take = async ({ bytes }) => {
    const packet = { packetVersion: '1', kind: 'turn', jobId, channelId: lock.channelId, sender: w.seller, recipient: w.buyer, message: Buffer.from(bytes).toString('base64url') };
    const r = await b.client.receive({ ...packet, packetId: negotiate.rfqLifecyclePacketId(packet) });
    assert.equal(r.status, 'ready', JSON.stringify(r));
    return r.record;
  };
  b.close = () => socket?.close();
  b.gotReply = () => until(() => b.channelId, 'signed opening of the seller');
  await b.connect();
  return b;
}
