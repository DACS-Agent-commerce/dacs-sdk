import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { canonicalDemosAgentPublicKey } from '@kynesyslabs/dacs/identity';
import { negotiationChannelId } from '@kynesyslabs/dacs/negotiate';
import { connectRelay, createTalkFrames, seal, unseal } from '@kynesyslabs/dacs/wire';
import { partiesOf, same } from '../dacs/negotiation-authority.mjs';
import { createNegotiationGate } from '../dacs/negotiation-gate.mjs';
import { reading, write } from '../dacs/negotiation-inbox.mjs';
import { cutoff, digest, history } from '../dacs/negotiation-order.mjs';
import { withBuyerLock } from '../dacs/negotiation-store.mjs';
import { accountOf } from './buyer-talk-entry.mjs';
import { halted } from './buyer-talk-signer.mjs';

// A join waits only until the first repeat time. The caller then sends the same saved opening again.
const IDLE_SCAN_MS = 30_000, REPLY_WAIT_MS = 5_000, MAX_QUEUED = 16;
const encode = text => new TextEncoder().encode(text);
const hex = bytes => Buffer.from(bytes).toString('hex');
const later = reason => ({ disposition: 'indeterminate', reason });

export function signedOpening(talk) {
  const { signature } = talk.slots.find(slot => slot.kind === 'opening');
  return { ...talk.opening, signature: { signatureVersion: '1', signer: talk.binding.buyer, algorithm: 'ed25519',
    value: Buffer.from(signature).toString('base64url') } };
}

// One relay connection per buyer account and opened program. Each job is a member of it.
function accountFrames(host, relay) {
  const account = accountOf(host.buyer), { rpcUrl, chainIdentity, read, accounts } = host.relaySource;
  const id = canonicalize([account, relay, rpcUrl ?? null, chainIdentity ?? null]);
  if (!accounts.has(id)) {
    const config = { relay, rpcUrl, chainIdentity, read, now: () => host.clock.read(0), until: null };
    accounts.set(id, { account, registered: null, frames: createTalkFrames(account, config, connectRelay) });
  }
  return accounts.get(id);
}

async function talkKey() {
  const { subtle } = crypto;
  const pair = await subtle.generateKey('X25519', true, ['deriveBits']);
  return { lockKey: hex(await subtle.exportKey('raw', pair.publicKey)),
    talkSecret: Buffer.from(await subtle.exportKey('pkcs8', pair.privateKey)).toString('base64url') };
}

// Every method names its job, so the job is attached at its first use, also after a restart.
// Boxes stay at the relay. A scan reads them again, so nothing received is lost by a stop.
export async function openRelay(host) {
  const life = new AbortController(), notices = new EventTarget();
  const deferred = [], queue = [], repeats = new Set();
  let replay = false;
  let job, shared, socket = null, lastScan = -Infinity, scanned = false;
  const own = { ...host, withJobLock: (id, run) => host.withJobLock(id, facts => run(socket ? { ...facts, socket } : facts)) };
  const gate = createNegotiationGate(own);
  const lock = run => withBuyerLock(own, job.jobId, run);
  const now = () => host.clock.read(0);
  const wake = () => notices.dispatchEvent(new Event('wake'));
  const load = async () => {
    const { status, record } = await host.store.talk.load('buyer', job.jobId);
    if (status !== 'ok') throw new Error('Missing talk');
    return record;
  };
  const signers = async approval => gate.signers(job.jobId,
    await lock(({ talk, lifecycle }) => ({ talk: talk.revision, lifecycle: lifecycle?.revision ?? null })), approval);

  // The frames ask for a proof only on a live connection whose hello was verified.
  async function prove({ session, action, timestamp, subject, text }) {
    const { relay, seller } = job.binding;
    const last = (await load()).slots?.filter(slot => slot.id[1] === session).map(slot => slot.id[2]) ?? [];
    socket = { status: 'ready', reason: null, hello: true, connected: true, relay, session, action, timestamp,
      previousTimestamp: Math.max(0, ...last), account: shared.account, peerKey: accountOf(seller),
      registered: action === 'history' && shared.registered === session };
    try {
      if (subject !== (action === 'register' ? shared.account : socket.peerKey)) throw new Error('Different proof');
      return await (await signers({ session, action, timestamp })).signProof(action, encode(text));
    } finally { socket = null; }
  }
  async function saved({ session, action, timestamp }, signature) {
    const slot = (await load()).slots?.find(item => same(item.id, [action, session, timestamp]));
    if (!slot?.signature || hex(slot.signature) !== signature) return false;
    if (action === 'register') shared.registered = session;
    return true;
  }

  async function attach(jobId) {
    if (life.signal.aborted || (job && job.jobId !== jobId)) throw new Error('Relay closed');
    if (job) return;
    job = { jobId };
    const { binding, end } = await load();
    shared = accountFrames(host, binding.relay);
    job = { jobId, binding, peer: accountOf(binding.seller), signal: life.signal, until: end, now,
      current: () => !life.signal.aborted, talkAllowed: id => id === jobId && host.stopped() === false,
      reserve: async proof => proof.jobId === jobId && proof.account === shared.account,
      sign: async proof => { const value = await prove(proof); return () => value; }, persist: saved,
      stage: async (box, at, _signal, live) => { const held = await take(box, at, live); return () => held; },
      wake() { scanned = false; wake(); } };
  }
  async function scan() {
    lastScan = now();
    const result = await shared.frames.scanHistory(job);
    scanned = result.ok;
    return result;
  }

  async function keys(talk) {
    const { binding, entry, opening } = talk;
    const member = claim => ({ claim, keyType: 'ed25519', publicKey: canonicalDemosAgentPublicKey(claim) });
    return { role: 'buyer', buyer: member(binding.buyer), seller: member(binding.seller), contextHash: opening.contextHash,
      entryKey: entry.entryKey, buyerKey: opening.lockKey, otherJobKeys: host.otherKeys(job.jobId),
      privateKey: await crypto.subtle.importKey('pkcs8', Buffer.from(talk.talkSecret, 'base64url'), 'X25519', false, ['deriveBits']) };
  }
  function channel(talk) {
    const { buyer, seller, authority } = talk.binding;
    const buyerNonce = digest(signedOpening(talk)), sellerNonce = digest(talk.sellerOpening);
    return { buyerNonce, sellerNonce, channelId: negotiationChannelId({ jobId: job.jobId, buyer, seller,
      listingRef: authority.verifiedListing.pin, buyerNonce, sellerNonce }) };
  }
  const dataLock = async talk => ({ ...await keys(talk), stage: 'data', sellerKey: talk.peerLockKey, channelId: channel(talk).channelId });

  // Only opened boxes from the seller reach the queue. The driver checks and saves each one.
  async function take(box, observedAt, live) {
    const talk = await load();
    if (!talk.sellerOpening) {
      if (deferred.some(item => item.label === box.messageHash)) return true;
      const peerLockKey = box.encrypted.ephemeralKey;
      const inner = await unseal({ ...await keys(talk), stage: 'reply', sellerKey: peerLockKey,
        buyerNonce: digest(signedOpening(talk)) }, { ...box, from: job.peer });
      if (inner?.kind !== 'opening') { replay = true; return true; }
      if (deferred.length >= MAX_QUEUED) return 'size';
      deferred.push({ label: box.messageHash, sellerOpening: inner.value, peerLockKey });
    } else {
      const label = box.messageHash;
      if (box.encrypted.ephemeralKey !== talk.peerLockKey || queue.some(item => item.label === label) ||
          (!live && (repeats.has(label) || talk.incoming?.some(row => row.label === label)))) return true;
      const inner = await unseal(await dataLock(talk), { ...box, from: job.peer });
      if (!inner || inner.kind === 'opening') return true;
      if (queue.length >= MAX_QUEUED) return 'size';
      const kind = inner.kind === 'malformed-complete' ? 'complete' : inner.kind;
      queue.push({ kind, bytes: inner.bytes, label, observedAt, order: inner.value?.sequence ?? Infinity });
      queue.sort((a, b) => a.order === b.order ? (a.kind === 'receipt' ? -1 : 1) : a.order - b.order);
    }
    wake();
    return true;
  }
  function pause(until, signal) {
    const active = signal ? AbortSignal.any([signal, life.signal]) : life.signal;
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        notices.removeEventListener('wake', done);
        active.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(Math.max(until - now(), 1), 2_147_483_647));
      notices.addEventListener('wake', done);
      active.addEventListener('abort', done);
      if (active.aborted) done();
    });
  }

  // Each step is saved before the next one: the talk key, the signature, the sealed box, the answer.
  async function open() {
    let talk = await load();
    const firstSend = !talk.openingBox;
    if (!talk.opening) {
      const { talkSecret, lockKey } = await talkKey();
      const fresh = hex(crypto.getRandomValues(new Uint8Array(32)));
      await lock(async ({ talk: before, lifecycle }) => {
        if (before.opening || before.channelId || lifecycle || !before.entry) throw new Error('Different opening');
        const contextHash = digest({ contextVersion: '1', entryHash: digest(before.entry), parties: partiesOf(before.binding) });
        await write(host, before, { ...before, lastClock: reading(host, before), talkSecret,
          opening: { openVersion: '1', contextHash, role: 'buyer', fresh, lockKey, prior: null } });
      });
      talk = await load();
    }
    if (!talk.slots?.some(slot => slot.kind === 'opening' && slot.signature)) {
      await (await signers(talk.opening)).signOpening(encode('dacs-x-rfq-open:v1:' + digest(talk.opening)));
      talk = await load();
    }
    if (!talk.openingBox) {
      const sealed = await seal({ ...await keys(talk), stage: 'init' }, encode(canonicalize(signedOpening(talk))));
      if (sealed?.to !== job.peer) throw new Error('Opening not sealed');
      const openingBox = { encrypted: sealed.encrypted, messageHash: sealed.messageHash };
      await lock(({ talk: before }) => before.openingBox ? null : write(host, before, { ...before, openingBox }));
      talk = await load();
    }
    return { talk, firstSend };
  }
  async function answered() {
    if (!deferred.length) return false;
    const { sellerOpening, peerLockKey } = deferred[0];
    await lock(({ talk: before, peer }) => before.sellerOpening ? null
      : write(host, before, { ...before, lastClock: reading(host, before), sellerOpening, peerLockKey, peer }));
    deferred.length = 0;
    return true;
  }
  async function join(jobId) {
    await attach(jobId);
    if (!job.talkAllowed(jobId)) return { ok: false, code: 'denied' };
    if (now() > job.until) return { ok: false, code: 'expired' };
    const { talk, firstSend } = await open();
    const first = await scan();
    if (!first.ok) return first;
    if (!talk.sellerOpening && !await answered()) {
      // Only a never-sent opening rules out earlier data while we wait for a live reply.
      if (firstSend) replay = false;
      if (now() > talk.entry.expiresAt) return { ok: false, code: 'timeout' };
      const until = Math.min(talk.entry.expiresAt, now() + REPLY_WAIT_MS);
      const sent = await shared.frames.send(job, talk.openingBox);
      if (!sent.disposition) return sent;
      while (!await answered()) {
        if (life.signal.aborted || now() >= until) return { ok: false, code: 'waiting' };
        await pause(until);
      }
    }
    if (!talk.sellerOpening && replay) {
      const again = await scan();
      if (!again.ok) return again;
    }
    return channel(await load());
  }

  // The signed Agreement proposal has no number and no submission of its own. It leaves only while the talk is live, inside its saved wait.
  const proposalMayLeave = packet => lock(({ talk, lifecycle: life, stopped }) => stopped === false && !talk.paused && !halted(talk)
    && !talk.terminalCause && talk.closedAt == null && !talk.purchase && !life.failure && life.agreement && !life.agreement.finalized
    && life.outbox.some(entry => ['pending', 'indeterminate'].includes(entry.state) && same(entry.packet, packet))
    && reading(host, talk) <= cutoff(talk, life, history(talk, life).pending));

  // The submission is saved before the box leaves. Every later attempt sends the same saved box.
  async function deliver(packet, retry) {
    await attach(packet.jobId);
    const { packetId } = packet, proposal = packet.kind === 'agreement-proposal';
    const talk = await load();
    if (!talk.boxes[packetId]) {
      const inner = proposal ? await host.directAgreement(host, job.jobId, 'encode', packet)
        : { ok: true, value: Buffer.from(packet.message, 'base64url') };
      if (!inner.ok) return later(inner.code);
      const sealed = await seal(await dataLock(talk), inner.value);
      if (sealed?.to !== job.peer) return later('seal');
      const box = canonicalize({ encrypted: sealed.encrypted, messageHash: sealed.messageHash });
      await lock(({ talk: before, lifecycle }) => {
        if (!lifecycle?.outbox.some(entry => same(entry.packet, packet))) throw new Error('Different packet');
        return before.boxes[packetId] ? null : write(host, before, { ...before, boxes: { ...before.boxes, [packetId]: box } });
      });
    }
    if (retry) {
      if ((await scan()).ok && queue.length) return later('waiting');
      const { proof } = (await load()).submissions.find(item => item.packetId === packetId) ?? {};
      if (proof?.receipt) return { disposition: 'acknowledged', verifiedAt: proof.verifiedAt };
    }
    if (!proposal) {
      const { revision, end } = await lock(({ talk: current, lifecycle: life }) => ({
        revision: { talk: current.revision, lifecycle: life.revision }, end: cutoff(current, life, history(current, life).pending) }));
      const recorded = await host.journal.recordSubmission(job.jobId, revision, packetId, end);
      if (!recorded.ok) return later(recorded.code);
    }
    if (!scanned && !(await scan()).ok) return later('offline');
    if (proposal && !await proposalMayLeave(packet)) return later('stopped');
    const sent = await shared.frames.send(job, JSON.parse((await load()).boxes[packetId]));
    return later(sent.disposition ? 'waiting' : sent.code);
  }

  async function received(jobId, sequence, messageHash) {
    await attach(jobId);
    if (!scanned && !(await scan()).ok) throw new Error('Relay offline');
    const talk = await load();
    const body = { channelReceiptVersion: '1', channelId: talk.channelId, sequence, messageHash, receiver: talk.binding.buyer };
    const signature = await (await signers(body)).signReceipt(encode('dacs-channel-receipt:v1:' + digest(body)));
    const sealed = await seal(await dataLock(talk), encode(canonicalize({ ...body, signature })));
    if (sealed?.to !== job.peer) throw new Error('Receipt not sealed');
    const sent = await shared.frames.send(job, { encrypted: sealed.encrypted, messageHash: sealed.messageHash });
    if (!sent.disposition) throw new Error('Relay offline');
    return sealed.messageHash;
  }

  async function wait(jobId, until, signal) {
    await attach(jobId);
    for (;;) {
      const next = queue.shift();
      if (next) return { kind: next.kind, bytes: next.bytes, label: next.label, observedAt: next.observedAt };
      if (signal?.aborted || life.signal.aborted || deferred.length || now() > until) return null;
      if (now() >= lastScan + IDLE_SCAN_MS) await scan();
      else await pause(Math.min(until + 1, lastScan + IDLE_SCAN_MS), signal);
    }
  }
  return { join, wait, received, publish: packet => deliver(packet, false), reconcile: packet => deliver(packet, true),
    repeated(label) { repeats.add(label); },
    close() { life.abort(); wake(); } };
}
