import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { bindCommitmentWindow, commitmentKey, commitmentWindow, guardCommitmentPasses } from '../src/devnet-demo/commitment-window.mjs';

const artifact = { jobId: 'order', agreementHash: 'agreement' };
const logicalAddress = 'dacs3:commit:order';
const create = { data: artifact, metadata: { logicalAddress, artifactKind: 'FinalityCommitmentRecord', artifactBinding: { writer: 'seller' } } };
const content = { network: 'testnet', chainIdentity: 'chain', data: ['storageProgram', create] };
const row = { input: { logicalAddress, artifact } };
const history = { read: async () => [{ state: 'signed', bytes: Buffer.from(JSON.stringify({ content })).toString('base64'), passId: 'p2' }] };
const record = { state: 'dispatch-started', kind: 'create', passId: 'p2' };
const session = () => ({ agreementHash: artifact.agreementHash, agreement: { terms: { deadline: 100_000 } } });

function sender(artifacts, now) {
  const starts = [];
  bindCommitmentWindow(artifacts, session, now);
  const gate = guardCommitmentPasses({ appendUnderLock: async (lane, key, value) => starts.push(value.state) }, artifacts, history);
  const dispatch = (state, beforeSend = () => {}) => gate.run(async () => {
    await gate.journal.appendUnderLock('lane', 'key', { ...record, state });
    beforeSend();
    gate.check();
    return 'sent';
  });
  return { dispatch, starts };
}

if (process.argv[2] === 'sender') {
  const path = process.argv[3];
  const { dispatch, starts } = sender({ get: async (key) => JSON.parse(readFileSync(join(path, key.split('/').at(-1)))) }, () => 39_999);
  const proceed = once(process, 'message');
  process.send('ready');
  await proceed;
  mkdirSync(join(path, 'wallet.lock'));
  try {
    for (const stage of ['confirm', 'dispatch', 'recovery-confirm', 'recovery-dispatch']) {
      await assert.rejects(dispatch(stage + '-started'), { code: 'agreement_deadline_passed' });
    }
    process.send(starts);
  } finally { rmdirSync(join(path, 'wallet.lock')); process.disconnect(); }
} else {
  test('the commitment ask and send use the same one millisecond boundary', async () => {
    const artifacts = { get: async () => row };
    let now = 39_999;
    const { dispatch, starts } = sender(artifacts, () => now);
    const window = commitmentWindow(artifacts, artifact);
    assert.equal(window.remaining(), 1);
    assert.equal(await dispatch('dispatch-started'), 'sent');
    for (now of [40_000, 40_001]) {
      assert.throws(window.check, { code: 'agreement_deadline_passed' });
      for (const stage of ['confirm', 'dispatch', 'recovery-confirm', 'recovery-dispatch']) {
        await assert.rejects(dispatch(stage + '-started'), { code: 'agreement_deadline_passed' });
      }
    }
    assert.deepEqual(starts, ['dispatch-started']);
    now = 39_999;
    await assert.rejects(dispatch('recovery-dispatch-started', () => { now += 1; }), { code: 'agreement_deadline_passed' });
  });

  test('first confirmation checks the close under the send lock even when the clock moves back', async (t) => {
    const path = mkdtempSync(join(tmpdir(), 'confirm-'));
    t.after(() => rmSync(path, { recursive: true, force: true }));
    const entry = join(path, commitmentKey(content).split('/').at(-1));
    const lock = join(path, 'send.lock');
    const hash = 'a'.repeat(64);
    writeFileSync(entry, JSON.stringify(row));
    let now = 39_999, saved = false, sends = 0, locked = false;
    const artifacts = { get: async (key) => {
      assert.equal(key, commitmentKey(content));
      assert.equal(locked, saved);
      return JSON.parse(readFileSync(entry));
    } };
    bindCommitmentWindow(artifacts, session, () => now);
    const gate = guardCommitmentPasses({
      appendUnderLock: async () => { saved = true; },
      withWalletLock: async (key, work) => {
        assert.equal(key, 'devnet/commitment-send/' + hash);
        mkdirSync(lock);
        locked = true;
        try { return await work(); }
        finally { locked = false; rmdirSync(lock); }
      },
    }, artifacts, { read: async () => [{ state: 'signed', bytes: Buffer.from(JSON.stringify({ hash, content })).toString('base64'), passId: 'p2' }] });
    await gate.run(async () => {
      await gate.journal.appendUnderLock('lane', 'key', { ...record, state: 'confirm-started' });
      assert.equal(saved, true);
      now = 40_000;
      const peer = spawnSync(process.execPath, ['-e', `
        const fs = require('node:fs');
        const [, lock, entry, hash] = process.argv;
        fs.mkdirSync(lock);
        fs.writeFileSync(entry, JSON.stringify({ ...JSON.parse(fs.readFileSync(entry)), commitmentClose: { hash } }));
        fs.rmdirSync(lock);
      `, lock, entry, hash], { encoding: 'utf8' });
      assert.equal(peer.status, 0, peer.stderr);
      now = 39_000;
      await assert.rejects(gate.journal.withWalletLock('devnet/commitment-send/' + hash, () => {
        gate.check();
        sends += 1;
      }), { code: 'agreement_deadline_passed' });
    });
    assert.equal(sends, 0);
  });

  for (const mismatch of ['transaction hash', 'logical address']) {
    test(`first confirmation requires a matching ${mismatch} under the send lock`, async () => {
      const hash = 'a'.repeat(64);
      const bytes = Buffer.from(JSON.stringify({ hash, content })).toString('base64');
      let intent = row, sends = 0;
      const artifacts = { get: async () => intent };
      bindCommitmentWindow(artifacts, session, () => 1);
      const gate = guardCommitmentPasses({
        appendUnderLock: async () => {},
        withWalletLock: async (key, work) => work(),
      }, artifacts, { read: async () => [{ state: 'signed', bytes, passId: record.passId }] });
      await gate.run(async () => {
        await gate.journal.appendUnderLock('lane', 'key', { ...record, state: 'confirm-started' });
        if (mismatch === 'logical address') intent = { input: { ...row.input, logicalAddress: 'dacs3:commit:other' } };
        const key = 'devnet/commitment-send/' + (mismatch === 'transaction hash' ? 'b'.repeat(64) : hash);
        await assert.rejects(gate.journal.withWalletLock(key, () => { sends += 1; }), { code: 'not-authorized' });
      });
      assert.equal(sends, 0);
    });
  }

  test('a close under the wallet lock fences a paused sender in another process', async (t) => {
    const path = mkdtempSync(join(tmpdir(), 'commitment-'));
    t.after(() => rmSync(path, { recursive: true, force: true }));
    const entry = join(path, commitmentKey(content).split('/').at(-1));
    writeFileSync(entry, JSON.stringify(row));
    const child = fork(new URL(import.meta.url), ['sender', path], { execArgv: [] });
    const done = once(child, 'exit');
    t.after(async () => { if (child.exitCode === null) child.kill(); await done; });
    const message = () => Promise.race([once(child, 'message').then(([value]) => value), done.then(() => assert.fail('sender ended before its reply'))]);
    assert.equal(await message(), 'ready');
    mkdirSync(join(path, 'wallet.lock'));
    writeFileSync(entry, JSON.stringify({ ...row, commitmentClose: { hash: 'retained' } }));
    rmdirSync(join(path, 'wallet.lock'));
    const result = message();
    child.send('resume');
    assert.deepEqual(await result, []);
    assert.deepEqual(await done, [0, null]);
  });

  test('a bound session must name the commitment Agreement', () => {
    const journal = {};
    bindCommitmentWindow(journal, () => ({ ...session(), agreementHash: 'another-agreement' }), () => 1);
    assert.throws(commitmentWindow(journal, artifact).check, { code: 'not-authorized' });
    // The deal of a talk keeps its deadline with the adopted price until the commitment is saved.
    const { agreementHash } = session(), adopted = { deadline: 100_000 };
    bindCommitmentWindow(journal, () => ({ agreementHash, rangeDeal: { agreementHash, adopted } }), () => 1);
    assert.equal(commitmentWindow(journal, artifact).check(), true);
    bindCommitmentWindow(journal, () => ({ rangeDeal: { agreementHash, adopted } }), () => 1);
    assert.throws(commitmentWindow(journal, artifact).check, { code: 'not-authorized' }, 'a deal that is not adopted has no window');
  });

  test('a missing intent, unreadable store or different Agreement authorizes no dispatch', async () => {
    for (const get of [async () => null, async () => { throw new Error('unreadable'); }, async () => ({ input: { logicalAddress } })]) {
      const { dispatch, starts } = sender({ get }, () => 1);
      await assert.rejects(dispatch('dispatch-started'));
      assert.deepEqual(starts, []);
    }
    assert.throws(() => commitmentWindow({}, artifact).check(), { code: 'not-authorized' });
  });
}
