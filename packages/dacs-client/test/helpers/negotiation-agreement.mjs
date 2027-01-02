import assert from 'node:assert/strict';
import {
  createFixedPriceAgreementSigningPlan, createFixedPriceAgreementSignatureContribution, deriveRfqAgreement,
  finalizeFixedPriceAgreementContributions, rfqLifecyclePacketId,
} from '@kynesyslabs/dacs/negotiate';
import { createBuyerDriver } from '../../src/dacs/negotiation-driver.mjs';
import { current, jobId } from './negotiation-gate.mjs';
import { buyer, seller } from './negotiation-limits.mjs';
import { machine, offered } from './negotiation-peer.mjs';
import { bytes } from './negotiation-wire.mjs';

const ok = value => ({ ok: true, value });
const packet = (life, sender, recipient, kind, payload) => {
  const base = { packetVersion: '1', jobId, channelId: life.channelId, sender, recipient, kind, ...payload };
  return { ...base, packetId: rfqLifecyclePacketId(base) };
};
const planOf = ({ authority, session }, generatedAt) =>
  createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...authority, session, generatedAt }));

function direct(s) {
  return async (host, id, operation, input) => {
    assert.equal(host, s.host);
    assert.equal(id, jobId);
    assert.equal(s.locked, false);
    const { lifecycle: life } = s.facts;
    if (operation === 'plan') {
      s.events.push('plan');
      const plan = planOf(life, input.generatedAt);
      await s.onPlan?.();
      return ok(plan);
    }
    const { plan, contributions } = life.agreement;
    const message = (kind, signatures) => ({ directVersion: '1', channelId: life.channelId, kind,
      agreement: { ...plan.draft, signatures } });
    if (operation === 'encode') {
      assert.deepEqual(input, life.outbox.at(-1).packet);
      return ok(bytes(message('propose', [contributions[0].signature])));
    }
    assert.equal(operation, 'decode');
    const sellerContribution = await createFixedPriceAgreementSignatureContribution(plan, 'seller', {
      party: seller, algorithm: 'ed25519', sign: () => new Uint8Array(64).fill(1),
    });
    const exact = message('complete', [contributions[0].signature, sellerContribution.signature]);
    if (!Buffer.from(input.bytes).equals(Buffer.from(bytes(exact)))) return { ok: false, code: 'agreement' };
    return ok(packet(life, seller, buyer, 'agreement-contribution', { sellerContribution }));
  };
}

function lifecycle(s, options, turns) {
  const { store, transport, agreementSigner, verifyAgreementContribution } = options;
  async function save(record) {
    record.updatedAt = s.time;
    const expected = record.revision++;
    const saved = await store.compareAndSwap('buyer', jobId, expected, record);
    assert.equal(saved.status, 'written');
  }
  return {
    ...turns,
    async startAgreement(id, approval) {
      assert.equal(id, jobId);
      const { record } = await store.load('buyer', id);
      assert.equal(record.agreement, undefined);
      const plan = planOf(record, approval.generatedAt);
      assert.equal(approval.approvedAgreementHash, plan.agreementHash);
      const contribution = await createFixedPriceAgreementSignatureContribution(plan, 'buyer', agreementSigner);
      const propose = packet(record, buyer, seller, 'agreement-proposal', { plan, buyerContribution: contribution });
      record.agreement = { plan, contributions: [contribution] };
      record.outbox.push({ packet: propose, state: 'pending', attempts: 0, queuedAt: s.time, updatedAt: s.time });
      await save(record);
      return transport.publish(propose);
    },
    async resumeOutbox(id) {
      const { record } = await store.load('buyer', id);
      if (!record.agreement) return turns.resumeOutbox(id);
      return transport.reconcile(record.outbox.at(-1).packet);
    },
    async receive(input) {
      if (input.kind === 'turn') return turns.receive(input);
      const { record } = await store.load('buyer', jobId);
      assert.equal(input.kind, 'agreement-contribution');
      const agreement = record.agreement;
      agreement.contributions.push(input.sellerContribution);
      agreement.finalized = await finalizeFixedPriceAgreementContributions(
        agreement.plan, agreement.contributions, verifyAgreementContribution);
      // As the SDK does: the seller's signature shows that the proposal arrived, in the same save.
      record.outbox.find(entry => entry.packet.kind === 'agreement-proposal').state = 'acknowledged';
      record.inboxPacketIds.push(input.packetId);
      await save(record);
      return { status: 'ready', record };
    },
  };
}

function watch(s) {
  for (const [name, store] of Object.entries(s.host.store)) {
    const swap = store.compareAndSwap;
    store.compareAndSwap = async (...args) => {
      const before = s.facts[name];
      const next = args[3];
      let point;
      if (!before.plan && next.plan) point = 'plan';
      if (!before.plan?.approvedAgreementHash && next.plan?.approvedAgreementHash) point = 'approval';
      if (!before.agreementApproval && next.agreementApproval) point = 'slot';
      if (!before.slots?.[0]?.signature && next.slots?.[0]?.signature) point = 'signature';
      if (!before.agreement && next.agreement) point = 'proposal';
      if (!before.agreement?.finalized && next.agreement?.finalized) point = 'final';
      if (before.closedAt == null && next.closedAt != null) point = 'mark';
      if (!before.terminalCause && next.terminalCause) point = 'end';
      if (point) s.cut('before ' + point);
      const result = await swap(...args);
      if (point === 'final') s.afterFinal?.();
      if (point) s.cut('after ' + point);
      return result;
    };
  }
}

export async function accepted(mode = 'rules', seconds) {
  const s = await machine(seconds);
  const { host, talk, facts, live } = s;
  talk.limits.answerMode = mode;
  live.limits = structuredClone(talk.limits);
  s.cut = point => {
    if (s.crash === point) throw new Error('interrupted ' + point);
  };
  s.sent = [];
  const create = host.createDurableRfqLifecycleClient;
  host.createDurableRfqLifecycleClient = options => lifecycle(s, options, create(options));
  host.directAgreement = direct(s);
  const open = host.openRelay;
  host.openRelay = async (...args) => {
    const wire = await open(...args);
    async function send(input) {
      assert.equal(s.locked, false);
      const encoded = await host.directAgreement(host, jobId, 'encode', input);
      s.cut('before send');
      s.sent.push(encoded.value);
      s.cut('after send');
      return { disposition: 'indeterminate', reason: 'waiting' };
    }
    return { ...wire, publish: send, reconcile: send };
  };
  const sign = host.mayBuyerSign;
  host.mayBuyerSign = (...args) => {
    s.cut('before key');
    const result = sign(...args);
    s.cut('after key');
    return result;
  };
  watch(s);
  s.worker = createBuyerDriver(host)(jobId);
  offered(s);
  assert.equal(await s.worker.stage(s.turn(5, 'accept', 1, { rfqBodyVersion: '1', acceptedSequence: 1 })), 'saved');
  await s.worker.status();
  assert.equal(facts.lifecycle.session.status, 'accepted');
  s.complete = async (change = () => {}) => {
    const { plan, contributions } = facts.lifecycle.agreement;
    const stamp = { party: seller, algorithm: 'ed25519', value: Buffer.alloc(64, 1).toString('base64url') };
    const agreement = structuredClone({ ...plan.draft, signatures: [contributions[0].signature, stamp] });
    change(agreement);
    return s.worker.stage(s.input('complete', { directVersion: '1', channelId: talk.channelId, kind: 'complete', agreement }));
  };
  s.approve = async () => {
    assert.equal((await s.worker.approveAgreement(current(s), facts.talk.plan.agreementHash)).ok, true);
    return s.worker.run();
  };
  s.resume = async () => {
    delete s.crash;
    s.restart();
    return s.worker.status();
  };
  s.go = () => s.worker.goOn(current(s));
  return s;
}
