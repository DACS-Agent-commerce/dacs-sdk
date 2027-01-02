import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, subtle } from 'node:crypto';
import { canonicalize, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { rfqLifecyclePacketId } from '@kynesyslabs/dacs/negotiate';
import { connectRelay, createTalkFrames, seal, unseal } from '@kynesyslabs/dacs/wire';
import { kitOperationAdmitted } from '../../kit-operation-guard.mjs';

const refuse = code => ({ ok: false, code });
const base64 = raw => Buffer.from(raw).toString('base64url');
export const keyOf = claim => claim.slice(-64);
export const hash = value => sha256Hex(canonicalize(value));
export const member = claim => ({ claim, keyType: 'ed25519', publicKey: Uint8Array.from(Buffer.from(keyOf(claim), 'hex')) });
export const signatureOf = (signer, raw) => ({ signatureVersion: '1', signer, algorithm: 'ed25519', value: base64(raw) });
// Readers that must answer at once see the last row this process read or wrote, or none after a failed access.
// A job lock the same call already holds is used again.
export function followStore({ talk, lifecycle }) {
  const scopes = new AsyncLocalStorage();
  function follow(store) {
    const last = new Map();
    const around = (work, saved) => async (...args) => {
      const result = await work(...args), record = saved.includes(result.status) && (result.record ?? args.at(-1));
      const jobId = typeof args[0] === 'string' ? args[1] : args[0]?.jobId;
      if (record) { if (!(last.get(jobId)?.revision > record.revision)) last.set(jobId, record); }
      else if (result.status !== 'stale') last.delete(jobId);
      return result;
    };
    store.load = around(store.load, ['ok']);
    store.create = around(store.create, ['created', 'existing']);
    store.compareAndSwap = around(store.compareAndSwap, ['written']);
    return last;
  }
  const { withJob } = talk;
  talk.withJob = (jobId, run) => {
    const outer = scopes.getStore(), scope = { jobId, open: true };
    if (outer?.open && outer.jobId === jobId) return run();
    return withJob(jobId, () => scopes.run(scope, async () => { try { return await run(); } finally { scope.open = false; } }));
  };
  return { rows: follow(talk), lives: follow(lifecycle) };
}
// Both sides compute this from the signed entry and the two recorded checks.
export function contextOf({ entry, signatureSlots, admission: { mutual }, binding: { buyer, seller } }) {
  const party = (role, primaryClaim, { record, receipt }) => ({ role, primaryClaim, bundleHash: record.bundleHash, vetRecordRef: receipt });
  const signed = { ...entry.unsigned, signature: { ...signatureOf(seller, ''), value: signatureSlots.entry.signature } };
  return hash({ contextVersion: '1', entryHash: hash(signed), parties: [party('buyer', buyer, mutual.sellerAboutBuyer), party('seller', seller, mutual.buyerAboutSeller)] });
}
const importKey = (d, publicHex) => subtle.importKey('jwk', { kty: 'OKP', crv: 'X25519', d, x: base64(Buffer.from(publicHex, 'hex')) }, 'X25519', false, ['deriveBits']);
const lockKeys = ({ entry, openings }) => [entry?.unsigned?.entryKey, openings?.buyer?.lockKey, (openings?.seller?.unsigned ?? openings?.seller)?.lockKey];
// The seller's one relay connection. `sign` reserves a saved slot before the key is used and returns a saved signature again.
export function createTalkConnection({ account, relay, chainIdentity, node, wall, now, talk, rows, sign, allowed, push, wake, signal }) {
  const jobs = new Map();
  let live = null;
  const config = { relay, chainIdentity, rpcUrl: node?.rpcUrl, now: wall, until: null, async read(body, stop) {
    const answer = await node.fetchImpl(node.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: stop, redirect: 'error' });
    return { status: answer.status, contentLength: answer.headers.get('content-length'), body: answer.body };
  } };
  const connected = () => kitOperationAdmitted() && live !== null && live.socket.readyState === 1;
  // The relay connection has one place for each buyer. An ended talk leaves it to the same buyer's next talk and sends its last
  // message beside that one. For this it registers, signs and saves nothing.
  function nextOf(jobId) {
    const row = rows.get(jobId), next = row?.terminalCause !== undefined && [...jobs.keys()].map(id => rows.get(id))
      .find(other => other && other.jobId !== jobId && other.binding.buyer === row.binding.buyer && other.terminalCause === undefined && !other.purchase);
    return next ? next.jobId : null;
  }
  const ready = jobId => connected() && jobs.get(nextOf(jobId) ?? jobId)?.scanned === live;
  const frames = createTalkFrames(account, config, async () => connected() ? { ok: true, value: live } : refuse('offline'));
  signal.addEventListener('abort', () => frames.close(), { once: true });
  // The loop owns connecting and waiting. Every known talk is read again on a new connection.
  async function connectSocket(_target, stop) {
    const opened = kitOperationAdmitted() && node?.rpcUrl ? await connectRelay(config, stop) : refuse('runtime');
    if (opened.ok) { live = opened.value; for (const jobId of jobs.keys()) wake(jobId); }
    return opened;
  }
  function jobOf(jobId) {
    if (jobs.has(jobId)) return jobs.get(jobId);
    const { binding: { buyer }, B, processedMessages } = rows.get(jobId), life = new AbortController(), peerKey = keyOf(buyer);
    const state = { life, socket: null, scanned: null, init: null, batch: [], sealed: new Map(), replied: Boolean(processedMessages?.length) };
    state.frame = {
      jobId, peer: peerKey, signal: AbortSignal.any([signal, life.signal]), until: B, now, talkAllowed: allowed, current: () => jobs.get(jobId) === state,
      async reserve({ action, session, timestamp }) { state.socket = { live: true, action, nodeKey: relay.nodeKey, session, l2psUid: relay.l2psUid, peerKey, timestamp }; return true; },
      async sign({ action, timestamp, text }) {
        const signed = await sign(jobId, 'proof', Buffer.from(text), { action, timestamp });
        return () => signed.ok ? Buffer.from(signed.value).toString('hex') : null;
      },
      persist: async () => true, // The signing slot saved it before it was returned.
      async stage(box, observedAt, _signal, isLive) { const taken = await take(jobId, state, box, observedAt, isLive); return () => taken; },
      wake() { state.scanned = null; if (connected()) wake(jobId); },
    };
    jobs.set(jobId, state);
    return state;
  }
  async function lockOf(row, stage, buyerKey = row.openings.buyer.lockKey) {
    const { binding: { buyer, seller }, secrets, openings, channelId } = row, [entryKey, , sellerKey] = lockKeys(row), init = stage === 'init';
    const otherJobKeys = new Set([...rows.values()].filter(other => other.jobId !== row.jobId).flatMap(lockKeys).filter(Boolean));
    const base = { role: 'seller', stage, buyer: member(buyer), seller: member(seller), contextHash: contextOf(row), entryKey, buyerKey, otherJobKeys };
    return { ...base, ...(!init && { sellerKey, buyerNonce: hash(openings.buyer), channelId }), privateKey: await (init ? importKey(secrets.entrySecret, entryKey) : importKey(secrets.talkKey, sellerKey)) };
  }
  // True lets the history go on. A box of another talk with the same buyer opens nothing and is left out.
  async function take(jobId, state, box, observedAt, isLive) {
    const row = rows.get(jobId), key = box.encrypted.ephemeralKey, opening = row?.openings?.buyer;
    if (!row) return 'store';
    const { buyer, seller } = row.binding, repeated = opening && canonicalize(box) === row.entry.buyerBox;
    if (opening ? key !== opening.lockKey : state.init) return true;
    if (repeated) state.replied = false;
    else if (opening && !row.channelId) state.scanned = null; // The history gives it again once the channel is saved.
    else {
      const inner = await unseal(await lockOf(row, opening ? 'data' : 'init', key), { from: keyOf(buyer), ...box });
      if (!inner) return true;
      if (opening) {
        const { kind, bytes, value } = inner;
        const packet = { packetVersion: '1', kind, jobId, channelId: row.channelId, sender: buyer, recipient: seller, message: base64(bytes) };
        const input = kind === 'turn' ? { kind, packet: { ...packet, packetId: rfqLifecyclePacketId(packet) }, observedAt } : { kind, bytes, observedAt };
        if (isLive) return push(jobId, input).ok ? true : 'size';
        return Boolean(state.batch.push({ input, rank: kind === 'receipt' ? 0 : value.sequence ?? Infinity }));
      }
      state.init = { box, opening: inner.value };
    }
    if (isLive) wake(jobId);
    return true;
  }
  function leave(jobId) { jobs.get(jobId)?.life.abort(); jobs.delete(jobId); }
  async function scan(jobId) {
    const state = jobOf(jobId), connection = live;
    if (ready(jobId) || !connected() || nextOf(jobId)) return ready(jobId) ? { ok: true } : refuse('offline');
    for (const id of [...jobs.keys()]) if (nextOf(id) === jobId) {
      const { sealed } = jobs.get(id);
      leave(id);
      jobOf(id).sealed = sealed; // A repeat stays the same box.
    }
    if (!connected()) return refuse('offline'); // The last place on it was given back. The loop connects again.
    state.batch = [];
    const result = await frames.scanHistory(state.frame);
    if (result.ok) state.scanned = connection;
    return result;
  }
  // What the history held: receipts first, then the buyer's messages in the order of their numbers.
  const takeInputs = jobId => jobOf(jobId).batch.splice(0).sort((a, b) => a.rank - b.rank || 0).map(({ input }) => input);
  const save = (jobId, change) => talk.withJob(jobId, async () => {
    const { status, record: row } = await talk.load('seller', jobId);
    if (status !== 'ok' || row.terminalCause !== undefined || row.channelId) return null;
    const next = { ...row, ...change(row), revision: row.revision + 1, lastClock: Math.max(row.lastClock, now()) };
    return (await talk.compareAndSwap('seller', jobId, row.revision, next)).status === 'written' ? rows.get(jobId) : null;
  });
  // Save the draft, sign it once, then save the signed opening and its box together. Each step goes on from the saved row.
  async function join(jobId) {
    const state = jobOf(jobId), failed = code => ({ status: 'refused', code });
    let row = rows.get(jobId);
    if (!row.openings?.buyer) {
      if (!state.init) return { status: 'waiting' };
      const { box, opening } = state.init, { x, d } = await subtle.exportKey('jwk', (await subtle.generateKey('X25519', true, ['deriveBits'])).privateKey);
      const unsigned = { openVersion: '1', contextHash: contextOf(row), role: 'seller', prior: hash(opening), fresh: randomBytes(32).toString('hex'), lockKey: Buffer.from(x, 'base64url').toString('hex') };
      row = await save(jobId, saved => ({ openings: { buyer: opening, seller: { unsigned } }, secrets: { ...saved.secrets, talkKey: d }, entry: { ...saved.entry, buyerBox: canonicalize(box) } }));
      if (!row) return failed('store');
    }
    if (!row.entry.sealedReply) {
      const { unsigned } = row.openings.seller;
      const signed = await sign(jobId, 'opening', signedBytes('dacs-x-rfq-open:v1:', hash(unsigned)), { openingHash: hash(unsigned) });
      if (!signed.ok) return failed(signed.code);
      const opening = { ...unsigned, signature: signatureOf(row.binding.seller, signed.value) };
      const { encrypted, messageHash } = await seal(await lockOf(row, 'reply'), Buffer.from(canonicalize(opening))) ?? {};
      if (!encrypted) return failed('proof');
      row = await save(jobId, ({ openings, entry, secrets: { talkKey } }) => ({ openings: { ...openings, seller: opening }, secrets: { talkKey }, entry: { ...entry, sealedReply: canonicalize({ encrypted, messageHash }) } }));
      if (!row) return failed('store');
    }
    return { status: 'ready', buyerOpening: row.openings.buyer, sellerOpening: row.openings.seller };
  }
  // Only the talk that holds the buyer's place can send. An ended talk goes through it by its own permission and within its own time.
  const pass = async (jobId, box) => {
    const holder = nextOf(jobId);
    if (holder && (!allowed(jobId) || !(now() <= rows.get(jobId).B))) return refuse('denied');
    const sent = await frames.send(jobOf(holder ?? jobId).frame, box);
    return sent.disposition ? { ok: true } : sent;
  };
  // Sends the saved opening, also after a restart or when the buyer repeats its own.
  async function reply(jobId) {
    if (!jobOf(jobId).replied && ready(jobId)) jobOf(jobId).replied = (await pass(jobId, JSON.parse(rows.get(jobId).entry.sealedReply))).ok;
  }
  async function sealBox(jobId, bytes) {
    const { encrypted, messageHash } = await seal(await lockOf(rows.get(jobId), 'data'), bytes) ?? {};
    return encrypted ? { encrypted, messageHash } : null;
  }
  // Sends a box the caller saved before.
  const sendBox = async (jobId, box) => ready(jobId) ? pass(jobId, box) : refuse('offline');
  // Seals bytes that are already signed and saved. While this process runs, a repeat is the same box.
  async function send(jobId, bytes) {
    if (!ready(jobId)) return refuse('offline');
    const { sealed } = jobOf(jobId), id = sha256Hex(bytes), box = sealed.get(id) ?? await sealBox(jobId, bytes);
    if (!box) return refuse('proof');
    sealed.set(id, box);
    return pass(jobId, box);
  }
  return { connectSocket, scan, takeInputs, join, reply, send, sealBox, sendBox, ready, socketOf: jobId => jobs.get(jobId)?.socket ?? undefined,
    rescan(jobId) { jobOf(jobId).scanned = null; }, leave };
}
