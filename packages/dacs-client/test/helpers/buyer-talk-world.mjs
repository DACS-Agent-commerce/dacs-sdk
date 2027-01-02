import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, sign as ed25519, verify } from 'node:crypto';
import * as modules from 'node:module';
import { contentHash } from '@kynesyslabs/dacs/canonical';
import examples from '../../../../test/fixtures/talkWire/examples.json' with { type: 'json' };

// Local only: public example keys, a relay inside this process and no network.
export const supported = typeof modules.registerHooks === 'function' && typeof WebSocket === 'function';
const { seeds, entry: sample } = examples.rules;
const relay = { origin: 'wss://relay.purchase.test', nodeKey: sample.nodeKey, l2psUid: sample.l2psUid };
const chainId = 1, rpcUrl = 'https://chain.example.invalid/';
if (supported) {
  const target = new URL('../../../../dist/wire/talkRelay.js', import.meta.url).href;
  modules.registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (url !== target && !url.startsWith(target + '?scenario=')) return loaded;
    const source = Buffer.from(loaded.source).toString('utf8'), empty = 'export const installedRelays = deepFreeze([]);';
    assert.equal(source.split(empty).length, 2);
    return { ...loaded, source: source.replace(empty, `export const installedRelays = deepFreeze([{ chainIdentity:
      TP1_APPROVED_IDENTITY_RECORD.chainIdentity, chainId: ${chainId}, relay: ${JSON.stringify(relay)} }]);`) };
  } });
}
const { seal, unseal, TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { buildNegotiationMessage, negotiationChannelId } = await import('@kynesyslabs/dacs/negotiate');
const { savedJob, account: { accountId }, jobId, hash } = await import('./negotiation-gate.mjs');
const { now: started } = await import('./negotiation-limits.mjs');
const { createBuyerJournal } = await import('../../src/dacs/negotiation-store.mjs');
const { createBuyerDriver } = await import('../../src/dacs/negotiation-driver.mjs');
const { partiesOf } = await import('../../src/dacs/negotiation-authority.mjs');
const { unconfirmed } = await import('../../src/dacs/negotiation-view.mjs');
const { connectBuyerTalk } = await import('../../src/host/buyer-talk-connection.mjs');
export { jobId };

const copy = structuredClone;
const der = (oid, seed) => ({ format: 'der', type: 'pkcs8', key: Buffer.from('302e020100300506032b65' + oid + '04220420' + seed, 'hex') });
function person(seed) {
  const key = createPrivateKey(der('70', seed)), open = createPublicKey(key);
  const id = open.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  return { id, claim: 'did:demos:agent:' + id, open, sign: bytes => ed25519(null, Buffer.from(bytes), key) };
}
export const people = { buyer: person(seeds.buyer), seller: person(seeds.seller), node: person(seeds.node) };
const { buyer, seller } = people;
const text = value => new TextEncoder().encode(value);
const canonical = value => text(JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
const stamp = (who, bytes) => ({ signatureVersion: '1', signer: who.claim, algorithm: 'ed25519', value: who.sign(bytes).toString('base64url') });
const member = who => ({ claim: who.claim, keyType: 'ed25519', publicKey: Buffer.from(who.id, 'hex') });
const x25519 = seed => crypto.subtle.importKey('pkcs8', der('6e', seed).key, 'X25519', false, ['deriveBits']);

// One running clock across all restarts of a scenario. Reset only between independent tests.
let ahead = 0;
let origin = performance.now();
export function resetClock() {
  origin = performance.now();
  ahead = 0;
}
export const time = () => started + Math.floor(performance.now() - origin) + ahead;
export const forward = ms => { ahead += ms; };

// The seller answers in the background.
export async function eventually(check) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  return Boolean(check());
}

function createRelay() {
  const rows = [], sockets = new Set(), r = { rows, sent: [], offline: false, onBox: null };
  const message = row => ({ type: 'message', payload: { from: row.from, encrypted: row.encrypted, messageHash: row.messageHash, offline: false }, timestamp: time() });
  class Socket extends EventTarget {
    readyState = 0;
    constructor(url) {
      super();
      this.url = url;
      this.session = hash('one session for every connection, as in the node');
      sockets.add(this);
      queueMicrotask(() => {
        if (r.offline) return this.close();
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
        const data = people.node.sign(text(['l2ps-im:v2', 'hello', '0x' + relay.nodeKey, this.session, url.split('hello=')[1]].join(':'))).toString('hex');
        this.emit({ type: 'hello', payload: { nodeKey: '0x' + relay.nodeKey, session: this.session, proofDomain: 'l2ps-im:v2',
          signature: { type: 'ed25519', data } }, timestamp: time() });
      });
    }
    emit(frame) { queueMicrotask(() => this.readyState === 1 && this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }))); }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      sockets.delete(this);
      this.dispatchEvent(new Event('close'));
    }
    send(raw) {
      const { type, payload, requestId, timestamp } = JSON.parse(raw);
      const reply = (kind, value) => this.emit({ type: kind, payload: value, requestId, timestamp: time() });
      if (type !== 'send') {
        const subject = type === 'register' ? buyer.id : seller.id;
        const signed = ['l2ps-im:v2', type, '0x' + relay.nodeKey, this.session, relay.l2psUid, subject, timestamp].join(':');
        assert.ok(verify(null, Buffer.from(signed), buyer.open, Buffer.from(payload.proof, 'hex')));
      }
      if (type === 'register') return reply('registered', { success: true, publicKey: buyer.id, l2psUid: relay.l2psUid, onlinePeers: [seller.id] });
      if (type === 'history') {
        const end = payload.beforeId ? rows.findIndex(row => row.id === payload.beforeId) : rows.length;
        if (payload.beforeId) assert.equal(rows[end].timestamp, payload.before);
        const start = Math.max(0, end - payload.limit);
        return reply('history_response', { messages: rows.slice(start, end).reverse(), hasMore: start > 0 });
      }
      r.sent.push(payload.messageHash);
      const duplicate = rows.some(row => row.messageHash === payload.messageHash);
      if (!duplicate) add(buyer.id, seller.id, payload);
      reply('message_sent', { messageHash: payload.messageHash, l2psStatus: 'submitted', ...(duplicate && { duplicate }) });
      void r.onBox?.({ encrypted: payload.encrypted, messageHash: payload.messageHash });
    }
  }
  function add(from, to, { encrypted, messageHash }) {
    const row = { from, to, encrypted, messageHash, l2psUid: relay.l2psUid, id: 'm' + String(rows.length + 1).padStart(6, '0'), timestamp: time(),
      l2psTxHash: null, status: 'delivered' };
    rows.push(row);
    return row;
  }
  r.push = box => {
    const row = add(seller.id, buyer.id, box);
    for (const socket of sockets) socket.emit(message(row));
  };
  r.drop = () => { for (const socket of [...sockets]) socket.close(); };
  r.Socket = Socket;
  return r;
}

export async function world({ until } = {}) {
  const base = await savedJob(undefined, undefined, { until }), raw = JSON.stringify({ talk: base.facts.talk, live: base.live })
    .replaceAll('b'.repeat(64), buyer.id).replaceAll('a'.repeat(64), seller.id);
  const { talk, live } = JSON.parse(raw);
  const { listing } = talk.binding.authority.verifiedListing, pin = { ...talk.limits.listing, contentHash: contentHash(listing) };
  const listingSignature = seller.sign(text('dacs-listing:v1:' + pin.contentHash)).toString('base64url');
  for (const place of [talk, live]) {
    place.binding.authority.verifiedListing.listing.signature.value = listingSignature;
    place.binding.authority.verifiedListing.pin = pin;
    place.limits.listing = pin;
    place.binding.relay = relay;
  }
  delete talk.channelId;
  delete talk.openedAt;
  const s = { talk, live, facts: { talk: null, lifecycle: null }, relay: createRelay(), signed: [], writes: [], others: [],
    stopped: false, cut: null, replies: true };
  globalThis.WebSocket = s.relay.Socket;

  // A stopped process saves and signs nothing more, whatever still runs in it.
  const alive = run => { if (run.stopped) throw new Error('interrupted'); };
  function put(field, record, run) {
    alive(run);
    const at = s.writes.length;
    s.writes.push(field);
    run.stopped = s.cut === 'before ' + at;
    alive(run);
    s.facts[field] = copy(record);
    run.stopped = s.cut === 'after ' + at;
    alive(run);
    return copy(record);
  }
  const store = (field, run) => ({
    load: async () => s.facts[field] ? { status: 'ok', record: copy(s.facts[field]) } : { status: 'missing' },
    create: async record => ({ status: 'created', record: put(field, record, run) }),
    async compareAndSwap(role, id, revision, record) {
      assert.deepEqual([role, id, record.revision], ['buyer', jobId, revision + 1]);
      if (s.facts[field].revision !== revision) return { status: 'stale' };
      return { status: 'written', record: put(field, record, run) };
    },
  });
  async function read(body) {
    const { message } = JSON.parse(body).params[0], fork = { currentHeight: 10 + Math.floor((time() - started) / 1000), activationHeight: null, activated: false };
    const response = { getNetworkInfo: { chainId, forks: { l2psGate: fork, l2psSettlement: fork } } }[message];
    return { status: 200, contentLength: null, body: new Response(JSON.stringify({ result: 200, response })).body };
  }

  // A restart keeps only the saved records and what the relay holds.
  s.restart = () => {
    s.worker?.close();
    s.wire?.close();
    s.cut = null;
    if (s.process) s.process.stopped = true;
    const run = s.process = { stopped: false };
    let last = Promise.resolve();
    const stores = { talk: store('talk', run), lifecycle: store('lifecycle', run) };
    const own = { store: stores, clock: { read: floor => Math.max(floor, time()) },
      readAdmission: async () => ({ ok: true, value: copy(s.live) }),
      withJobLock(id, run) {
        const result = last.then(() => run({ ...copy(s.facts), stopped: s.stopped,
          // The same rule as in the buyer's real store.
          unclearMessage: s.facts.lifecycle ? unconfirmed(s.facts) : Boolean(s.facts.talk?.submissions?.length) }));
        last = result.catch(() => {});
        return result;
      } };
    own.journal = createBuyerJournal({ ...own, ...stores, accountId, withCapacityLock: run => run(), wallMs: time, monotonicMs: () => Math.floor(performance.now()) });
    s.host = connectBuyerTalk(own, { db: { prepare: () => ({ all: () => s.others.map(other => ({ talk: JSON.stringify(other) })) }) },
      accountId, buyer: buyer.claim, stopped: () => s.stopped, rpcUrl, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, read,
      sign: bytes => { alive(run); s.signed.push(Buffer.from(bytes).toString()); return (s.key ?? buyer).sign(bytes); } });
    s.worker = createBuyerDriver(s.host)(jobId);
  };
  s.connect = async () => s.wire = await s.host.openRelay(s.host);
  s.restart();
  assert.equal((await s.host.journal.start(talk)).ok, true);
  s.facts.talk = copy(talk);
  s.writes.length = 0;

  s.entry = (change = {}, who = seller) => {
    const unsigned = { entryVersion: '1', jobId, buyer: buyer.claim, seller: seller.claim, listingRef: pin, ...relay,
      entryKey: sample.entryKey, expiresAt: time() + 290_000, ...change };
    return { ...unsigned, signature: { ...stamp(who, text('dacs-x-rfq-entry:v1:' + hash(unsigned))), signer: seller.claim } };
  };

  // The seller's side of the talk, with its own keys.
  const peer = { turns: [], receipts: [], proposals: [], openings: new Set() };
  s.seller = peer;
  const lockSecret = seeds['seller-fresh'];
  const lockKey = createPublicKey(createPrivateKey(der('6e', lockSecret))).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const from = box => ({ ...box, from: buyer.id });
  const lock = async (secret, more) => ({ role: 'seller', buyer: member(buyer), seller: member(seller), entryKey: sample.entryKey,
    contextHash: hash({ contextVersion: '1', entryHash: hash(s.facts.talk.entry), parties: partiesOf(talk.binding) }),
    otherJobKeys: new Set(), privateKey: await x25519(secret), ...more });
  const data = () => lock(lockSecret, { stage: 'data', buyerKey: peer.buyerKey, sellerKey: lockKey, channelId: peer.channelId });
  const post = async (sealer, value) => {
    const { encrypted, messageHash } = await seal(await sealer, canonical(value));
    s.relay.push({ encrypted, messageHash });
  };
  s.relay.onBox = async box => {
    if (!s.replies) return;
    const buyerKey = box.encrypted.ephemeralKey;
    const first = await unseal(await lock(seeds['seller-entry'], { stage: 'init', buyerKey }), from(box));
    if (first) {
      peer.openings.add(hash(first.value));
      if (peer.channelId) return;
      const buyerNonce = hash(first.value), unsigned = { openVersion: '1', role: 'seller', contextHash: first.value.contextHash,
        prior: buyerNonce, fresh: hash('seller fresh'), lockKey };
      const opening = { ...unsigned, signature: stamp(seller, text('dacs-x-rfq-open:v1:' + hash(unsigned))) };
      Object.assign(peer, { buyerKey, channelId: negotiationChannelId({ jobId, listingRef: pin, buyer: buyer.claim, seller: seller.claim,
        buyerNonce, sellerNonce: hash(opening) }) });
      peer.repeatOpening = () => post(lock(lockSecret, { stage: 'reply', buyerKey, sellerKey: lockKey, buyerNonce }), opening);
      return peer.repeatOpening();
    }
    const inner = await unseal(await data(), from(box));
    assert.ok(inner, 'the seller can open every box of this talk');
    if (inner.kind === 'receipt') peer.receipts.push(inner.value);
    else if (inner.kind === 'propose') peer.proposals.push(inner.value);
    else if (!peer.turns.some(turn => hash(turn) === hash(inner.value))) peer.turns.push(inner.value);
  };
  s.sellerTurn = async (type, body, sequence) => {
    const repliesTo = peer.turns.at(-1).sequence;
    const message = { canonicalChannelMessageVersion: '1', channelId: peer.channelId, sender: seller.claim, type, sentAt: time(),
      sequence: sequence ?? repliesTo + 1, body: { rfqBodyVersion: '1', ...body }, refs: { repliesTo } };
    const signed = { ...message, signature: stamp(seller, buildNegotiationMessage(message).signedBytes) };
    await post(data(), signed);
    // Sends the same signed message in a new box, as a seller does after a restart.
    return () => post(data(), signed);
  };
  // The seller signs the proposed Agreement too and returns it with both signatures.
  s.sellerComplete = async () => {
    const { agreement } = peer.proposals.at(-1), { signatures, ...draft } = agreement;
    const value = seller.sign(text('dacs-payee-bound-agreement:v1:' + contentHash(draft))).toString('base64url');
    await post(data(), { directVersion: '1', channelId: peer.channelId, kind: 'complete',
      agreement: { ...draft, signatures: [...signatures, { party: seller.claim, algorithm: 'ed25519', value }] } });
  };
  // The seller's proof that it took one of the buyer's messages.
  s.sellerReceipt = async turn => {
    const { signature, ...unsigned } = turn;
    assert.ok(signature);
    const body = { channelReceiptVersion: '1', channelId: peer.channelId, sequence: turn.sequence, messageHash: hash(unsigned), receiver: seller.claim };
    await post(data(), { ...body, signature: stamp(seller, text('dacs-channel-receipt:v1:' + hash(body))) });
  };
  s.goOn = () => { Object.assign(s.facts.talk, { paused: false, revision: s.facts.talk.revision + 1 }); };
  s.close = () => { s.worker.close(); s.wire?.close(); s.relay.drop(); };
  return s;
}
