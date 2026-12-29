import test from 'node:test';
import assert from 'node:assert/strict';
import '../../dacs-client/test/helpers/effect-boundary-fixture.mjs';

// Link the transport to the fixture's admission state before the first wallet pass.
const { withheldVet } = await import('./helpers/withheld-vet.mjs');

test('a Vet ends on its own complete withheld history, once across cleanup reads', async () => {
  for (const options of [{ stop: 'signed' }, { stop: 'signed-held' }, { stop: 'confirm-withheld' }, { repeat: true }]) {
    const v = await withheldVet(options);
    if (options.repeat) assert.deepEqual(v.history().filter(row => row.state === 'signed').map(row => row.passId), ['p1', 'p2']);
    const release = v.publication.releaseRecordedUnsent;
    const approvals = [];
    v.publication.releaseRecordedUnsent = async request => { await release(request); approvals.push(request.hash); };
    assert.equal((await v.read()).status, 'never-dispatched');
    const before = [v.kept.writes.length, v.source.writes.length];
    assert.equal((await v.read()).status, 'never-dispatched');
    assert.deepEqual([v.kept.writes.length, v.source.writes.length], before);
    assert.deepEqual(approvals, [v.hash]);
  }
});

test('each start waits for its own stage, pass and signed bytes', async () => {
  for (const options of [{ stop: 'confirm-started' }, { stop: 'confirm-started', repeat: true },
    { stop: 'confirm-unknown' }, { stop: 'confirm-acknowledged' }, { stop: 'dispatch-withheld' }]) {
    const v = await withheldVet(options);
    if (options.stop === 'confirm-acknowledged' || options.stop === 'dispatch-withheld') {
      const expected = ['signed', 'confirm-started', 'confirm-acknowledged'];
      if (options.stop === 'dispatch-withheld') expected.push('signed', 'dispatch-started', 'dispatch-withheld');
      assert.deepEqual(v.history().map(record => record.state), expected);
    }
    assert.equal((await v.read()).status, 'indeterminate');
    assert.deepEqual([...v.source.writes, ...v.kept.writes, ...v.released], []);
  }
  for (const change of [
    v => v.source.rows.clear(),
    v => { v.history().at(-1).operationId = 'other'; },
    v => { v.history().at(-1).pinVersion = 'other'; },
    v => { v.history().at(-1).kind = 'wire'; },
    v => { v.history().at(-1).paidWrite = false; },
    v => { v.history().at(-1).debitOs = '1'; },
    v => { v.history().at(-1).approvalRef = 'other'; },
    v => { v.history().at(-1).needsApproval = true; },
    v => { v.history().at(-1).k1Rev = 'other'; },
    v => { v.history().find(r => r.passId === 'p2' && r.state === 'signed').bytes = 'YQ=='; },
  ]) {
    const v = await withheldVet({ repeat: true });
    change(v);
    assert.equal((await v.read()).status, 'indeterminate');
    assert.deepEqual([...v.source.writes, ...v.kept.writes, ...v.released], []);
  }
});

test('an unreadable history or a changed admission keeps the Vet', async () => {
  const v = await withheldVet();
  v.source.entries = async () => { throw new Error('TEST history unavailable'); };
  await assert.rejects(v.read(), /history unavailable|journal could not be read/);
  v.scope.state = 'running';
  await assert.rejects(v.read(), { code: 'context_admission_closed' });
  assert.deepEqual([...v.source.writes, ...v.kept.writes, ...v.released], []);
});

test('a new reader omits a closed Vet from resume and keeps recovery outside the send pass', async () => {
  const { withheldCreatesOf } = await import('../src/devnet-demo/retained-resume.mjs');
  const { createRetainedCreateRecovery } = await import('../src/devnet-demo/retained-create-recovery.mjs');
  const v = await withheldVet(), jobId = v.scope.jobId;
  const list = () => withheldCreatesOf({ ...v.publication, createBinding: () => ({ jobId }), retainedHash: async () => v.hash,
    publicProjection: async () => v.tx, projectionAuthentic: () => true, withheldReopen: { eligibility: async () => ({ status: 'never-transmitted' }) } }, { jobId });
  assert.equal((await list()).length, 1);
  let passes = 0;
  const recovery = state => createRetainedCreateRecovery({ ...state.publication, sourceCapability: { demoArtifactPublication: { authority: state.tx.content.data[1].metadata.artifactBinding.authority } },
    projectionAuthentic: () => true, qualify: async () => {}, stopped: () => false, signRpc: assert.fail, runCreate: async () => { passes++; } });
  const earlier = recovery(v);
  assert.equal((await v.read()).status, 'never-dispatched');
  assert.deepEqual(await list(), []);
  const fresh = await withheldVet();
  for (const name of ['kept', 'source']) {
    fresh[name].rows.clear();
    for (const [key, row] of await v[name].entries()) fresh[name].rows.set(key, row);
  }
  for (const reader of [earlier, recovery(fresh)]) {
    await reader.resendIfEligible(v.hash, v.tx, { disposition: 'pending' }, { resend: true, authorizeResend: () => true });
  }
  const missing = await withheldVet();
  missing.kept.rows.delete(missing.key);
  await recovery(missing).resendIfEligible(missing.hash, missing.tx, { disposition: 'pending' }, { resend: true, authorizeResend: () => true });
  assert.equal(passes, 0);
  assert.equal(await v.kept.get(`demo/recovery/${v.hash}`), null);
  assert.equal(await fresh.kept.get(`demo/recovery/${v.hash}`), null);
  const intent = await fresh.source.get(v.transfer);
  assert.equal(intent.vetClose.hash, v.hash);
  assert.equal(intent.stage, 'failed');
  assert.equal(intent.signedTransaction, undefined);
});

async function walletState(v) {
  const { findHeldWrite } = await import('../src/devnet-demo/wallet-lane-hold.mjs');
  const { publicationSnapshot } = await import('../src/devnet-demo/publication-snapshot.mjs');
  const sourceRows = await v.source.entries(), artifactRows = await v.kept.entries();
  const report = findHeldWrite({ sourceRows, artifactRows, isNativeWalletLaneKey: key => key === v.lane });
  const snapshot = publicationSnapshot(sourceRows, artifactRows);
  const reserved = snapshot.live([...sourceRows, ...artifactRows]).some(([, row]) => (row.transaction ?? row.signedTransaction)?.content.nonce === 1);
  return { report, reserved };
}

test('the next order gets the unused account number only after the Vet end is durable', async () => {
  const { isBlockingWalletLaneRow } = await import('../src/devnet-demo/wallet-lane-hold.mjs');
  const v = await withheldVet();
  const held = async () => (await walletState(v)).report;
  const reserved = async () => (await walletState(v)).reserved;
  const save = v.kept.put;
  v.kept.put = async (key, value) => {
    await save(key, value);
    if (key === v.key && value.stage !== 'retired') throw new Error('TEST marked');
  };
  await assert.rejects(v.read(), /TEST marked/);
  v.kept.put = save;
  assert.equal((await held()).state, 'held');
  assert.equal(await reserved(), true);
  assert.equal((await v.read()).status, 'never-dispatched');
  assert.deepEqual([...v.released], [v.hash]);
  assert.equal(isBlockingWalletLaneRow(v.wallet, await v.kept.get(v.wallet)), false);
  assert.equal((await held()).state, 'free');
  assert.equal(await reserved(), false);
  const other = await withheldVet({ logicalAddress: 'dacs2:composite:01J8N4YV7YVYQ4DB7M8TXXXXXX:seller' });
  const next = { stage: 'broadcast-started', hash: other.hash, signedTransaction: other.tx, nonce: 1 };
  v.source.rows.set(v.lane, next);
  assert.equal((await v.read()).status, 'never-dispatched');
  assert.deepEqual(await v.source.get(v.lane), next);
  assert.equal(await reserved(), true);
  assert.equal((await held()).write.hash, next.hash);
});

test('each interrupted save leaves a repeatable end for the same Vet', async () => {
  for (const stop of ['mark', 'intent', 'approval', 'publication']) {
    const v = await withheldVet();
    let interrupted = false;
    const after = point => {
      if (point !== stop || interrupted) return;
      interrupted = true;
      throw new Error('TEST restart');
    };
    const { put } = v.kept, save = v.source.put, release = v.publication.releaseRecordedUnsent;
    v.kept.put = async (key, value) => {
      await put(key, value);
      assert.equal(key, v.key);
      after(value.stage === 'retired' ? 'publication' : 'mark');
    };
    v.source.put = async (key, value) => { await save(key, value); assert.equal(key, v.transfer); after('intent'); };
    v.publication.releaseRecordedUnsent = async request => { await release(request); after('approval'); };
    await assert.rejects(v.read(), /TEST restart/);
    const marked = await v.kept.get(v.key);
    assert.equal(marked.vetClose.hash, v.hash);
    assert.equal(marked.stage === 'retired', stop === 'publication');
    const { report, reserved } = await walletState(v);
    assert.equal(reserved, stop !== 'publication');
    assert.equal(report.state, reserved ? 'held' : 'free');
    if (reserved) assert.deepEqual([report.write.hash, report.write.nonce, report.write.kind], [v.hash, 1, 'CompositeVerificationRecord']);
    assert.equal((await v.read()).status, 'never-dispatched');
    assert.equal((await v.kept.get(v.key)).stage, 'retired');
    assert.equal(await v.kept.get(v.wallet), null);
    assert.equal(await v.source.get(v.lane), null);
    assert.deepEqual([...v.released], [v.hash]);
  }
});

test('cleanup waits for consistent wallet, transport and approval records', async () => {
  for (const change of [
    v => { v.kept.rows.set(v.wallet, { stage: 'broadcast-started', hash: v.hash, signedTransaction: v.tx, included: true }); },
    v => { v.source.rows.set(v.transfer, { stage: 'observed', hash: v.hash, signedTransaction: v.tx }); },
    v => { v.kept.rows.get(v.key).stage = 'verified'; },
    v => { v.publication.retainedValidInVetMode = () => false; },
  ]) {
    const v = await withheldVet();
    change(v);
    assert.equal((await v.read()).status, 'indeterminate');
    assert.deepEqual([...v.source.writes, ...v.kept.writes, ...v.released], []);
  }
  const replacement = await withheldVet({ supersedes: { hash: 'b'.repeat(64) } });
  assert.equal((await replacement.read()).status, 'indeterminate');
  assert.deepEqual([...replacement.source.writes, ...replacement.kept.writes, ...replacement.released], []);
  const v = await withheldVet();
  v.publication.authenticate = async () => { throw new Error('TEST approval unavailable'); };
  await assert.rejects(v.read(), /approval unavailable/);
  assert.deepEqual([...v.source.writes, ...v.kept.writes, ...v.released], []);
});

test('a Vet stays held when its journals record confirmation, issue or recovery', async () => {
  for (const change of [
    v => v.kept.rows.set(v.wallet, { stage: 'broadcast-started', hash: v.hash, signedTransaction: v.tx }),
    v => v.kept.rows.set(v.wallet, { stage: 'broadcast-accepted', hash: v.hash }),
    v => v.kept.rows.set(v.wallet, { signedTransaction: { ...v.tx, hash: 'b'.repeat(64) } }),
    v => v.kept.rows.set(v.wallet, { approved: { logicalAddress: v.scope.vetAddresses.seller } }),
    v => v.source.rows.set(v.lane, { signedTransaction: v.tx }),
    v => v.source.rows.set('devnet/native-transfer/' + 'a'.repeat(64), { stage: 'failed', failure: { supersededByHash: v.hash } }),
    v => v.kept.rows.set('demo/artifact/other', { supersedes: { hash: v.hash } }),
    v => v.kept.rows.set('demo/recovery/' + v.hash, { stage: 'intent' }),
    v => { v.kept.rows.get(v.key).stage = 'rejected'; },
    v => { v.kept.rows.get(v.key).issuedAt = 0; },
    v => { v.kept.rows.get(v.key).error = 'broadcast_rejected'; },
    v => { v.kept.rows.get(v.key).error = 'confirm_rejected'; },
    v => { v.kept.rows.get(v.key).error = 'outcome_unknown'; },
    v => { v.kept.rows.get(v.key).error = 'wallet-answer-unbound'; },
    v => { v.kept.rows.get(v.key).signedTransaction = v.tx; },
    v => { v.publication.authenticate = async () => ({ request: { hash: v.hash }, confirmed: true }); },
  ]) {
    const v = await withheldVet();
    change(v);
    assert.equal((await v.read()).status, 'indeterminate', String(change));
    assert.deepEqual([...v.source.writes, ...v.kept.writes, ...v.released], []);
  }
});
