import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { withCheckedOperationHistory, nativeWalletLaneKey } from '../src/wallet/effect-history-public.mjs';
import { registerDurableJournal } from '../src/wallet/journal-identity.mjs';
import { keyCallLane, walletLane, walletLaneKey } from '../src/wallet/wallet-lane.mjs';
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

function fixture(logicalAddress = 'order-agreement', operationId = 'order', requestId = 'taken-once') {
  const nonce = 7, writer = 'did:demos:agent:' + address.slice(2);
  const scope = canonicalize(['https://example.invalid', pins.chainIdentity, 'binding']);
  const programName = communityProgramName(logicalAddress), nativeAddress = deriveStorageAddress(address, programName, nonce);
  const artifact = { artifactType: 'Agreement', jobId: operationId === 'order' ? 'job' : operationId }, envelopeHash = hash(artifact);
  const payload = buildStorageProgramCreatePayload({ from: address, storageAddress: nativeAddress, programName,
    logicalAddress, signedListing: artifact, nonce, timestamp: 1 });
  Object.assign(payload.content, pins, { from_ed25519_address: address });
  const planId = hash([scope, writer, logicalAddress]);
  const plan = { stage: 'handoff-issued', handoffMark: 1, authorizationProfile: 'embedded-storage-anchor-create',
    planId, scope, writer, owner: address, logicalAddress, nativeAddress, programName, nonce,
    payload, artifactKind: 'Agreement', artifact, hash: contentHash(artifact), envelopeHash };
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

async function retire(a, stop = false) {
  const { rows, planKey, key, row } = a, plan = structuredClone(rows.get(planKey));
  const { journal } = handle(rows), retirement = { reason: 'purchase-ended-key-never-called' };
  const id = await locked(journal, () => closeUncalledCreate({
    plan, journal, sourceCapability: { pins, journal }, requestHash: row.requestHash,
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

function successor() {
  const b = fixture('next-agreement', 'next', 'next-take');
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
  const name = 'eb/' + encodeURIComponent(lane) + '/' + artifactHash + '/p/';
  const signed = { ...history, state: 'signed', bytes: Buffer.from(bytes).toString('base64') };
  const wallet = walletLaneKey(walletLane({ ...pins, address }));
  const issued = { ...b.plan, stage: 'authorization-issued', authorizedTransaction: tx, authorizationMessage: txHash };
  return { ...b, prepared, called, tx, history, name, signed, wallet, issued };
}

test('closed take stays provable through a second purchase at the same nonce, including reopen at every step', async () => {
  const a = fixture(), { rows, expected } = a, b = successor();
  // The slot survives updates at its old sequence. B's per-hash intent and signed history are new.
  rows.set(b.wallet, { signedTransaction: { content: { nonce: 6, to: 'previous' } } });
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
