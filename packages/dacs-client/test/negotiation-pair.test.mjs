import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { contentHash } from '@kynesyslabs/dacs/canonical';
import {
  createDurableRfqLifecycleClient, createInMemoryDurableRfqLifecycleStore, durableRfqLifecycleBindingHash,
  finalizeFixedPriceAgreementContributions, openRfqSession,
} from '@kynesyslabs/dacs/negotiate';
import { classifyPurchase, parseRelay, purchaseDeal } from '@kynesyslabs/dacs/wire';
import { decodeDirectAgreement, encodeDirectAgreement, planDirectAgreement } from '../../../dist/negotiate/directAgreement.js';
import { agreementPackets } from '../../../dist/negotiate/directAgreementPackets.js';
import { deriveProposedRfqAgreement as deriveRfqAgreementForComparison } from '../../../dist/negotiate/rfqAgreement.js';
import { createBuyerDriver } from '../src/dacs/negotiation-driver.mjs';
import { agreementTerms } from '../src/dacs/purchase-protocol.mjs';
import { current, hash, jobId } from './helpers/negotiation-gate.mjs';
import { buyer, now, seller } from './helpers/negotiation-limits.mjs';
import { machine } from './helpers/negotiation-peer.mjs';
import { bytes, sign } from './helpers/negotiation-wire.mjs';

const price = amount => ({ amount, currency: 'DEM' });
const counter = { rfqProposalVersion: '1', price: price('2.3') };

function value(result) {
  assert.equal(result.ok, true, result.code);
  return result.value;
}

async function start(t) {
  // Exercise the protocol with the same inert signature bytes as the buyer fixtures.
  const verify = t.mock.method(crypto, 'verify', () => true);
  syncBuiltinESMExports();
  t.after(() => { verify.mock.restore(); syncBuiltinESMExports(); });
  const s = await machine();
  const { host, live, life, talk, facts } = s;
  const { authority, session } = life;
  const { listing, pin } = authority.verifiedListing;
  listing.pricing = { kind: 'negotiable', bandCenter: price('2.5'), minPct: 20, maxPct: 12 };
  pin.contentHash = contentHash(listing);
  talk.binding.authority = structuredClone(authority);
  Object.assign(talk.limits, { listing: structuredClone(pin), firstOffer: '2.1', topPrice: '2.4' });
  Object.assign(live, structuredClone({ binding: talk.binding, limits: talk.limits }));

  const entry = {
    entryVersion: '1', jobId, listingRef: pin, buyer, seller, ...talk.binding.relay,
    expiresAt: talk.end, entryKey: hash('entry'), signature: sign(seller),
  };
  const parties = [{ role: 'buyer', ...session.buyer }, { role: 'seller', ...session.seller }];
  const contextHash = hash({ contextVersion: '1', entryHash: hash(entry), parties });
  const opening = (role, prior) => ({
    openVersion: '1', role, prior, contextHash, lockKey: hash([role]), fresh: hash(role), signature: sign(talk.binding[role]),
  });
  const first = opening('buyer', null);
  const openings = { buyer: first, seller: opening('seller', hash(first)) };
  const input = { ...authority, jobId, buyerNonce: hash(first), sellerNonce: hash(openings.seller) };
  const opened = await openRfqSession({ ...input, startedAt: now }, () => 'pass');
  assert.equal(opened.decision, 'pass', opened.reason);
  const { channelId } = opened.state;
  Object.assign(life, {
    rules: 'hosted', agreementSigning: 'unattempted',
    buyerNonce: input.buyerNonce, sellerNonce: input.sellerNonce, channelId, session: structuredClone(opened.state),
    bindingHash: durableRfqLifecycleBindingHash('buyer', opened.state, authority),
  });
  talk.channelId = channelId;

  const store = createInMemoryDurableRfqLifecycleStore();
  const load = async () => (await store.load('seller', jobId)).record;
  const signed = [];
  const sent = [];
  const toSeller = [];
  const toBuyer = [];
  const nowMs = () => s.time;
  const verifyAgreementContribution = ({ party, role, value: stamp }) =>
    party === talk.binding[role] && stamp === sign(party).value ? 'valid' : 'invalid';
  const checks = {
    classifyPurchase, parseRelay, deriveRfqAgreementForComparison, nowMs, verifyAgreementContribution,
    strictlyBefore: (end, deadline) => end < deadline, talkAllowed: id => id === jobId,
  };
  const { sessionEnd: end } = talk;
  const ends = { session: end, approval: end, delegation: end, command: end };
  function view(record, staged) {
    const { role, agreement } = record;
    const approval = role === 'buyer' ? facts.talk.agreementApproval : agreement && {
      generatedAt: agreement.plan.draft.generatedAt, agreementHash: agreement.plan.agreementHash,
    };
    return {
      record, revision: record.revision, binding: { role, jobId, authority }, entry, openings,
      paused: false, stopped: false, B: talk.end, lastClock: s.time,
      ...role === 'buyer' ? { preparedAt: now, ends } : { ends: { session: end, command: end, delegation: end } },
      ...approval ? { agreementApproval: approval, signatureSlots: { agreement: approval } } : { signatureSlots: {} },
      ...staged && { staged },
    };
  }
  const frame = (kind, data) => ({ kind, label: hash([...data]), bytes: data, observedAt: s.time });
  host.directAgreement = async (_host, id, operation, data) => {
    assert.equal(id, jobId);
    const record = facts.lifecycle;
    if (operation === 'plan') return planDirectAgreement(checks, view(record), data);
    assert.equal(operation, 'decode');
    if (record.agreement.finalized) {
      const { plan, finalized } = record.agreement;
      const { inner, response } = agreementPackets(plan, finalized.signatures);
      assert.deepEqual(data.bytes, bytes(inner));
      return { ok: true, value: response };
    }
    const staged = data;
    return decodeDirectAgreement(checks, view(record, staged), staged);
  };
  host.createDurableRfqLifecycleClient = createDurableRfqLifecycleClient;
  s.worker = createBuyerDriver(host)(jobId);
  s.wire.publish = async packet => {
    if (packet.kind === 'turn') {
      await host.withJobLock(jobId, async ({ talk: saved }) => {
        const next = structuredClone(saved);
        next.boxes[packet.packetId] = 'box-' + next.revision;
        next.revision++;
        await host.store.talk.compareAndSwap('buyer', jobId, saved.revision, next);
      });
      value(await host.journal.recordSubmission(jobId, current(s), packet.packetId, talk.end));
    }
    toSeller.push(structuredClone(packet));
    return { disposition: 'indeterminate', reason: 'waiting' };
  };
  const sellerArrivals = new Map();
  const sellerSubmitted = new Map();
  let sellerLast = 0;
  function connect() {
    return createDurableRfqLifecycleClient({
      role: 'seller', store, nowMs, verifyAgreementContribution, mayCosign: agreed => agreed.amount === '2.3',
      numberFloor: id => (assert.equal(id, jobId), sellerLast),
      mayConfirmReply: () => false,
      firstArrival: packetId => sellerArrivals.get(packetId) ?? null,
      firstSubmitted: packetId => sellerSubmitted.get(packetId) ?? null,
      signChannelMessage: () => sign(seller),
      agreementSigner: { party: seller, algorithm: 'ed25519', sign(data) {
        signed.push(hash([...data]));
        return new Uint8Array(64);
      } },
      transport: {
        publish(packet) {
          if (packet.kind === 'turn') {
            sellerLast = Math.max(sellerLast, JSON.parse(Buffer.from(packet.message, 'base64url')).sequence);
            sellerSubmitted.set(packet.packetId, s.time);
          }
          toBuyer.push(structuredClone(packet));
          return packet.kind === 'turn' ? { disposition: 'acknowledged', verifiedAt: s.time } : { disposition: 'acknowledged' };
        },
        reconcile: () => ({ disposition: 'absent' }),
      },
    });
  }
  let peer = connect();
  const started = await peer.open(input);
  assert.equal(started.status, 'ready', started.reason);
  assert.equal(started.record.channelId, channelId);

  async function deliverTurn(type) {
    const packet = toSeller.shift();
    assert.equal(packet?.kind, 'turn', type);
    const message = JSON.parse(Buffer.from(packet.message, 'base64url'));
    assert.equal(message.type, type);
    sent.push(type);
    sellerLast = Math.max(sellerLast, message.sequence);
    sellerArrivals.set(packet.packetId, s.time);
    const received = await peer.receive(packet);
    assert.equal(received.status, 'ready', received.reason);
    const { lastSequence, lastMessageHash } = received.record.session;
    const receipt = { channelReceiptVersion: '1', channelId, sequence: lastSequence, messageHash: lastMessageHash,
      receiver: seller, signature: sign(seller) };
    assert.equal(await s.worker.stage(frame('receipt', bytes(receipt))), 'saved');
    await s.worker.status();
    assert.equal(facts.lifecycle.outbox.at(-1).state, 'acknowledged');
  }
  async function reply(reject = false) {
    const result = reject ? await peer.sendReject(jobId, 'price') : await peer.sendCounter(jobId, counter);
    assert.equal(result.status, 'ready', result.reason);
    const packet = toBuyer.shift();
    const data = Buffer.from(packet.message, 'base64url');
    sent.push(JSON.parse(data).type);
    assert.equal(await s.worker.stage(frame('turn', data)), 'saved');
    await s.worker.status();
  }
  async function finish() {
    await s.worker.run();
    await deliverTurn('accept');
    await s.worker.run();
    const proposal = toSeller.shift();
    assert.equal(proposal?.kind, 'agreement-proposal');
    const proposed = value(await encodeDirectAgreement(checks, view(facts.lifecycle), proposal));
    const staged = frame('propose', proposed);
    const decoded = value(await decodeDirectAgreement(checks, view(await load(), staged), staged));
    assert.deepEqual(decoded, proposal);
    sellerArrivals.set(decoded.packetId, s.time);
    const result = await peer.receive(decoded);
    assert.equal(result.status, 'ready', result.reason);
    const record = await load();
    const { finalized, contributions, plan } = record.agreement;
    assert.deepEqual(await finalizeFixedPriceAgreementContributions(plan, contributions, verifyAgreementContribution), finalized);
    const binding = { generation: 1, agreementHash: contentHash(finalized) };
    const source = { ...view(record), closedAt: s.time, generation: binding.generation };
    const complete = value(await encodeDirectAgreement({ ...checks, sellerBinding: () => binding }, source, record.outbox.at(-1).packet));
    assert.equal(await s.worker.stage(frame('complete', complete)), 'saved');
    await s.worker.status();
    assert.equal(facts.talk.closedAt, s.time);
    assert.deepEqual(facts.lifecycle.agreement.finalized, finalized);
    assert.deepEqual(sent, ['offer', 'counter', 'accept']);
    assert.equal(signed.length, 1);
    assert.equal(s.events.filter(e => e === 'sign agreement').length, 1);
    assert.deepEqual(finalized.terms.price, price('2.3'));
    assert.equal(toSeller.length, 0);
    return adopt(s, checks, ends, binding.agreementHash);
  }
  async function restartSeller() {
    const before = await load();
    peer = connect();
    const resumed = await peer.getStatus(jobId);
    assert.equal(resumed.status, 'ok');
    assert.deepEqual(resumed.record, before);
    assert.equal(resumed.record.outbox.at(-1).state, 'acknowledged');
  }
  await s.worker.run();
  await deliverTurn('offer');
  assert.deepEqual((await load()).session.standingProposal.price, price('2.1'));
  return { s, load, reply, finish, signed, sent, restartSeller, peer, deliverTurn };
}

async function adopt(s, checks, ends, agreementHash) {
  const { facts } = s;
  const { lifecycle: record, talk } = facts;
  const { plan, contributions, finalized } = record.agreement;
  let swaps = 0;
  const host = {
    withJob: (_id, run) => s.host.withJobLock(jobId, run),
    read: () => structuredClone({
      priceTalk: true, jobId, operationId: talk.operationId, role: 'buyer', authority: record.authority,
      talk: { revision: talk.revision, endsAt: talk.end, closedAt: talk.closedAt, purchase: talk.purchase },
      lifecycle: { revision: record.revision, session: record.session, finalized },
      ends, preparedAt: now, queuedAt: record.outbox.at(-1).queuedAt, topPrice: talk.limits.topPrice, stopped: false,
    }),
    clock: checks.nowMs, authorized: (job, hash, purpose) => job.jobId === jobId && hash === agreementHash && purpose === 'adopt',
    talkAllowed: checks.talkAllowed,
    async resolve(id, operation, expected) {
      const agreement = await finalizeFixedPriceAgreementContributions(plan, contributions, checks.verifyAgreementContribution);
      if (id !== jobId || operation !== 'resolve' || contentHash(agreement) !== expected.agreementHash) return { ok: false, code: 'agreement' };
      const phase = { agreementHash, turnCount: record.session.turnCount };
      return { ok: true, value: { agreement, agreementHash, rfqSession: record.session, live: checks.talkAllowed(id),
        output: phase, contextDelta: { 'negotiate-rfq': phase }, phaseSummary: [{ index: 0, kind: 'negotiate-rfq', outcome: 'ok' }] } };
    },
    swap(job, pointer, through) {
      if (s.time > through || talk.purchase || job.talk.revision !== talk.revision || job.lifecycle.revision !== record.revision) return false;
      swaps++;
      talk.purchase = structuredClone(pointer);
      talk.revision++;
      return true;
    },
  };
  const result = value(await purchaseDeal(host, jobId, agreementHash, 'adopt'));
  assert.deepEqual(result.agreement, finalized);
  assert.deepEqual(talk.purchase, { operationId: talk.operationId, jobId, agreementHash });
  assert.equal(swaps, 1);
}

test('Buyer adopts the exact counter after both parties finalize the Agreement', async t => {
  const network = t.mock.method(globalThis, 'fetch', assert.fail);
  const pair = await start(t);
  await pair.reply();
  await pair.finish();
  const { finalized } = pair.s.facts.lifecycle.agreement;
  assert.equal(finalized.derivedFromPattern, 'rfq');
  assert.deepEqual(finalized.signatures.map(s => s.party), [buyer, seller]);
  const terms = agreementTerms(finalized);
  assert.deepEqual(terms.price, { ...price('2.3'), amountOs: '2300000000' });
  assert.equal(terms.payee, '0x' + seller.split(':').at(-1));
  assert.equal(network.mock.callCount(), 0);
});

test('Seller rejection ends the talk before either Agreement signature', async t => {
  const { s, load, reply, sent, signed } = await start(t);
  await reply(true);
  assert.deepEqual(sent, ['offer', 'reject']);
  assert.equal((await load()).session.status, 'rejected');
  assert.equal(s.facts.lifecycle.session.status, 'rejected');
  assert.equal(s.facts.talk.purchase, undefined);
  assert.deepEqual(signed, []);
  assert.equal(s.facts.lifecycle.agreement, undefined);
});

test('Silence past the answer window ends both sides without adoption', async t => {
  const { s, peer, signed, sent } = await start(t);
  s.time += s.talk.timeoutMs + 30_001;
  await s.worker.status();
  assert.equal(s.facts.talk.terminalCause, 'timeout');
  assert.equal((await peer.getStatus(jobId)).record.session.status, 'timed-out');
  assert.deepEqual(sent, ['offer']);
  assert.equal(s.facts.talk.purchase, undefined);
  assert.deepEqual(signed, []);
});

test('Buyer resumes a saved counter with local consent and adopts once', async t => {
  const { s, reply, finish } = await start(t);
  await reply();
  s.restart();
  await s.worker.status();
  assert.equal(s.facts.talk.paused, true);
  value(await s.worker.goOn(current(s)));
  await finish();
});

test('Seller resumes the acknowledged counter and completes one Agreement', async t => {
  const { restartSeller, reply, finish } = await start(t);
  await reply();
  await restartSeller();
  await finish();
});

test('An interrupted signing reservation is never reset or converted into a second key call', async t => {
  const { s, reply, deliverTurn } = await start(t);
  await reply();
  await s.worker.run();
  await deliverTurn('accept');
  const raw = s.host.store.lifecycle, write = raw.compareAndSwap;
  raw.compareAndSwap = async (...args) => {
    const saved = await write(...args);
    if (args[3].agreementSigning === 'reserved') throw new Error('interrupted after reservation');
    return saved;
  };
  assert.equal((await s.worker.run()).status, 'indeterminate');
  assert.equal(s.facts.lifecycle.agreementSigning, 'reserved');
  raw.compareAndSwap = write;
  s.restart();
  await s.worker.status();
  await s.worker.goOn(current(s));
  await s.worker.run();
  assert.equal(s.facts.lifecycle.agreementSigning, 'reserved');
  assert.equal(s.facts.lifecycle.agreement, undefined);
  assert.equal(s.facts.talk.closedAt, undefined);
  assert.equal(s.events.includes('sign agreement'), false);
});
