import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { includedInBlock } from '@kynesyslabs/dacs/substrate';
import { releaseNetworkInfo } from './helpers/network-info.mjs';
import { failedAgreementReads, readFailedAgreement, releaseFailedAgreement } from '../src/wallet/failed-agreement-create.mjs';
import { finishFailedAgreement } from '../src/dacs/failed-agreement.mjs';
import { withCheckedOperationHistory, nativeWalletLaneKey } from '../src/wallet/effect-history-public.mjs';
import { registerDurableJournal } from '../src/wallet/journal-identity.mjs';
import { createWalletLaneView, keyCallLane, walletLane, walletLaneKey } from '../src/wallet/wallet-lane.mjs';
import { createKeyRows } from '../src/wallet/create-key-row.mjs';
import { sendRequest } from '../src/dacs/agreement-create-delivery.mjs';
import { closeUncalledCreate } from '../src/dacs/uncalled-create.mjs';
import { buildStorageProgramCreatePayload, communityProgramName, deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';

const hash = value => sha256Hex(canonicalize(value));
const pins = { network: 'testnet', chainIdentity: '0x' + '1'.repeat(64) };
const address = '0x' + '2'.repeat(64), lane = nativeWalletLaneKey(pins, address);
const operationId = 'order', journalId = 'test-journal', requestId = 'taken-once';

// Only snapshots and lock tokens. No file, purchase service, wallet provider or transport.
function handle(rows) {
  const owners = new Map();
  const journal = {
    journalId,
    entries: async () => structuredClone([...rows]),
    get: async key => structuredClone(rows.get(key)),
    async withWalletLock(key, work) {
      assert.ok(!owners.has(key));
      const owner = {};
      owners.set(key, owner);
      try { return await work(owner); } finally { owners.delete(key); }
    },
    async withOwnedOrAcquiredLane(key, work, { owner } = {}) {
      if (!owner) return journal.withWalletLock(key, work);
      if (owners.get(key) !== owner) throw Error('lost owner');
      return work(owner);
    },
  };
  registerDurableJournal(journal, { maxKeyBytes: 4096, walletEntries: () => [...rows] });
  return { journal, lose: () => owners.clear() };
}

function fixture(logicalAddress = 'order-agreement', operationId = 'order', requestId = 'taken-once', binding, programNameFor = communityProgramName) {
  const nonce = 7, writer = 'did:demos:agent:' + address.slice(2);
  const scope = canonicalize(['https://example.invalid', pins.chainIdentity, 'binding']);
  const programName = programNameFor(logicalAddress), nativeAddress = deriveStorageAddress(address, programName, nonce);
  const artifact = { artifactType: 'Agreement', jobId: operationId === 'order' ? 'job' : operationId }, envelopeHash = hash(artifact);
  const payload = buildStorageProgramCreatePayload({ from: address, storageAddress: nativeAddress, programName,
    logicalAddress, signedListing: artifact, nonce, timestamp: 1 });
  Object.assign(payload.content, pins, { from_ed25519_address: address });
  const planId = hash([scope, writer, logicalAddress]);
  const plan = { stage: 'handoff-issued', handoffMark: 1, authorizationProfile: 'embedded-storage-anchor-create',
    planId, scope, writer, owner: address, logicalAddress, nativeAddress, programName, nonce,
    payload, artifactKind: 'Agreement', artifact, hash: contentHash(artifact), envelopeHash };
  if (binding) {
    plan.metadata = { logicalAddress, artifactKind: 'Agreement', networkBinding: binding };
    payload.content.data[1].metadata = structuredClone(plan.metadata);
  }
  const create = { kind: 'devnet-agreement-storage-create', profile: 'devnet-agreement', network: pins.network,
    owner: writer, artifactKind: 'Agreement', jobId: artifact.jobId, logicalAddress, contentHash: plan.hash, envelopeHash, transaction: payload };
  const requestHash = hash(create), originalRequestHash = hash({ method: 'sendTransaction', params: [create] });
  const expected = { accountId: 'buyer', operationId, walletJournalId: journalId, network: pins.network,
    wallet: address, nonce, logicalAddress, requestHash, originalRequestHash };
  plan.agreementClaim = hash([expected.accountId, operationId, journalId, requestHash, originalRequestHash, plan]);
  const direct = keyCallLane({ ...pins, address, nativeAddress });
  const key = walletLaneKey(direct), planKey = 'sr2/adapter/' + planId;
  const row = { stage: 'request-taken', requestHash, nonce, requestId };
  const rows = new Map([[planKey, plan], [key, row]]);
  return { expected, plan, planKey, direct, key, row, rows };
}

const locked = (journal, work, scope = {}) => withCheckedOperationHistory({ journal, lane, operationId, ...scope }, work);
const proof = expected => ({ ...expected, stage: 'request-taken', keyMarked: false });
const read = (rows, expected, scope) => locked(handle(rows).journal, h => h.readTakenAgreement(expected), scope);

test('stop after take, before key entry: the locked reader proves exactly the saved request and writes nothing', async () => {
  const { rows, expected } = fixture(), before = structuredClone(rows);
  await locked(handle(rows).journal, async history => {
    assert.equal(typeof history.readTakenAgreement, 'function');
    assert.deepEqual(history.records, []);
    assert.deepEqual(await history.readTakenAgreement({ ...expected }), proof(expected));
    assert.deepEqual(await history.readChecked(), []);
  });
  assert.deepEqual(rows, before);
});

test('empty dispatch history, a row alone, an unbound plan or an incomplete question proves nothing', async () => {
  const { rows, planKey, key, expected, plan } = fixture();
  for (const partial of [new Map(), new Map([[planKey, plan]]), new Map([[key, rows.get(key)]])]) {
    assert.equal(await read(partial, expected), null);
  }
  for (const field of Object.keys(expected)) {
    const changed = { ...expected, [field]: field === 'nonce' ? 8 : field.endsWith('Hash') ? 'a'.repeat(64) : 'other' };
    assert.equal(await read(rows, changed), null, field);
    delete changed[field];
    assert.equal(await read(rows, changed), null, field);
  }
  assert.equal(await read(rows, { ...expected, extra: true }), null);
  assert.equal(await read(rows, expected, { operationId: 'other' }), null);
  assert.equal(await read(rows, expected, { lane: nativeWalletLaneKey({ ...pins, chainIdentity: 'other' }, address) }), null);
  delete plan.agreementClaim;
  assert.equal(await read(rows, expected), null);
});

test('every recheck sees wrong hashes, calls, duplicate rows and competing copies, even under another operation', async () => {
  const { rows, row, plan, key, direct, expected } = fixture();
  await locked(handle(rows).journal, async ({ readTakenAgreement }) => {
    assert.deepEqual(await readTakenAgreement(expected), proof(expected));
    for (const changes of [{ requestHash: 'b'.repeat(64) }, { nonce: 8 }, { requestId: '' }, { hash: 'c'.repeat(64) },
      { stage: 'key-called' }, { stage: 'key-closed' }]) {
      rows.set(key, { ...row, ...changes });
      assert.equal(await readTakenAgreement(expected), null);
    }
    rows.set(key, row);
    const signedTransaction = { content: plan.payload.content };
    for (const [name, value] of [[direct, row], ['sr2/adapter/duplicate', plan],
      [walletLaneKey(keyCallLane({ ...pins, address, nativeAddress: 'other' })), { ...row, stage: 'key-called' }],
      [lane, { signedTransaction }], [walletLaneKey(walletLane({ ...pins, address })), { stage: 'uncertain' }],
      ['devnet/native-transfer/other', { signedTransaction }]]) {
      rows.set(name, value);
      assert.equal(await readTakenAgreement(expected), null, name);
      rows.delete(name);
    }
    const artifactHash = 'd'.repeat(64), name = 'eb/' + encodeURIComponent(lane) + '/' + artifactHash + '/p/signed';
    rows.set(name, { lane, artifactHash, operationId: 'other', kind: 'create', passId: 'p', state: 'signed',
      bytes: Buffer.from(JSON.stringify(signedTransaction)).toString('base64') });
    assert.equal(await readTakenAgreement(expected), null);
    rows.get(name).operationId = operationId;
    assert.equal(await readTakenAgreement(expected), null);
    rows.get(name).operationId = 'other';
    rows.get(name).bytes = 'unreadable';
    assert.equal(await readTakenAgreement(expected), null);
    rows.delete(name);
    plan.payload.content.to = 'different';
    assert.equal(await readTakenAgreement(expected), null);
  });
});

test('a leaked reader cannot reacquire the lane or answer after fencing', async () => {
  const { rows, expected } = fixture(), { journal, lose } = handle(rows);
  const escaped = await locked(journal, h => h.readTakenAgreement);
  assert.equal(typeof escaped, 'function');
  await assert.rejects(escaped(expected), { code: 'eb_history_unavailable' });
  await assert.rejects(locked(journal, async history => {
    lose();
    await assert.rejects(history.readTakenAgreement(expected), { code: 'eb_history_unavailable' });
  }), { code: 'eb_history_unavailable' });
});

test('own-wallet closure retains a positive take across restart, never from key-closed alone', async () => {
  const { rows, row, plan, key, expected } = fixture(), { journal } = handle(rows);
  const closed = { stage: 'key-closed', requestHash: row.requestHash };
  const taken = await locked(journal, async history => {
    assert.deepEqual(await history.readTakenAgreement(expected), proof(expected));
    return closeUncalledCreate({ plan, journal, sourceCapability: { pins, journal }, requestHash: row.requestHash,
      expected: canonicalize(row), record: (_plan, refused, _confirmed, matches) => refused && matches(),
      write: () => rows.set(key, closed) });
  });
  assert.equal(taken, requestId);
  assert.equal(await read(rows, expected), null);
  plan.stage = 'denied-unsigned';
  plan.retirement = { reason: 'purchase-ended-key-never-called' };
  assert.equal(await read(rows, expected), null);
  plan.retirement.takenRequestId = taken;
  assert.deepEqual(await read(structuredClone(rows), expected), proof(expected));
  plan.retirement.reason = 'purchase-ended-before-fetch';
  assert.equal(await read(rows, expected), null);
});

test('the same-journal claim blocks the plan gate until retirement, then one next plan holds it', async () => {
  const { rows, plan, key, expected, row } = fixture(), { journal } = handle(rows);
  const { planReaders } = await import('../src/dacs/sr2-plan.mjs');
  const plans = [plan];
  const { holders } = planReaders({ journal: { wallet: journal }, ownRecords: async () => plans,
    sourceCapability: { pins, journal } });
  assert.deepEqual(await holders(plan.writer), [plan]);
  await locked(journal, async history => {
    assert.equal(typeof history.readTakenAgreement, 'function');
    const { bindAgreementClaim } = await import('../src/wallet/taken-agreement.mjs');
    delete plan.agreementClaim;
    bindAgreementClaim(plan, expected, journal, handle(new Map()).journal);
    assert.equal(await history.readTakenAgreement(expected), null, 'a separate source cannot answer from one file');
    bindAgreementClaim(plan, expected, journal, journal);
    assert.deepEqual(await history.readTakenAgreement(expected), proof(expected));
    const takenRequestId = await closeUncalledCreate({ plan, journal, sourceCapability: { pins, journal },
      requestHash: row.requestHash, expected: canonicalize(row), record: (_plan, refused, _confirmed, matches) => refused && matches(),
      write: () => rows.set(key, { stage: 'key-closed', requestHash: row.requestHash }) });
    plan.stage = 'denied-unsigned';
    plan.retirement = { reason: 'purchase-ended-key-never-called', takenRequestId };
    assert.deepEqual(await history.readTakenAgreement(expected), proof(expected));
  });
  assert.deepEqual(await holders(plan.writer), []);
  const next = { stage: 'prepared', writer: plan.writer, logicalAddress: 'next' };
  plans.push(next);
  assert.deepEqual(await holders(plan.writer), [next]);
});

async function retire(a, stop = false, sourcePins = pins) {
  const { rows, planKey, key, row } = a, plan = structuredClone(rows.get(planKey));
  const { journal } = handle(rows), retirement = { reason: 'purchase-ended-key-never-called' };
  const id = await locked(journal, () => closeUncalledCreate({
    plan, journal, sourceCapability: { pins: sourcePins, journal }, requestHash: row.requestHash,
    expected: canonicalize(rows.get(key)), retirement,
    persist: next => rows.set(planKey, structuredClone(next)),
    record: (_plan, refused, _confirmed, matches) => refused && matches(),
    write() {
      rows.set(key, { stage: 'key-closed', requestHash: row.requestHash });
      if (stop) throw Error('stop after key close');
    },
  }));
  if (id) retirement.takenRequestId = id;
  rows.set(planKey, { ...plan, stage: 'denied-unsigned', retirement });
}

function successor(binding, programNameFor) {
  const b = fixture('next-agreement', 'next', 'next-take', binding, programNameFor);
  const prepared = structuredClone(b.plan);
  prepared.stage = 'prepared';
  delete prepared.agreementClaim;
  delete prepared.authorizationProfile;
  delete prepared.payload.content.network;
  delete prepared.payload.content.chainIdentity;
  const content = { ...b.plan.payload.content, reference_block: 10, gcr_edits: [{}, {}, {}, {}] };
  const contentJson = JSON.stringify(content), txHash = sha256Hex(contentJson);
  const tx = { content, hash: txHash, signature: { type: 'ed25519', data: 'a'.repeat(128) } };
  const called = { ...b.row, stage: 'key-called', hash: txHash, contentJson, referenceBlock: 10 };
  const bytes = JSON.stringify(tx), artifactHash = sha256Hex(bytes);
  const history = { lane, artifactHash, operationId: 'next', kind: 'create', passId: 'p' };
  if (binding) history.pinVersion = binding.pinVersion;
  const name = 'eb/' + encodeURIComponent(lane) + '/' + artifactHash + '/p/';
  const signed = { ...history, state: 'signed', bytes: Buffer.from(bytes).toString('base64') };
  const wallet = walletLaneKey(walletLane({ ...pins, address }));
  const issued = { ...b.plan, stage: 'authorization-issued', authorizedTransaction: tx, authorizationMessage: txHash };
  return { ...b, prepared, called, tx, history, name, signed, wallet, issued };
}

test('closed take stays provable through a second purchase at the same nonce, including reopen at every step', async () => {
  const a = fixture(), { rows, expected } = a, b = successor();
  // The slot survives updates at its old sequence. B's per-hash intent and signed history are new.
  const prevContent = { type: 'native', nonce: 6, to: 'previous' }, prevHash = sha256Hex(JSON.stringify(prevContent));
  rows.set(b.wallet, { hash: prevHash, nonce: 6, signedTransaction: { content: prevContent, hash: prevHash, signature: { type: 'ed25519', data: 'b'.repeat(128) } } });
  await retire(a);
  await locked(handle(rows).journal, async history => {
    const check = async step => {
      const snapshot = structuredClone(rows);
      assert.deepEqual(await history.readTakenAgreement(expected), proof(expected), step);
      assert.deepEqual(await read(structuredClone(rows), expected), proof(expected), step + ' reopened');
      assert.deepEqual(rows, snapshot);
    };
    await check('closed');
    rows.set(b.planKey, b.prepared);
    await check('prepared at identical timestamp');
    rows.set(b.planKey, b.plan);
    rows.set(b.key, b.row);
    await check('taken');
    rows.set(b.key, b.called);
    await check('called');
    rows.set(b.name + 'signed', b.signed);
    rows.set(b.name + 'broadcast-started', { ...b.history, state: 'broadcast-started' });
    rows.set(b.wallet, { stage: 'broadcast-started', hash: b.tx.hash, signedTransaction: b.tx,
      approved: { logicalAddress: b.plan.logicalAddress, transaction: b.plan.payload } });
    const intent = { stage: 'broadcast-started', hash: b.tx.hash, nonce: b.plan.nonce, signedTransaction: b.tx };
    rows.set(lane, intent);
    rows.set('devnet/native-transfer/' + b.tx.hash, intent);
    rows.set(b.planKey, b.issued);
    await check('sent');
    rows.set(b.name + 'confirmed', { ...b.history, state: 'confirmed' });
    rows.get(b.wallet).stage = 'broadcast-accepted';
    rows.set(b.planKey, { ...b.issued, stage: 'verified', transactionHash: b.tx.hash });
    await check('settled');
    for (const [key, row] of [
      [b.key, { ...b.called, requestId }], [b.key, { ...b.called, requestHash: expected.requestHash }],
      [b.key, { ...b.called, contentJson: JSON.stringify(a.plan.payload.content) }],
      [b.wallet, { ...rows.get(b.wallet), approved: { logicalAddress: a.plan.logicalAddress } }],
      [b.wallet, { ...rows.get(b.wallet), signedTransaction: a.plan.payload }],
      [b.name + 'signed', { ...b.signed, operationId }], [b.name + 'signed', { ...b.signed, bytes: 'unreadable' }],
      [b.name + 'signed', { ...b.signed, bytes: Buffer.from(JSON.stringify(a.plan.payload)).toString('base64') }],
      [lane, { ...intent, operationId }], [lane, { ...intent, requestHash: a.row.requestHash }],
      [b.planKey, { ...b.issued, nativeAddress: a.plan.nativeAddress }],
      [b.planKey, { ...b.issued, logicalAddress: a.plan.logicalAddress }],
    ]) assert.equal(await read(new Map(rows).set(key, row), expected), null, key);
    for (const key of [b.key, b.planKey, b.name + 'signed']) {
      const missing = new Map(rows);
      missing.delete(key);
      assert.equal(await read(missing, expected), null, key);
    }
  });
});

test('same-number evidence needs a distinct plan first saved after closure, even with a later clock', async () => {
  const a = fixture(), b = successor();
  await retire(a);
  const later = new Map(a.rows).set(b.planKey, b.prepared);
  assert.deepEqual(await read(later, a.expected), proof(a.expected));
  const legacy = structuredClone(later);
  legacy.get(a.planKey).retirement = { reason: 'purchase-ended-key-never-called', takenRequestId: requestId };
  assert.equal(await read(legacy, a.expected), null);
  const damaged = structuredClone(later);
  damaged.get(a.planKey).retirement.closedPrefix.digest = '0'.repeat(64);
  assert.equal(await read(damaged, a.expected), null);
  const overlap = fixture();
  b.prepared.payload.content.timestamp = 9999;
  overlap.rows.set(b.planKey, b.prepared);
  await retire(overlap);
  overlap.rows.set(b.planKey, b.plan);
  overlap.rows.set(b.key, b.row);
  assert.equal(await read(overlap.rows, overlap.expected), null);
  for (const [key, row] of [[b.key, b.called], [b.name + 'signed', b.signed], [b.wallet, { signedTransaction: b.tx }]]) {
    assert.equal(await read(new Map(a.rows).set(key, row), a.expected), null);
  }
  const earlier = fixture();
  earlier.rows = new Map([[b.planKey, b.prepared], ...earlier.rows]);
  await retire(earlier);
  assert.equal(await read(earlier.rows, earlier.expected), null);
});

test('a key-never-called close still needs the exact request and the take saved on the plan', async () => {
  const a = fixture();
  const closed = { stage: 'key-closed', requestHash: a.row.requestHash, reason: 'key-never-called' };
  a.rows.set(a.key, closed);
  assert.equal(await read(a.rows, a.expected), null);
  a.plan.pendingTakenRequestId = requestId;
  assert.deepEqual(await read(a.rows, a.expected), proof(a.expected));
  for (const change of [{ reason: 'unknown' }, { requestHash: '0'.repeat(64) }, { extra: true }]) {
    a.rows.set(a.key, { ...closed, ...change });
    assert.equal(await read(a.rows, a.expected), null);
  }
});

test('stop after key close retains the take ID in the still-issued plan for retry', async () => {
  const a = fixture();
  await assert.rejects(retire(a, true), /stop after key close/);
  const pending = a.rows.get(a.planKey);
  assert.equal(pending.stage, 'handoff-issued');
  assert.equal(pending.pendingTakenRequestId, requestId);
  assert.deepEqual(await read(structuredClone(a.rows), a.expected), proof(a.expected));
  a.rows = structuredClone(a.rows);
  await retire(a);
  assert.equal(a.rows.get(a.planKey).retirement.takenRequestId, requestId);
  assert.deepEqual(await read(a.rows, a.expected), proof(a.expected));
});

test('a replaced take becomes provable after close only with its newly saved ID', async () => {
  const a = fixture('order-agreement', operationId, 'retaken');
  a.plan.pendingTakenRequestId = requestId;
  await recheck(a, null);
  const { journal } = handle(a.rows);
  await assert.rejects(locked(journal, () => closeUncalledCreate({
    plan: a.plan, journal, sourceCapability: { pins, journal }, requestHash: a.row.requestHash,
    expected: canonicalize(a.row), record: (_plan, refused, _confirmed, matches) => refused && matches(),
    write: () => assert.fail('cannot close over a stale ID without saving its replacement'),
  })), { code: 'agreement_handoff_issued' });
  await assert.rejects(retire(a, true), /stop after key close/);
  assert.equal(a.rows.get(a.planKey).pendingTakenRequestId, 'retaken');
  assert.deepEqual(a.rows.get(a.key), { stage: 'key-closed', requestHash: a.row.requestHash });
  await recheck(a);
  a.rows = structuredClone(a.rows);
  await retire(a);
  assert.equal(a.rows.get(a.planKey).retirement.takenRequestId, 'retaken');
  await recheck(a);
});

test('retirement cannot overwrite a malformed pending ID or close the take', async () => {
  const a = fixture();
  for (const value of ['', null, 1]) {
    a.plan.pendingTakenRequestId = value;
    const before = structuredClone(a.rows);
    await assert.rejects(retire(a), { code: 'agreement_handoff_issued' });
    assert.deepEqual(a.rows, before);
  }
});

const binding = { ...pins, pinVersion: 'test-pin' };
const order = () => fixture('order-agreement', operationId, requestId, binding);
const cancelled = b => ({ ...b.prepared, stage: 'denied-unsigned', retirement: { reason: 'purchase-ended-before-handoff' } });

async function recheck(a, answer = proof(a.expected)) {
  const snapshot = structuredClone(a.rows);
  await locked(handle(a.rows).journal, async history => {
    assert.deepEqual(await history.readTakenAgreement(a.expected), answer, 'original handle');
  });
  assert.deepEqual(await read(structuredClone(a.rows), a.expected), answer, 'reopened');
  assert.deepEqual(a.rows, snapshot);
}

test('B cancelled before handoff needs the exact unsigned end, without a key row', async () => {
  const a = order(), b = successor(binding);
  await retire(a);
  a.rows.set(b.planKey, cancelled(b));
  await recheck(a);
  a.rows.set(b.key, b.row);
  await recheck(a, null);
  a.rows.delete(b.key);
  a.rows.get(b.planKey).metadata = {};
  await recheck(a, null);
});

for (const reason of ['purchase-ended-key-never-called', 'purchase-ended-before-fetch',
  'refused-before-signature', 'explicit-wallet-denial-without-signed-record']) {
  test('B closed without a take ID needs its own closed request and release proof, ' + reason, async () => {
    const a = order(), b = successor(binding);
    await retire(a);
    const retirement = { reason };
    if (reason.includes('refused') || reason.includes('denial')) retirement.observedAccountNonce = b.plan.nonce - 1;
    a.rows.set(b.planKey, { ...b.plan, stage: 'denied-unsigned', retirement });
    a.rows.set(b.key, { stage: 'key-closed', requestHash: b.row.requestHash });
    await recheck(a);
    retirement.takenRequestId = requestId;
    await recheck(a, null);
    delete retirement.takenRequestId;
    if ('observedAccountNonce' in retirement) {
      retirement.observedAccountNonce++;
      await recheck(a, null);
    }
    a.rows.get(b.key).requestHash = a.expected.requestHash;
    await recheck(a, null);
    a.rows.delete(b.key);
    await recheck(a, null);
  });
}

test('A stays provable when B failed in its own confirmed block and used the number, including retry and reopen', async () => {
  const a = order(), b = successor(binding, logicalToStorageProgramName);
  await retire(a);
  const { rows } = a, { journal } = handle(rows);
  const { hash } = b.tx, { nonce, logicalAddress } = b.issued, { requestHash } = b.called;
  const key = 'devnet/native-transfer/' + hash;
  const connection = { ...binding, endpoint: 'https://example.invalid', connectionId: 'bound' };
  const sent = { stage: 'broadcast-accepted', hash, nonce, networkBinding: connection, signedTransaction: b.tx };
  const save = (k, row) => rows.set(k, structuredClone(row));
  save(b.planKey, b.issued);
  save(b.key, b.called);
  save(b.name + 'signed', b.signed);
  for (const k of [b.wallet, key, lane]) save(k, sent);

  const block = { number: 12, status: 'confirmed', hash: '4'.repeat(64), content: { ordered_transactions: [hash] } };
  const reads = {
    journal, pins: connection, binding: connection, kept: true, context: () => connection, recover: () => connection,
    checkRoute: async () => reads.context().connectionId,
    readStatus: h => h === hash && { state: 'failed', blockNumber: block.number },
    failedInBlock: status => status.state === 'failed' && status.blockNumber === block.number,
    node(message, data) {
      if (message === 'getNetworkInfo') return releaseNetworkInfo();
      if (message === 'getTxByHash' && data.hash === hash) return { ...b.tx, status: 'failed', blockNumber: block.number };
      if (message === 'searchStoragePrograms') return [];
      assert.fail(message);
    },
    failedStorageWrite(h, row, _binding, status, body, kept, noteBlock) {
      assert.ok(kept && h === body.hash && h === row.hash && includedInBlock(block, h, status.blockNumber));
      noteBlock(block);
      return { disposition: 'failed' };
    },
    fetchImpl: async () => new Response('{}', { status: 404 }), timeoutMs: 1000,
    saveIntent: row => save(key, row), saveLane: row => save(lane, row),
    closeUnrun: () => assert.fail('a counted failure needs no closing window'),
  };
  const release = order => releaseFailedAgreement(order, { ...reads, row: rows.get(key), latest: rows.get(lane) });
  await finishFailedAgreement({
    input: { artifactKind: 'Agreement', logicalAddress, receiptContentHash: b.plan.hash },
    claim: { ...b.issued, agreementHash: b.plan.hash, requestHash }, journal, key: b.wallet,
    source: { journal, pins: connection, binding: ({ writeProof }) => release(failedAgreementReads.get(writeProof)) },
    adapterJournal: { get: () => journal.get(b.planKey), put: plan => save(b.planKey, plan) },
    exactPut: save, requestHash: () => requestHash, retained: () => ({ plan: b.issued, signedProjection: b.tx }),
    result: (status, details) => ({ status, ...details }),
  });
  const failure = { blockNumber: block.number, blockHash: block.hash, nonceFence: nonce - 1, usedByFailure: true };
  assert.deepEqual(rows.get(key).closing, { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: null });
  assert.deepEqual(rows.get(key).failure, failure);
  assert.deepEqual(rows.get(b.planKey).failure, failure);
  const saved = structuredClone(rows);
  const check = () => locked(journal, history => history.readTakenAgreement(a.expected));
  const first = await check();
  assert.deepEqual((await release({ plan: b.issued, journal, requestHash })).failure, failure);
  assert.deepEqual((await readFailedAgreement(rows.get(key), reads)).failure, failure);
  const repeat = await check();
  const reopened = await read(new Map(JSON.parse(JSON.stringify([...rows]))), a.expected);
  assert.deepEqual(rows, saved);
  assert.deepEqual([first, repeat, reopened], Array(3).fill(proof(a.expected)));

  for (const change of [
    intent => { delete intent.closing.build; },
    intent => { intent.closing.build = 'unknown'; },
    intent => { intent.closing.build = '0.9.8'; },
    intent => { delete intent.closing.block; },
    intent => { intent.hash = 'f'.repeat(64); },
    intent => { intent.failure.blockHash = 'f'.repeat(64); },
    (intent, plan) => { delete intent.failure.blockNumber; delete plan.failure.blockNumber; },
    (intent, plan) => { delete intent.failure.blockHash; delete plan.failure.blockHash; },
    (intent, plan) => { intent.failure.usedByFailure = plan.failure.usedByFailure = false; },
  ]) {
    const copy = structuredClone(rows);
    change(copy.get(key), copy.get(b.planKey));
    await recheck({ ...a, rows: copy }, null);
  }
});

function signedEnd(b, failed) {
  const { hash } = b.tx, { nonce } = b.plan;
  const closing = { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number: 21, hash: '3'.repeat(64) } };
  const failure = { nonceFence: nonce - 1, blockNumber: 21 };
  const intent = { stage: 'failed', hash, nonce, networkBinding: binding, signedTransaction: b.tx, failure, closing };
  const call = { ...b.called };
  if (failed) {
    Object.assign(failure, { blockNumber: 12, blockHash: '4'.repeat(64), usedByFailure: false });
    call.closing = { ...closing, proof: { numberUsedBy: null, sameLogicalAddress: false } };
  }
  const plan = failed ? { ...b.issued, stage: 'failed', transactionHash: hash, failure: structuredClone(failure) }
    : { ...b.issued, stage: 'never-included', retirement: { reason: 'signed-create-ended', proof: { hash, nonce, neverExecuted: true } } };
  const key = 'devnet/native-transfer/' + hash;
  const rows = new Map([[b.planKey, plan], [b.key, call], [b.name + 'signed', b.signed],
    [key, intent], [lane, structuredClone(intent)], ...(failed ? [[b.wallet, { hash, signedTransaction: b.tx }]] : [])]);
  return { rows, intent, key, plan };
}

for (const failed of [false, true]) {
  test('B signed ' + (failed ? 'and included but failed' : 'and never included') + ' needs its full matching saved proof', async () => {
    const a = order(), b = successor(binding);
    await retire(a);
    const end = signedEnd(b, failed);
    a.rows = new Map([...a.rows, ...end.rows]);
    await recheck(a);
    for (const change of [
      intent => { delete intent.closing; },
      intent => { intent.closing.build = 'unknown'; },
      intent => { intent.closing.block.number--; },
      intent => { intent.hash = 'f'.repeat(64); },
      intent => { intent.networkBinding = { ...binding, pinVersion: 'wrong' }; },
      intent => { intent.operationId = operationId; },
      intent => { intent.failure.nonceFence++; },
    ]) {
      const rows = structuredClone(a.rows);
      change(rows.get(end.key));
      await recheck({ ...a, rows }, null);
    }
    for (const key of [end.key, b.key, b.name + 'signed']) {
      const rows = new Map(a.rows);
      rows.delete(key);
      await recheck({ ...a, rows }, null);
    }
    const named = structuredClone(a.rows);
    named.get(lane).approved = { logicalAddress: b.plan.logicalAddress, transaction: b.plan.payload, requestId };
    await recheck({ ...a, rows: named }, null);
    if (failed) {
      // The key call still proves the number unused, contradicting the edited failure.
      end.intent.failure.usedByFailure = end.plan.failure.usedByFailure = true;
      end.intent.closing.block = null;
      await recheck(a, null);
    } else {
      delete end.plan.authorizedTransaction;
      await recheck(a);
      end.plan.retirement.proof.hash = 'f'.repeat(64);
      await recheck(a, null);
      // A call with no saved signed bytes has a different release proof.
      const earlier = order();
      await retire(earlier);
      const proof = { numberUsedBy: null, sameLogicalAddress: false };
      const closing = { ...end.intent.closing, proof };
      earlier.rows.set(b.planKey, { ...b.plan, stage: 'never-included', retirement: { reason: 'key-call-ended', proof } });
      earlier.rows.set(b.key, { ...b.called, closing });
      await recheck(earlier);
      closing.build = 'unknown';
      await recheck(earlier, null);
    }
  });
}

// Use the real scoped take. No key is opened and the provider is never entered.
async function takeAfter(earlier) {
  const a = order();
  a.rows = new Map([...earlier, [a.planKey, a.plan]]);
  const { journal } = handle(a.rows);
  journal.put = async (key, value) => a.rows.set(key, structuredClone(value));
  const copy = sendRequest(pins.network, a.plan, 'devnet-agreement-storage-create',
    { contentHash: a.plan.hash, envelopeHash: a.plan.envelopeHash, unsignedTransaction: a.plan.payload });
  const calls = createKeyRows({ pins: binding, journal }, code => Error(code), value => value == null ? null : canonicalize(value));
  await calls.takeRow({ copy }, createWalletLaneView({ journal }), a.plan.payload.content);
  a.row = a.rows.get(a.key);
  assert.equal(a.row.requestHash, a.expected.requestHash);
  return a;
}

test('E cancelled before the take survives A retirement, but identical cancellation after the take stays held', async () => {
  const e = successor(binding), end = cancelled(e);
  const a = await takeAfter([[e.planKey, end]]);
  await recheck(a);
  const marker = [...a.rows.keys()].find(key => key.startsWith('sr2/before-take/'));
  assert.ok(marker);
  for (const change of [
    rows => rows.delete(marker),
    rows => rows.set(marker, { digest: '0'.repeat(64) }),
    rows => { rows.delete(marker); rows.set(marker, a.rows.get(marker)); },
    rows => { rows.get(a.key).requestId += '-retry'; },
    rows => { rows.get(e.planKey).retirement.reason = 'unknown'; },
  ]) {
    const rows = structuredClone(a.rows);
    change(rows);
    await recheck({ ...a, rows }, null);
  }
  const legacy = order();
  legacy.rows = new Map([[e.planKey, end], ...legacy.rows]);
  await recheck(legacy, null);
  const late = await takeAfter([[e.planKey, e.prepared]]);
  await recheck(late, null);
  late.rows.set(e.planKey, end);
  await recheck(late, null);
  await retire(late);
  await recheck(late, null);
  await retire(a);
  await recheck(a);
  a.rows.set(e.planKey, e.prepared);
  await recheck(a, null);
});

test('a prior signed end must already have its exact closing proof when A is taken', async () => {
  const e = successor(binding), end = signedEnd(e, false);
  const a = await takeAfter(end.rows);
  await recheck(a);
  const changed = structuredClone(a.rows);
  changed.get(end.key).closing.block.hash = '8'.repeat(64);
  await recheck({ ...a, rows: changed }, null);
  // Retirement independently refuses a shared slot still at this number.
  await assert.rejects(retire(a, false, binding), { code: 'agreement_handoff_issued' });
  await recheck(a);
  const otherContent = { type: 'native', nonce: 8, to: 'another-address' }, otherHash = sha256Hex(JSON.stringify(otherContent));
  a.rows.set(lane, { hash: otherHash, nonce: 8, signedTransaction: { content: otherContent, hash: otherHash, signature: { type: 'ed25519', data: 'c'.repeat(128) } } });
  await retire(a, false, binding);
  await recheck(a);
});
