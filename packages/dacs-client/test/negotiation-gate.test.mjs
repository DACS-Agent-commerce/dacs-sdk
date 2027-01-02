import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { identityBundleHash } from '@kynesyslabs/dacs/identity';
import { buildNegotiationMessage, createFixedPriceAgreementSigningPlan, deriveRfqAgreement, rfqLifecyclePacketId } from '@kynesyslabs/dacs/negotiate';
import { signingTarget } from '../src/dacs/negotiation-authority.mjs';
import { createNegotiationGate } from '../src/dacs/negotiation-gate.mjs';
import { current, hash, jobId, localHost, savedJob } from './helpers/negotiation-gate.mjs';
import { buyer, now, seller, signature } from './helpers/negotiation-limits.mjs';

const encode = text => new TextEncoder().encode(text);
const price = amount => ({ amount, currency: 'DEM' });
const envelope = { signatureVersion: '1', algorithm: 'ed25519', signer: buyer, value: signature };
const top = '9.5';
const high = '9.500000001';

function draft(life, type, value, sender = buyer) {
  const { lastSequence } = life.session;
  const body = type === 'accept' ? { acceptedSequence: lastSequence } :
    ['reject', 'abort'].includes(type) ? { reason: value } : { price: price(value) };
  return buildNegotiationMessage({
    canonicalChannelMessageVersion: '1', channelId: life.channelId, type, sender, sentAt: now,
    sequence: lastSequence + (type === 'abort' ? 100 : 1), body: { rfqBodyVersion: '1', ...body },
    ...(['offer', 'abort'].includes(type) ? {} : { refs: { repliesTo: lastSequence } }),
  });
}

function processed(life, type, value, sender) {
  const { session } = life;
  const { message, messageHash } = draft(life, type, value, sender);
  const { sequence } = message;
  const signed = { ...message, signature: { ...envelope, signer: sender } };
  life.transcript.push({ sequence, messageHash, message: Buffer.from(canonicalize(signed)).toString('base64url') });
  Object.assign(session, { lastSequence: sequence, lastMessageHash: messageHash });
  life.revision++;
  if (type === 'accept') {
    session.status = 'accepted';
    session.agreed = { ...price(value), sequence, messageHash };
  } else {
    session.turnCount++;
    session.expectedSender = sender === buyer ? seller : buyer;
    session.standingProposal = { rfqProposalVersion: '1', price: price(value), sequence, proposer: sender };
  }
}

async function action(kind = 'offer', amount = '8', source = 'rules', seconds, maxTurns, timing) {
  const saved = await savedJob(seconds, maxTurns, timing);
  const { talk, lifecycle: life } = saved.facts;
  const { session } = life;
  const mode = source === 'person' ? 'ask' : 'rules';
  talk.limits.answerMode = saved.live.limits.answerMode = mode;
  if (kind !== 'offer') {
    processed(life, 'offer', '8', buyer);
    processed(life, 'counter', ['accept', 'agreement'].includes(kind) ? amount : '10', seller);
  }
  if (kind === 'agreement') {
    processed(life, 'accept', amount, buyer);
    const generatedAt = timing?.generatedAt ?? now;
    const plan = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...life.authority, session, generatedAt }));
    const approval = { generatedAt, agreementHash: plan.agreementHash };
    talk.plan = { ...approval, draft: plan.draft, ...(mode === 'ask' ? { approvedAgreementHash: plan.agreementHash } : {}) };
    return { saved, kind, approval, bytes: Uint8Array.from(plan.signedBytes) };
  }
  const built = draft(life, kind, amount);
  life.draft = built.message;
  life.numberGiven = life.draft.sequence;
  if (kind === 'abort') {
    saved.facts.stopped = amount === 'withdrawn';
    talk.stop = { reason: amount, sequence: life.numberGiven, displaced: false, authorized: true, cutoff: now + 100 };
    return { saved, kind, built, approval: talk.stop, bytes: built.signedBytes };
  }
  const answer = kind === 'reject' ? { action: 'decline', reason: amount } :
    { action: kind, amount, ...(kind === 'accept' ? { repliesTo: session.lastSequence } : {}) };
  const display = { sequence: session.lastSequence, hash: session.lastMessageHash ?? null };
  const approval = mode === 'ask' ? { ...display, answer } : null;
  talk.review = { ...display, decisionId: hash(answer), source, approval, answer };
  return { saved, kind, built, approval: talk.review, bytes: built.signedBytes };
}

function request({ saved, kind, bytes, approval }, host = localHost(saved), revision = current(saved)) {
  return createNegotiationGate(host).mayBuyerSign(jobId, revision, kind, bytes, approval);
}

async function blocked(input, change) {
  const testJob = structuredClone(input);
  const { saved } = testJob;
  const host = localHost(saved);
  const revision = current(saved);
  change(saved.facts, testJob, host, revision);
  assert.equal((await request(testJob, host, revision)).ok, false, change.toString());
  assert.equal(host.events.includes('key'), false);
  assert.equal(host.events.includes('reservation'), false);
}

test('One OS checks the first price, each source, the accepted proposal and the Agreement at the key', async () => {
  for (const source of ['person', 'rules', 'suggestion']) {
    for (const kind of ['offer', 'counter', 'accept', 'agreement']) {
      const bad = await action(kind, high, source);
      await blocked(bad, () => {});
      const good = await action(kind, kind === 'offer' ? '8' : top, source);
      if (source === 'suggestion' && kind === 'offer') {
        await blocked(good, () => {});
        continue;
      }
      const host = localHost(good.saved);
      const adapters = createNegotiationGate(host).signers(jobId, current(good.saved), good.approval);
      if (kind === 'agreement') {
        assert.equal(adapters.agreementSigner.party, buyer);
        assert.equal(adapters.agreementSigner.algorithm, 'ed25519');
        assert.deepEqual(await adapters.agreementSigner.sign(good.bytes), new Uint8Array(64));
      } else assert.deepEqual(await adapters.signChannelMessage(good.built), envelope);
      assert.deepEqual(host.events, ['read', 'reservation', 'read', 'key', 'read', 'signature', 'read']);
    }
  }
  const exact = await action('offer', top);
  exact.saved.facts.talk.limits.firstOffer = exact.saved.live.limits.firstOffer = top;
  assert.equal((await request(exact)).ok, true);
  for (const kind of ['commitment', 'payment', 'transaction', 'other']) {
    await blocked(await action(), (facts, input) => { input.kind = kind; });
  }
});

test('Slots bind the exact draft, review, active job, channel, revisions and permission', async () => {
  const example = await action('accept', top, 'person');
  for (const change of [
    ({ talk }) => { talk.jobId = 'other'; },
    ({ lifecycle }) => { lifecycle.jobId = 'other'; },
    ({ talk }) => { talk.channelId = hash('elsewhere'); },
    ({ lifecycle }) => { lifecycle.channelId = hash('elsewhere'); },
    ({ lifecycle }) => { lifecycle.draft.body.acceptedSequence--; },
    ({ lifecycle }) => { lifecycle.draft.refs.repliesTo--; },
    ({ lifecycle }) => { lifecycle.draft.sender = seller; },
    ({ lifecycle }) => { lifecycle.draft.sentAt++; },
    ({ lifecycle }) => { lifecycle.numberGiven++; },
    ({ talk }) => { talk.review.approval.hash = hash('another'); },
    ({ talk }) => { talk.review.source = 'rules'; },
    ({ talk }) => { talk.stop = {}; },
    ({ talk }) => { talk.paused = true; },
    ({ talk }) => { talk.heldPeerAbort = {}; },
    (facts, input) => { input.bytes[0]++; },
    (facts, input, host, revision) => { revision.talk++; },
    (facts, input, host, revision) => { revision.lifecycle++; },
    (facts, input, host) => { delete host.mayBuyerSign; },
    (facts, input, host) => { delete host.clock; },
    (facts, input) => { input.saved.live.reverse = 'unknown'; },
  ]) await blocked(example, change);
  const reject = await action('reject', 'price');
  assert.equal((await request(reject)).ok, true);
});

test('Review requires the first offer, the exact seller price and number, and local approval in ask mode', async () => {
  await blocked(await action('offer', '8.5', 'person'), () => {});
  const accept = await action('accept', top, 'person');
  await blocked(accept, ({ talk }) => { talk.review.answer.amount = '9'; });
  await blocked(accept, ({ talk }) => { talk.review.answer.repliesTo--; });
  await blocked(accept, ({ talk }) => { talk.review.approval = null; });
});

test('Concurrent requests share one reservation and release the job lock while waiting for the key', async () => {
  const input = await action();
  const host = localHost(input.saved);
  const run = host.withJobLock;
  let queue = Promise.resolve();
  host.withJobLock = (id, task) => {
    const result = queue.then(() => run(id, task));
    queue = result.then(() => {});
    return result;
  };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  host.mayBuyerSign = async () => { host.events.push('key'); started.resolve(); return release.promise; };
  const first = request(input, host);
  const second = request(input, host);
  await started.promise;
  const free = host.withJobLock(jobId, () => true);
  const unlocked = await Promise.race([free, new Promise(resolve => setImmediate(resolve, false))]);
  release.resolve({ ok: true, value: new Uint8Array(64) });
  assert.equal(unlocked, true);
  assert.equal((await first).ok, true);
  assert.deepEqual(await second, { ok: false, code: 'changed' });
  assert.deepEqual(host.events.filter(event => event !== 'read'), ['reservation', 'key', 'signature']);
});

test('Slots release nothing after a slow signature crosses a stop, expiry or changed evidence', async () => {
  for (const change of [
    ({ talk }) => { talk.stop = {}; },
    ({ talk }) => { talk.paused = true; },
    ({ lifecycle }) => { lifecycle.revision++; },
    (facts, host) => { host.now = facts.end + 1; },
    (facts, host, live) => { live.sellerListed = false; },
  ]) {
    const input = await action('counter', top);
    const host = localHost(input.saved);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    host.mayBuyerSign = async () => { started.resolve(); return release.promise; };
    const pending = request(input, host);
    await started.promise;
    change(input.saved.facts, host, input.saved.live);
    release.resolve({ ok: true, value: new Uint8Array(64) });
    assert.equal((await pending).ok, false);
    assert.deepEqual(host.events, ['read', 'reservation', 'read', 'read']);
  }
});

test('Slots recover one target across interruptions around both writes and the key', async () => {
  for (const kind of ['agreement', 'counter']) {
    for (const point of ['before reservation', 'after reservation', 'at key', 'before signature', 'after signature']) {
      const input = await action(kind, top);
      const host = localHost(input.saved);
      host.crash = point;
      assert.equal((await request(input, host)).ok, false);
      const saved = structuredClone(input.saved);
      const slots = saved.facts.talk.slots;
      assert.equal(slots?.length ?? 0, point === 'before reservation' ? 0 : 1);
      assert.equal(!!slots?.[0].signature, point === 'after signature');
      if (kind === 'agreement' && slots) assert.deepEqual(saved.facts.talk.agreementApproval, input.approval);
      const restarted = localHost(saved);
      const retry = { ...input, saved };
      assert.equal((await request(retry, restarted)).ok, true);
      assert.equal((await request(retry, restarted)).ok, true);
      assert.equal(saved.facts.talk.slots.length, 1);
      assert.equal(restarted.events.filter(event => event === 'key').length, point === 'after signature' ? 0 : 1);
      await blocked(retry, ({ talk }) => { talk.slots[0].domain = 'other'; });
    }
  }
});

test('Slots bind the approved Agreement hash, strict ends, signer and contribution bytes', async () => {
  const example = await action('agreement', top, 'person');
  for (const change of [
    ({ talk }) => { talk.plan.approvedAgreementHash = hash('elsewhere'); },
    ({ talk }) => { talk.plan.draft.terms.price.amount = high; },
    ({ talk }) => { talk.stop = { displaced: false }; },
    ({ talk }) => { talk.agreementApproval = {}; },
    ({ talk }) => { talk.slots = [{ kind: 'abort' }]; },
    ({ talk }) => { talk.terminalCause = 'channel-failure'; },
    facts => { facts.unclearMessage = true; },
    (facts, input) => { input.approval.generatedAt++; },
    (facts, input, host) => { delete host.verifyPrimary; },
  ]) await blocked(example, change);
  await blocked(await action('agreement', top, 'rules', 2400), () => {});
  assert.equal((await request(await action('agreement', top, 'rules', 2401))).ok, true);
  const { saved, bytes } = example;
  const host = localHost(saved);
  const gate = createNegotiationGate(host);
  const calls = [];
  host.verifyPrimary = async (key, signed, value) => {
    calls.push([...key]);
    assert.deepEqual(signed, bytes);
    assert.equal(value, signature);
    return 'valid';
  };
  const verify = fields => gate.verifyAgreementContribution(jobId, {
    role: 'buyer', party: buyer, algorithm: 'ed25519', value: signature, signedBytes: bytes, ...fields,
  });
  assert.equal(await verify({}), 'valid');
  assert.equal(await verify({ role: 'seller', party: seller }), 'valid');
  for (const fields of [{ role: 'seller' }, { party: seller }, { algorithm: 'other' }, { signedBytes: bytes.slice(1) }]) {
    assert.equal(await verify(fields), 'invalid');
  }
  assert.deepEqual(calls, [Array(32).fill(187), Array(32).fill(170)]);
  host.verifyPrimary = async () => 'indeterminate';
  assert.equal(await verify({}), 'invalid');
});

test('Each buyer permission must end strictly before the Agreement deadline', async () => {
  const { saved: { facts }, approval } = await action('agreement', top);
  const { binding, plan } = facts.talk;
  const { deadline } = plan.draft.terms;
  for (const field of ['sessionEnd', 'approvalEnd', 'delegationEnd', 'commandKeyEnd']) {
    const end = binding[field];
    binding[field] = deadline - 1;
    assert.ok(signingTarget(facts, 'agreement', approval, now), field);
    binding[field] = deadline;
    assert.equal(signingTarget(facts, 'agreement', approval, now), null, field);
    binding[field] = end;
  }
});

async function through(input, last) {
  const { saved } = input;
  saved.facts.end = saved.facts.talk.end;
  await blocked(input, (facts, request, host) => { host.now = last + 1; });
  const host = localHost(saved);
  host.now = last;
  assert.equal((await request(input, host)).ok, true, input.kind);
  assert.equal(host.events.includes('key'), true);
}

test('Offer, counter, accept and Agreement signatures include the last signing millisecond', async () => {
  for (const kind of ['offer', 'counter', 'accept', 'agreement']) {
    const input = await action(kind, kind === 'offer' ? '8' : top);
    await through(input, input.saved.facts.talk.signBy);
  }
});

test('A saved decision cannot extend the signing time while the reservation is written', async () => {
  for (const kind of ['offer', 'counter', 'accept', 'agreement']) {
    const input = await action(kind, kind === 'offer' ? '8' : top);
    const { saved } = input;
    const host = localHost(saved);
    const { talk } = saved.facts;
    saved.facts.end = talk.end;
    host.now = talk.signBy;
    const reserve = host.store.talk.compareAndSwap;
    host.store.talk.compareAndSwap = async (...args) => {
      const result = await reserve(...args);
      host.now++;
      return result;
    };
    assert.equal((await request(input, host)).ok, false, kind);
    assert.deepEqual(host.events.filter(event => event !== 'read'), ['reservation'], kind);
    assert.equal(saved.facts.talk.slots[0].signature, undefined, kind);
  }
});

test('The first offer uses the opening time even when the lifecycle starts later', async () => {
  const input = await action('offer', '8', 'rules', 21_600, 4, { until: now + 900_000 });
  const { talk } = input.saved.facts;
  talk.terms.preparedAt = talk.openedAt = now - 10;
  await through(input, talk.openedAt + talk.timeoutMs);
});

test('The latest turn starts the counter and Agreement waits', async () => {
  for (const kind of ['counter', 'agreement']) {
    const input = await action(kind, top, 'rules', 21_600, 4, { until: now + 900_000 });
    const { session } = input.saved.facts.lifecycle;
    await through(input, session.awaitingSince + session.timeoutMs);
  }
});

test('The Agreement signing window starts at generation and includes age 600000 ms', async () => {
  const timing = { until: now + 2_000_000, timeoutSec: 700 };
  const future = await action('agreement', top, 'person', 21_600, 4, { ...timing, generatedAt: now + 1 });
  await blocked(future, () => {});
  await through(await action('agreement', top, 'person', 21_600, 4, timing), now + 600_000);
});

test('Slots allow only the saved stop before its cutoff and before Agreement reservation', async t => {
  const input = await action('abort', 'withdrawn');
  for (const change of [
    ({ talk }) => { talk.stop.displaced = true; },
    ({ talk }) => { talk.stop.authorized = false; },
    ({ talk }) => { talk.stop.sequence++; },
    ({ talk }) => { talk.stop.reason = 'timeout'; },
    ({ talk }) => { talk.stop.cutoff = now - 1; },
    ({ talk }) => { talk.agreementApproval = {}; },
  ]) await blocked(input, change);
  assert.equal((await request(input)).ok, true);
  const verify = t.mock.method(crypto, 'verify', () => true);
  syncBuiltinESMExports();
  t.after(() => { verify.mock.restore(); syncBuiltinESMExports(); });
  const wrong = await action('abort', 'invalid-message');
  const { lifecycle: life } = wrong.saved.facts;
  const [offerEntry, badEntry] = life.transcript;
  const offerPacket = {
    packetVersion: '1', jobId, channelId: life.channelId, sender: buyer, recipient: seller,
    kind: 'turn', message: offerEntry.message,
  };
  life.outbox = [{
    packet: { ...offerPacket, packetId: rfqLifecyclePacketId(offerPacket) },
    state: 'acknowledged', attempts: 1, queuedAt: now, updatedAt: now,
  }];
  const badBuilt = buildNegotiationMessage({
    canonicalChannelMessageVersion: '1', channelId: life.channelId, type: 'offer', sender: seller,
    sentAt: now, sequence: badEntry.sequence, body: { rfqBodyVersion: '1', price: price('10') },
  });
  const badMessage = Buffer.from(canonicalize({ ...badBuilt.message, signature: { ...envelope, signer: seller } }))
    .toString('base64url');
  const badPacket = {
    packetVersion: '1', jobId, channelId: life.channelId, sender: seller, recipient: buyer,
    kind: 'turn', message: badMessage,
  };
  const badPacketId = rfqLifecyclePacketId(badPacket);
  life.transcript = [offerEntry];
  life.processedMessages = [];
  life.wrongMessage = {
    sequence: badEntry.sequence, messageHash: badBuilt.messageHash, message: badMessage, packetId: badPacketId,
  };
  life.inboxPacketIds = [badPacketId];
  life.session.lastSequence = badEntry.sequence;
  life.session.lastMessageHash = badBuilt.messageHash;
  life.session.expectedSender = seller;
  life.session.status = 'aborted';
  life.session.terminalReason = 'The negotiation stopped because a message was invalid. Nothing was bought or paid.';
  delete life.session.standingProposal;
  wrong.saved.facts.talk.stop.failure = 'invalid-message';
  assert.equal((await request(wrong)).ok, true);
});

test('The saved mark of a personal Stop lets the key sign that one stop message and nothing else', async () => {
  const input = await action('abort', 'withdrawn');
  input.saved.facts.stopped = false;
  await blocked(input, () => {});
  input.approval.personal = true;
  assert.equal(input.saved.facts.talk.stop.personal, true);
  assert.equal((await request(structuredClone(input))).ok, true);
  for (const change of [
    ({ talk }) => { delete talk.stop.personal; },
    ({ talk }) => { talk.stop.authorized = false; },
    ({ talk }) => { talk.stop.displaced = true; },
    ({ talk }) => { talk.stop.sequence++; },
    ({ talk }) => { talk.stop.cutoff = now - 1; },
    ({ talk }) => { talk.paused = true; },
    (facts, job) => { job.saved.live.unpaid = false; },
    (facts, job) => { job.bytes = Uint8Array.from([...job.bytes].reverse()); },
  ]) await blocked(input, change);
  for (const kind of ['offer', 'counter', 'accept', 'reject', 'agreement']) {
    await blocked(await action(kind, kind === 'reject' ? 'price' : '8'), ({ talk, lifecycle }) => {
      talk.stop = { reason: 'withdrawn', failure: 'withdrawn', sequence: lifecycle.numberGiven + 100, cutoff: now + 100,
        displaced: false, authorized: true, personal: true };
    });
  }
});

test('A withdrawal needs an open talk without another abort or an Agreement', async () => {
  const input = await action('abort', 'withdrawn');
  for (const change of [
    ({ lifecycle }) => { lifecycle.agreement = { plan: {}, contributions: [{}] }; },
    ({ talk }) => { talk.terminalCause = 'agreement'; },
    ({ talk }) => { talk.terminalCause = 'channel-failure'; },
    ({ lifecycle }) => { lifecycle.failure = { class: 'aborted', reason: 'channel-failure', recordedAt: now }; },
    ({ talk }) => { talk.slots = [{ id: ['turn', 101], kind: 'abort' }]; },
    ({ talk }) => { talk.slots = [{ id: ['agreement'], kind: 'agreement' }]; },
  ]) await blocked(input, change);
});

test('Failure stops use the prescribed reason and respect an Agreement end', async () => {
  const timeout = await action('abort', 'timeout');
  timeout.approval.failure = 'timeout';
  await blocked(timeout, () => {});
  const input = await action('abort', 'channel-failure');
  input.approval.failure = 'channel-failure';
  await blocked(input, ({ talk }) => { talk.terminalCause = 'agreement'; });
  input.saved.facts.talk.terminalCause = 'channel-failure';
  assert.equal((await request(input)).ok, true);
});

test('A reserved Stop keeps its original time when a lower turn is confirmed during signing', async () => {
  const saved = await savedJob();
  const { lifecycle: life, talk } = saved.facts;
  const { message, signedBytes } = draft(life, 'abort', 'withdrawn');
  life.draft = message;
  life.numberGiven = message.sequence;
  saved.facts.stopped = true;
  talk.stop = { reason: 'withdrawn', sequence: message.sequence, displaced: false, authorized: true, cutoff: now + 100 };
  const input = { saved, kind: 'abort', bytes: signedBytes, approval: talk.stop };
  const host = localHost(saved);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  host.mayBuyerSign = async () => { started.resolve(); return release.promise; };
  const first = request(input, host);
  await started.promise;
  processed(life, 'offer', '8', buyer);
  life.updatedAt = life.session.awaitingSince = host.now = now + 5;
  release.resolve({ ok: true, value: new Uint8Array(64) });
  assert.deepEqual(await first, { ok: false, code: 'changed' });
  const resumed = localHost(saved);
  resumed.now = now + 10;
  assert.equal((await request(input, resumed)).ok, true);
  assert.equal(saved.facts.talk.slots.length, 1);
  assert.equal(saved.facts.talk.slots[0].bytes, new TextDecoder().decode(signedBytes));
});

async function beforeChannel() {
  const saved = await savedJob();
  const { talk } = saved.facts;
  saved.facts.lifecycle = null;
  delete talk.channelId;
  delete talk.openedAt;
  return saved;
}

function socketProof(saved, kind, timestamp = now) {
  const { relay } = saved.facts.talk.binding;
  const session = hash('connection');
  const approval = { session, action: kind, timestamp };
  const account = buyer.split(':').at(-1);
  const peerKey = seller.split(':').at(-1);
  const who = kind === 'register' ? account : peerKey;
  saved.facts.socket = {
    ...approval, account, peerKey, relay: structuredClone(relay), previousTimestamp: timestamp - 1,
    status: 'ready', reason: null, connected: true, hello: true, registered: kind === 'history',
  };
  const bytes = encode(['l2ps-im', 'v2', kind, '0x' + relay.nodeKey, session, relay.l2psUid, who, timestamp].join(':'));
  return { saved, kind, approval, bytes };
}

test('Slots bind live register and history proofs to the cleared socket, session, action and peer', async () => {
  for (const kind of ['register', 'history']) {
    const saved = await beforeChannel();
    const input = socketProof(saved, kind);
    const { approval, bytes } = input;
    const { account, peerKey, relay } = saved.facts.socket;
    for (const patch of [
      { session: hash('other') }, { peerKey: account }, { account: peerKey }, { previousTimestamp: now },
      { connected: false }, { status: 'unknown' }, { hello: false }, { registered: kind !== 'history' },
      { relay: { ...relay, nodeKey: hash('another') } },
    ]) await blocked(input, ({ socket }) => { Object.assign(socket, patch); });
    await blocked(input, ({ talk }) => { talk.paused = true; });
    const signers = createNegotiationGate(localHost(saved)).signers(jobId, current(saved), approval);
    assert.equal(await signers.signProof(kind, bytes), '00'.repeat(64));
  }
});

test('Socket proofs support the final scan, stop delivery and a held peer abort', async () => {
  for (const change of [
    ({ lifecycle }) => { lifecycle.agreement = { plan: {}, contributions: [{}] }; },
    facts => { facts.stopped = true; facts.talk.stop = { reason: 'withdrawn', authorized: true, displaced: false }; },
    ({ talk }) => { talk.heldPeerAbort = { sequence: 101 }; },
    ({ lifecycle }) => { lifecycle.failure = { class: 'aborted', reason: 'invalid-message' }; },
    ({ talk }) => { talk.terminalCause = 'channel-failure'; },
    facts => { facts.unclearMessage = true; },
  ]) {
    const saved = await savedJob();
    change(saved.facts);
    for (const kind of ['register', 'history']) {
      const input = socketProof(saved, kind, kind === 'register' ? now : now + 1);
      const host = localHost(saved);
      host.now = input.approval.timestamp;
      assert.equal((await request(input, host)).ok, true, kind + ' ' + change.toString());
    }
  }
});

test('Socket slots allow only increasing times per session, also when a new connection registers again', async () => {
  const saved = await beforeChannel();
  const registration = socketProof(saved, 'register');
  for (const previous of [undefined, null]) {
    await blocked(registration, ({ socket }) => { socket.previousTimestamp = previous; });
  }
  assert.equal((await request(registration)).ok, true);
  const advance = (facts, input, host) => { host.now = now + 10; };
  await blocked(socketProof(saved, 'history', now), advance);
  const host = localHost(saved);
  host.now = now + 10;
  assert.equal((await request(socketProof(saved, 'history', now + 2), host)).ok, true);
  await blocked(socketProof(saved, 'history', now + 1), advance);
  // The node names the same session on every connection until it restarts.
  for (const at of [now + 1, now + 2]) await blocked(socketProof(saved, 'register', at), advance);
  assert.equal((await request(socketProof(saved, 'register', now + 3), host)).ok, true);
  assert.equal((await request(socketProof(saved, 'history', now + 4), host)).ok, true);
});

async function openingRequest(change = () => {}) {
  const saved = await beforeChannel();
  const { talk } = saved.facts;
  const { authority, relay } = talk.binding;
  talk.entry = {
    entryVersion: '1', jobId, buyer, seller, listingRef: authority.verifiedListing.pin, ...relay,
    entryKey: hash('entry'), expiresAt: now + 100, signature: { ...envelope, signer: seller },
  };
  change(talk.entry, talk);
  const parties = ['buyer', 'seller'].map(role => ({
    role, primaryClaim: talk.binding[role], vetRecordRef: authority[role].vetRecordRef,
    bundleHash: identityBundleHash(authority[role].identityBundle),
  }));
  const contextHash = hash({ contextVersion: '1', entryHash: hash(talk.entry), parties });
  const approval = { openVersion: '1', contextHash, role: 'buyer', fresh: hash('fresh'), lockKey: hash('pair'), prior: null };
  talk.opening = structuredClone(approval);
  const bytes = encode('dacs-x-rfq-open:v1:' + hash(approval));
  return { saved, kind: 'opening', approval, bytes };
}

test('Slots bind the buyer opening to the signed entry, saved pair, context and null prior', async () => {
  const input = await openingRequest();
  const { saved, approval, bytes } = input;
  for (const field of Object.keys(approval)) {
    await blocked(input, ({ talk }) => { talk.opening[field] = hash('other'); });
  }
  await blocked(input, ({ talk }) => { talk.entry.entryKey = hash('different'); });
  const signers = createNegotiationGate(localHost(saved)).signers(jobId, current(saved), approval);
  assert.deepEqual(await signers.signOpening(bytes), envelope);
});

test('Opening checks the complete entry and signature even with a matching context', async () => {
  for (const change of [
    entry => { entry.entryVersion = '2'; },
    entry => { entry.entryKey = 'bad'; },
    entry => { entry.extra = true; },
    entry => { entry.signature.signatureVersion = '2'; },
    entry => { entry.signature.extra = true; },
    entry => { entry.signature.signer = buyer; },
    entry => { entry.signature.algorithm = 'other'; },
    entry => { entry.signature.value = 'bad'; },
    entry => { entry.signature.value = 'A'.repeat(85) + 'B'; },
    entry => { entry.expiresAt = now - 1; },
    (entry, talk) => { entry.expiresAt = now + talk.timeoutMs + 1; },
  ]) await blocked(await openingRequest(change), () => {});
  const exact = await openingRequest((entry, talk) => { entry.expiresAt = now + talk.timeoutMs; });
  assert.equal((await request(exact)).ok, true);
});

test('Opening expiry stays within the talk even when a full turn would run longer', async () => {
  for (const delta of [0, 1]) {
    const input = await openingRequest((entry, talk) => { entry.expiresAt = talk.end + delta; });
    const { saved } = input;
    const { talk } = saved.facts;
    saved.facts.end = talk.end;
    const host = localHost(saved);
    host.now = talk.end - talk.timeoutMs + 1;
    assert.equal((await request(input, host)).ok, delta === 0);
    assert.equal(host.events.includes('key'), delta === 0);
  }
});

test('Slots restrict receipts to eligible consumed triples and the buyer claim', async () => {
  const saved = await savedJob();
  const { talk } = saved.facts;
  const triple = { channelId: talk.channelId, sequence: 3, messageHash: hash('received') };
  talk.receipts = [{ ...triple, eligible: true }];
  const approval = { channelReceiptVersion: '1', ...triple, receiver: buyer };
  const bytes = encode('dacs-channel-receipt:v1:' + hash(approval));
  const input = { saved, kind: 'receipt', approval, bytes };
  for (const field of Object.keys(triple)) {
    await blocked(input, ({ talk }) => { talk.receipts[0][field] = 'other'; });
  }
  await blocked(input, ({ talk }) => { talk.receipts[0].eligible = false; });
  await blocked(input, (facts, request) => { request.approval.receiver = seller; });
  const stopping = structuredClone(input);
  stopping.saved.facts.stopped = true;
  stopping.saved.facts.talk.stop = { reason: 'withdrawn', sequence: 101 };
  await blocked(stopping, () => {});
  Object.assign(stopping.saved.facts.talk.stop, { authorized: true, displaced: false });
  assert.equal((await request(stopping)).ok, true);
  const signers = createNegotiationGate(localHost(saved)).signers(jobId, current(saved), approval);
  assert.deepEqual(await signers.signReceipt(bytes), envelope);
});

test('Last answer checks a counter at two and only acceptance or rejection at one', async () => {
  for (const source of ['person', 'rules', 'suggestion']) {
    await blocked(await action('counter', top, source, 21_600, 2), () => {});
    for (const [kind, value, maxTurns] of [['counter', top, 3], ['accept', '9', 2], ['reject', 'price', 2]]) {
      const input = await action(kind, value, source, 21_600, maxTurns);
      assert.equal((await request(input)).ok, true);
    }
  }
});

test('Slots retain the reserved bytes when a later draft uses the same number', async () => {
  const input = await action('counter', top);
  const host = localHost(input.saved);
  host.crash = 'after reservation';
  assert.equal((await request(input, host)).ok, false);
  const saved = structuredClone(input.saved);
  const { lifecycle, talk } = saved.facts;
  const built = buildNegotiationMessage({ ...lifecycle.draft, sentAt: now + 1 });
  lifecycle.draft = built.message;
  lifecycle.revision++;
  const restarted = localHost(saved);
  restarted.now++;
  const result = await request({ ...input, saved, bytes: built.signedBytes }, restarted);
  assert.deepEqual(result, { ok: false, code: 'changed' });
  assert.deepEqual(restarted.events, ['read']);
  assert.equal(talk.slots[0].bytes, new TextDecoder().decode(input.bytes));
});
