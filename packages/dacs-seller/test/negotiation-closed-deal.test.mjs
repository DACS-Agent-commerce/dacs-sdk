// The real talk host, agent and stores after both sides signed. The step that takes the buyer's proposal and closes the talk
// belongs to another part: `bothSigned` stands in for it, with the real lifecycle over the stopped seller's files. The relay,
// the custody session and the command-key store are stand-ins. No socket leaves this process and nothing is paid.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const { jobId, keys, talkWorld, until } = await import('./helpers/talk-seller.mjs');

const { canonicalize, contentHash, signedBytes, createFixedPriceAgreementSigningPlan, deriveRfqAgreement, identityBundleHash } = await import('@kynesyslabs/dacs');
const { createDurableRfqLifecycleClient } = await import('@kynesyslabs/dacs/negotiate');
const { buildFourHooks } = await import('../src/dacs/negotiation/order.mjs');
const { createTalkStore } = await import('../src/dacs/negotiation/store.mjs');
const { contributionVerifier } = await import('../src/dacs/purchase-protocol.mjs');
const { createSellerAgent } = await import('../src/dacs/seller-agent.mjs');
const { integrityRoleOf, readOnlyRoleOf, testEffectBoundary } = await import('./helpers/agent-signing.mjs');
const { localAnchor } = await import('./helpers/local-anchor-fixture.mjs');

const AGREEMENT = 'dacs-payee-bound-agreement:v1:';
const boxes = w => w.peer.turns.filter(turn => turn.value.kind === 'complete').map(turn => turn.bytes);

async function bothSigned(w) {
  const { talk, lifecycle } = await createTalkStore({ dataDirectory: w.dataDirectory });
  const row = (await talk.load('seller', jobId)).record, arrived = { ...row, arrivals: { ...row.arrivals, [w.peer.proposal.packetId]: w.now() } }, life = (await lifecycle.load('seller', jobId)).record, unused = () => { throw new Error('unused'); };
  let signature;
  const client = createDurableRfqLifecycleClient({ role: 'seller', store: lifecycle, nowMs: w.now, signChannelMessage: unused, verifyAgreementContribution: contributionVerifier,
    // The talk was saved by the seller's own host, so it is opened with the same four hooks. The host notes the arrival of the
    // proposal before it takes it. No first answer is left to confirm here.
    ...buildFourHooks({ jobId, getRow: () => arrived, getRecord: () => life, verifyFirstRead: unused }),
    transport: { publish: async () => ({ disposition: 'indeterminate', reason: 'not sent here' }), reconcile: async () => ({ disposition: 'indeterminate', reason: 'not sent here' }) },
    agreementSigner: { party: w.seller, algorithm: 'ed25519', sign(bytes) { const raw = keys.seller(bytes); signature = Buffer.from(raw).toString('base64url'); return raw; } }, mayCosign: () => true });
  const taken = await client.receive(w.peer.proposal);
  assert.ok(taken.record?.agreement?.finalized, JSON.stringify(taken).slice(0, 400));
  const { plan: { draft: { generatedAt }, agreementHash } } = w.peer.proposal, target = { generatedAt, agreementHash }, closedAt = w.now();
  const slot = { bytes: AGREEMENT + agreementHash, domain: AGREEMENT, signer: w.seller, target, approval: target };
  const save = async change => {
    const { record } = await talk.load('seller', jobId), next = { ...record, ...change, revision: record.revision + 1, lastClock: closedAt };
    assert.equal((await talk.compareAndSwap('seller', jobId, record.revision, next)).status, 'written');
  };
  await save({ signatureSlots: { ...row.signatureSlots, agreement: slot }, agreementApproval: target });
  await save({ signatureSlots: { ...row.signatureSlots, agreement: { ...slot, signature } } });
  await save({ closedAt });
  return agreementHash;
}

/** A talk both sides signed, saved in the files of a stopped seller, with its deal ports. `w.steps` is the order of the calls. */
async function signedTalk(t) {
  const w = await talkWorld(t), { peer, live: { authority, binding } } = w;
  await w.open();
  await peer.sendOpening();
  await peer.gotReply();
  await peer.offer('10');
  const [turn] = await until(() => peer.turns.length && peer.turns, 'accept', 40_000);
  assert.equal(turn.value.type, 'accept');
  const { session } = await peer.take(turn);
  await peer.receipt(turn);
  await until(async () => (await w.life()).outbox[0]?.state === 'acknowledged', 'confirmed accept', 40_000);
  await w.stop();
  const generatedAt = w.now(), plan = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...structuredClone(authority), session, generatedAt }));
  w.holdProposal = true;
  const started = await peer.client.startAgreement(jobId, { generatedAt, approvedAgreementHash: plan.agreementHash });
  assert.ok(peer.proposal, JSON.stringify(started).slice(0, 400));
  w.agreementHash = await bothSigned(w);
  const { finalized } = (await w.life()).agreement, { channelId } = peer, inner = { directVersion: '1', channelId };
  w.finalized = finalized;
  w.complete = canonicalize({ ...inner, kind: 'complete', agreement: finalized });
  w.propose = change => Buffer.from(canonicalize({ ...inner, kind: 'propose', agreement: { ...finalized, signatures: finalized.signatures.slice(0, 1), ...change } }));

  const signer = { claim: w.seller, sign: keys.seller }, { effectBoundary } = testEffectBoundary({}), anchors = localAnchor({ now: w.now });
  const openAgent = () => createSellerAgent({ effectSigner: signer, integritySigner: integrityRoleOf(signer), readOnlyAnswerSigner: readOnlyRoleOf(signer), effectBoundary, anchors,
    listing: structuredClone(w.listing), durableDirectory: join(w.dataDirectory, 'agent'), now: w.now, simulatedFixture: true, observeDemosTransfer: async () => null, negotiationMode: 'rfq' });
  w.steps = [];
  const noted = (name, call) => async (...args) => { const answer = await call(...args); w.steps.push(name + (answer.ok ? '' : ' refused')); return answer; };
  w.reopenAgent = async () => {
    w.agent?.close();
    w.agent = await openAgent();
    w.deal = { ...w.deal, agent: { ...w.agent, retainTalkAgreement: noted('kept', w.agent.retainTalkAgreement), saveTalkBinding: noted('bound', w.agent.saveTalkBinding) } };
  };
  const { expiresAt } = binding.session, lease = {}, { buyer: { identityBundle: buyerBundle } } = authority;
  w.deal = { readSession: id => id === jobId ? { status: 'live', claim: binding.session.id, expiresAt } : null, lease: () => lease,
    readPresentation: () => ({ buyerBundle, buyerBundleHash: identityBundleHash(buyerBundle) }) };
  w.command = { jobId, capabilityDigest: 'c'.repeat(64), generation: 1, agreementHash: null, expiresAt, delegationExpiresAt: expiresAt };
  w.capabilities = {
    readCapabilityJob: input => { assert.equal(input.lease, lease); return { ...w.command }; },
    bindDelegatedAgreement(input) {
      assert.equal(input.lease, lease);
      if (![null, input.agreementHash].includes(w.command.agreementHash)) throw new Error('bound to another Agreement');
      w.command.agreementHash = input.agreementHash;
      return { agreementHash: input.agreementHash, generation: 1 };
    },
  };
  await w.reopenAgent();
  t.after(() => w.agent.close());
  w.signed.length = 0;
  return w;
}

test('after both signatures the seller keeps the Agreement, binds the command key and sends complete, and an exact repeat of the proposal brings the same box', { timeout: 300_000 }, async t => {
  const w = await signedTalk(t);
  await w.open();
  await until(() => boxes(w).length === 1, 'complete', 40_000);
  assert.deepEqual(boxes(w), [w.complete]);
  assert.deepEqual(w.steps, ['kept', 'bound']);
  // The relay shows a box it already holds only in its history, so a repeat is counted where the seller hands it over.
  const box = w.peer.boxes.at(-1), sendings = () => w.sent.filter(({ encrypted, messageHash }) => messageHash === box.messageHash && canonicalize(encrypted) === canonicalize(box.encrypted)).length;
  assert.deepEqual(JSON.parse((await w.row()).completeBox), { encrypted: box.encrypted, messageHash: box.messageHash });
  assert.equal(sendings(), 1);
  assert.deepEqual(w.agent.transportAgreementOf(jobId), w.finalized);
  assert.equal(w.agent.boundAgreementHashOf(jobId), w.agreementHash);
  assert.equal(w.command.agreementHash, w.agreementHash);
  await w.peer.post(w.propose());
  await until(() => sendings() === 2, 'the same box again', 40_000);
  const { signatures: [first], ...draft } = w.finalized, other = { ...draft, generatedAt: draft.generatedAt + 1 };
  const value = Buffer.from(keys.buyer(signedBytes(AGREEMENT, contentHash(other)))).toString('base64url');
  await w.peer.post(w.propose({ ...other, signatures: [{ ...first, value }] }));
  await wait(7000);
  assert.equal(sendings(), 2, 'another proposal brings nothing');
  // A restart keeps and binds again before it sends, also in the agent's own files.
  await w.stop();
  await w.reopenAgent();
  assert.equal(w.agent.boundAgreementHashOf(jobId), w.agreementHash);
  w.steps.length = 0;
  await w.open();
  await until(() => sendings() === 3, 'the same box after the restart', 40_000);
  assert.deepEqual(w.steps.slice(0, 2), ['kept', 'bound']);
  assert.deepEqual(boxes(w), [w.complete]);
  const row = await w.row();
  assert.equal(row.purchase, undefined, 'sending makes no purchase');
  assert.equal(row.placeReleased, undefined, 'the place is kept');
  assert.equal(await w.agent.readAdoptedSession(jobId), null);
  assert.equal(w.signed.filter(text => text.startsWith(AGREEMENT)).length, 0, 'no second signature');
  assert.deepEqual(w.errors, []);
});

test('with a Stop, a missing port, a key bound to another Agreement or after the last talk time nothing is sent', { timeout: 300_000 }, async t => {
  const w = await signedTalk(t), { deal, live } = w;
  async function refused(name) {
    await w.open();
    await wait(6000);
    await w.stop();
    assert.equal(boxes(w).length, 0, name);
    assert.equal(w.agent.boundAgreementHashOf(jobId), null, name);
    assert.equal((await w.row()).purchase, undefined, name);
  }
  live.stop = true;
  await refused('Stop');
  live.stop = false;
  for (const name of ['agent', 'lease', 'readSession', 'readPresentation']) {
    w.deal = { ...deal, [name]: undefined };
    await refused('no ' + name);
  }
  w.deal = deal;
  w.command.agreementHash = 'e'.repeat(64);
  await refused('another Agreement');
  w.command.agreementHash = null;
  assert.equal((await w.row()).completeBox, undefined);
  // The control: with every port and no Stop the same talk sends within the time each refusal was given.
  await w.open();
  await wait(6000);
  await w.stop();
  assert.deepEqual(boxes(w), [w.complete]);
  const { B } = await w.row(), sent = w.sent.length;
  w.advance(B - w.now() + 1000);
  await w.open();
  await wait(6000);
  assert.equal(w.sent.length, sent, 'after B');
  assert.equal((await w.row()).purchase, undefined);
});
