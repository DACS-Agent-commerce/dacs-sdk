// The embedded wallet's storage CREATE writes the debit the buyer approved into its stage record, part by part, as OS
// decimal strings. The session, its SDK and its journal are the real ones, against the loopback anchor fixture; the
// expected figures are written out here from the fixture's settings. No network or funds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rebuildDemosSignedTransaction } from '@kynesyslabs/dacs';
import { FIXTURE_IDENTITY, anchorRequest, memoryAnchorJournal, startAnchorFixture } from './helpers/dacs-storage-anchor-wallet-fixture.mjs';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { loadNodeDemos } from '../src/wallet/node-demos-loading.mjs';
import { createSdkWalletSession } from '../src/public/portal/embedded-wallet/sdk-provider.mjs';

const { Demos, validateMnemonic } = await loadNodeDemos();

const NETWORK = 'TEST-loopback-network';
const OS_PER_DEM = 1_000_000_000n;
const DEBIT_KEYS = ['storageFeeOs', 'gasOs', 'networkFeeOs', 'rpcFeeOs', 'additionalFeeOs', 'totalOs'];
// The fixture's artifact fits in one 10 KiB storage unit (1 DEM); the SDK's gas edit is 1 DEM.
const STORAGE_FEE_OS = '1000000000';
const GAS_OS = '1000000000';
const EXPECTED_DEBIT_2_3 = { storageFeeOs: STORAGE_FEE_OS, gasOs: GAS_OS, networkFeeOs: '2000000000', rpcFeeOs: '3000000000', additionalFeeOs: '0', totalOs: '7000000000' };
const EXPECTED_DEBIT_0_0 = { storageFeeOs: STORAGE_FEE_OS, gasOs: GAS_OS, networkFeeOs: '0', rpcFeeOs: '0', additionalFeeOs: '0', totalOs: '2000000000' };
const FEE_CASES = [
  { networkFee: 2, rpcFee: 3, expected: EXPECTED_DEBIT_2_3 },
  { networkFee: 0, rpcFee: 0, expected: EXPECTED_DEBIT_0_0 },
];

// A signed wire amount in OS: post-fork amounts are OS, pre-fork amounts are whole DEM.
const signedOs = (value, postFork) => (postFork ? BigInt(value) : BigInt(value) * OS_PER_DEM);
const dem = (os) => {
  const value = BigInt(os);
  const fraction = (value % OS_PER_DEM).toString().padStart(9, '0').replace(/0+$/, '');
  return fraction ? `${value / OS_PER_DEM}.${fraction}` : `${value / OS_PER_DEM}`;
};

// One session over the fixture chain, recording what the approver was shown and every journal write. `refusePut`
// makes a write throw; `readBack` changes what the journal returns.
async function world(t, { postFork = true, networkFee = 2, rpcFee = 3, DemosCtor = Demos, stopped, refusePut, readBack } = {}) {
  const chain = await startAnchorFixture({ postFork, networkFee, rpcFee });
  t.after(() => chain.close());
  const memory = memoryAnchorJournal();
  const writes = [];
  const journal = { ...memory,
    put: (key, value) => { writes.push([key, structuredClone(value)]); if (refusePut?.(value)) throw new Error('journal write failed'); memory.put(key, value); },
    ...(readBack ? { get: (key) => readBack(memory.get(key)) } : {}) };
  const shown = [];
  const session = createSdkWalletSession({ DemosCtor, validateMnemonic, anchorJournal: journal, stopped,
    transactionTransport: { profile: 'simulated-loopback', network: NETWORK, rpcUrl: `${chain.url}/portal/api/wallet-rpc` },
    approve: async (request) => { shown.push(structuredClone(request.content)); return true; } });
  const account = await session.create();
  t.after(() => session.lock());
  return {
    chain, memory, writes, shown,
    send: () => session.request({ method: 'sendTransaction', params: [anchorRequest(account.address, NETWORK)] }),
  };
}

async function sendOnce(w) {
  const answer = await w.send();
  assert.equal(answer.success, true, JSON.stringify(answer));
  const records = w.memory.snapshot();
  assert.equal(records.length, 1, 'one wallet lane record');
  return records[0][1];
}

test('the issued anchor record keeps the approved debit part by part', async (t) => {
  const w = await world(t, { networkFee: 2, rpcFee: 3 });
  const record = await sendOnce(w);
  assert.deepEqual(record.approved.debit, EXPECTED_DEBIT_2_3);
  assert.deepEqual(Object.keys(record.approved.debit), DEBIT_KEYS);
  assert.equal(record.approved.storageFeeOs, STORAGE_FEE_OS);
});

test('the approved debit total is the sum of its parts and matches what was signed', async (t) => {
  for (const postFork of [false, true]) {
    for (const { networkFee, rpcFee, expected } of FEE_CASES) {
      await t.test(`postFork=${postFork} networkFee=${networkFee} rpcFee=${rpcFee}`, async (s) => {
        const w = await world(s, { postFork, networkFee, rpcFee });
        if (!postFork) {
          const answer = await w.send();
          assert.equal(answer.success, false, JSON.stringify(answer));
          assert.equal(answer.error.code, 'os_denomination_required');
          assert.equal(w.chain.record.accepted.length, 0);
          assert.equal(w.memory.snapshot().length, 0);
          return;
        }
        const { debit } = (await sendOnce(w)).approved;
        assert.deepEqual(debit, expected);
        const parts = DEBIT_KEYS.slice(0, -1).reduce((sum, key) => sum + BigInt(debit[key]), 0n);
        assert.equal(BigInt(debit.totalOs), parts);
        assert.equal(w.chain.record.accepted.length, 1);
        const content = w.chain.record.accepted[0].content;
        assert.equal(signedOs(content.transaction_fee.network_fee, postFork).toString(), debit.networkFeeOs);
        assert.equal(signedOs(content.transaction_fee.rpc_fee, postFork).toString(), debit.rpcFeeOs);
        const removals = content.gcr_edits.filter((edit) => edit.type === 'balance' && edit.operation === 'remove');
        assert.deepEqual(removals.map((edit) => signedOs(edit.amount, postFork).toString()), [debit.storageFeeOs, debit.gasOs]);
      });
    }
  }
});

test('a CREATE the wallet signed is rebuilt from the form a node returns it in', async (t) => {
  const w = await world(t);
  await sendOnce(w);
  const [{ hash, content, signature }] = w.chain.record.accepted, { transaction_fee: fee } = content;
  assert.deepEqual([content.amount, fee.network_fee, fee.rpc_fee, fee.additional_fee], ['0', '2000000000', '3000000000', '0'], 'the wallet signs the amount and the fees as text');
  const answer = nodeTransactionAnswer({ hash, content, signature });
  assert.deepEqual([typeof answer.content.amount, typeof answer.content.transaction_fee.network_fee, typeof answer.content.nonce], ['number', 'number', 'string']);
  const rebuilt = rebuildDemosSignedTransaction({ hash, transaction: answer, network: NETWORK, chainIdentity: FIXTURE_IDENTITY });
  assert.equal(JSON.stringify(rebuilt?.content), JSON.stringify(content));
  assert.deepEqual([rebuilt.hash, rebuilt.signature], [hash, signature]);
});

test('the recorded approved debit is what the approver was shown before anything was signed', async (t) => {
  for (const { networkFee, rpcFee } of FEE_CASES) {
    await t.test(`networkFee=${networkFee} rpcFee=${rpcFee}`, async (s) => {
      let w;
      let shownBeforeSign = null;
      class CountingDemos extends Demos {
        async sign(...args) { shownBeforeSign = w.shown.length; return super.sign(...args); }
      }
      w = await world(s, { networkFee, rpcFee, DemosCtor: CountingDemos });
      const { debit } = (await sendOnce(w)).approved;
      assert.equal(w.shown.length, 1);
      assert.equal(shownBeforeSign, 1, 'the approver saw the debit before the SDK signed');
      const view = w.shown[0].debit;
      assert.equal(debit.totalOs, view.totalOs);
      assert.deepEqual(
        [dem(debit.storageFeeOs), dem(debit.gasOs), dem(debit.networkFeeOs), dem(debit.rpcFeeOs), dem(debit.additionalFeeOs)],
        [view.storageFeeDem, view.sdkGasDem, view.networkFeeDem, view.rpcFeeDem, view.additionalFeeDem]);
    });
  }
});

test('a signer that changes a fee is refused and nothing is recorded', async (t) => {
  class RaisingDemos extends Demos {
    async sign(...args) {
      const signed = await super.sign(...args);
      const fee = signed.content.transaction_fee;
      fee.network_fee = typeof fee.network_fee === 'string' ? String(BigInt(fee.network_fee) + 1n) : fee.network_fee + 1;
      return signed;
    }
  }
  const w = await world(t, { DemosCtor: RaisingDemos });
  const answer = await w.send();
  assert.equal(answer.success, false, JSON.stringify(answer));
  assert.equal(answer.error.code, 'payload_mismatch', answer.error.message);
  assert.equal(w.chain.record.confirms.length, 0);
  assert.equal(w.chain.record.broadcastAttempts.length, 0);
  assert.deepEqual(w.memory.snapshot(), []);
  assert.deepEqual(w.writes, []);
});

test('both stage records carry the same approved debit', async (t) => {
  const w = await world(t, { networkFee: 2, rpcFee: 3 });
  await sendOnce(w);
  assert.deepEqual(w.writes.map(([, value]) => value.stage), ['broadcast-started', 'broadcast-accepted']);
  const [[startedLane, started], [acceptedLane, accepted]] = w.writes;
  assert.equal(acceptedLane, startedLane);
  assert.deepEqual(started.approved.debit, accepted.approved.debit);
  assert.deepEqual(started.approved.debit, EXPECTED_DEBIT_2_3);
});

test('a send stopped after the issued record leaves the approved debit in the fenced lane', async (t) => {
  let w;
  w = await world(t, { stopped: () => w.writes.length > 0 });
  const answer = await w.send();
  assert.equal(answer.success, false, JSON.stringify(answer));
  assert.equal(answer.error.code, 'writes_stopped', answer.error.message);
  assert.equal(w.chain.record.broadcastAttempts.length, 0);
  const [[, record]] = w.memory.snapshot();
  assert.equal(record.stage, 'broadcast-started');
  assert.deepEqual(record.approved.debit, EXPECTED_DEBIT_2_3);
});

test('a failed accepted write leaves the issued record with the approved debit', async (t) => {
  const w = await world(t, { refusePut: (value) => value.stage === 'broadcast-accepted' });
  const answer = await w.send();
  assert.equal(answer.success, false, JSON.stringify(answer));
  assert.equal(answer.error.code, 'outcome_unknown', answer.error.message);
  assert.equal(w.chain.record.broadcastAttempts.length, 1);
  const [[, record]] = w.memory.snapshot();
  assert.equal(record.stage, 'broadcast-started');
  assert.deepEqual(record.approved.debit, EXPECTED_DEBIT_2_3);
});

test('a journal that does not keep the approved debit stops the send', async (t) => {
  const withoutDebit = (record) => {
    if (record?.approved) delete record.approved.debit;
    return record;
  };
  const w = await world(t, { readBack: withoutDebit });
  const answer = await w.send();
  assert.equal(answer.success, false, JSON.stringify(answer));
  assert.equal(answer.error.code, 'journal_error', answer.error.message);
  assert.equal(w.chain.record.broadcastAttempts.length, 0);
});
