// Contract tests for the payment writer and effect history. No filesystem journal or node.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEffectBoundary, digest, setPurchaseAdmission, signedBytes } from './helpers/effect-boundary-fixture.mjs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { createEffectFence } from '../src/wallet/effect-fence.mjs';
import { createKeystoreWalletOpener } from '../src/wallet/keystore-wallet-opener.mjs';
import { saveBroadcastRows, wasNotSent } from '../src/wallet/not-sent-refusal.mjs';

const lane = 'TEST-lane', intent = 'devnet/native-transfer/TEST-hash';
const start = { stage: 'broadcast-started', hash: 'TEST-hash', signedTransaction: { content: { type: 'native' } } };
const before = JSON.stringify({ lane: start, intent: start });

test('an existing finished lane and absent intent are compared together at payment start', async () => {
  const prior = { lane: { hash: 'TEST-previous', stage: 'observed' } };
  const expected = JSON.stringify(prior), rows = new Map([[lane, prior.lane]]);
  const calls = [];
  const view = {
    get: key => rows.get(key),
    put: (key, value) => rows.set(key, value),
    putPaymentPair(...args) {
      calls.push(args);
      rows.set(lane, args[2]);
      rows.set(intent, args[2]);
    },
  };
  await saveBroadcastRows(view, intent, lane, start, expected);
  // The fifth value is the check before the commit. This save has none.
  assert.deepEqual(calls, [[lane, intent, start, expected, undefined]]);
  assert.deepEqual([...rows.values()], [start, start]);
});

for (const stage of ['broadcast-accepted', 'broadcast-answered', 'failed']) {
  test('a failed ' + stage + ' save cannot turn missing rows into proof of no send', async () => {
    const row = { ...start, stage, ...(stage === 'failed' && { failure: { withheld: true } }) };
    const error = new Error('TEST-write-cut');
    const fail = () => { throw error; };
    const view = { get: () => undefined, put: fail, putPaymentPair: fail };
    await assert.rejects(saveBroadcastRows(view, intent, lane, row, before), e => e === error);
    assert.equal(wasNotSent(error), false);
  });
}

test('an answer must read back both exact copies even when the pair writer reports success', async () => {
  const answer = { ...start, stage: 'broadcast-answered' };
  const rows = new Map([[lane, start], [intent, start]]);
  const view = {
    get: key => rows.get(key),
    put: (_key, value) => { rows.set(lane, value); rows.set(intent, value); },
    putPaymentPair: (_lane, key, value) => rows.set(key, value),
  };
  await assert.rejects(saveBroadcastRows(view, intent, lane, answer, before), { code: 'journal_error' });
  assert.equal(rows.get(lane), start);
});

test('the keystore entry rejects a view missing paired writes before checking the host stop', async () => {
  const open = createKeystoreWalletOpener({ compose: () => assert.fail() });
  const methods = ['get', 'put', 'entries', 'withWalletLock', 'appendUnderLock', 'withOwnedOrAcquiredLane'];
  const journal = Object.fromEntries(methods.map(name => [name, () => assert.fail()]));
  await assert.rejects(open({ journal, keystorePath: '/TEST-unused', passphrase: 'TEST-unused',
    expectedAddress: '0x' + '1'.repeat(64), stopped: () => true, approve: () => false, feeCeilingOs: '1' }),
  /journal needs .*putPaymentPair/);
});

test('only an appended dispatch-withheld lets the payment finish, and the original refusal survives', async t => {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const { binding, currentLocal } = await bindFixture();
  const fence = createEffectFence({ acquire: async () => ({ release() {} }), currentLocal: () => digest(currentLocal()) });
  for (const outcome of ['appended', 'conflict', 'throw', 'unknown']) {
    const records = [], finished = [];
    const history = {
      readOperation: async () => records.slice(),
      async append(record) {
        if (record.state === 'dispatch-withheld') {
          if (outcome === 'throw') throw new Error('TEST-history-cut');
          if (outcome === 'conflict') return { status: 'conflict' };
        }
        records.push(record);
        return { status: 'appended' };
      },
    };
    const boundary = createEffectBoundary({ binding, currentLocal, fence, history, stopped: async () => false, feeCeilingOs: '1' });
    const artifact = await boundary.signPass({ operationId: 'TEST-' + outcome, lane, kind: 'native', paidWrite: true,
      debitOs: '1', pinVersion: binding.profile.pinVersion }, () => signedBytes);
    const refusal = new Error('TEST-refusal');
    const send = (_bytes, final) => final(() => { if (outcome !== 'unknown') throw refusal; }, () => { throw refusal; });
    await assert.rejects(boundary.dispatchPass(artifact, send, {
      afterWithheld: async () => { finished.push(records.at(-1).state); throw new Error('TEST-pair-cut'); },
    }), e => e === refusal);
    assert.deepEqual(finished, outcome === 'appended' ? ['dispatch-withheld'] : [], outcome);
  }
});
