import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
await import('../../../test/wire/privateProfile.mjs');
const {canonicalize,paymentEvidenceAddress,sha256Hex}=await import('@kynesyslabs/dacs');
const {openWireRequestJournal}=await import('@kynesyslabs/dacs/wire');
const {seller}=await import('./helpers/protocol-fixture.mjs');
const {TEST_BINDING}=await import('./helpers/agent-signing.mjs');
const {deliveryPin,saveDelivery}=await import('./helpers/capacity-delivery.mjs');
const {createSellerTransportStore,sellerStoreInternals}=await import('../src/dacs/seller-transport-auth.mjs');
const {createSellerDurableState}=await import('../src/dacs/seller-durable-state.mjs');
const {deliverableAddress,deliveryEvidenceAddress}=await import('../src/dacs/purchase-protocol.mjs');
const JOBS=['01ARZ3NDEKTSV4RRFFQ69G5FAW','01ARZ3NDEKTSV4RRFFQ69G5FAX'];
for(const jobs of [JOBS,[...JOBS].reverse()])test(`the first job to claim a settlement keeps it and the other job's claim is refused in order ${jobs.join(',')}, including after a restart`,async()=>{
 const root=mkdtempSync(join(tmpdir(),'seller-collision-')),dir=join(root,'seller');
 const open=()=>createSellerDurableState({dir,integritySigner:{claim:seller.claim,sign:seller.signBytes},listingPin:deliveryPin});
 const txHash=sha256Hex('one-tx'),settlementId='demos:'+txHash;
 let store=await open();
 try{
  store.retainContext({admittedAt:1800000000000,validation:{disposition:'verified'}});
  mkdirSync(join(root,'transport'),{mode:0o700});
  const transport=createSellerTransportStore({path:join(root,'transport','transport.sqlite'),contextRecords:undefined});
  try{
   const {transaction,keepPurchaseProfileWithin}=sellerStoreInternals(transport);
   transaction(()=>{for(const jobId of jobs)keepPurchaseProfileWithin(jobId,TEST_BINDING.profile);});
  }finally{transport.close();}
  const wire=join(root,'wire-journal');
  mkdirSync(wire,{mode:0o700});
  assert.equal(store.keptSettlementClaim(settlementId),null);
  const first=await saveDelivery(root,store,openWireRequestJournal(wire),jobs[0],txHash);
  const second={phaseIndex:first.phaseIndex,jobId:jobs[1],evidenceHash:'c'.repeat(64)};
  assert.equal(await store.withJob(jobs[0],()=>store.bindSettlement(settlementId,jobs[0],first)),true);
  assert.equal(store.settlementJob(settlementId),jobs[0]);
  for(const restart of [false,true]){
   if(restart){store.close();store=null;store=await open();}
   assert.equal(await store.withJob(jobs[1],()=>store.bindSettlement(settlementId,jobs[1],second)),false);
   for(const [at,jobId] of jobs.entries())assert.equal(await store.withJob(jobId,()=>store.bindSettlement(settlementId,jobId)),at===0);
   assert.equal(store.settlementJob(settlementId),jobs[0]);
   assert.deepEqual(store.keptSettlementClaim(settlementId),first);
   assert.deepEqual(jobs.map(jobId=>store.settlementBoundTo(jobId)),[true,false]);
  }
 }finally{store?.close();rmSync(root,{recursive:true,force:true});}
});

// ---- The same settlement submitted for two jobs through the wire host ----

// Which job claims first. The receipt store orders two claims of one transfer by their evidence hashes, and the two orders cover both.
const ORDERS = [[0, 1], [1, 0]];
const evidenceHashOf = (evidenceInput) => sha256Hex(canonicalize(evidenceInput));
const assertRefused = (answer, kept, label) => assert.deepEqual([answer.status, answer.reason, answer.otherJobId, answer.message],
  ['rejected', 'payment_belongs_to_another_order', kept, `This payment already belongs to your order ${kept}. It cannot pay for this order too.`], label);
const artifactAddresses = (jobId) => [paymentEvidenceAddress(jobId, 'demos-native:DEM', 2), deliverableAddress(jobId), deliveryEvidenceAddress(jobId)];

// The first job's payment stops after its work is kept: its settlement is bound and nothing is signed or sent. A request signed for the
// second job whose body changed after signing is not an admissible claim. Returns whether the first job's evidence hash is the lower one:
// the evidence of both jobs differs only in the job.
async function claimFixtureJobs(t, [first, second]) {
  const { fixturePaymentWorld, EVIDENCE_SIGNATURE, OTHER_TX, PAYMENT_TX } = await import('./helpers/wire-payment-fixture.mjs');
  const { PATHS } = await import('./helpers/wire-routes-world.mjs');
  const w = await fixturePaymentWorld(t), jobs = [w.jobId, w.otherJobId], label = `first ${first}`;
  const receipts = () => readFileSync(join(w.f.dir, 'sdk-receipts', 'seller-receipts.json'), 'utf8');
  const writes = (id) => [w.evidenceCreates(id), w.deliverableWrites(id), w.deliveryEvidenceWrites(id)];
  w.script.signFault = EVIDENCE_SIGNATURE;
  assert.equal((await w.pay({ id: jobs[first] })).body.error, 'operation_uncertain', label);
  const { evidenceHash, evidenceInput } = w.work(jobs[first]).intake;
  const signed = await w.buyerWire.signRequest(PATHS.payments, w.bodyOf(jobs[second], PAYMENT_TX), { jobId: jobs[second], agreementHash: w.agreementHashes.get(jobs[second]) });
  const forged = await w.send(PATHS.payments, { ...signed, text: `${signed.text} ` });
  assert.ok(forged.status >= 400 && forged.body.status === undefined, `${label}: a claim whose signature does not cover its body is refused: ${forged.text}`);
  const assertSecondRefused = async (when) => {
    const before = receipts(), refused = await w.pay({ id: jobs[second] });
    assert.equal(refused.status, 200, `${label}, ${when}`);
    assertRefused(refused.body, jobs[first], `${label}, ${when}: the second job is refused: ${refused.text}`);
    assert.doesNotThrow(() => w.agent.assertSettlementCredit(jobs[first]), `${label}, ${when}: the first job keeps its credit`);
    assert.equal(receipts(), before, `${label}, ${when}: the receipt store is unchanged`);
    assert.deepEqual([w.work(jobs[second]), w.payment(jobs[second])], [undefined, undefined], `${label}, ${when}: the second job keeps no payment work`);
    assert.deepEqual(writes(jobs[second]), [0, 0, 0], `${label}, ${when}: nothing is written for the second job`);
  };
  await assertSecondRefused('at once');
  await w.restart();
  await assertSecondRefused('after a restart');
  w.lapse();
  const delivered = await w.pay({ id: jobs[first] });
  assert.deepEqual([delivered.status, delivered.body.status], [200, 'delivered'], `${label}: the first job is delivered: ${delivered.text}`);
  await assertSecondRefused('after the first delivery');
  assert.deepEqual(writes(jobs[first]), [1, 1, 1], `${label}: the first job is delivered once`);
  await w.restart();
  const other = await w.pay({ id: jobs[second], txHash: OTHER_TX });
  assert.deepEqual([other.status, other.body.status], [200, 'delivered'], `${label}: another transfer pays for the second job: ${other.text}`);
  assert.deepEqual([writes(jobs[first]), writes(jobs[second])], [[1, 1, 1], [1, 1, 1]], `${label}: each job is delivered once`);
  return evidenceHash < evidenceHashOf({ ...evidenceInput, jobId: jobs[second] });
}

// The evidence a native seller signs for the transfer when the job claims it.
function nativeEvidenceInput(w, { jobId, agreement }, txHash) {
  const { blockNumber, includedAt } = w.node.inclusion(txHash);
  return { evidenceVersion: '1', jobId, phase: 'pay-dem', outcome: 'success', paymentTxRefs: [{ kind: 'demos', txHash, blockNumber }], paymentAmount: { ...agreement.terms.price },
    settlementFinality: { model: 'bft-final', finalityObservedAt: includedAt }, observedAt: includedAt };
}

// As above for the native seller, whose jobs and transfers differ in every world: jobs[0] is the one with the lower evidence hash.
async function claimNativeJobs(t, [first, second]) {
  const { nativePaymentWorld } = await import('./helpers/native-payment-wire-fixture.mjs');
  const w = await nativePaymentWorld(t), purchases = [await w.purchase(), await w.purchase()], txHash = purchases[0].pay(), label = `first ${first}`;
  const hashOf = (p) => evidenceHashOf(nativeEvidenceInput(w, p, txHash)), jobs = purchases.sort((a, b) => (hashOf(a) < hashOf(b) ? -1 : 1));
  const writes = (p) => [w.evidenceCreates(p), w.deliverableWrites(p), w.deliveryEvidenceWrites(p)];
  w.faults.walletSignature = 1;
  assert.notEqual((await jobs[first].claim(txHash)).status, 'payment-evidenced', label);
  const signed = await jobs[second].sign(txHash);
  const forged = await jobs[second].post({ ...signed, text: `${signed.text} ` });
  assert.ok(forged.status >= 400 && forged.body.status === undefined, `${label}: a claim whose signature does not cover its body is refused: ${forged.text}`);
  const receipts = readFileSync(w.receiptsFile, 'utf8');
  const assertSecondRefused = async (when) => {
    assertRefused(await jobs[second].claim(txHash), jobs[first].jobId, `${label}, ${when}: the second job is refused`);
    assert.equal(readFileSync(w.receiptsFile, 'utf8'), receipts, `${label}, ${when}: the receipt store is unchanged`);
    assert.deepEqual([w.counts.walletSignatures, w.counts.walletBroadcasts], [0, 0], `${label}, ${when}: the wallet signs and sends nothing`);
    assert.equal(w.wireState(jobs[second]).state, 'ended', `${label}, ${when}: the refused attempt ends with no effect`);
  };
  await assertSecondRefused('at once');
  await w.restart();
  await assertSecondRefused('after a restart');
  const { intake } = await w.work(jobs[first]);
  assert.equal((await jobs[first].claim(txHash)).delivery?.status, 'delivered', `${label}: the first job is delivered`);
  assertRefused(await jobs[second].claim(txHash), jobs[first].jobId, `${label}: the second job is refused after the first delivery`);
  assert.deepEqual([writes(jobs[first]), writes(jobs[second])], [[1, 1, 1], [0, 0, 0]], `${label}: only the first job is delivered`);
  await w.restart();
  assert.equal((await jobs[second].claim(jobs[second].pay())).delivery?.status, 'delivered', `${label}: another transfer pays for the second job`);
  assert.deepEqual([writes(jobs[first]), writes(jobs[second])], [[1, 1, 1], [1, 1, 1]], `${label}: each job is delivered once`);
  assert.equal(intake.evidenceHash, hashOf(jobs[first]), `${label}: the seller signs the evidence the order was chosen by`);
  return hashOf(jobs[first]) < hashOf(jobs[second]);
}

for (const [profile, claimJobs] of [['fixture', claimFixtureJobs], ['native', claimNativeJobs]]) {
  test(`the same settlement submitted for two admissible jobs of the ${profile} seller, in both orders and after a restart, delivers the first job once; the second is refused and paid with another transfer`, async (t) => {
    const lower = [];
    for (const order of ORDERS) lower.push(await claimJobs(t, order));
    assert.deepEqual([...lower].sort(), [false, true], 'the first job had the lower evidence hash in one order and the higher one in the other');
  });
}

test('two jobs that claim one transfer at the same moment: exactly one is delivered, once, and the other is refused', async (t) => {
  const { nativePaymentWorld } = await import('./helpers/native-payment-wire-fixture.mjs');
  const w = await nativePaymentWorld(t), jobs = [await w.purchase(), await w.purchase()], txHash = jobs[0].pay();
  const requests = [await jobs[0].sign(txHash), await jobs[1].sign(txHash, { lapse: false })];
  const answers = await Promise.all(jobs.map((p, at) => p.post(requests[at])));
  const [kept, ...others] = answers.flatMap(({ body }, at) => (body.delivery?.status === 'delivered' ? [at] : []));
  assert.deepEqual([kept === undefined, others], [false, []], `exactly one job is delivered: ${JSON.stringify(answers.map(({ text }) => text.slice(0, 200)))}`);
  const [first, second] = [jobs[kept], jobs[1 - kept]];
  assertRefused(answers[1 - kept].body, first.jobId, 'the other job is refused');
  assert.deepEqual([w.evidenceCreates(first), w.deliverableWrites(first), w.deliveryEvidenceWrites(first)], [1, 1, 1], 'the kept job is delivered once');
  assert.deepEqual([w.evidenceCreates(second), w.deliverableWrites(second), w.deliveryEvidenceWrites(second)], [0, 0, 0], 'nothing is written for the other job');
});

for (const order of ORDERS) {
  test(`a seller process killed right after the binding of a transfer is written keeps it for that job: the other job is refused and the first is delivered once (first ${order[0]})`, async (t) => {
    const { killAndClaimForAnother } = await import('./helpers/payment-restart-process.mjs');
    const run = await killAndClaimForAnother(t, { order, killAt: 'bindingWritten' });
    assert.deepEqual([run.killed.signal, run.grants.atKill], ['SIGKILL', {}], 'the process was killed before the permit was claimed');
    assertRefused(run.answers.second, run.first, 'the other job is refused');
    assert.equal(run.answers.first.status, 'delivered', JSON.stringify(run.answers.first));
    assert.deepEqual(run.written, artifactAddresses(run.first), 'only the first job is delivered, once');
  });
  test(`a seller process killed right before the binding of a transfer is written keeps nothing: the other job binds it and is delivered once, and the first is refused (first ${order[0]})`, async (t) => {
    const { killAndClaimForAnother } = await import('./helpers/payment-restart-process.mjs');
    const run = await killAndClaimForAnother(t, { order, killAt: 'bindingWrite' });
    assert.deepEqual([run.killed.signal, run.grants.atKill], ['SIGKILL', {}], 'the process was killed before the permit was claimed');
    assert.equal(run.answers.second.status, 'delivered', JSON.stringify(run.answers.second));
    assertRefused(run.answers.first, run.second, 'the first job is refused');
    assert.deepEqual(run.written, artifactAddresses(run.second), 'only the other job is delivered, once');
  });
}

test('a claim of a kept transfer that another wallet paid is refused for its payer and does not name the job that keeps it', async (t) => {
  const { fixturePaymentWorld, includedTransfer } = await import('./helpers/wire-payment-fixture.mjs');
  const w = await fixturePaymentWorld(t);
  assert.equal((await w.pay()).body.status, 'delivered');
  w.script.observe = (txHash) => includedTransfer(txHash, { payer: `0x${'77'.repeat(32)}` });
  const refused = await w.pay({ id: w.otherJobId });
  assert.deepEqual([refused.status, refused.body], [200, { status: 'rejected', reason: 'demos-transfer-party-or-identity-mismatch' }]);
});

test('a seller without a durable directory keeps a transfer for the first job and refuses the other', async (t) => {
  const [{ agentFixture, firstPayment, secondPayment }, { JOBS: [first, second] }] = await Promise.all([import('./helpers/seller-agent-isolated-fixture.mjs'), import('./helpers/bilateral-vet-fixture.mjs')]);
  const w = await agentFixture({ memory: true });
  t.after(() => w.close());
  const pay = (jobId, digit) => w.agent.submitPayment({ jobId, txHash: digit === 'a' ? firstPayment : secondPayment, payerPayingKey: w.buyer.claim });
  for (const jobId of [first, second]) assert.equal((await w.agent.commit({ jobId })).status, 'committed');
  assert.equal((await pay(first, 'a')).status, 'delivered');
  assertRefused(await pay(second, 'a'), first, 'the other job is refused');
  assert.equal((await pay(first, 'a')).status, 'delivered', 'the first job still reads its delivery');
  assert.equal((await pay(second, 'b')).status, 'delivered', 'another transfer pays for the other job');
});

test('a claim whose signature does not cover its body leaves the first job able to deliver', async (t) => {
  const { fixturePaymentWorld, EVIDENCE_SIGNATURE, PAYMENT_TX } = await import('./helpers/wire-payment-fixture.mjs');
  const { PATHS } = await import('./helpers/wire-routes-world.mjs');
  const w = await fixturePaymentWorld(t);
  w.script.signFault = EVIDENCE_SIGNATURE;
  assert.equal((await w.pay()).body.error, 'operation_uncertain');
  const signed = await w.buyerWire.signRequest(PATHS.payments, w.bodyOf(w.otherJobId, PAYMENT_TX), { jobId: w.otherJobId, agreementHash: w.agreementHashes.get(w.otherJobId) });
  assert.ok((await w.send(PATHS.payments, { ...signed, text: `${signed.text} ` })).status >= 400);
  w.lapse();
  const final = await w.pay();
  assert.deepEqual([final.status, final.body.status], [200, 'delivered']);
  assert.deepEqual([w.evidenceCreates(), w.deliverableWrites(), w.deliveryEvidenceWrites()], [1, 1, 1]);
});
