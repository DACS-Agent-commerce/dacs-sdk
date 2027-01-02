import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { bindCommitmentWindow } from '../src/devnet-demo/commitment-window.mjs';
import { createRetainedCreateRecovery } from '../src/devnet-demo/retained-create-recovery.mjs';
import { createNeverSignedProof } from '../src/devnet-demo/never-signed-line.mjs';
import { windowNetworkInfo, WINDOW_BUILD } from './helpers/asked-line-world.mjs';
import { address, claim, confirmedLine, endedUnused, json, keepConfirmation, kind, lane, ok, order, pins, proveApprovalEnd, shop, useNumber, wallet } from './helpers/commitment-close-world.mjs';

for (const stopAt of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
  test(`the next order completes at the same number ${stopAt ? 'after reopening at save ' + stopAt : 'after the proof'}`, async t => {
    let time = 0;
    t.mock.method(performance, 'now', () => time);
    const s = shop(stopAt);
    let sweep = s.open();
    await sweep();
    if (s.stopped()) { sweep = s.open(); await sweep(); }
    assert.equal(s.held().state, 'held');
    assert.match(s.held().write.reason, /Needs block 116.*Current block 100/);
    time += 120_000;
    s.node.head = 115;
    await sweep();
    if (s.stopped()) { sweep = s.open(); await sweep(); }
    assert.equal(await s.completeNext(), false);
    assert.equal(s.released(), false);
    time += 120_000;
    s.node.head = 116;
    await sweep();
    if (s.stopped()) { sweep = s.open(); await sweep(); }
    assert.equal(s.held().state, 'free');
    assert.ok(s.node.calls.includes('getTxByHash'));
    assert.equal(s.node.calls.filter((name) => name === 'getBlockByNumber').length, stopAt >= 5 && stopAt < 10 ? 85 : 57);
    assert.equal(s.ended(), s.first.intent.input.artifact.agreementHash);
    assert.equal(await s.completeNext(), true);
    assert.equal(s.node.number, 1);
    assert.equal(s.saved.filter((key) => key === 'approval').length, 1);
    assert.equal(s.saved.length, 10);
    await sweep();
    assert.equal(s.held().state, 'free');
  });
}

for (const [name, change] of Object.entries({
  'the last safety block': { number: 1, head: 115 }, 'included commitment': { included: true }, 'occupied address': { owner: true },
  'listed program': { name: true }, 'unknown version': { known: false }, 'failed block read': { fail: 'getBlockByNumber' },
})) test(`${name} keeps the number held`, async () => {
  const s = shop(), sweep = s.open();
  await sweep();
  Object.assign(s.node, { head: 116 }, change);
  if (change.number) useNumber(s.node, 97);
  await sweep();
  assert.equal(s.held().state, 'held');
  assert.equal(s.released(), false);
  assert.equal(await s.completeNext(), false);
  if (change.number) { s.node.head++; await s.open()(); assert.equal(s.released(), true); }
});

test('an acknowledged commitment closes to sends and stays held on inclusion', async () => {
  const s = shop(0, true);
  s.node.included = true;
  const sweep = s.open();
  await sweep();
  assert.equal(s.artifacts.get(s.first.key).commitmentClose.hash, s.first.hash);
  assert.deepEqual(s.saved, [s.first.key, s.first.key, s.first.key]);
  const observed = { disposition: 'pending', tries: { count: 1, nextAt: 1 } };
  assert.equal(await s.recovery().resendIfEligible(s.first.hash, s.first.tx, observed, { resend: true }), false);
  assert.match(await s.recovery().waitsFor(s.first.hash, observed, s.first.tx), /bytes are not sent again/);
  s.node.head = 117;
  await sweep();
  assert.equal(s.released(), false);
  assert.equal(s.held().state, 'held');
});

for (const listed of [false, true]) {
  const saves = listed ? 6 : 10;
  for (let stop = 0; stop <= saves; stop++) {
    test(`an acknowledged commitment ${listed ? 'listed in the last execution block stays held' : 'absent through the margin frees the number'}${stop ? ' after save ' + stop : ''}`, async t => {
      let time = 0;
      t.mock.method(performance, 'now', () => time);
      const s = shop(stop, true);
      let sweep = s.open();
      const check = async (head) => {
        time += 120_000;
        s.node.head = head;
        await sweep();
        if (s.stopped()) { sweep = s.open(); await sweep(); }
      };
      await check(100);
      assert.match(s.held().write.reason, /Needs block 117/);
      if (listed) s.node.listedAt = s.first.tx.content.reference_block + 11;
      await check(116);
      assert.equal(s.released(), false);
      await check(117);
      assert.equal(s.released(), !listed);
      if (listed) {
        assert.match(s.held().write.reason, /not proven absent/);
        s.node.included = true;
        s.node.number = 1;
        await check(5000);
        assert.equal(s.released(), false);
        assert.match(s.held().write.reason, /listed, awaiting readback/);
      } else {
        assert.equal(s.held().state, 'free');
        assert.equal(await s.completeNext('Deliverable'), true);
        assert.equal(s.source.get(lane).signedTransaction.content.data[1].metadata.artifactKind, 'Deliverable');
        assert.equal(s.saved.filter((key) => key === 'approval').length, 1);
      }
      assert.equal(s.saved.length, saves);
    });
  }
}

for (const legacy of [false, true]) test(legacy ? 'an rc.33 confirmation-only approval stays held' :
  'a confirmation-only approval uses the asked-line proof until its commitment is closed', async () => {
  const { key, tx, line, journal } = confirmedLine(), intent = {};
  const path = import.meta.filename, stateLock = { held: () => true, path };
  const artifactJournal = { get: async (name) => { assert.equal(name, key); return intent; } };
  let head = 110, calls = 0;
  const chain = { source: {
    observeIdentity: async () => pins.chainIdentity, currentLocal: () => ({ connectionId: 'one' }),
    fetchImpl: async (url, options) => {
      calls++;
      const { message, data } = JSON.parse(options.body).params[0];
      if (message === 'getAddressNonce') return json(ok(0));
      if (message === 'getLastBlockNumber') return json(ok(head));
      if (message === 'getNetworkInfo') return json(ok(legacy ? { ...windowNetworkInfo(), nodeVersion: { version: '1.0.0-rc.33' } } : windowNetworkInfo()));
      if (message === 'getTransactionStatus') {
        assert.equal(data.hash, tx.hash);
        return json({ result: 404, response: { state: 'unknown', checkedThroughBlock: head }, extra: { reason: 'not_found' }, require_reply: false });
      }
      if (message === 'getTxByHash') {
        assert.equal(data.hash, tx.hash);
        return json({ result: 404, response: null, extra: { reason: 'not_found', checkedThroughBlock: head }, require_reply: false });
      }
      assert.equal(message, 'getBlockByNumber');
      return json(ok({ number: data.blockNumber, status: 'confirmed', hash: sha256Hex(String(data.blockNumber)),
        content: { previousHash: sha256Hex(String(data.blockNumber - 1)), ordered_transactions: [] } }));
    },
  } };
  const prove = createNeverSignedProof({ journal, artifactJournal, pins, address, stateLock, chain });
  line.closingBlock = (await prove(line, path, [])).closingBlock;
  assert.equal(line.closingBlock?.number, 110);
  head = 126;
  if (legacy) return assert.notEqual((await prove(line, path, [])).reason, 'never-executed');
  assert.equal((await prove(line, path, [])).reason, 'never-executed');
  intent.commitmentClose = { hash: tx.hash, nonce: 1 };
  const before = calls;
  assert.equal((await prove(line, path, [])).reason, 'wallet-asked');
  assert.equal(calls, before);
});

test('a closing mark alone stops recovery and reports no further send inside the time window', async () => {
  const { key, hash, tx, intent } = order('01J8N4YV7YVYQ4DB7M8T000001');
  const { metadata } = tx.content.data[1];
  Object.assign(metadata.artifactBinding, { authority: 'fixture', logicalAddress: metadata.logicalAddress });
  let locks = 0;
  const journal = {
    get: async name => name === key ? { commitmentClose: { hash, nonce: 1 } } : null,
    withWalletLock: async (name, work) => { locks++; await work(); },
    put: assert.fail,
  };
  bindCommitmentWindow(journal, () => ({ agreementHash: intent.input.artifact.agreementHash,
    agreement: { terms: { deadline: 100_000 } } }), () => 1);
  const recovery = createRetainedCreateRecovery({ journal, claim, keyFor: () => key,
    sourceCapability: { demoArtifactPublication: { authority: 'fixture' } }, projectionAuthentic: () => true,
    stopped: () => false, now: () => 1, qualify: assert.fail, signRpc: assert.fail, runCreate: assert.fail });
  const pending = { disposition: 'pending', tries: { count: 1, nextAt: 1 } };
  assert.match(await recovery.waitsFor(hash, pending, tx), /its bytes are not sent again/);
  await recovery.resendIfEligible(hash, tx, pending, { resend: true, authorizeResend: assert.fail });
  assert.equal(locks, 1);
});

test('a read without a host window leaves a pending commitment with readback', async () => {
  const { hash, tx } = order('01J8N4YV7YVYQ4DB7M8T000001');
  const journal = { get: async () => null };
  const recovery = createRetainedCreateRecovery({ journal, signRpc: assert.fail, stopped: assert.fail, now: () => 1 });
  const pending = { disposition: 'pending', tries: { count: 1, nextAt: 1 } };
  assert.equal(await recovery.resendIfEligible(hash, tx, pending, { resend: true }), false);
  assert.match(await recovery.waitsFor(hash, pending, tx), /no Agreement window/);
  bindCommitmentWindow(journal, () => undefined, () => 1);
  await assert.rejects(recovery.resendIfEligible(hash, tx, pending, { resend: true }), { code: 'not-authorized' });
});

test('an expired replacement keeps the transaction and the hash it supersedes', async () => {
  const s = shop(), { key, hash, tx } = s.first;
  const supersedes = { hash: sha256Hex('prior'), transaction: { content: { nonce: 0 } } };
  const row = s.artifacts.get(key);
  row.supersedes = supersedes;
  for (const record of s.source.values()) if (record.operationId === key) record.operationId = 'demo/replacement/' + supersedes.hash;
  const sweep = s.open();
  await sweep();
  s.node.head = 116;
  await sweep();
  const expired = s.artifacts.get(key);
  assert.equal(expired.stage, 'expired');
  assert.equal(expired.commitmentClose.hash, hash);
  assert.deepEqual(expired.supersedes, supersedes);
  assert.deepEqual(expired.transaction.content, tx.content);
});

test('an approval proven never to run stays free when another write uses its number', async () => {
  const s = shop();
  keepConfirmation(s);
  s.node.neverRuns = true;
  useNumber(s.node, 97);
  await s.open()();
  assert.equal(s.ended(), undefined);
  s.node.head = 117;
  await s.open()();
  assert.equal(s.held().state, 'free');
  assert.deepEqual(s.saved, Array(4).fill(s.first.key));
  assert.equal(s.node.calls.includes('getAddressNonce'), true, 'the complete window proof reads the account number');
  // Both complete proofs, before and under the lock, ask it three times: first, inside the window proof and last.
  assert.equal(s.node.calls.filter(message => message === 'getAddressNonce').length, 6);
});

test('the commitment stays held until its own proof arrives', async () => {
  let time = 0;
  const s = shop(0, true), sweep = s.open(() => time);
  await sweep();
  s.node.number = 1;
  await sweep();
  assert.match(s.held().write.reason, /waiting for confirmed blocks/);
  time += 120_000;
  const other = sha256Hex('other');
  for (const key of [s.first.transfer, lane]) {
    const row = s.source.get(key);
    s.source.set(key, { ...row, stage: 'failed', failure: { supersededByHash: other, blockNumber: 101 } });
    await sweep();
    assert.equal(s.held().state, 'held');
  }
  time += 120_000;
  await sweep();
  assert.equal(s.held().state, 'held');
  assert.equal(s.ended(), undefined);
  assert.match(s.held().write.reason, /waiting for confirmed blocks/);
  assert.equal(s.released(), false);
  assert.equal(s.ended(), undefined);
  assert.equal(s.source.get(lane).failure.supersededByHash, other);
  const calls = s.node.calls.length;
  s.source.set(lane, { hash: other, stage: 'broadcast-started', nonce: 2 });
  const restart = s.open();
  await restart(true);
  assert.equal(s.node.calls.length, calls);
  await restart();
  assert.equal(s.held().write.hash, s.first.hash);
  assert.equal(s.artifacts.get(s.first.key).commitmentClose.resolved, undefined);
  assert.equal(s.released(), false);
  assert.equal(s.ended(), undefined);
});

test('the sweep restores an Agreement ended by neverRuns only with its current evidence', async () => {
  const s = shop(), { key, intent } = s.first;
  let time = 0;
  const sweep = s.open(() => time);
  await sweep();
  s.node.neverRuns = true;
  await sweep();
  assert.equal(s.ended(), undefined);
  time += 120_000;
  s.node.head = 116;
  await sweep();
  const calls = s.node.calls.length;
  assert.equal(s.ended(), intent.input.artifact.agreementHash);
  assert.equal(s.artifacts.get(key).commitmentClose.resolved, true);
  const restart = s.open();
  await restart();
  assert.equal(s.ended(), intent.input.artifact.agreementHash);
  assert.equal(s.released(), false);
  assert.equal(s.node.calls.length, calls);
  s.node.onLock = () => s.artifacts.set(key, { ...intent, supersedes: { hash: s.first.hash } });
  await restart();
  assert.equal(s.ended(), undefined);
});

test('no sweep ends an Agreement whose rows only name another transaction at its number, also after a restart and beside an end saved before', async () => {
  for (const saved of [undefined, { resolved: true, numberUsedBy: sha256Hex('other') }]) {
    const s = shop(0, true), { key, transfer } = s.first;
    const sweep = s.open();
    await sweep();
    for (const name of [transfer, lane]) {
      s.source.set(name, { ...s.source.get(name), stage: 'failed',
        failure: { supersededByHash: sha256Hex('other'), blockNumber: 101 } });
    }
    if (saved) s.artifacts.set(key, { ...s.artifacts.get(key), commitmentClose: { ...s.artifacts.get(key).commitmentClose, ...saved } });
    s.node.number = 1;
    for (const look of [sweep, s.open()]) {
      await look();
      assert.equal(s.ended(), undefined);
      assert.equal(s.released(), false);
      assert.equal(s.artifacts.get(key).commitmentClose.resolved, undefined);
    }
    assert.equal(s.held().state, 'held');
  }
});

test('a proven approval end reaches the sweep without a prior closing mark', async () => {
  const s = shop();
  keepConfirmation(s);
  s.node.neverRuns = true;
  await s.open()();
  assert.equal(s.ended(), undefined);
  s.node.head = 116;
  await s.open()();
  assert.equal(s.ended(), undefined);
  s.node.head = 117;
  await s.open()();
  assert.equal(s.ended(), s.first.intent.input.artifact.agreementHash);
  s.node.neverRuns = false;
  await s.open()();
  assert.equal(s.ended(), undefined);
});

test('the withheld list omits a closed commitment while proof is pending', async () => {
  const { withheldCreatesOf } = await import('../src/devnet-demo/retained-resume.mjs');
  const s = shop(), { tx, hash, intent } = s.first;
  const { jobId } = intent.input.artifact;
  const anchor = { pins, owner: address, journal: { entries: async () => [...s.artifacts] },
    createBinding: () => ({ jobId }), retainedHash: async () => hash, publicProjection: async () => tx,
    projectionAuthentic: () => true, withheldReopen: { eligibility: async () => ({ status: 'never-transmitted' }) } };
  assert.equal((await withheldCreatesOf(anchor, { jobId })).length, 1);
  await s.open()();
  assert.equal(s.held().state, 'held');
  assert.deepEqual(await withheldCreatesOf(anchor, { jobId }), []);
});

for (const offset of [-1, 0, 1]) {
  test(`the commitment sweep observes the cutoff at offset ${offset} ms`, async () => {
    const s = shop();
    s.node.now = 40_000 + offset;
    await s.open()();
    assert.equal(s.node.locks, offset < 0 ? 0 : 3);
    assert.equal(Boolean(s.artifacts.get(s.first.key).commitmentClose), offset >= 0);
    if (offset < 0) {
      assert.deepEqual(s.saved, []);
      assert.deepEqual(s.node.calls, []);
    }
    assert.equal(s.released(), false);
  });
}

test('the locked check leaves a commitment open with one millisecond remaining', async () => {
  const s = shop();
  s.node.atLock = 39_999;
  await s.open()();
  assert.equal(s.node.locks, 1);
  assert.deepEqual(s.saved, []);
  assert.deepEqual(s.node.calls, []);
  assert.equal(s.artifacts.get(s.first.key).commitmentClose, undefined);
});

test('a saved proof must cover all execution and safety blocks before retirement resumes', async () => {
  const s = shop(5, true), sweep = s.open();
  await sweep();
  s.node.head = 116;
  await sweep();
  s.node.head++;
  await sweep();
  assert.ok(s.stopped());
  const close = s.artifacts.get(s.first.key).commitmentClose;
  assert.equal(close.proven, true);
  close.needed--;
  await s.open()();
  assert.equal(s.released(), false);
  assert.equal(s.held().state, 'held');
});

test('a local inclusion ends a close during the node retry delay', async () => {
  const s = shop(0, true), sweep = s.open(() => 0);
  await sweep();
  await sweep();
  const calls = s.node.calls.length;
  await sweep();
  assert.equal(s.node.calls.length, calls);
  for (const key of [s.first.transfer, lane]) s.source.set(key, { ...s.source.get(key), stage: 'observed' });
  await sweep();
  assert.equal(s.held().state, 'free');
  assert.equal(s.node.calls.length, calls);
  assert.equal(s.ended(), undefined);
});

test('confirmed readback ends the pending close and preserves the observed transfer', async () => {
  const s = shop(0, true), sweep = s.open();
  await sweep();
  for (const key of [s.first.transfer, lane]) s.source.set(key, { ...s.source.get(key), stage: 'observed' });
  await sweep();
  assert.equal(s.released(), false);
  assert.equal(s.held().state, 'free');
  assert.equal(s.source.get(lane).stage, 'observed');
  assert.equal(s.ended(), undefined);
});

test('a pending send delays the mark and the next confirmed block starts the proof after restart', async () => {
  let time = 0;
  const s = shop(0, true), sweep = s.open(() => time);
  s.node.sending = true;
  await sweep();
  assert.deepEqual(s.saved, []);
  assert.deepEqual(s.node.calls, []);
  s.node.sending = false;
  time += 120_000;
  s.node.head = 200;
  await sweep();
  assert.equal(s.artifacts.get(s.first.key).commitmentClose.closingBlock.number, 200);
  const reopened = s.open();
  s.node.head = 216;
  await reopened();
  assert.match(s.held().write.reason, /Needs block 217/);
  assert.equal(s.released(), false);
  s.node.head++;
  await reopened();
  assert.equal(s.released(), true);
  assert.equal(s.held().state, 'free');
});

for (const [name, change] of Object.entries({
  'failed execution in a confirmed block': { listedAt: 110, states: ['failed'], failed: true },
  'included status with a failed body': { listedAt: 110, states: ['included'], failed: true },
  'pending status': { states: ['pending'] },
  'unknown status with a returned body': { failed: true, listedAt: 98 },
  'unanswered status': { fail: 'getTransactionStatus' },
  'unanswered body': { fail: 'getTxByHash' },
  'different closing block on restart': { fork: 'other' },
  'status disagreement during lookup': { states: ['unknown', 'included'] },
  'the last wait for confirmation': { number: 1, head: 116 },
  'occupied address': { owner: true },
  'occupied name': { name: true },
})) test(`a sent commitment stays held on ${name}`, async () => {
  const s = shop(0, true);
  await s.open()();
  Object.assign(s.node, { head: 117 }, change);
  if (change.number) useNumber(s.node, 97);
  await s.open()();
  assert.equal(s.released(), false);
  assert.equal(s.held().state, 'held');
  assert.equal(s.ended(), undefined);
  assert.equal(await s.completeNext('Deliverable'), false);
  if (change.number) { s.node.head++; await s.open()(); assert.equal(s.released(), true); }
});

test('a bound window without a matching session reports readback only and refuses recovery', async () => {
  const { hash, tx } = order('01J8N4YV7YVYQ4DB7M8T000001');
  const journal = { get: async () => null };
  const recovery = createRetainedCreateRecovery({ journal, signRpc: assert.fail, stopped: assert.fail, now: () => 1 });
  const pending = { disposition: 'pending', tries: { count: 1, nextAt: 1 } };
  for (const session of [undefined, { agreementHash: 'other', agreement: { terms: { deadline: 100_000 } } }]) {
    bindCommitmentWindow(journal, () => session, () => 1);
    assert.match(await recovery.waitsFor(hash, pending, tx), /readback only \(no Agreement window\)/);
    await assert.rejects(recovery.resendIfEligible(hash, tx, pending, { resend: true }), { code: 'not-authorized' });
  }
});

for (const sent of [false, true]) {
  test(`a changed closing block starts a full ${sent ? 17 : 16} block window at the new head`, async () => {
    const s = shop(0, sent), mark = () => s.artifacts.get(s.first.key).commitmentClose;
    await s.open()();
    assert.equal(mark().closingBlock.number, 100);
    Object.assign(s.node, { head: 117, fork: 'other' });
    await s.open()();
    const needed = 117 + (sent ? 17 : 16);
    assert.deepEqual(mark().closingBlock, { number: 117, hash: sha256Hex('117other'), build: WINDOW_BUILD });
    assert.equal(mark().hash, s.first.hash);
    assert.equal(mark().needed, needed);
    s.node.head = needed - 1;
    await s.open()();
    assert.equal(s.held().state, 'held');
    assert.equal(s.released(), false);
    s.node.head++;
    await s.open()();
    assert.equal(s.held().state, 'free');
    assert.equal(await s.completeNext('Deliverable'), true);
  });
}

test('a sent commitment stays held when the successor of the saved head names a different parent', async () => {
  const s = shop(0, true);
  await s.open()();
  Object.assign(s.node, { head: 117, otherParentAt: 101 });
  await s.open()();
  assert.equal(s.released(), false);
  assert.equal(s.held().state, 'held');
  assert.equal(s.ended(), undefined);
});

test('a change to the commitment during chain readback keeps every reservation', async () => {
  const s = shop(), sweep = s.open();
  await sweep();
  s.node.head = 116;
  const { key } = s.first;
  const changed = { ...s.artifacts.get(key), revision: 2 };
  s.node.onRead = () => { s.artifacts.set(key, changed); };
  await sweep();
  assert.deepEqual(s.artifacts.get(key), changed);
  assert.equal(s.released(), false);
  assert.equal(s.held().state, 'held');
});

for (const target of ['transfer', 'lane']) for (const stage of ['observed', 'failed']) {
  test(`retirement preserves a ${target} recorded as ${stage} during approval completion`, async () => {
    const s = shop(), sweep = s.open();
    await sweep();
    s.node.head = 116;
    const name = target === 'lane' ? lane : s.first.transfer;
    const current = { ...s.source.get(name), stage };
    if (stage === 'failed') current.failure = { supersededByHash: sha256Hex('other'), blockNumber: 110 };
    s.node.afterApproval = () => s.source.set(name, current);
    await sweep();
    assert.equal(s.released(), true);
    assert.deepEqual(s.source.get(name), current);
    assert.equal(s.artifacts.get(s.first.key).stage, 'issued');
    assert.equal(s.ended(), undefined);
  });
}

test('inclusion of the retained transaction withdraws a saved approval end through restart', async () => {
  const s = shop(), { key, transfer, intent } = s.first, sweep = s.open();
  await sweep();
  await proveApprovalEnd(s, sweep);
  assert.equal(s.ended(), intent.input.artifact.agreementHash);
  assert.equal(s.artifacts.get(key).commitmentClose.neverRuns, true);
  for (const name of [transfer, lane]) s.source.set(name, { ...s.source.get(name), stage: 'observed' });
  await sweep();
  assert.equal(s.ended(), undefined);
  await s.open()(true);
  assert.equal(s.ended(), undefined);
  assert.equal(s.released(), false);
});

test('a busy review preserves a confirmed end until the wallet records inclusion', async () => {
  const s = shop(), sweep = s.open();
  await sweep();
  await proveApprovalEnd(s, sweep);
  const hash = s.first.intent.input.artifact.agreementHash;
  assert.equal(s.ended(), hash);
  const locks = s.node.locks;
  s.node.onLock = () => { throw new Error('TEST busy wallet'); };
  await sweep();
  assert.equal(s.node.locks, locks + 1);
  assert.equal(s.ended(), hash);
  s.artifacts.get(wallet).included = true;
  await sweep();
  assert.equal(s.ended(), undefined);
});

for (const unread of ['wallet', 'artifact']) for (const included of [true, false]) test(`unreadable ${unread} records withdraw a confirmed end, also while the review is busy (included=${included})`, async () => {
  let time = 0;
  const s = shop(), { transfer, intent } = s.first, sweep = s.open(() => time), hash = intent.input.artifact.agreementHash;
  await sweep();
  await proveApprovalEnd(s, sweep);
  assert.equal(s.ended(), hash);
  if (included) for (const name of [transfer, lane]) s.source.set(name, { ...s.source.get(name), stage: 'observed' });
  s.node.unread = unread;
  s.node.onLock = () => { throw new Error('TEST busy wallet'); };
  await (unread === 'artifact' ? assert.rejects(sweep(), /unreadable journal/) : sweep());
  assert.equal(s.ended(), undefined);
  s.node.unread = false;
  s.node.onLock = undefined;
  time += 120_000;
  await sweep();
  assert.equal(s.ended(), included ? undefined : hash);
});

for (const included of [false, true]) test(`a write of the same wallet during a review changes no decision by itself (included=${included})`, async () => {
  let time = 0;
  const s = shop(), { transfer, intent } = s.first, sweep = s.open(() => time), hash = intent.input.artifact.agreementHash;
  await sweep();
  await proveApprovalEnd(s, sweep);
  assert.equal(s.ended(), hash);
  const next = order('01J8N4YV7YVYQ4DB7M8T000002', kind, 2);
  s.node.onLock = () => {
    s.source.set(lane, { hash: next.hash, signedTransaction: next.tx, nonce: 2, stage: 'broadcast-started' });
    if (included) s.source.set(transfer, { ...s.source.get(transfer), stage: 'observed' });
  };
  await sweep();
  assert.equal(s.ended(), included ? undefined : hash);
  s.node.onLock = undefined;
  await sweep();
  assert.equal(s.ended(), included ? undefined : hash);
});

for (const [name, change] of Object.entries({
  'an inclusion in the transport records': (s) => { for (const at of [s.first.transfer, lane]) s.source.set(at, { ...s.source.get(at), stage: 'observed' }); },
  'an inclusion in the wallet row': (s) => { s.artifacts.get(wallet).included = true; },
  'a signed replacement': (s) => {
    const [at, record] = order(s.first.intent.input.artifact.jobId, kind, 2).entry('signed');
    s.source.set(at, { ...record, operationId: 'demo/replacement/' + s.first.hash });
  },
})) test(`${name} withdraws a confirmed end while every review fails`, async () => {
  const s = shop(), sweep = s.open();
  await sweep();
  await proveApprovalEnd(s, sweep);
  s.node.onLock = () => { throw new Error('TEST busy wallet'); };
  await sweep();
  assert.equal(s.ended(), s.first.intent.input.artifact.agreementHash);
  change(s);
  await sweep();
  assert.equal(s.ended(), undefined);
});

test('the saved approval end survives readback of another write at the same number and startup', async () => {
  const s = shop(), { key, transfer, intent, tx } = s.first, sweep = s.open();
  await sweep();
  await proveApprovalEnd(s, sweep);
  const saved = s.artifacts.get(key).commitmentClose;
  assert.equal(saved.resolved, true);
  assert.equal(saved.neverRuns, true);
  assert.equal(s.ended(), intent.input.artifact.agreementHash);
  const next = order('01J8N4YV7YVYQ4DB7M8T000002');
  assert.equal(next.tx.content.nonce, tx.content.nonce);
  assert.notEqual(next.hash, tx.hash);
  s.node.number = next.tx.content.nonce;
  s.source.set(lane, { hash: next.hash, signedTransaction: next.tx, stage: 'observed' });
  s.source.set(transfer, { ...s.source.get(transfer), stage: 'failed',
    failure: { supersededByHash: next.hash, blockNumber: 101 } });
  const calls = s.node.calls.length;
  await sweep();
  assert.equal(s.ended(), intent.input.artifact.agreementHash);
  const restart = s.open();
  assert.equal(s.ended(), undefined);
  await restart(true);
  assert.equal(s.ended(), intent.input.artifact.agreementHash);
  assert.deepEqual(s.artifacts.get(key).commitmentClose, saved);
  assert.equal(s.source.get(lane).hash, next.hash);
  assert.equal(s.node.calls.length, calls);
  assert.equal(s.released(), false);
});

test('inclusion beside a saved non-execution decision needs no wallet lock or further save', async () => {
  const s = shop(), { key, hash, transfer } = s.first;
  const close = { hash, resolved: true, neverRuns: true };
  s.artifacts.get(key).commitmentClose = close;
  for (const name of [transfer, lane]) s.source.set(name, { ...s.source.get(name), stage: 'observed' });
  let checks = 0;
  s.node.onAuthenticate = () => { checks++; };
  await s.open()(true);
  assert.equal(checks, 1);
  assert.equal(s.node.locks, 0);
  assert.deepEqual(s.saved, []);
  assert.equal(s.ended(), undefined);
});

test('a saved inclusion takes precedence over a non-execution flag during restore', async () => {
  const s = shop(), { key, hash } = s.first;
  s.artifacts.get(key).commitmentClose = { hash, resolved: true, observed: true, neverRuns: true };
  let checks = 0;
  s.node.onAuthenticate = () => { checks++; };
  await s.open()(true);
  assert.equal(checks, 0);
  assert.equal(s.ended(), undefined);
});

test('a signed replacement keeps the order open when the original approval cannot run', async () => {
  const s = shop(), { intent, hash } = s.first;
  const replacement = order(intent.input.artifact.jobId, kind, 2);
  const [name, record] = replacement.entry('signed');
  s.source.set(name, { ...record, operationId: 'demo/replacement/' + hash });
  s.node.neverRuns = true;
  await s.open()();
  assert.equal(s.node.locks, 1);
  assert.equal(s.ended(), undefined);
  assert.deepEqual(s.saved, []);
});

test('the artifact must still match after the locked replacement history read', async () => {
  const s = shop(), { key } = s.first, sweep = s.open();
  await sweep();
  s.node.neverRuns = true;
  s.node.head = 116;
  s.node.onHistory = () => {
    const row = s.artifacts.get(key);
    if (row.commitmentClose?.resolved) s.artifacts.set(key, { ...row, stage: 'verified' });
  };
  await sweep();
  assert.equal(s.artifacts.get(key).stage, 'verified');
  assert.equal(s.ended(), undefined);
});

test('an approval end waits for the publication window to close under the wallet lock', async () => {
  const s = shop();
  s.node.neverRuns = true;
  s.node.atLock = 39_999;
  await s.open()();
  assert.equal(s.node.locks, 1);
  assert.equal(s.ended(), undefined);
  s.node.atLock = 40_000;
  s.node.now = 40_000;
  await s.open()();
  assert.equal(s.ended(), undefined);
  s.node.head = 116;
  await s.open()();
  assert.equal(s.ended(), s.first.intent.input.artifact.agreementHash);
});

for (const sent of [false, true]) {
  test(`the first save of a renewed ${sent ? 17 : 16} block window includes its head and send status`, async () => {
    const s = shop(4, sent), sweep = s.open();
    await sweep();
    assert.equal(s.saved.length, 3);
    delete s.artifacts.get(s.first.key).commitmentClose.sent;
    Object.assign(s.node, { head: 117, fork: 'other' });
    await sweep();
    assert.equal(s.stopped(), true);
    const mark = s.artifacts.get(s.first.key).commitmentClose;
    assert.deepEqual(mark.closingBlock, { number: 117, hash: sha256Hex('117other'), build: WINDOW_BUILD });
    assert.equal(mark.needed, 117 + (sent ? 17 : 16));
    assert.equal(mark.head, 117);
    assert.equal(mark.sent, sent);
    s.node.head = mark.needed - 1;
    await s.open()();
    assert.equal(s.released(), false);
    assert.equal(s.ended(), undefined);
  });
}

for (const restart of [false, true]) for (const neverRuns of [false, true]) for (const moved of [false, true]) {
  test(`an expired commitment retires after its own window (${restart ? 'after restart' : 'in place'}, ${neverRuns ? 'with' : 'without'} released approval, ${moved ? 'lane moved' : 'lane retained'})`, async t => {
    let time = 0;
    t.mock.method(performance, 'now', () => time);
    const { s, next } = endedUnused({ laneStage: moved ? 'observed' : null });
    const { key, transfer, intent } = s.first;
    s.node.neverRuns = neverRuns;
    let sweep = s.open(() => time);
    await sweep();
    if (restart) {
      time += 120_000;
      sweep = s.open(() => time);
      await sweep();
    }
    s.node.head = 133;
    time += 120_000;
    await sweep();
    if (restart) {
      sweep = s.open(() => time);
      await sweep();
    }
    if (neverRuns) {
      assert.equal(s.artifacts.get(key).stage, 'issued');
      assert.equal(s.released(), false);
    } else if (moved) {
      const { stage, commitmentClose } = s.artifacts.get(key);
      assert.deepEqual([stage, commitmentClose.resolved, commitmentClose.numberUsedBy], ['expired', undefined, undefined]);
      assert.equal(s.source.get(transfer).expiredCommitment.failure.supersededByHash, undefined);
      assert.equal(s.source.get(lane).hash, next.hash);
      assert.equal(s.released(), true);
      assert.equal(s.held().state, 'free');
      assert.equal(s.ended(), intent.input.artifact.agreementHash);
    } else {
      assert.equal(s.artifacts.get(key).stage, 'expired');
      assert.equal(s.artifacts.get(wallet).stage, 'expired');
      assert.equal(s.source.get(transfer).commitmentClose.proven, true);
      assert.equal(s.source.get(lane).commitmentClose.proven, true);
    }
    assert.equal(s.held().state, 'free');
    assert.equal(s.ended(), intent.input.artifact.agreementHash);
  });
}

test('an ended commitment retires at its unused number while another write sent at that number holds the lane', async () => {
  let time = 0;
  const { s, next } = endedUnused({ laneStage: 'broadcast-accepted' }), { key, transfer, intent } = s.first, sweep = s.open(() => time);
  await sweep();
  assert.equal(s.released(), false);
  assert.equal(s.artifacts.get(key).commitmentClose.needed, 133);
  s.node.head = 133;
  time += 120_000;
  await sweep();
  assert.equal(s.artifacts.get(key).stage, 'expired');
  assert.equal(s.source.get(transfer).commitmentClose.proven, true);
  assert.deepEqual([s.source.get(lane).hash, s.source.get(lane).stage], [next.hash, 'broadcast-accepted']);
  assert.equal(s.held().write.hash, next.hash);
  assert.equal(s.released(), true);
  assert.equal(s.node.readbacks, 0);
  assert.equal(s.ended(), intent.input.artifact.agreementHash);
});

test('an incomplete commitment window keeps the order and approval through readback', async () => {
  let time = 0;
  const { s, next } = endedUnused({ laneStage: 'observed' }), { key, transfer } = s.first;
  s.node.missing = 93;
  let sweep = s.open(() => time);
  for (const head of [116, 133, 400]) {
    s.node.head = head;
    await sweep();
    time += 900_000;
    sweep = s.open(() => time);
    assert.match(s.held().write.reason, head === 116 ? /waiting for confirmed blocks/ : /chain proof incomplete/);
    assert.equal(s.artifacts.get(key).commitmentClose.resolved, undefined);
    assert.equal(s.source.get(transfer).failure.supersededByHash, undefined);
    assert.equal(s.released(), false);
    assert.equal(s.ended(), undefined);
  }
  assert.equal(s.node.readbacks, 0);
  s.source.set(transfer, { ...s.source.get(transfer), failure: { supersededByHash: next.hash, blockNumber: 116 } });
  await sweep();
  await sweep();
  assert.equal(s.source.get(transfer).failure.supersededByHash, next.hash);
  assert.equal(s.artifacts.get(key).commitmentClose.numberUsedBy, undefined);
  assert.equal(s.released(), false);
  assert.equal(s.ended(), undefined);
  assert.match(s.held().write.reason, /chain proof incomplete/);
});

for (const stopAt of [1, 2, 3]) {
  test(`an ended commitment whose number is used stays held after a stop at save ${stopAt}`, async () => {
    let time = 0;
    const { s } = endedUnused({ stopAt, laneStage: 'observed' }), { key } = s.first;
    for (let sweeps = 0; sweeps < 5; sweeps++) {
      await s.open(() => time)();
      time += 120_000;
    }
    assert.equal(s.saved.length >= stopAt, true);
    assert.equal(s.artifacts.get(key).commitmentClose.numberUsedBy, undefined);
    assert.equal(s.saved.filter((name) => name === 'approval').length, 0);
    assert.equal(s.ended(), undefined);
    assert.equal(s.held().state, 'held');
  });
}

test('a sent commitment needs its own full window after another transaction used the number', async () => {
  let time = 0;
  const s = shop(0, true), sweep = s.open(() => time);
  await sweep();
  useNumber(s.node, 100);
  await sweep();
  assert.match(s.held().write.reason, /waiting for confirmed blocks\. Needs block 117\. Current block 100\.$/);
  time += 120_000;
  const other = sha256Hex('other');
  for (const key of [s.first.transfer, lane]) {
    const row = s.source.get(key);
    s.source.set(key, { ...row, stage: 'failed', failure: { supersededByHash: other, blockNumber: 101 } });
    if (key === s.first.transfer) {
      await sweep();
      assert.equal(s.held().state, 'held');
    }
  }
  await sweep();
  assert.equal(s.held().state, 'held');
  assert.equal(s.ended(), undefined);
  s.node.head = 117;
  // The preceding retry made no progress, so the sweep doubles the delay.
  time += 240_000;
  await sweep();
  assert.equal(s.artifacts.get(s.first.key).commitmentClose.proven, true);
  assert.equal(s.held().state, 'free');
  assert.equal(s.released(), true, 'the approval ends with the commitment\'s own full window proof');
  assert.equal(s.ended(), s.first.intent.input.artifact.agreementHash);
  for (const key of [s.first.transfer, lane]) {
    const row = s.source.get(key);
    assert.equal(row.commitmentClose.proven, true);
    assert.equal(row.expiredCommitment.failure.supersededByHash, other);
  }
  const calls = s.node.calls.length;
  s.source.set(lane, { hash: other, stage: 'broadcast-started', nonce: 2 });
  await s.open()();
  assert.equal(s.held().write.hash, other);
  assert.equal(s.node.calls.length, calls);
});

for (const end of ['numberUsedBy']) {
  test(`the sweep restores a proven Agreement end beside ${end} only with its current evidence`, async () => {
    const s = shop(), { key, transfer, intent } = s.first;
    let time = 0;
    const sweep = s.open(() => time);
    await sweep();
    useNumber(s.node, 97);
    s.node.neverRuns = true;
    assert.equal(s.ended(), undefined);
    s.node.head = 116;
    time += 120_000;
    await sweep();
    assert.equal(s.artifacts.get(key).commitmentClose.proven, true);
    const calls = s.node.calls.length;
    for (const name of [transfer, lane]) {
      s.source.set(name, { ...s.source.get(name), stage: 'failed',
        failure: { supersededByHash: sha256Hex('other'), blockNumber: 101 } });
    }
    await sweep();
    assert.equal(s.ended(), intent.input.artifact.agreementHash);
    assert.equal(s.artifacts.get(key).commitmentClose.resolved, true);
    const restart = s.open();
    await restart();
    assert.equal(s.ended(), intent.input.artifact.agreementHash);
    assert.equal(s.released(), false);
    assert.equal(s.node.calls.length, calls);
    s.node.onLock = () => s.artifacts.set(key, { ...intent, supersedes: { hash: s.first.hash } });
    await restart();
    assert.equal(s.ended(), undefined);
  });
}
