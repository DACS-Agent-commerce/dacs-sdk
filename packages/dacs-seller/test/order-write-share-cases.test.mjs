// Under the Phase 1 revision the seller signs at most half of each hourly limit before payment and the rest after it.
// The ordinary revision keeps the full limits for each phase.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ordinary from '../src/devnet-demo/operator-approval.mjs';
import { address, seller, buyer, pin, agreementHash, sourceBinding, artifactAuthority, T0, PAYMENT_TX_REF, deliveredHashFor, requestFor, confirmationFor } from './helpers/d5-policy-fixtures.mjs';
import { phaseOneReader } from './helpers/phase-one-seller-reader.mjs';

const phaseOne = await phaseOneReader('../../src/devnet-demo/operator-approval.mjs');
const HOUR = 3_600_000, DEM = 1_000_000_000n;
const jobOf = (index) => `01ARZ3NDEKTSV4RRFFQ69G5F0${'0123456789ABCDEFGHJKMNPQRSTVWXYZ'[index]}`;
const PAID_WRITES = [['SettlementEvidence', 'pay-dem'], ['Deliverable'], ['SettlementEvidence', 'deliver-storage-program']];
// The operator may waive one full limit of a paid write, so that one is asked. With both limits full nobody is asked and the write waits.
const NO_ANSWER_YET = () => Object.assign(new Error('TEST the operator has not answered'), { code: 'operator_closing', detail: 'TEST no answer' });

// One seller ledger. `open` builds the approvers over it again, as a restart does; `asked` lists the writes put to the operator.
async function shop(t, kit, limits = {}) {
  const root = await mkdtemp(join(tmpdir(), 'order-write-share-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const evidencePath = join(root, 'approvals.jsonl'), asked = [], paid = new Set(), sellerApproval = { mode: 'policy', ...limits };
  let at = T0, nonce = 0, approve, admission;
  const resolvePurchase = (jobId) => ({ jobId, seller, buyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding, agreementHash,
    amountOs: '1000000000', ...(paid.has(jobId) ? { paymentObserved: true, paymentTxRef: { ...PAYMENT_TX_REF }, prePaymentOpen: null }
      : { paymentObserved: false, paymentTxRef: null, prePaymentOpen: true }) });
  const open = () => {
    const policy = kit.createExactOperatorApproval({ maxTotalOs: '50000000000', evidencePath, now: () => at, sellerApproval,
      policy: { address, seller, sourceBinding, artifactAuthority, listingPin: () => pin, resolvePurchase, paymentPhaseIndex: () => 2, deliveryPhaseIndex: () => 3,
        deliveredPayloadHash: deliveredHashFor } });
    t.after(() => policy.stop());
    approve = kit.composeSellerApproval({ mode: 'policy', policy, manual: (request) => { asked.push(request.content.artifactKind); throw NO_ANSWER_YET(); } });
    admission = kit.createSellerContextAdmission({ evidencePath, sellerApproval, now: () => at });
  };
  open();
  return {
    open, asked,
    wait: (ms) => { at += ms; },
    pay: (index) => paid.add(jobOf(index)),
    start: (index) => admission.reserve({ jobId: jobOf(index), effect: 'a'.repeat(64), writes: 2, hold: `start-${index}` }),
    // Signs, confirms and spends one write at the 50 DEM cap. Resolves true, or the reason it is not signed for now.
    async write(index, artifactKind, phase) {
      nonce += 1;
      const request = requestFor({ artifactKind, phase, job: jobOf(index), nonce, rpcFeeDem: '47' });
      try { assert.equal(await approve(request), true); } catch (error) {
        if (error.code !== 'operator_closing') throw error;
        return error.detail;
      }
      assert.equal(await approve.confirm(confirmationFor(request)), true);
      await approve.settle(request, 'spent');
      return true;
    },
    async signed() {
      const lines = (await readFile(evidencePath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      return lines.filter(line => line.format === 'dacs-node2-seller-policy-sign-authorization/v1').length;
    },
  };
}

test('four two-sided starts and commitments use the share before payment and leave each order its three paid writes', async t => {
  const s = await shop(t, phaseOne);
  for (let i = 0; i < 4; i++) assert.equal(await s.start(i), null, `start ${i + 1}`);
  for (let i = 0; i < 4; i++) assert.equal(await s.write(i, 'FinalityCommitmentRecord'), true, `commitment ${i + 1}`);
  assert.equal(await s.start(4), 'hourly-write-limit');
  assert.equal(await s.write(4, 'FinalityCommitmentRecord'), 'hourly-write-limit');
  for (let i = 0; i < 4; i++) {
    s.pay(i);
    for (const kind of PAID_WRITES) assert.equal(await s.write(i, ...kind), true, `order ${i + 1} ${kind}`);
  }
  assert.equal(await s.signed(), 16);
  assert.deepEqual(s.asked, []);
});

test('a two-sided paid write waits for a full paid share, also after a restart, and is signed once when the hour has passed', async t => {
  const s = await shop(t, phaseOne);
  for (let i = 0; i < 5; i++) s.pay(i);
  for (let i = 0; i < 4; i++) for (const kind of PAID_WRITES) assert.equal(await s.write(i, ...kind), true);
  assert.equal(await s.write(4, 'Deliverable'), 'hourly-dem-limit');
  s.open();
  assert.equal(await s.write(4, 'Deliverable'), 'hourly-dem-limit');
  assert.equal(await s.start(5), null, 'a full paid share leaves the share before payment free');
  assert.deepEqual([await s.signed(), s.asked], [12, []]);
  s.wait(HOUR);
  assert.equal(await s.write(4, 'Deliverable'), true);
  assert.equal(await s.signed(), 13);
});

test('the odd write goes to the paid share and the DEM limit is halved too', async t => {
  const odd = await shop(t, phaseOne, { maxWritesPerHour: 13 });
  for (let i = 0; i < 3; i++) assert.equal(await odd.start(i), null);
  assert.equal(await odd.start(3), 'hourly-write-limit');
  for (let i = 0; i < 3; i++) odd.pay(i);
  const seven = [0, 1].flatMap(i => PAID_WRITES.map(kind => [i, ...kind])).concat([[2, 'Deliverable']]);
  for (const write of seven) assert.equal(await odd.write(...write), true);
  assert.deepEqual(odd.asked, []);
  assert.equal(await odd.write(2, 'SettlementEvidence', 'pay-dem'), 'TEST no answer');
  assert.deepEqual([odd.asked, await odd.signed()], [['SettlementEvidence'], 7]);

  const dem = await shop(t, phaseOne, { maxTotalOsPerHour: String(600n * DEM) });
  for (let i = 0; i < 3; i++) assert.equal(await dem.start(i), null);
  assert.equal(await dem.start(3), 'hourly-dem-limit');
  for (let i = 0; i < 3; i++) dem.pay(i);
  for (const write of seven.slice(0, 6)) assert.equal(await dem.write(...write), true);
  assert.deepEqual(dem.asked, []);
  assert.equal(await dem.write(2, 'Deliverable'), 'TEST no answer');
  assert.deepEqual([dem.asked, await dem.signed()], [['Deliverable'], 6]);
});

test('ordinary orders keep the full hourly limits in each phase', async t => {
  const s = await shop(t, ordinary);
  for (let i = 0; i < 8; i++) assert.equal(await s.start(i), null, `start ${i + 1}`);
  for (let i = 0; i < 8; i++) s.pay(i);
  for (let i = 0; i < 8; i++) for (const kind of PAID_WRITES) assert.equal(await s.write(i, ...kind), true, `order ${i + 1} ${kind}`);
  s.pay(8);
  assert.equal(await s.write(8, 'Deliverable'), 'hourly-dem-limit');
  assert.deepEqual([await s.signed(), s.asked], [24, []]);
});
