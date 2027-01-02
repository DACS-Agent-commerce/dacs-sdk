// The buyer's permission after the deal, in the real buyer program over the simulated node. The program's own session and
// two-sided check, its adoption save, its price talk service and its files are the real ones.
// Two steps are written here, because no part of the program does them yet: the two signatures under the Agreement, made by the
// core lifecycle client with the two fixture wallets, and the swap of the purchase pointer into the saved talk.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { contentHash } from '@kynesyslabs/dacs';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { canonicalDemosAgentPublicKey } from '@kynesyslabs/dacs/identity';
import {
  createDurableRfqLifecycleClient, createFixedPriceAgreementSignatureContribution, createFixedPriceAgreementSigningPlan,
  deriveRfqAgreement, rfqLifecyclePacketId,
} from '@kynesyslabs/dacs/negotiate';
import { buyerTalk } from './price-talk-restart.mjs';
import { signatureCount } from './price-talk-signatures.mjs';
import { sent } from './price-talk-relay-fixture.mjs';

const { buyerAdoptionOf, buyerChecksOf } = await import('../../packages/dacs-client/src/dacs/protocol-purchases.mjs');
const { createNegotiationGate } = await import('../../packages/dacs-client/src/dacs/negotiation-gate.mjs');
const { createPurchaseOperations } = await import('../../packages/dacs-client/src/host/purchase-ops.mjs');
const { createSqlitePurchaseStore } = await import('../../packages/dacs-client/src/seams/purchase-store-not-wired.mjs');
const { openBuyerTalk } = await import('../../packages/dacs-client/src/host/buyer-talk.mjs');
const { verifyPrimary } = await import('../../packages/dacs-client/src/host/buyer-talk-signer.mjs');

const minute = 60_000;

// Both signatures, checked and saved by the core client in memory. The caller writes the result to the buyer's file.
async function signedByBoth({ talk, life }, wallets) {
  const { jobId, binding } = talk, generatedAt = Date.now();
  const signer = role => ({ party: binding[role], algorithm: 'ed25519', sign: bytes => wallets[role].sign(bytes) });
  let record = structuredClone(life);
  const client = createDurableRfqLifecycleClient({ role: 'buyer', nowMs: () => Date.now(), agreementSigner: signer('buyer'),
    signChannelMessage: () => assert.fail('no turn is signed after the acceptance'),
    verifyAgreementContribution: ({ party, signedBytes, value }) => verifyPrimary(canonicalDemosAgentPublicKey(party), signedBytes, value),
    transport: { publish: async () => ({ disposition: 'indeterminate', reason: 'waiting' }), reconcile: async () => ({ disposition: 'indeterminate', reason: 'waiting' }) },
    store: {
      load: async () => ({ status: 'ok', record: structuredClone(record) }),
      create: () => assert.fail('the lifecycle exists'),
      async compareAndSwap(role, id, revision, next) {
        assert.equal(record.revision, revision);
        record = structuredClone(next);
        return { status: 'written', record: structuredClone(next) };
      },
    } });
  const plan = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...life.authority, session: life.session, generatedAt }));
  const { agreementHash, draft } = plan, approval = { generatedAt, agreementHash };
  await client.startAgreement(jobId, { generatedAt, approvedAgreementHash: agreementHash });
  const sellerContribution = await createFixedPriceAgreementSignatureContribution(plan, 'seller', signer('seller'));
  const packet = { packetVersion: '1', jobId, channelId: talk.channelId, sender: binding.seller, recipient: binding.buyer,
    kind: 'agreement-contribution', sellerContribution };
  const answer = await client.receive({ ...packet, packetId: rfqLifecyclePacketId(packet) });
  assert.equal(answer.status, 'ready', answer.reason);
  const bytes = new TextDecoder().decode(Uint8Array.from(plan.signedBytes));
  const slot = { id: ['agreement'], bytes, approval, jobId, channelId: talk.channelId, kind: 'agreement', signer: binding.buyer,
    domain: bytes.slice(0, bytes.indexOf(':v') + 4),
    signature: [...Buffer.from(record.agreement.contributions[0].signature.value, 'base64url')] };
  return { life: record, fields: { plan: { generatedAt, draft, agreementHash }, agreementApproval: approval,
    slots: [...talk.slots, slot], closedAt: Date.now() } };
}

export async function permission({ step, talk: observe, world, stateDir, jobId, auth, accountId, wallets, service, program, reopen }) {
  const file = join(stateDir, 'purchases.sqlite'), { operationId } = auth;
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=5000');
  const saved = () => buyerTalk(stateDir, jobId);
  const writeTalk = talk => db.prepare('UPDATE buyer_talks SET talk = ? WHERE job_id = ?').run(canonicalize(talk), jobId);
  const change = fields => { const { talk } = saved(); writeTalk({ ...talk, ...fields, revision: talk.revision + 1 }); };
  const row = () => db.prepare('SELECT terms, terms_hash, state, withdrawn_at, status FROM operations WHERE id = ?').get(operationId);
  const writeRow = ({ terms, terms_hash, state, withdrawn_at }) => db.prepare(
    'UPDATE operations SET terms = ?, terms_hash = ?, state = ?, withdrawn_at = ? WHERE id = ?').run(terms, terms_hash, state, withdrawn_at, operationId);

  // The same gate over the same file and the program's own checks. The program keeps its host to itself.
  function allowed() {
    const { purchase, session } = program(), store = createSqlitePurchaseStore(), { binding } = saved().talk;
    const ops = createPurchaseOperations({ db, store, handoffSecret: 'local-'.repeat(7), handoffTtlMs: 120 * minute });
    const host = openBuyerTalk({ db, ops, store, chain: purchase.chain, accountId, buyer: binding.buyer, profile: session.binding.profile,
      stopped: world.options.latch.stopped, checks: buyerChecksOf(purchase.protocolPurchases), buyerMandateCapOs: binding.capOs,
      receiptFeeCeilings: { payFeeCeilingOs: binding.payFeeCeilingOs, anchorFeeCeilingOs: binding.anchorFeeCeilingOs } });
    return createNegotiationGate(host).talkAllowed(jobId);
  }
  const yes = async () => assert.deepEqual(await allowed(), { ok: true, value: null });
  const no = async (label, code = 'denied') => assert.deepEqual(await allowed(), { ok: false, code }, label);
  // The simulated chain makes a block only for a write. A proof needs a state block of the last
  // 30 minutes and the block after it, so add both after a jump.
  const until = time => {
    world.clock.advance(Math.max(0, time - Date.now()));
    const { node } = world;
    for (let i = 0; i < 2; i++) node.provenChain.appendCommit();
    node.head = node.provenChain.head;
  };

  let closed, count;
  const effects = () => [signatureCount(), sent.length, world.nativeSignatures.length];
  try {
    await step('permission past the last start time', async () => {
      await observe(r => r.session.agreed && saved().life.session.agreed && saved().life.outbox.every(entry => entry.state === 'acknowledged'));
      const { talk, life } = saved();
      // This host's approval link ends after 15 minutes. Give it the lifetime of a host that lets a talk use its whole time.
      db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(new Date(talk.sessionEnd + minute).toISOString(), operationId);
      await yes();
      closed = await signedByBoth({ talk, life }, wallets);
      count = effects();
      until(talk.signBy + 1);
      await yes();
      const { limits, consent } = talk;
      assert.deepEqual(await service().startTalk({ ...auth, jobId, limits, consent }), { ok: false, code: 'denied' }, 'no start after F');
      assert.ok(Date.now() < talk.end);
    });
    await step('permission for the adopted purchase', async () => {
      const { signBy, end, sessionEnd } = saved().talk;
      assert.ok(closed.fields.closedAt < signBy && signBy < end && end < sessionEnd);
      db.prepare('UPDATE buyer_talks SET lifecycle = ? WHERE job_id = ?').run(canonicalize(closed.life), jobId);
      change(closed.fields);
      await yes();
      const { agreementHash, draft: { terms: { price, deadline } } } = closed.fields.plan;
      const pointer = { operationId, jobId, agreementHash };
      change({ purchase: pointer });
      await yes();
      const { terms } = await service().portalOperation(operationId, auth.token);
      const holder = { withOperation: (owner, id, run) => run(() => true) };
      const adopt = () => buyerAdoptionOf(program().purchase.protocolPurchases)
        .project(holder, { accountId, id: operationId }, { jobId, agreementHash, price, payee: terms.seller.payee, deadline });
      const adopted = await adopt();
      assert.equal(adopted.ok, true, adopted.code);
      assert.equal(JSON.parse(row().terms).agreementHash, agreementHash);
      await yes();
      assert.deepEqual(await adopt(), adopted);
      await yes();

      // Each change alone is refused, and the saved state then passes again.
      const good = { row: row(), talk: saved().talk };
      const edit = fields => {
        const next = { terms: JSON.parse(good.row.terms), state: JSON.parse(good.row.state) };
        fields(next);
        writeRow({ ...good.row, terms: JSON.stringify(next.terms), terms_hash: contentHash(next.terms), state: JSON.stringify(next.state) });
      };
      for (const [label, spoil] of [
        ['no pointer', () => { const talk = { ...good.talk }; delete talk.purchase; writeTalk(talk); }],
        ['pointer to another Agreement', () => writeTalk({ ...good.talk, purchase: { ...pointer, agreementHash: '0'.repeat(64) } })],
        ['pointer to another order', () => writeTalk({ ...good.talk, purchase: { ...pointer, operationId: 'other' } })],
        ['another price', () => edit(({ terms }) => { terms.price = { ...terms.price, amount: '2.41', amountOs: '2410000000' }; })],
        ['another payee than approved', () => edit(({ terms }) => { terms.seller.payee = '0x' + '1'.repeat(64); })],
        ['another saved Agreement', () => edit(({ state }) => { state.protocol.agreement.hash = '0'.repeat(64); })],
        ['a stopped purchase', () => writeRow({ ...good.row, withdrawn_at: new Date().toISOString() })],
      ]) {
        spoil();
        await no(label);
        writeRow(good.row);
        writeTalk(good.talk);
      }
      await yes();
    });
    await step('Go on after a restart', async () => {
      await reopen();
      const act = (action, revision) => service().talkStep({ ...auth, jobId, action, revision });
      const read = async () => {
        const status = await act('status');
        assert.equal(status.ok, true, status.code);
        return status.value.revision;
      };
      const old = await read();
      assert.equal(saved().talk.paused, true);
      assert.deepEqual(await act('goOn', old), { ok: false, code: 'changed' }, 'the closed program still holds the check for a minute');
      until(Date.now() + minute);
      await no('paused after the restart');
      const revision = await read();
      assert.deepEqual(await act('goOn', old), { ok: false, code: 'changed' }, 'an older state');
      assert.equal(saved().talk.paused, true);
      const resumed = await act('goOn', revision);
      assert.equal(resumed.ok, true, resumed.code);
      assert.equal(saved().talk.paused, false);
      await yes();
      assert.equal((await act('goOn', resumed.value.revision)).ok, false, 'a repeat has nothing to clear');
      // The commitment host is another piece. Without it the next step is a refusal, not a request.
      assert.deepEqual(await act('run'), { ok: false, code: 'runtime' });
      await yes();
    });
    await step('permission ends with the session', async () => {
      const { end, sessionEnd } = saved().talk;
      until(end + minute);
      await yes();
      until(sessionEnd);
      await no('after the session');
      assert.equal(row().status, 'agreement_pending');
      assert.deepEqual(effects(), count, 'nothing was signed or sent');
    });
  } finally { db.close(); }
}
