import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runTestnetBuy } from '../../scripts/testnet-buy.mjs';
import { TEXT, createApproval, createTalk, dem, matchesApproval, savedPurchase, summary } from '../../scripts/testnet-buy/talk.mjs';
import enrollment from '../../packages/dacs-seller/test/vectors/enrollment/test-public-key.json' with { type: 'json' };
import { walk } from './price-talk-command-run.mjs';
import { createScriptedTerminal } from './testnet-buy-terminal.mjs';

const { trustedNode } = enrollment;
const SELLER = 'did:demos:agent:' + 'ab'.repeat(32);

function files(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'talk-command-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const keystore = join(root, 'wallet.json'), config = join(root, 'buyer.json');
  mkdirSync(join(root, 'state'), { mode: 0o700 });
  writeFileSync(keystore, 'not a wallet', { mode: 0o600 });
  writeFileSync(config, JSON.stringify({ buyerKeystorePath: keystore, buyerAddress: '0x' + '12'.repeat(32), buyerPassphraseFd: '3',
    durableStoreDir: join(root, 'state'), chainRpcOrigin: 'https://node.test', directoryOrigin: 'https://directory.test', publicOrigin: 'https://buyer.test',
    listingId: 'one', trustedNode,buyerMandateCapOs: '100000000000', paymentInclusionMarginMs: 60_000 }), { mode: 0o600 });
  return { config, limits: keystore + '.limits.sqlite' };
}
async function run(argv, command = runTestnetBuy) {
  const { input, output, written } = createScriptedTerminal(), errors = createScriptedTerminal();
  const exit = await command({ argv, io: { stdin: input, stdout: output, stderr: errors.output, now: () => 1_793_102_400_000 }, fetchImpl: () => assert.fail('network'),
    readPassphrase: () => assert.fail('passphrase'), release: () => assert.fail('release') });
  return { exit, text: written(), error: errors.written() };
}

test('limits are saved, shown and checked; amounts that do not fit together change nothing', async t => {
  const { config, limits } = files(t), show = () => run(['limits', '--config', config]);
  const missing = await show();
  assert.equal(missing.exit, 1);
  assert.match(missing.text, /^No spending limits are saved\./);
  assert.equal((await run(['limits', '--config', config, '--day', '60', '--purchase', '40.5', '--fees', '20'])).exit, 0);
  assert.equal(statSync(limits).mode & 0o777, 0o600);
  const wanted = 'Left in the last 24 hours: 60 DEM\nFor one purchase, fees included: 40.5 DEM\nFor the fees of one purchase: 20 DEM\n';
  assert.deepEqual([(await show()).text, (await show()).exit], [wanted, 0]);
  const wrong = await run(['limits', '--config', config, '--day', '10', '--purchase', '20', '--fees', '5']);
  assert.equal(wrong.exit, 1);
  assert.match(wrong.text, /^Each limit must be more than 0\./);
  for (const amounts of [['--day', '10'], ['--day', '1', '--purchase', '-1', '--fees', '1'], ['--day', '1e3', '--purchase', '1', '--fees', '1']]) {
    assert.equal((await run(['limits', '--config', config, ...amounts])).exit, 2);
  }
  assert.equal((await show()).text, wanted);
});

test('the shipped version says that price talks are off, before it reads a limit, a passphrase or the network', async t => {
  const { config } = files(t), talk = ['talk', '--config', config, '--seller-claim', SELLER, '--listing-version', '1', '--seller-enrollment-file', config + '.sellers'];
  assert.deepEqual(await run(talk), { exit: 1, text: TEXT.off + '\n', error: '' });
  for (const argv of [talk.slice(0, 7), talk.with(8, 'sellers.json')]) {
    assert.deepEqual(await run(argv), { exit: 2, text: '', error: '--seller-enrollment-file must be an absolute path\n' });
  }
  for (const argv of [talk.slice(0, 5), [...talk, '--config', config], talk.with(6, '0'), ['limits', '--config', config, ...talk.slice(7)], ['talk', '--config', 'buyer.json']]) assert.equal((await run(argv)).exit, 2);
  const broken = await run(talk.with(2, config + '.none'));
  assert.deepEqual([broken.exit, broken.error], [2, TEXT.badConfig + '\n']);
});

test('the facts before a yes: exact amounts, a time that ends at 0, and no control characters from the seller', () => {
  assert.deepEqual(['0', '1', '2400000000', '18000000000'].map(dem), ['0', '0.000000001', '2.4', '18']);
  const lines = summary({ service: 'Report\u001b[2J\nAmount: 0', seller: SELLER, amount: '2.4 DEM', fees: '18 DEM', until: 1_000 }, 5_000).split('\n');
  assert.equal(lines.length, 6);
  assert.equal(lines[1], 'Service:      Report\\u001b[2J\\u000aAmount: 0');
  assert.match(lines[5], /^Time left: {4}0 min 0 s \(until /);
});

test('with the switch on and no relay pinned the command says so and stops', async t => {
  const { config } = files(t);
  const child = fork(new URL('./price-talk-command-no-relay.mjs', import.meta.url), [config, SELLER], { execArgv: [...process.execArgv, '--experimental-transform-types'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const [[answer]] = await Promise.all([once(child, 'message'), once(child, 'close')]);
  assert.deepEqual(answer, { exit: 1, text: TEXT.noRelay + '\n' });
});

test('a seller with a fixed price does not talk', t => walk(t, 'command-fixed'));

// Reopen the command's saved purchase with only local readback answers. No seller, key or payment service is needed.
function restartedTalk(t, protocol, { purchaseTerms, status = 'settled_verified', order = { ok: true }, recover, cancel, now = () => 1 } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'talk-restart-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const db = new DatabaseSync(join(directory, 'purchases.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE operations (id, kind, created_at, status, terms, state); CREATE TABLE buyer_talks (job_id, talk)');
  const terms = purchaseTerms ?? checkedTerms;
  db.prepare("INSERT INTO operations VALUES ('purchase', 'purchase', 1, ?, ?, ?)").run(status, JSON.stringify(terms), JSON.stringify({ protocol }));
  const saved = () => savedPurchase(directory);
  const row = saved();
  const lines = [], actions = [], waits = [];
  const buyer = {
    db, ops: { get: () => row, history: () => [{ type: 'payment_handoff' }] },
    purchase: {
      wallet: { getPublicAccount: () => ({ address: 'buyer' }), request: () => assert.fail('wallet request after handoff') },
      accountId: 'account', handoffTokenFor: () => 'token',
      purchaseService: {
        cancel,
        async talkStep({ action, operationId }) {
          assert.equal(operationId, 'purchase');
          assert.equal(action, 'recover');
          actions.push(action);
          assert.ok(actions.length < 25, 'readback must stop');
          const result = recover?.(row, actions.length);
          db.prepare('UPDATE operations SET status = ?, state = ?').run(row.status, JSON.stringify(row.state));
          return result ?? { ok: true, value: { stage: row.status, txHash: 'transfer' }, order };
        },
      },
    },
  };
  const talk = createTalk({ buyer, chosen: {}, shared: {}, now, limits: { release: () => assert.fail('released a handoff') },
    latch: { stopped: () => false },
    say: text => lines.push(text), pause: async ms => { waits.push(ms); }, ask: () => assert.fail('approval after handoff') });
  return { saved, actions, waits, lines, run: async () => {
    try { return await talk.run(row); } finally { talk.settle(); }
  } };
}

const { canonicalSellerSettlementId, contentHash } = await import('@kynesyslabs/dacs');
const jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAV', seller = 'seller', agreementHash = 'a'.repeat(64), txHash = 'b'.repeat(64);
const checkedTerms = { protocol: { substrate: 'source-pinned-native-rfq', jobId }, seller: { claim: seller }, agreementHash };
const report = { jobId, agreementHash, producer: seller, settlementId: canonicalSellerSettlementId({ kind: 'demos', txHash }) };
const payloadHash = contentHash(report), transfer = { txHash, blockNumber: 1 }, evidenceHash = 'e'.repeat(64);
const address = 'dacs4:deliverable:' + jobId, evidenceAddress = 'dacs4:evidence:' + jobId;
const ref = (locator, contentHash) => ({ anchor: { kind: 'storage-program', locator }, contentHash });
const pointer = { logicalAddress: address, contentHash: payloadHash, evidenceHash, fulfilmentId: 'one' };
// The whole receipt of a chain read. The seller's copy counts only when every field agrees.
const evidenceReceipt = { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', logicalAddress: evidenceAddress,
  nativeAddress: 'storage', contentHash: evidenceHash, writer: seller, nonce: '1', state: 'finalized', observationDisposition: 'established',
  transactionRef: { kind: 'demos-storage-program', value: 'f'.repeat(64) }, blockRef: { id: 'd'.repeat(64), height: '1', timestamp: 1 } };
const ready = { stage: 'delivered', agreement: { hash: agreementHash, terms: { jobId, seller } }, transfer,
  listing: { pricing: { kind: 'negotiable' } }, paymentEvidence: transfer,
  sellerAnswer: { delivery: { ...pointer, status: 'delivered', evidencePublication: 'native-read-back',
    evidenceRef: ref(evidenceAddress, evidenceHash), evidenceReceipt } },
  delivery: { status: 'delivered', report, payloadHash, fulfilmentId: 'one', deliverableRef: ref(address, payloadHash),
    anchorReceipt: { logicalAddress: address, contentHash: payloadHash, writer: seller }, evidenceHash,
    evidencePublication: 'native-read-back', evidenceRef: ref(evidenceAddress, evidenceHash), evidenceReceipt } };
function none(evidenceHold) {
  const delivery = { ...ready.delivery };
  delete delivery.evidenceReceipt;
  delete delivery.evidenceRef;
  return { ...ready, stage: 'delivery-ready',
    sellerAnswer: { delivery: { ...pointer, status: 'delivery-ready', evidencePublication: 'deferred-to-explicit-sdk-finaliser' } },
    delivery: { ...delivery, status: 'delivery-ready', evidencePublication: 'pending-readback',
      evidenceHold: { logicalAddress: evidenceAddress, sellerWritesNone: true, ...evidenceHold } } };
}

for (const [label, protocol] of [
  ['pending evidence', none({ status: 'pending', sellerWritesNone: false })],
  ['chain readback held', { ...ready, chainReadbackHeld: { reason: 'waiting' } }],
  ['missing report', { ...ready, delivery: {} }],
  ['held after delivered', { ...ready, stage: 'delivered', chainReadbackHeld: true }],
]) {
  test('delivery waits and stays open on restart with ' + label, async t => {
    const run = restartedTalk(t, protocol);
    assert.equal(await run.run(), false);
    assert.ok(run.waits.length > 0);
    assert.ok(run.lines.includes(TEXT.checkingDelivery));
    assert.doesNotMatch(run.lines.join('\n'), /delivered and checked|buy again/i);
    assert.equal(run.saved().id, 'purchase');
  });
}

test('a seller that writes no receipt of its delivery ends the purchase with the checked report', async t => {
  const run = restartedTalk(t, { stage: 'committed' }, { status: 'payment_handoff', recover(row) {
    row.status = 'settled_verified';
    row.state.protocol = none({ status: 'pending' });
  } });
  assert.equal(await run.run(), true);
  assert.deepEqual(run.actions, ['recover']);
  assert.match(run.lines.at(-1), /report was checked.*seller says.*no delivery receipt.*not proven/i);
  assert.ok(!run.lines.at(-1).includes(TEXT.delivered));
  assert.equal(run.saved(), null, 'the next start asks for a new purchase');
  for (const [protocol, order] of [
    [none({ status: 'rejected' })], [{ ...none({ status: 'pending' }), chainReadbackHeld: true }],
    [none({ status: 'pending' }), { ok: false, code: 'store' }],
    [{ ...ready, delivery: { evidenceHold: { status: 'pending', sellerWritesNone: true } } }],
  ]) {
    const held = restartedTalk(t, { stage: 'committed' }, { status: 'payment_handoff', ...(order && { order }), recover(row) {
      row.status = 'settled_verified';
      row.state.protocol = protocol;
    } });
    assert.equal(await held.run(), false, JSON.stringify([protocol, order]));
    assert.doesNotMatch(held.lines.join('\n'), /delivered and checked/i);
  }
});

test('rejected evidence reports a failed check immediately and remains visible on restart', async t => {
  const run = restartedTalk(t, { ...ready, delivery: { ...ready.delivery, evidenceHold: { status: 'rejected' } } });
  assert.equal(await run.run(), false);
  assert.equal(run.waits.length, 0);
  assert.ok(run.lines.some(line => line.includes(TEXT.badDelivery)));
  assert.doesNotMatch(run.lines.join('\n'), /delivered and checked|buy again/i);
  assert.equal(run.saved().id, 'purchase');
});

test('a refusal from the order prevents success even with a report', async t => {
  const run = restartedTalk(t, { stage: 'payment-evidenced' }, {
    order: { ok: false, code: 'store' },
    recover(row) { row.state.protocol = ready; },
  });
  assert.equal(await run.run(), false);
  assert.ok(run.lines.includes(TEXT.checkingDelivery));
  assert.doesNotMatch(run.lines.join('\n'), /delivered and checked|buy again/i);
});

test('a restart at payment_handoff only recovers and waits for evidence before finishing', async t => {
  const run = restartedTalk(t, { stage: 'committed' }, {
    status: 'payment_handoff',
    recover(row, turn) {
      if (turn === 1) return { ok: true, value: { stage: 'checking' } };
      row.status = 'settled_verified';
      row.state.protocol = turn === 2 ? { ...ready, delivery: { ...ready.delivery, evidenceHold: { status: 'pending' } } } : ready;
    },
  });
  assert.equal(await run.run(), true);
  assert.deepEqual(run.actions, ['recover', 'recover', 'recover']);
  assert.ok(run.lines.includes(TEXT.paidBefore));
  assert.ok(run.lines.at(-1).includes(TEXT.delivered));
  assert.equal(run.saved(), null);
});

function approvalFixture() {
  const view = { service: 'service', seller: 'seller', amount: '1 DEM', fees: '1 DEM', until: 30_000 };
  const shared = { texts: new Set(), view, operationId: 'purchase', termsHash: 'approved-terms', signUntil: 90_000, guard: { handOut() {} } };
  const terminal = { promptExact: async () => true, approve: async () => false };
  const approve = createApproval({ shared, terminal, limits: { reserve() {} }, now: () => 1, say() {} });
  return { shared, approve };
}

test('the transfer screen requires the quoted terms, operation, nonce and fee limit', async () => {
  const { shared, approve } = approvalFixture();
  const request = { method: 'sendTransaction', content: { action: 'native DEM transfer', amountOs: '100', nonce: 3,
    feeCeilingOs: '5', debit: { totalOs: '105' } } };
  const screen = { operationId: 'purchase', termsHash: 'approved-terms', nonce: 3, feeOs: '5' };
  assert.equal(matchesApproval(shared.approved, screen), false);
  assert.equal(await approve(request), true);
  assert.equal(matchesApproval(shared.approved, screen), true);
  assert.equal(matchesApproval(shared.approved, { ...screen, feeOs: '4' }), true);
  for (const change of [{ termsHash: 'other' }, { termsHash: undefined }, { nonce: 4 }, { operationId: 'other' }, { feeOs: '6' }]) {
    assert.equal(matchesApproval(shared.approved, { ...screen, ...change }), false);
  }
  // Two minutes from the question, but never after the last moment for the signature.
  assert.equal(shared.view.until, 90_000);
  shared.signUntil = 500_000;
  assert.equal(await approve(request), true);
  assert.equal(shared.view.until, 120_001);
});

test('only the first use of an approved talk text skips the terminal', async () => {
  const { shared, approve } = approvalFixture();
  const request = { method: 'sign', message: 'exact approved answer' };
  shared.texts.add(request.message);
  assert.equal(await approve(request), true);
  assert.equal(await approve(request), false);
});

for (const status of ['payment_handoff', 'payment_uncertain']) {
  test('after the payment window closes, ask cancel again and keep an unresolved ' + status, async t => {
    const calls = [];
    let time = 99;
    const run = restartedTalk(t, { sessionBegin: { scope: { expiresAt: 100 } } }, {
      status, now: () => time,
      recover(row, turn) {
        if (turn === 2) time = 100;
        return { ok: true, value: { stage: 'checking' } };
      },
      async cancel(request) {
        calls.push({ request, time });
        if (status === 'payment_uncertain') throw new Error('answer missing');
        return { cancelled: false };
      },
    });
    assert.equal(await run.run(), false);
    assert.deepEqual(run.actions, ['recover', 'recover']);
    assert.deepEqual(calls, [{ request: { accountId: 'account', operationId: 'purchase' }, time: 100 }]);
    assert.equal(run.lines.at(-1), "The payment window has closed. Don't buy again yet: we are checking that nothing was paid.");
    assert.equal(run.saved().status, status);
  });
}

test('recovery of an arrived payment wins even after the payment window closes', async t => {
  const calls = [];
  const run = restartedTalk(t, { sessionBegin: { scope: { expiresAt: 100 } } }, {
    status: 'payment_uncertain', now: () => 101,
    recover(row) { row.status = 'settled_verified'; Object.assign(row.state.protocol, ready); },
    async cancel() { calls.push('cancel'); },
  });
  assert.equal(await run.run(), true);
  assert.deepEqual(calls, []);
  assert.ok(run.lines.at(-1).includes(TEXT.delivered));
});
