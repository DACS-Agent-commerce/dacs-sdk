import { windowDeployment } from './helpers/asked-line-deployment.mjs'; // Loaded before the wallet and the factory.
import { ARTIFACT_JOURNAL, COMPOSITION_JOURNAL, T0, jsonResponse, ok } from './helpers/seller-node-wallet-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { composedApprovalCalls, installFactoryStandIns } from './helpers/cli-start-factory-stand-ins.mjs';

installFactoryStandIns();
const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { approvalPaths, decisionRecord } = await import('../src/cli/approval-files.mjs');
const { publishFileExclusive } = await import('../src/devnet-demo/durable-file.mjs');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');

const { parsePolicyLedger } = await import('../src/devnet-demo/operator-approval.mjs');
const { vetDecisionHistory } = await import('../src/devnet-demo/unsigned-vet.mjs');
const { unsignedProofOf } = await import('../src/devnet-demo/retained-resume.mjs');
const { isProvenUnsignedAbsence } = await import('../src/dacs/native-dem-delivery-consumer.mjs');

const cuts = {
  fence: "OLD.state = 'running' AND NEW.state = 'compensating'",
  proof: "OLD.state = 'compensating' AND json_extract(NEW.record, '$.compensation.proof') IS NOT NULL AND NEW.state = 'compensating'",
  abort: "NEW.state = 'aborted' AND OLD.state = 'compensating'",
  cleanup: "OLD.state = 'aborted' AND json_extract(NEW.record, '$.cleanup.releasePending') = 0",
};

function admissionState(w, jobId) {
  const store = (work) => {
    const db = new Database(join(w.dataDirectory, 'transport', 'transport.sqlite'));
    try { return work(db); } finally { db.close(); }
  };
  const state = () => store((db) => {
    const row = JSON.parse(db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(jobId).record);
    const allocation = db.prepare('SELECT state, rev FROM kit_allocations WHERE jobId = ?').get(jobId);
    const owner = db.prepare('SELECT closed FROM kit_job_owners WHERE job = ?').get(jobId);
    return { row, allocation, closed: owner.closed };
  });
  return { store, state };
}

// `deployment` gives the node a listed build whose writes have a last block. The default node's writes have none.
async function refusal(t, cut = null, answer = 'declined', deployment = null) {
  let keys = 0;
  const approved = answer !== 'declined', lost = answer === 'lost';
  let losing = lost;
  const signed = Promise.withResolvers(), answerReady = Promise.withResolvers();
  const w = await purchaseWorld(t, { deployment,
    async onSigned() {
      if (losing) {
        losing = false;
        signed.resolve();
        await answerReady.promise;
        throw new Error('TEST no wallet answer');
      }
    },
    onInnerSign({ inTransaction }) { if (inTransaction) keys++; } });
  if (deployment) Object.assign(w.node, { version: '1.0.0-rc.35', room10: true });
  let running = await w.start();
  const jobId = running.buyer.newJobId(), ledger = join(w.dataDirectory, 'seller-approvals.jsonl');
  const { store, state } = admissionState(w, jobId);
  let held;
  w.manual.answer = () => {
    held = state().allocation;
    if (approved && !lost) w.node.reply = row => {
      if (row.body?.params?.[0]?.message === 'getNetworkInfo') return jsonResponse({ result: 500, response: null, require_reply: false, extra: '' });
    };
    return approved;
  };
  if (cut) store((db) => db.exec(`CREATE TRIGGER stop_save BEFORE UPDATE ON kit_context_admissions WHEN ${cuts[cut]}
    BEGIN SELECT RAISE(ABORT, 'TEST interrupted save'); END`));
  const refused = assert.rejects(running.buyer.admit(jobId), /context request was refused: 503/);
  if (lost) {
    await Promise.race([signed.promise, refused]);
    try {
      assert.equal(state().row.state, 'running');
      assert.deepEqual(state().allocation, held);
      assert.equal(w.ledger().lines.at(-1).format, 'dacs-node2-seller-policy-wallet-asked/v1');
    } finally { answerReady.resolve(); }
  }
  await refused;
  w.node.reply = null;
  assert.equal(held.state, 'live');
  const counts = () => {
    const { lines } = w.ledger();
    assert.deepEqual({ keys, signatures: w.signatures.length, confirms: w.node.confirms.length, sends: w.node.broadcasts.length,
      asks: w.manual.asked.length, holds: lines.filter(line => line.policyReason === 'seller-record-missing').length,
      ends: lines.filter(line => line.outcome === 'released').map(line => line.reason) },
    { keys: Number(lost), signatures: Number(lost), confirms: 0, sends: 0, asks: 1, holds: 1,
      ends: lost ? [] : [approved ? 'wallet-released' : 'manual-declined'] });
  };
  const aborted = () => {
    const { row, allocation, closed } = state();
    assert.equal(row.state, 'aborted');
    assert.equal(row.compensation.proof, 'no-effect');
    assert.equal(row.cleanup.releasePending, false);
    assert.deepEqual([allocation, closed], [{ state: 'released', rev: held.rev + 1 }, 1]);
    counts();
  };
  const resume = () => store((db) => db.exec('DROP TRIGGER stop_save'));
  const restart = async (edit = () => {}) => { await running.close(); await edit(); running = await w.start(); };
  const heldAgain = async () => {
    assert.deepEqual(await running.abortJob(jobId), { code: 'compensating' });
    assert.deepEqual(state().allocation, held);
  };
  const refusedAgain = () => assert.rejects(running.buyer.admit(jobId), /refused/);
  const repeat = async () => {
    const [ask] = w.manual.asked;
    const path = join(approvalPaths(w.dataDirectory).decisions, `${ask.approvalId}.json`);
    await publishFileExclusive(path, JSON.stringify(decisionRecord({ ...ask, decision: 'approve', decidedAt: Date.now() })));
    await refusedAgain();
    assert.deepEqual(await running.abortJob(jobId), { code: 'aborted' });
    aborted();
  };
  // Another order's start on the same running host.
  const startAnother = () => running.buyer.admit(running.buyer.newJobId());
  return { w, ledger, state, resume, restart, heldAgain, aborted, repeat, refusedAgain, counts, startAnother };
}

for (const answer of ['declined', 'released']) {
  test(`a ${answer} first Vet write closes the admission and returns its allocation once before the start answers`, async t => {
    const f = await refusal(t, null, answer);
    f.aborted();
    await f.restart();
    await f.repeat();
  });

  for (const cut of Object.keys(cuts)) test(`a ${answer} first Vet write recovers across the ${cut} save`, async t => {
    const f = await refusal(t, cut, answer);
    const { row } = f.state();
    assert.equal(row.state, cut === 'fence' ? 'running' : cut === 'cleanup' ? 'aborted' : 'compensating');
    if (cut === 'abort') assert.equal(row.compensation.proof, 'no-effect');
    if (cut === 'cleanup') assert.equal(row.cleanup.releasePending, true);
    await f.restart(f.resume);
    f.aborted();
    await f.repeat();
  });
}

test('cleanup reads the ledger again after saving the proof and waits for every operator question to end', async t => {
  const f = await refusal(t, 'abort');
  assert.equal(f.state().row.compensation.proof, 'no-effect');
  f.resume();
  const saved = readFileSync(f.ledger), { lines } = f.w.ledger();
  rmSync(f.ledger);
  await f.heldAgain();
  for (const text of ['TEST unreadable\n', JSON.stringify(lines.find(line => line.policyReason === 'seller-record-missing')) + '\n', lines.slice(0, -1).map(line => JSON.stringify(line)).join('\n') + '\n']) {
    writeFileSync(f.ledger, text, { mode: 0o600 });
    await f.heldAgain();
  }
  writeFileSync(f.ledger, saved);
  await f.restart();
  f.aborted();
});

for (const [name, file] of [['second intent', ARTIFACT_JOURNAL], ['wallet signature', ARTIFACT_JOURNAL], ['source signature', COMPOSITION_JOURNAL]]) {
  test(`a saved proof waits for fresh evidence after restart with a ${name}`, async t => {
    const f = await refusal(t, 'abort');
    const address = f.state().row.vetAddresses.seller;
    assert.equal(f.state().row.compensation.proof, 'no-effect');
    await f.restart(async () => {
      f.resume();
      const open = name => openDurableWalletJournal({ path: join(f.w.dataDirectory, name), mode: 'open' });
      const artifacts = open(ARTIFACT_JOURNAL);
      let intent;
      try { [, intent] = (await artifacts.entries()).find(([, row]) => row.input?.logicalAddress === address); }
      finally { artifacts.close(); }
      const journal = open(file);
      try {
        if (name === 'second intent') await journal.put('demo/artifact/second', intent);
        else await journal.put('demo/wallet/earlier', { stage: 'signed', hash: 'a'.repeat(64), signedTransaction: intent.transaction });
      } finally { journal.close(); }
    });
    await f.heldAgain();
    f.counts();
  });
}

test('an approved Vet write needs its own closed reservation and the versioned wallet check on every read', async t => {
  const f = await refusal(t, 'abort', 'released');
  assert.equal(f.state().row.compensation.proof, 'no-effect');
  f.resume();
  const saved = readFileSync(f.ledger), { lines } = f.w.ledger();
  const end = lines.at(-1), sign = lines.at(-2), other = '00000000-0000-4000-8000-000000000001';
  assert.equal(sign.vetAskVersion, 1);
  assert.equal(sign.reservationId, end.reservationId);
  const asked = { format: 'dacs-node2-seller-policy-wallet-asked/v1', approvalHash: sign.approvalHash,
    reservationId: sign.reservationId, recordedAt: sign.recordedAt };
  for (const tail of [[sign], [sign, { ...end, attemptId: other }], [sign, { ...end, reservationId: other }],
    [sign, { ...end, approvalHash: '0'.repeat(64) }], [{ ...sign, operationId: 'other' }, end],
    [{ ...sign, vetAskVersion: undefined }, end], [sign, asked, end]]) {
    writeFileSync(f.ledger, [...lines.slice(0, -2), ...tail].map(line => JSON.stringify(line)).join('\n') + '\n');
    await f.heldAgain();
  }
  writeFileSync(f.ledger, saved);
  await f.restart();
  f.aborted();
});

test('an unanswered question alone ends the order; a saved approval beside it, or an unreadable or older ledger, keeps the order held', async t => {
  const f = await refusal(t, 'proof', 'released'), { lines, rows: entries } = f.w.ledger(), { w } = f;
  assert.deepEqual([f.state().row.state, f.state().row.compensation.proof], ['compensating', null]);
  f.resume();
  const at = lines.findIndex(line => line.policyReason === 'seller-record-missing'), question = lines.slice(0, at + 1);
  const [approved, authorization] = lines.slice(at + 1);
  const sign = entries.find(row => row.reservationId === authorization.reservationId);
  assert.deepEqual([approved.decision, sign.signAuthorized], ['approved', true]);
  const save = rows => writeFileSync(f.ledger, rows.map(line => JSON.stringify(line)).join('\n') + '\n');
  const effects = () => [w.signatures.length, w.node.confirms.length, w.node.broadcasts.length, w.manual.asked.length];
  for (const rows of [[...question, approved], [...question, approved, authorization], [...lines.slice(0, at), { ...lines[at], attemptId: undefined }]]) {
    save(rows);
    await f.heldAgain();
  }
  writeFileSync(f.ledger, 'TEST unreadable\n');
  await f.heldAgain();
  save([...question, approved]);
  for (let start = 0; start < 2; start++) {
    await f.restart();
    await f.heldAgain();
  }
  assert.deepEqual(effects(), [0, 0, 0, 1]);
  await f.restart(() => save(question));
  assert.equal(f.state().row.state, 'aborted');
  assert.equal(f.state().row.compensation.proof, 'no-effect');
  assert.equal(f.state().allocation.state, 'released');
  assert.deepEqual([effects(), w.ledger().lines.length], [[0, 0, 0, 1], question.length]);
});

test('first Vet refusals give unsigned proof only for readable Vet writes without an operator question', async () => {
  const jobId = '01J8N4YV7YVYQ4DB7M8TWWWWWW', logicalAddress = `dacs2:composite:${jobId}:seller`;
  const artifactKind = 'CompositeVerificationRecord', key = 'demo/artifact/first', writer = 'seller';
  const input = { logicalAddress, artifactKind, writer };
  const intent = { input, stage: 'intent', signatureDomain: { activated: false, chainId: null } };
  const proofFor = async (policyReason, kind) => {
    const requestBytes = JSON.stringify({ content: { jobId, logicalAddress, artifactKind: kind } });
    const line = { format: 'dacs-node2-operator-approval-evidence/v1', approvalMode: 'policy', decision: 'rejected',
      policyReason, requestBytes, approvalHash: createHash('sha256').update(requestBytes).digest('hex') };
    const ledger = parsePolicyLedger(JSON.stringify(line) + '\n');
    const history = vetDecisionHistory(ledger, logicalAddress, true, () => true, () => {});
    const anchor = {
      claim: writer, keyFor: () => key,
      journal: { withWalletLock: (_, read) => read(), get: () => intent },
      retainedValidInVetMode: () => true, signedNothing: () => true, hasOperationHistory: () => false,
      approvedCreateRequests: () => history,
      snapshot: () => ({ sourceRows: [], walletRows: [[key, intent]], classify: () => 'unsigned' }),
    };
    const proof = await unsignedProofOf(anchor, input, () => true);
    if (proof === null) assert.deepEqual([history[0].pending, history[0].vetEnd], [true, null]);
    return proof;
  };
  assert.equal(await proofFor('seller-record-missing', artifactKind), null);
  for (const kind of [undefined, {}, 'unknown']) {
    assert.equal(await proofFor('seller-record-missing', kind), null);
    assert.equal(await proofFor('hourly-write-limit', kind), null);
  }
  for (const reason of ['hourly-write-limit', 'hourly-dem-limit']) {
    assert.ok(isProvenUnsignedAbsence(await proofFor(reason, artifactKind)), reason);
  }
});

for (const [reason, limits] of [
  ['hourly-write-limit', { maxWritesPerHour: 2 }],
  ['hourly-dem-limit', { maxTotalOsPerHour: '6000000000' }],
]) test(`${reason} on the first Vet write returns the allocation once across restart`, async t => {
  let keys = 0;
  const w = await purchaseWorld(t, {
    config: config => ({ ...config, sellerApproval: { mode: 'policy', maxWriteTotalOs: '3000000000', ...limits } }),
    onInnerSign({ inTransaction }) { if (inTransaction) keys++; },
  });
  const ledger = join(w.dataDirectory, 'seller-approvals.jsonl');
  let jobId, other, state, held;
  // Another order fills the hour as the approval is given the first Vet write, before the policy reads the ledger for its decision.
  composedApprovalCalls().replaceResult = approve => new Proxy(approve, { apply(target, self, args) {
    const content = args[0]?.content;
    if (!held && content?.jobId === jobId && content.artifactKind === 'CompositeVerificationRecord') {
      held = state().allocation;
      appendFileSync(ledger, JSON.stringify({ format: 'dacs-node2-seller-context-admission/v1', event: 'hold', holdId: 'other hold', jobId: other,
        effect: '0'.repeat(64), writes: 2, totalOs: '3000000000', recordedAt: T0 }) + '\n', { mode: 0o600 });
    }
    return Reflect.apply(target, self, args);
  } });
  t.after(() => { delete composedApprovalCalls().replaceResult; });
  const running = await w.start();
  jobId = running.buyer.newJobId(); other = running.buyer.newJobId();
  ({ state } = admissionState(w, jobId));
  await assert.rejects(running.buyer.admit(jobId), /context request was refused: 503/);
  assert.equal(held?.state, 'live');
  const check = () => {
    const { lines } = w.ledger();
    const refusals = lines.filter(line => line.policyReason);
    const filled = lines.findIndex(line => line.holdId === 'other hold');
    assert.ok(filled >= 0 && filled < lines.indexOf(refusals[0]), 'the hour is filled before the refusal');
    assert.deepEqual(refusals.map(line => [line.policyReason, line.decision, line.attemptId]), [[reason, 'rejected', undefined]]);
    const { content } = JSON.parse(refusals[0].requestBytes);
    assert.deepEqual([content.jobId, content.artifactKind], [jobId, 'CompositeVerificationRecord']);
    assert.deepEqual([keys, w.signatures.length, w.node.confirms.length, w.node.broadcasts.length, w.manual.asked.length], [0, 0, 0, 0, 0]);
    const { row, allocation, closed } = state();
    assert.deepEqual([allocation, closed], [{ state: 'released', rev: held.rev + 1 }, 1]);
    assert.equal(row.state, 'aborted');
    assert.equal(row.compensation.proof, 'no-effect');
    assert.equal(row.cleanup.releasePending, false);
    // The shipped host takes no context hold, so it has none to release.
    assert.deepEqual(['hold', 'release'].map(event => lines.filter(line => line.jobId === jobId && line.event === event).length), [0, 0]);
  };
  check();
  await running.close();
  await w.start();
  check();
});

test('an earlier operator question keeps its allocation across restart', async t => {
  const f = await refusal(t, 'proof', 'released'), { w } = f, { lines } = w.ledger();
  const at = lines.findIndex(line => line.policyReason === 'seller-record-missing');
  const question = { ...lines[at], attemptId: undefined };
  writeFileSync(f.ledger, [...lines.slice(0, at), question].map(line => JSON.stringify(line)).join('\n') + '\n');
  f.resume();
  await f.heldAgain();
  await f.restart();
  const { allocation } = f.state();
  assert.deepEqual([w.signatures.length, w.node.confirms.length, w.node.broadcasts.length, Number(allocation.state === 'released')], [0, 0, 0, 0]);
  await f.heldAgain();
});

test('a key call without a wallet answer keeps the admission and its holds through restart and replay', async t => {
  const f = await refusal(t, null, 'lost');
  assert.equal(f.state().row.state, 'compensating');
  assert.equal(f.state().row.compensation.proof, null);
  f.counts();
  await f.heldAgain();
  // What the seller has saved for the asked key: the admission without its retry notes, both holds and the write with its account number.
  const kept = async () => {
    let entries;
    await f.restart(async () => {
      const journal = openDurableWalletJournal({ path: join(f.w.dataDirectory, ARTIFACT_JOURNAL), mode: 'open' });
      try { entries = await journal.entries(); } finally { journal.close(); }
    });
    const { row: saved, allocation, closed } = f.state(), row = { ...saved, cleanup: undefined, rev: undefined }, { lines } = f.w.ledger();
    const writes = entries.filter(([, entry]) => entry.input?.logicalAddress === row.vetAddresses.seller);
    assert.equal(writes.length, 1);
    assert.equal(writes[0][1].transaction.content.nonce, f.w.signatures[0]);
    assert.deepEqual([row.state, allocation.state, closed], ['compensating', 'live', 0]);
    assert.equal(lines.filter(line => line.format === 'dacs-node2-seller-policy-wallet-asked/v1').length, 1);
    return { row, allocation, writes, ledger: readFileSync(f.ledger, 'utf8') };
  };
  const first = await kept();
  await f.refusedAgain();
  await f.heldAgain();
  f.counts();
  assert.deepEqual(await kept(), first);
  await f.refusedAgain();
  await f.heldAgain();
  f.counts();
});

test('the number of a Vet write whose key gave no answer is free for another order once the chain proves the write over, without a restart, and the first order stays held', async t => {
  const f = await refusal(t, null, 'lost', windowDeployment(t)), { node } = f.w, { intercept } = node, [number] = f.w.signatures;
  // The key was asked at block 1, so block 12 closes the line and block 28 proves it over.
  let head = 1;
  node.intercept = async row => (row.body?.params?.[0]?.message === 'getLastBlockNumber' ? jsonResponse(ok(head)) : intercept(row));
  const line = () => f.w.ledger().rows.find(row => row.walletAsked && row.request.content.nonce === number && row.jobId === f.state().row.jobId);
  for (head of [1, 12, 27]) {
    await assert.rejects(f.startAnother(), /context request was refused: 503/);
    assert.deepEqual([line().outcome, f.w.signatures.length, node.broadcasts.length], [null, 1, 0], `block ${head}`);
  }
  head = 28;
  await f.startAnother();
  assert.equal(line().outcome, 'released');
  assert.equal(f.w.signatures[1], number);
  assert.ok(node.broadcasts.every(tx => tx.content.data[1].metadata.logicalAddress !== f.state().row.vetAddresses.seller), 'the first write is never sent');
  await f.heldAgain();
});
