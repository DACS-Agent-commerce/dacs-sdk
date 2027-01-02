import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindingId, DEMOS_NETWORK_BINDING_VERSION } from '../src/dacs/network-binding.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkBuyerStart } from '../src/dacs/buyer-start.mjs';
import { closeUnpaid, createProvenUnpaid, HANDED_TO_WALLET, matchesNativePayment, NO_PAYMENT_REQUEST, refreshUnpaidDomain, signedBySender, walletFactsSync } from '../src/dacs/unpaid-closing.mjs';
import { assertBuyerStoreReady, openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { digest as storeDigest, paths as startPaths } from './helpers/purchase-start-files.mjs';
import { createTwoSidedVet, joinTwoSidedVet } from '../src/dacs/two-sided-vet.mjs';
import { findIssuedNativeTransfer } from '../src/devnet-demo/issued-readback.mjs';
import { createDevnetAgreementTransport } from '../src/wallet/devnet-native-transport.mjs';
import { createHeldTransportFacade } from '../src/wallet/held-transport-facade.mjs';
import { journalDomains } from '../src/wallet/journal-identity.mjs';
import { nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { createSqlitePurchaseStore } from '../src/seams/purchase-store-not-wired.mjs';
import { stampSqlitePurchaseDatabase } from '../src/util/sqlite-purchase-admission.mjs';
import * as dacs from '@kynesyslabs/dacs';
import { bindProofRoute } from '@kynesyslabs/dacs/substrate';
import { expectParticipant, PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { DACS_SELLER_HTTP_DOMAINS, DACS_SELLER_HTTP_V1 } from '@kynesyslabs/dacs/wire';
import { DEM_DELIVERY_CONTEXT_SOURCE } from '../src/dacs/dem-delivery-context-consumer.mjs';
import { NATIVE_AGREEMENT_PAYMENT } from '../src/dacs/native-agreement-payment-consumer.mjs';
import { NATIVE_DEM_DELIVERY_SOURCE } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from '../src/dacs/native-payment-evidence-consumer.mjs';
import { OFFLINE_AGREEMENT_PROFILE } from '../src/dacs/protocol-purchases.mjs';
import { ORCHESTRATION } from '../src/dacs/purchase-protocol.mjs';
import { SELLER_SR2_PUBLIC_PROJECTION } from '../src/dacs/seller-sr2-agreement-consumer.mjs';
import { DEVNET_NATIVE_COMMITMENT_MARKER } from '../src/devnet-demo/commitment-consumer.mjs';
import { PURCHASE_PROFILE, PURCHASE_RAIL } from '../src/purchases.mjs';
import { OWN_LIST_TABLE, createOwnListStore } from '../src/host/own-list-store.mjs';
import { FIXTURE_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { networkInfo } from './helpers/network-info.mjs';
import { ownNetwork } from './helpers/own-network.mjs';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';
import { BOUND_PIN_VERSION, writingBoundary } from './helpers/transport-boundary.mjs';
import { writtenTransfers } from './helpers/unpaid-transport.mjs';
import { accountId, approved, buyer, claimsKey, digest, intentFor, now, purchase, signText, transfer, world } from './helpers/unpaid-world.mjs';

const first = 'c'.repeat(64), second = 'd'.repeat(64);
const expected = { network: 'testnet', chainIdentity: first, pinVersion: BOUND_PIN_VERSION,
  endpoint: 'https://rpc.invalid/', transportAuthority: 'test' };
const options = { wallet: buyer, claimsKey: claimsKey(buyer), now: now() };
const ok = response => Response.json({ result: 200, response, require_reply: false, extra: null });
const worker = fileURLToPath(new URL('./helpers/unpaid-refresh-worker.mjs', import.meta.url));
const untagged = row => { const copy = structuredClone(row); delete copy.signatureChainId; return copy; };
const read = journal => walletFactsSync(journal, options).signed;
const runWorker = payload => {
  const child = spawnSync(process.execPath, [worker], { encoding: 'utf8', input: JSON.stringify(payload) });
  assert.equal(child.signal, 'SIGKILL', payload.action + ' ' + child.stderr);
};

function makeTransport(t, journal, overrides = {}) {
  const { chainIdentity = first, endpoint = expected.endpoint, pinVersion = expected.pinVersion, timeoutMs, onCall, onContext, connectionId = 'test', info = () => networkInfo(true, 0), blockHash } = overrides;
  let currentConnection = connectionId;
  const calls = [];
  const ctx = () => ({ network: expected.network, endpoint, transportAuthority: expected.transportAuthority, connectionId: currentConnection });
  // Under a signed profile the wallet's owner checks each network answer against the signed deployment, with the product's own route check. Its
  // connection stays the one it opened with, so a moved connection is found by the transport itself.
  const local = ctx(), route = bindProofRoute(() => local, chainIdentity, () => assert.fail('the route check gets the answer that was read'));
  const owner = { getContext: () => onContext?.(calls) ?? ctx(), checkRoute: route.checkRoute, acquireConnectionFence: () => ({ context: ctx(), release() {} }) };
  const transport = createDevnetAgreementTransport({
    expected: { ...expected, chainIdentity, endpoint, pinVersion }, transportOwner: owner, journal, now, inclusionWaitMs: 0,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    boundary: writingBoundary({ owner, journal }),
    fetchImpl: async (_url, init) => {
      const { message, extra, data } = JSON.parse(init.body).params[0];
      const name = message ?? extra;
      calls.push(name);
      if (onCall) { const custom = await onCall(name, data, calls); if (custom !== undefined) return custom; }
      if (name === 'getBlockByNumber') {
        const hash = blockHash ? blockHash(data.blockNumber, calls) : data.blockNumber ? 'a'.repeat(64) : chainIdentity;
        return ok({ number: data.blockNumber, status: 'confirmed', hash, content: { ordered_transactions: [] } });
      }
      if (name === 'getNetworkInfo') return ok(info(calls));
      if (name === 'getAddressNonce') return ok(1);
      if (name === 'confirmTx') return ok({ data: { valid: true, gas_operation: null, reference_block: 1, transaction: data } });
      throw new Error(`unexpected ${name}`);
    },
  });
  t.after(() => transport.close());
  return { transport, calls, setConnection: id => { currentConnection = id; } };
}

function signedTx(chainId, offset = 0) {
  const tx = transfer('broadcast-started', 'native').signedTransaction;
  tx.content.timestamp += offset;
  tx.hash = digest(tx.content);
  tx.signature.data = signText(buyer, chainId === null ? tx.hash : `demos-tx:v1:${chainId}:${tx.hash}`);
  return tx;
}

function rpcAuth(stamp) {
  const identity = `ed25519:${buyer}`, timestamp = String(stamp);
  return { identity, timestamp, signature: signText(buyer, createHash('sha256').update(`${identity}:${timestamp}`).digest('hex')) };
}

let finishedOld, openOld, otherChainOld;
before(async t => {
  const rows0 = await writtenTransfers(t, 'native', 0, 'observed', { chainIdentity: first, offset: 1 });
  const stage = (rows, name) => untagged(rows.find(([path, row]) => path === intentFor(row) && row.stage === name)[1]);
  finishedOld = stage(rows0, 'observed');
  openOld = stage(rows0, 'broadcast-accepted');
  const rowsOther = await writtenTransfers(t, 'native', 0, 'observed', { chainIdentity: second, offset: 2 });
  otherChainOld = stage(rowsOther, 'observed');
});

const seedBuyerStart = (w, op) => {
  const jobId = dacs.generateCanonicalJobId();
  const terms = { buyer: { wallet: buyer }, network: 'testnet', domain: { network: 'testnet', chainIdentity: FIXTURE_PROFILE.chainIdentity }, protocol: { jobId, wireProfile: FIXTURE_PROFILE } };
  const state = { ...JSON.parse(w.db.prepare('SELECT state FROM operations WHERE id = ?').get(op.id).state), protocol: { ...JSON.parse(w.db.prepare('SELECT state FROM operations WHERE id = ?').get(op.id).state).protocol, stage: op.status } };
  w.db.prepare('UPDATE operations SET job_id = ?, terms = ?, terms_hash = ?, state = ? WHERE id = ?')
    .run(jobId, JSON.stringify(terms), dacs.contentHash(terms), JSON.stringify(state), op.id);
};

test('open unpaid purchases block a new purchase after restart while closing refreshes once', t => {
  for (const [kind, expectedCode, expectClosed] of [
    ['agreement_pending', 'unpaid_purchase_account_limit', true],
    ['approved', 'unpaid_purchase_account_limit', true],
    ['payment_handoff', 'unresolved_payment', false],
  ]) {
    const w = world(t), op = kind === 'agreement_pending' ? purchase(w, 'agreement_pending') : approved(w);
    if (kind === 'agreement_pending') w.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() + 3600000).toISOString(), op.id);
    if (kind === 'payment_handoff') w.handout(op.id);
    seedBuyerStart(w, w.ops.get(accountId, op.id));
    const history = w.ops.history(op.id);
    runWorker({ action: 'save', dir: w.dir, id: op.id, wallet: buyer, row: finishedOld });
    runWorker({ action: 'check-blocked', dir: w.dir, id: op.id, wallet: buyer, row: finishedOld, expectedCode });
    const expectCalls = expectClosed ? ['getBlockByNumber', 'getNetworkInfo', 'getBlockByNumber'] : [];
    runWorker({ action: 'refresh-close', dir: w.dir, id: op.id, wallet: buyer, row: finishedOld,
      expectClosed, expectedSigned: expectClosed ? 'none' : 'unknown', expectCalls });
    assert.equal(w.ops.get(accountId, op.id).status, expectClosed ? 'cancelled' : kind, kind);
    assert.equal(w.ops.history(op.id).length, history.length + Number(expectClosed), kind);
    if (expectClosed) {
      runWorker({ action: 'replay', dir: w.dir, id: op.id, wallet: buyer, row: finishedOld,
        expectClosed: false, expectedSigned: 'unknown', expectCalls: [] });
      assert.equal(w.ops.history(op.id).length, history.length + 1, kind);
    }
    assert.deepEqual(w.journal.entriesSync().find(([path]) => path === intentFor(finishedOld)), [intentFor(finishedOld), finishedOld]);
  }
});

test('an open earlier row still blocks the wallet lane and keeps the purchase open after refresh', t => {
  const w = world(t), op = approved(w);
  seedBuyerStart(w, op);
  runWorker({ action: 'save', dir: w.dir, id: op.id, wallet: buyer, row: openOld, laneOpen: true });
  runWorker({ action: 'check-blocked', dir: w.dir, id: op.id, wallet: buyer, row: openOld,
    expectedCode: 'unpaid_purchase_account_limit', laneOpen: true });
  runWorker({ action: 'refresh-close', dir: w.dir, id: op.id, wallet: buyer, row: openOld,
    expectClosed: false, expectedSigned: 'present', expectCalls: ['getBlockByNumber', 'getNetworkInfo', 'getBlockByNumber'] });
  assert.equal(w.ops.get(accountId, op.id).status, 'approved');
});

test('refresh reads before the transaction and stays unknown on any read, identity, connection or scope failure', async t => {
  const failures = [
    ['read-error', { onCall: name => name === 'getNetworkInfo' ? Promise.reject(new Error('offline')) : undefined }],
    ['inactive', { info: () => networkInfo(false, 0) }],
    ['malformed', { info: () => ({ forks: { signatureDomain: { activated: true } }, chainId: '0' }) }],
    ['negative-chain-id', { info: () => networkInfo(true, -1) }],
    ['identity-before', { blockHash: n => n ? 'a'.repeat(64) : 'f'.repeat(64) }],
    ['identity-after', { blockHash: (n, calls) => n ? 'a'.repeat(64) : calls.includes('getNetworkInfo') ? 'f'.repeat(64) : first }],
    ['connection-during-info', { onContext: calls => ({ network: expected.network, endpoint: expected.endpoint, transportAuthority: expected.transportAuthority, connectionId: calls.includes('getNetworkInfo') ? 'other' : 'test' }) }],
    ['connection-before-after', { onContext: calls => ({ network: expected.network, endpoint: expected.endpoint, transportAuthority: expected.transportAuthority, connectionId: calls.filter(c => c === 'getBlockByNumber').length >= 2 ? 'other' : 'test' }) }],
    ['wrong-chain', { chainIdentity: second }],
  ];
  for (const [label, opts] of failures) {
    const w = world(t), op = approved(w), row = label === 'wrong-chain' ? finishedOld : finishedOld;
    await w.journal.put(intentFor(row), row);
    const { transport, calls } = makeTransport(t, w.journal, opts);
    const result = await closeUnpaid({ ...w, transport }, { accountId, id: op.id, why: 'admission-ended', holds: () => true, journal: w.journal, claimsKey, now });
    assert.equal(result.closed, false, label);
    assert.equal(result.facts.signed, 'unknown', label);
    assert.equal(w.ops.get(accountId, op.id).status, 'approved', label);
    assert.equal(calls.filter(c => c === 'getNetworkInfo').length <= 1, true, label);
    assert.equal(calls.some(c => ['confirmTx', 'broadcastTx'].includes(c)), false, label);
  }
  const otherWorld = world(t), otherOp = approved(otherWorld);
  await otherWorld.journal.put(intentFor(otherChainOld), otherChainOld);
  const mismatched = makeTransport(t, otherWorld.journal);
  assert.equal((await closeUnpaid({ ...otherWorld, transport: mismatched.transport },
    { accountId, id: otherOp.id, why: 'admission-ended', holds: () => true, journal: otherWorld.journal, claimsKey, now })).closed, false);

  const foreignWorld = world(t), foreignOp = approved(foreignWorld);
  await foreignWorld.journal.put(intentFor(finishedOld), finishedOld);
  const own = world(t);
  const foreign = makeTransport(t, own.journal);
  assert.equal((await closeUnpaid({ ...foreignWorld, transport: foreign.transport },
    { accountId, id: foreignOp.id, why: 'admission-ended', holds: () => true, journal: foreignWorld.journal, claimsKey, now })).closed, false);
  assert.deepEqual(foreign.calls, []);

  // A failed identity check after reading leaves no cached number behind.
  const retryWorld = world(t), retryOp = approved(retryWorld);
  await retryWorld.journal.put(intentFor(finishedOld), finishedOld);
  let failAfter = true;
  const retry = makeTransport(t, retryWorld.journal, {
    blockHash: (n, calls) => n ? 'a'.repeat(64) : failAfter && calls.includes('getNetworkInfo') ? 'f'.repeat(64) : first,
    info: () => networkInfo(true, failAfter ? 17 : 0),
  });
  assert.equal((await closeUnpaid({ ...retryWorld, transport: retry.transport },
    { accountId, id: retryOp.id, why: 'admission-ended', holds: () => true, journal: retryWorld.journal, claimsKey, now })).closed, false);
  failAfter = false;
  assert.equal((await closeUnpaid({ ...retryWorld, transport: retry.transport },
    { accountId, id: retryOp.id, why: 'admission-ended', holds: () => true, journal: retryWorld.journal, claimsKey, now })).closed, true);

  // Reading happens outside the transaction; an unregistered stand-in is ignored.
  const okWorld = world(t), okOp = approved(okWorld), seenInTx = [];
  await okWorld.journal.put(intentFor(finishedOld), finishedOld);
  assert.equal(closeUnpaid({ ...okWorld, transport: {} }, { accountId, id: okOp.id, why: 'admission-ended', holds: () => true, journal: okWorld.journal, claimsKey, now }).closed, false);
  const live = makeTransport(t, okWorld.journal, { onCall: name => { seenInTx.push([name, inTransaction(okWorld.db)]); return undefined; } });
  const closed = await closeUnpaid({ ...okWorld, transport: live.transport }, { accountId, id: okOp.id, why: 'admission-ended', holds: () => true, journal: okWorld.journal, claimsKey, now });
  assert.equal(closed.closed, true);
  assert.deepEqual(seenInTx, [['getBlockByNumber', false], ['getNetworkInfo', false], ['getBlockByNumber', false]]);
  assert.deepEqual(live.calls, ['getBlockByNumber', 'getNetworkInfo', 'getBlockByNumber']);

  // Works through the held transport facade and re-reads purchase state inside the transaction.
  const facadeWorld = world(t), facadeOp = approved(facadeWorld);
  await facadeWorld.journal.put(intentFor(finishedOld), finishedOld);
  let handed = false;
  const racing = makeTransport(t, facadeWorld.journal, {
    onCall: name => { if (name === 'getNetworkInfo' && !handed) { handed = true; facadeWorld.handout(facadeOp.id); } return undefined; },
  });
  const bound = await bindFixture();
  const facade = createHeldTransportFacade({ admission: { binding: bound.binding, currentLocal: bound.currentLocal }, transport: racing.transport });
  const raced = await closeUnpaid({ ...facadeWorld, transport: facade }, { accountId, id: facadeOp.id, why: 'admission-ended', holds: () => true, journal: facadeWorld.journal, claimsKey, now });
  assert.equal(raced.closed, false);
  assert.equal(raced.facts.handoff, 'present');
  assert.equal(facadeWorld.ops.get(accountId, facadeOp.id).status, 'payment_handoff');
  const nextOp = approved(facadeWorld);
  assert.equal((await closeUnpaid({ ...facadeWorld, transport: facade }, { accountId, id: nextOp.id, why: 'admission-ended', holds: () => true, journal: facadeWorld.journal, claimsKey, now })).closed, true);
});

test('a dropped first confirmation leaves a reused second one unknown until a fresh read or numbered row', async t => {
  const w = world(t), op = approved(w), { journal } = w;
  await journal.put(intentFor(finishedOld), finishedOld);
  let dropConfirm = true, stamp = now();
  const { transport, calls } = makeTransport(t, journal, {
    onCall: name => name === 'confirmTx' && dropConfirm ? Promise.reject(new Error('dropped')) : undefined,
  });
  const bind = (phase, fields) => transport.binding({ phase, address: buyer, ...fields });
  const tx1 = signedTx(0, 10), tx2 = signedTx(0, 11);
  const { binding } = await bind('bind');
  const firstLease = await bind('signature', { binding });
  try {
    await assert.rejects(transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: tx1 }] }, rpcAuth(stamp++)));
  } finally { await bind('release', { leaseId: firstLease.leaseId }); }
  assert.equal(calls.filter(c => c === 'getNetworkInfo').length, 1);
  assert.equal(read(journal), 'unknown');

  dropConfirm = false;
  const secondLease = await bind('signature', { binding });
  try {
    await transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: tx2 }] }, rpcAuth(stamp++));
    await bind('broadcast', { leaseId: secondLease.leaseId, hash: tx2.hash });
  } finally { await bind('release', { leaseId: secondLease.leaseId }); }
  assert.equal(calls.filter(c => c === 'getNetworkInfo').length, 1);
  assert.equal(read(journal), 'unknown');

  // Closing takes one fresh reading of its own and frees the unpaid purchase.
  const result = await closeUnpaid({ ...w, transport }, { accountId, id: op.id, why: 'admission-ended', holds: () => true, journal, claimsKey, now });
  assert.equal(result.closed, true);
  assert.equal(calls.filter(c => c === 'getNetworkInfo').length, 2);
  assert.equal(read(journal), 'none');
  assert.equal(journalDomains.get(journal).get(first), 0);

  // Conflicting fresh reading against kept active evidence stays unknown.
  const conflictWorld = world(t), conflictOp = approved(conflictWorld);
  await conflictWorld.journal.put(intentFor(finishedOld), finishedOld);
  const conflict = makeTransport(t, conflictWorld.journal, {
    info: infoCalls => networkInfo(true, infoCalls.filter(c => c === 'getNetworkInfo').length === 1 ? 0 : 17),
    onCall: name => name === 'confirmTx' ? Promise.reject(new Error('dropped')) : undefined,
  });
  const cb = await conflict.transport.binding({ phase: 'bind', address: buyer });
  const cl = await conflict.transport.binding({ phase: 'signature', address: buyer, binding: cb.binding });
  try {
    await assert.rejects(conflict.transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: signedTx(0, 12) }] }, rpcAuth(stamp++)));
  } finally { await conflict.transport.binding({ phase: 'release', address: buyer, leaseId: cl.leaseId }); }
  const disputed = await closeUnpaid({ ...conflictWorld, transport: conflict.transport },
    { accountId, id: conflictOp.id, why: 'admission-ended', holds: () => true, journal: conflictWorld.journal, claimsKey, now });
  assert.equal(disputed.closed, false);
  assert.equal(disputed.facts.signed, 'unknown');
  assert.equal(journalDomains.get(conflictWorld.journal).get(first), null);
});

test('the active profile frees only its own network identity with its own number', async t => {
  const net = await ownNetwork(t);
  const makeRow = (chainIdentity, signedBare = false) => {
    const row = untagged(transfer('observed'));
    const pins = { network: 'testnet', chainIdentity, pinVersion: 'v1', transportAuthority: 'test', endpoint: net.endpoint };
    row.networkBinding = { ...pins, bindingVersion: DEMOS_NETWORK_BINDING_VERSION, bindingId: bindingId(pins), connectionId: 'test',
      observedAt: now(), expiresAt: now() + 10000, source: { kind: 'block-zero-hash', blockNumber: 0, blockHash: chainIdentity, fallbackDocumentation: null } };
    row.receipt.network = 'testnet';
    row.receipt.chainIdentity = chainIdentity;
    row.signedTransaction.signature.data = signText(buyer, signedBare ? row.hash : `demos-tx:v1:${net.rig.signatureChainId}:${row.hash}`);
    return row;
  };
  await net.run(async () => {
    const ownRow = makeRow(net.rig.record.chainIdentity);
    const otherIdRow = makeRow(second);
    const bareRow = makeRow(net.rig.record.chainIdentity, true);

    for (const [row, expectedSigned, expectClosed] of [[ownRow, 'none', true], [otherIdRow, 'unknown', false], [bareRow, 'unknown', false]]) {
      const w = world(t);
      stampSqlitePurchaseDatabase(w.db);
      const op = approved(w);
      await w.journal.put(intentFor(row), row);
      assert.equal(read(w.journal), expectedSigned);
      assert.equal(closeUnpaid(w, { accountId, id: op.id, why: 'admission-ended', holds: () => true, journal: w.journal, claimsKey, now }).closed, expectClosed);
    }
  });
});

test('a moved connection between bind, info and recheck keeps the purchase unknown', async t => {
  // getContext (excluding acquireConnectionFence) runs 7 times for bind, 3 for getNetworkInfo, and 6 for beforeBroadcast.
  const cases = [
    ['moved-before-info', look => look >= 8 ? 'other' : 'test'],
    ['moved-for-info-and-back', look => look >= 8 && look <= 10 ? 'other' : 'test'],
  ];
  for (const [label, conn] of cases) {
    const w = world(t), op = approved(w);
    let look = 0;
    await w.journal.put(intentFor(finishedOld), finishedOld);
    const { transport, calls } = makeTransport(t, w.journal, {
      onContext: () => ({ network: expected.network, endpoint: expected.endpoint, transportAuthority: expected.transportAuthority, connectionId: conn(++look) }),
    });
    const result = await closeUnpaid({ ...w, transport }, { accountId, id: op.id, why: 'admission-ended', holds: () => true, journal: w.journal, claimsKey, now });
    assert.equal(result.closed, false, label);
    assert.equal(result.facts.signed, 'unknown', label);
    assert.equal(calls.filter(c => c === 'getNetworkInfo').length, 1, label);
    assert.equal(journalDomains.get(w.journal), undefined, label);
  }
});

test('a payment handed out or missing handoff details stays held without reading the node', async t => {
  const w = world(t);
  await w.journal.put(intentFor(finishedOld), finishedOld);
  const { transport, calls } = makeTransport(t, w.journal);
  const cases = [
    ['payment_handoff', () => { const op = approved(w); w.handout(op.id); return op; }],
    ['approved-with-coordinates', () => { const op = approved(w); w.save(op.id); return op; }],
    ['lane-issued-flag', () => purchase(w, 'approved', { nativePaymentLaneIssued: true })],
    ['handed-to-wallet-field', () => purchase(w, 'approved', { paymentRequest: HANDED_TO_WALLET })],
    ['missing-payment-request', () => { const op = approved(w); w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify({ protocol: { session: 'settle-pending' } }), op.id); return op; }],
    ['corrupt-state-json', () => { const op = approved(w); w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run('{broken', op.id); return op; }],
    ['contradictory-handoff', () => { const op = approved(w); w.handout(op.id); w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify({ protocol: { session: 'settle-pending', paymentRequest: NO_PAYMENT_REQUEST } }), op.id); return op; }],
  ];
  for (const [label, make] of cases) {
    const op = make();
    const res = await closeUnpaid({ ...w, transport }, { accountId, id: op.id, why: 'admission-ended', holds: () => true, journal: w.journal, claimsKey, now });
    assert.equal(res.closed, false, label);
    assert.notEqual(res.facts.handoff, 'none', label);
  }
  assert.deepEqual(calls, []);
});

test('late receipt and issued journal reader share the same domain check as closing', async t => {
  const w = world(t), pins = finishedOld.networkBinding;
  const sourceCapability = { journal: w.journal, pins: { network: pins.network, chainIdentity: pins.chainIdentity, pinVersion: pins.pinVersion } };
  const { content } = finishedOld.signedTransaction;
  const coordinates = { from: buyer, expectedNonce: finishedOld.nonce, target: content.to, amountOs: content.amount, payload: { content } };
  const receipt = { ...finishedOld.receipt, payer: buyer };
  const operation = { id: 'TEST-op', terms: { protocol: { partyCheck: 'two-sided' } } };
  await w.journal.put(intentFor(finishedOld), finishedOld);

  // Without a known domain both refuse the untagged domain-signed row.
  assert.equal(matchesNativePayment(finishedOld, receipt, w.journal), false);
  await assert.rejects(() => findIssuedNativeTransfer({ sourceCapability, operation, coordinates, events: [] }), { code: 'payment_recovery_uncertain' });

  // With the matching domain in memory both accept.
  journalDomains.set(w.journal, new Map([[pins.chainIdentity, 0]]));
  assert.equal(matchesNativePayment(finishedOld, receipt, w.journal), true);
  assert.equal((await findIssuedNativeTransfer({ sourceCapability, operation, coordinates, events: [] })).hash, finishedOld.hash);

  // With a conflicting or wrong domain both refuse.
  for (const value of [null, 17]) {
    journalDomains.set(w.journal, new Map([[pins.chainIdentity, value]]));
    assert.equal(matchesNativePayment(finishedOld, receipt, w.journal), false);
    await assert.rejects(() => findIssuedNativeTransfer({ sourceCapability, operation, coordinates, events: [] }), { code: 'payment_recovery_uncertain' });
  }

  // Negative zero tag is refused by the shared check.
  const negZero = structuredClone(finishedOld);
  Object.defineProperty(negZero, 'signatureChainId', { value: -0, enumerable: true });
  const negCap = { ...sourceCapability, journal: { ...w.journal, entries: async () => [[intentFor(negZero), negZero]] } };
  await assert.rejects(() => findIssuedNativeTransfer({ sourceCapability: negCap, operation, coordinates, events: [] }), { code: 'payment_recovery_uncertain' });
});

test('active profile closing takes its own fresh reading and holds on any mismatch, failure or timeout', async t => {
  const net = await ownNetwork(t);
  const makeRow = (chainIdentity, signedBare = false) => {
    const row = untagged(transfer('observed'));
    const pins = { network: 'testnet', chainIdentity, pinVersion: 'v1', transportAuthority: 'test', endpoint: net.endpoint };
    row.networkBinding = { ...pins, bindingVersion: DEMOS_NETWORK_BINDING_VERSION, bindingId: bindingId(pins), connectionId: 'test',
      observedAt: now(), expiresAt: now() + 10000, source: { kind: 'block-zero-hash', blockNumber: 0, blockHash: chainIdentity, fallbackDocumentation: null } };
    row.receipt.network = 'testnet';
    row.receipt.chainIdentity = chainIdentity;
    row.signedTransaction.signature.data = signText(buyer, signedBare ? row.hash : `demos-tx:v1:${net.rig.signatureChainId}:${row.hash}`);
    return row;
  };
  const build = net.rig.deployment.payload;
  const rigOk = response => Response.json({ result: 200, response, require_reply: false, extra: '' });
  const replyFor = (name, data) => {
    if (name === 'getChainIdentity') return rigOk({ genesisHash: net.rig.chain.genesisHash, chainId: net.rig.chain.chainId, genesisDataHash: net.rig.chain.genesisDataHash });
    if (name === 'getNetworkInfo') return rigOk({ nodeVersion: { version: build.reportedVersion, commit: build.commit, dirty: build.dirty, ...(build.artifactSha256 ? { artifactSha256: build.artifactSha256 } : {}) }, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } }, chainId: net.rig.signatureChainId });
    if (name === 'getBlockByNumber') return rigOk({ number: data.blockNumber, status: 'confirmed', hash: net.rig.chain.genesisHash, content: { ordered_transactions: [], previousHash: net.rig.chain.genesisHash } });
    throw new Error(`unexpected ${name}`);
  };
  await net.run(async () => {
    const ownRow = makeRow(net.rig.record.chainIdentity);
    const cases = [
      ['same-chain', {}, true],
      ['other-chain-before', { onCall: name => name === 'getChainIdentity' ? rigOk({ genesisHash: second, chainId: net.rig.chain.chainId, genesisDataHash: net.rig.chain.genesisDataHash }) : undefined }, false],
      ['other-chain-after', { onCall: (name, _d, calls) => name === 'getChainIdentity' && calls.filter(c => c === 'getNetworkInfo').length >= 2 ? rigOk({ genesisHash: second, chainId: net.rig.chain.chainId, genesisDataHash: net.rig.chain.genesisDataHash }) : undefined }, false],
      ['read-fails', { onCall: (name, _d, calls) => name === 'getNetworkInfo' && calls.filter(c => c === 'getNetworkInfo').length === 2 ? Promise.reject(new Error('offline')) : undefined }, false],
      ['read-times-out', { timeoutMs: 80, onCall: (name, _d, calls) => name === 'getNetworkInfo' && calls.filter(c => c === 'getNetworkInfo').length === 2 ? new Promise(() => {}) : undefined }, false],
    ];
    for (const [label, extra, expectClosed] of cases) {
      const w = world(t);
      stampSqlitePurchaseDatabase(w.db);
      const op = approved(w);
      await w.journal.put(intentFor(ownRow), ownRow);
      const { transport, calls } = makeTransport(t, w.journal, {
        chainIdentity: net.rig.record.chainIdentity, endpoint: net.endpoint, pinVersion: net.rig.record.pinVersion, timeoutMs: extra.timeoutMs,
        onCall: async (name, data, seen) => {
          if (extra.onCall) { const r = await extra.onCall(name, data, seen); if (r !== undefined) return r; }
          return replyFor(name, data);
        },
      });
      const res = await closeUnpaid({ ...w, transport }, { accountId, id: op.id, why: 'admission-ended', holds: () => true, journal: w.journal, claimsKey, now });
      assert.equal(res.closed, expectClosed, label);
      if (expectClosed) assert.equal(calls.filter(c => c === 'getNetworkInfo').length, 3, label);
      else assert.equal(res.facts.signed, 'unknown', label);
    }
    const hw = world(t);
    stampSqlitePurchaseDatabase(hw.db);
    const hop = approved(hw);
    hw.handout(hop.id);
    await hw.journal.put(intentFor(ownRow), ownRow);
    const held = makeTransport(t, hw.journal, { chainIdentity: net.rig.record.chainIdentity, endpoint: net.endpoint, pinVersion: net.rig.record.pinVersion, onCall: (n, d) => replyFor(n, d) });
    assert.equal((await closeUnpaid({ ...hw, transport: held.transport }, { accountId, id: hop.id, why: 'admission-ended', holds: () => true, journal: hw.journal, claimsKey, now })).closed, false);
    assert.deepEqual(held.calls, []);
  });
});

test('buyer startup open() refreshes old rows and closes ended purchases without a wallet write', async t => {
  const requirement = { buyerAboutSeller: { required: [], optional: [] }, sellerAboutBuyer: { required: [], optional: [] } };
  const req = requirement.buyerAboutSeller;
  const reqHash = dacs.requirementHash(req);
  const currentProfile = { base: dacs.DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS };
  const seller = 'did:demos:agent:' + '4'.repeat(64);
  for (const [label, admitted, expectStatus] of [
    ['ended-purchase', false, 'cancelled'],
    ['healthy-purchase', true, 'agreement_pending'],
  ]) {
    const w = world(t);
    w.db.exec(OWN_LIST_TABLE);
    const ownList = createOwnListStore({ db: w.db, accountId });
    ownList.add(seller, now());
    const jobId = 'j-' + label;
    const admission = expectParticipant(ownList.read(accountId), currentProfile, { jobId, party: seller, role: 'seller' });
    assert.equal(admission.ok, true, label);
    const versionAdmission = admission.value;
    const list = admitted ? ownList : { read: () => [] };
    const op = w.ops.createIdempotent({
      accountId, kind: 'purchase', status: 'agreement_pending', idempotencyKey: label, request: { idempotencyKey: label },
      terms: { buyer: { wallet: buyer }, seller: { claim: seller }, protocol: { partyCheck: 'two-sided', jobId, wireProfile: currentProfile, requirement: req, requirementHash: reqHash, credentialLimits: { domain: 1000, lei: 1000 } } },
      termsHash: 'terms', state: { protocol: { session: 'vet-pending', paymentRequest: NO_PAYMENT_REQUEST, recipeSnapshotHash: null, versionAdmission, listing: { buyerRequirement: req } } },
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    }).operation;
    w.db.prepare('UPDATE operations SET job_id = ? WHERE id = ?').run(jobId, op.id);
    await w.journal.put(intentFor(finishedOld), finishedOld);
    const { transport, calls } = makeTransport(t, w.journal);
    const proven = createProvenUnpaid({ db: w.db, journal: w.journal, claimsKey, now });
    assert.equal(proven(w.ops.get(accountId, op.id)), false, label);
    const vet = createTwoSidedVet({
      ownList: list,
      registry: async () => { throw new Error('unused'); },
      credentials: { read: async () => { throw new Error('unused'); } },
      requirementFor: () => ({ ok: true, value: req }),
      write: async () => { throw new Error('must not write'); },
      signatures: { verify: () => true, resolvePublicKey: () => null },
      replies: async () => {},
      records: { fetch: async () => ({}) },
      clock: () => ({ now: now(), uncertainty: 0 }),
      currentProfile,
    });
    const joined = joinTwoSidedVet(vet, { db: w.db, store: createSqlitePurchaseStore(), ops: w.ops, transaction: w.transaction, journal: w.journal, claimsKey, freeEndedPlans: () => [], now, transport });
    await joined.usePaymentClock(now);
    assert.equal(calls.filter(c => c === 'getNetworkInfo').length, 1, label);
    assert.equal(calls.some(c => ['confirmTx', 'broadcastTx'].includes(c)), false, label);
    assert.equal(w.ops.get(accountId, op.id).status, expectStatus, label);
    if (admitted) {
      assert.equal(proven(w.ops.get(accountId, op.id)), true, label);
      assert.equal(await refreshUnpaidDomain(transport, w.journal, options), true, label);
    }
  }
});

test('connection moving A, B, A during active-profile read fails and keeps the purchase held', async t => {
  const net = await ownNetwork(t);
  const makeRow = () => {
    const row = untagged(transfer('observed'));
    const pins = { network: 'testnet', chainIdentity: net.rig.record.chainIdentity, pinVersion: 'v1', transportAuthority: 'test', endpoint: net.endpoint };
    row.networkBinding = { ...pins, bindingVersion: DEMOS_NETWORK_BINDING_VERSION, bindingId: bindingId(pins), connectionId: 'test',
      observedAt: now(), expiresAt: now() + 10000, source: { kind: 'block-zero-hash', blockNumber: 0, blockHash: net.rig.record.chainIdentity, fallbackDocumentation: null } };
    row.receipt.network = 'testnet';
    row.receipt.chainIdentity = net.rig.record.chainIdentity;
    row.signedTransaction.signature.data = signText(buyer, `demos-tx:v1:${net.rig.signatureChainId}:${row.hash}`);
    return row;
  };
  const build = net.rig.deployment.payload;
  const rigOk = response => Response.json({ result: 200, response, require_reply: false, extra: '' });
  const replyFor = (name, data, chainId = net.rig.signatureChainId) => {
    if (name === 'getChainIdentity') return rigOk({ genesisHash: net.rig.chain.genesisHash, chainId: net.rig.chain.chainId, genesisDataHash: net.rig.chain.genesisDataHash });
    if (name === 'getNetworkInfo') return rigOk({ nodeVersion: { version: build.reportedVersion, commit: build.commit, dirty: build.dirty, ...(build.artifactSha256 ? { artifactSha256: build.artifactSha256 } : {}) }, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } }, chainId });
    if (name === 'getBlockByNumber') return rigOk({ number: data.blockNumber, status: 'confirmed', hash: net.rig.chain.genesisHash, content: { ordered_transactions: [], previousHash: net.rig.chain.genesisHash } });
    throw new Error(`unexpected ${name}`);
  };
  await net.run(async () => {
    const ownRow = makeRow();
    // Flip to 'other' strictly inside readSignatureDomain (looks 13-15 of 26, matching READ-1.md).
    let look = 0;
    const seen = [];
    const w = world(t);
    stampSqlitePurchaseDatabase(w.db);
    const op = approved(w);
    await w.journal.put(intentFor(ownRow), ownRow);
    const { transport, calls } = makeTransport(t, w.journal, {
      chainIdentity: net.rig.record.chainIdentity, endpoint: net.endpoint, pinVersion: net.rig.record.pinVersion,
      onContext: () => {
        const id = ++look >= 13 && look <= 15 ? 'other' : 'test';
        seen.push(id);
        return { network: expected.network, endpoint: net.endpoint, transportAuthority: expected.transportAuthority, connectionId: id };
      },
      onCall: (name, data) => replyFor(name, data),
    });
    const res = await closeUnpaid({ ...w, transport }, { accountId, id: op.id, why: 'admission-ended', holds: () => true, journal: w.journal, claimsKey, now });
    assert.equal(res.closed, false);
    assert.equal(res.facts.signed, 'unknown');
    assert.equal(w.ops.get(accountId, op.id).status, 'approved');
    assert.equal(journalDomains.get(w.journal), undefined);
    assert.equal(calls.filter(c => c === 'getNetworkInfo').length, 3);
    assert.ok(seen.includes('other') && seen.at(-1) === 'test');

    // Chain id -0 or inactive domain under an active profile is refused, never treated as read.
    for (const [label, chainId] of [['neg-zero-chain-id', -0], ['null-chain-id', null]]) {
      const zw = world(t);
      stampSqlitePurchaseDatabase(zw.db);
      const zop = approved(zw);
      await zw.journal.put(intentFor(ownRow), ownRow);
      const z = makeTransport(t, zw.journal, {
        chainIdentity: net.rig.record.chainIdentity, endpoint: net.endpoint, pinVersion: net.rig.record.pinVersion,
        onCall: (name, data, c) => {
          if (name === 'getNetworkInfo' && c.filter(x => x === 'getNetworkInfo').length === 2) {
            if (chainId === null) return rigOk({ nodeVersion: { version: build.reportedVersion, commit: build.commit, dirty: build.dirty }, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } }, chainId: net.rig.signatureChainId });
            return new Response(`{"result":200,"response":{"nodeVersion":{"version":${JSON.stringify(build.reportedVersion)},"commit":${JSON.stringify(build.commit)},"dirty":${JSON.stringify(build.dirty)}},"forks":{"osDenomination":{"activated":true},"signatureDomain":{"activated":true,"activationHeight":0}},"chainId":-0},"require_reply":false,"extra":""}`, { headers: { 'content-type': 'application/json' } });
          }
          return replyFor(name, data);
        },
      });
      assert.equal(await refreshUnpaidDomain(z.transport, zw.journal, options), false, label);
      assert.equal(journalDomains.get(zw.journal), undefined, label);
      assert.equal(zw.ops.get(accountId, zop.id).status, 'approved', label);
    }

    // Unregistered transport with active profile holds only when untagged rows need refresh.
    const ew = world(t), uw = world(t);
    await uw.journal.put(intentFor(ownRow), ownRow);
    assert.equal(await refreshUnpaidDomain({}, ew.journal, options), true);
    assert.equal(await refreshUnpaidDomain({}, uw.journal, options), false);
  });

  // Negative zero stored in domains map is refused by signedBySender.
  assert.equal(signedBySender(finishedOld, buyer, finishedOld.signedTransaction.signature.data, null, new Map([[first, -0]])), false);
});

test('connection moving A, B, A without a profile returns false from refreshUnpaidDomain', async t => {
  const w = world(t);
  await w.journal.put(intentFor(finishedOld), finishedOld);
  let look = 0;
  const { transport } = makeTransport(t, w.journal, {
    onContext: () => ({ network: expected.network, endpoint: expected.endpoint, transportAuthority: expected.transportAuthority, connectionId: ++look >= 8 && look <= 10 ? 'other' : 'test' }),
  });
  assert.equal(await refreshUnpaidDomain(transport, w.journal, options), false);
  assert.equal(journalDomains.get(w.journal), undefined);
});

// The public build keeps TP-1. Use a well-formed stored revision outside its kept list.
const oldProfile = { ...FIXTURE_PROFILE, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS, recordWrites: 'before-agreement/v1' };

test('previous_purchase_open names open purchases, caps at three, and hides invalid text', t => {
  const makePurchase = (id, subjectId, sellerClaim = 'did:demos:agent:' + '4'.repeat(64)) => {
    const jobId = dacs.generateCanonicalJobId();
    const terms = { buyer: { wallet: buyer }, seller: { claim: sellerClaim }, listing: { listingId: 'item-1' }, network: 'testnet',
      domain: { network: 'testnet', chainIdentity: FIXTURE_PROFILE.chainIdentity }, protocol: { jobId, wireProfile: oldProfile } };
    const state = { protocol: { stage: 'approved', paymentRequest: 'handed to the wallet' } };
    return { id, jobId, terms, state, subjectId };
  };
  const insert = (w, p, rawTerms = JSON.stringify(p.terms), hash = dacs.contentHash(p.terms)) => {
    w.db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, subject_id, terms, terms_hash, state, handoff_token_hash, expires_at, handoff_expires_at, created_at, updated_at, job_id)
      VALUES (?, ?, 'purchase', ?, 'r', 'approved', ?, ?, ?, ?, ?, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?)`)
      .run(p.id, accountId, p.id, p.subjectId, rawTerms, hash, JSON.stringify(p.state), 'tok-' + p.id, p.jobId);
  };
  const w1 = world(t), p1 = makePurchase('pur_AAAAAAAAAAAAAAAA', 'did:demos:agent:' + '4'.repeat(64) + '/report/v1');
  insert(w1, p1);
  assert.throws(() => checkBuyerStart(w1.db, undefined, now), err => {
    assert.equal(err.code, 'previous_purchase_open');
    assert.match(err.message, /Open purchase pur_AAAAAAAAAAAAAAAA \(did:demos:agent:4+\/report\/v1\) must be finished or ended with the previous version first\. Nothing was changed\./);
    return true;
  });

  const w4 = world(t);
  for (let i = 1; i <= 4; i++) insert(w4, makePurchase(`pur_BBBBBBBBBBBBBBB${i}`, `listing-${i}`));
  assert.throws(() => checkBuyerStart(w4.db, undefined, now), err => {
    assert.equal(err.code, 'previous_purchase_open');
    assert.match(err.message, /^4 open purchases \(pur_BBBBBBBBBBBBBBB1 \(listing-1\); pur_BBBBBBBBBBBBBBB2 \(listing-2\); pur_BBBBBBBBBBBBBBB3 \(listing-3\); \.\.\.\)/);
    return true;
  });

  const wc = world(t), pc = makePurchase('pur_CCCCCCCCCCCCCCCC', 'bad\n\u202eSECRET-MARKER');
  insert(wc, pc, '{not-json');
  assert.throws(() => checkBuyerStart(wc.db, undefined, now), err => {
    assert.equal(err.code, 'previous_purchase_open');
    assert.equal(err.message.includes('SECRET-MARKER'), false);
    assert.equal(err.message.includes('\n'), false);
    assert.match(err.message, /unreadable purchase record/i);
    return true;
  });

  const wb = world(t), pb = makePurchase('pur_DDDDDDDDDDDDDDDD', 'bad\x07\x1bcontrol-' + 'x'.repeat(200), 'seller\nctrl');
  insert(wb, pb);
  assert.throws(() => checkBuyerStart(wb.db, undefined, now), err => {
    assert.equal(err.code, 'previous_purchase_open');
    assert.match(err.message, /pur_DDDDDDDDDDDDDDDD \(item-1\)/);
    assert.equal(/[\x00-\x1f]/.test(err.message), false);
    return true;
  });
});

test('assertBuyerStoreReady refreshes once for old rows and refuses every unknown without changing files', async t => {
  const makeDir = async (kind = 'approved') => {
    const dir = mkdtempSync(join(tmpdir(), 'TEST-start-refresh-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const [dbPath, journalPath] = startPaths(dir);
    const w = world(t);
    const op = approved(w);
    if (kind === 'handoff') w.handout(op.id);
    const jobId = dacs.generateCanonicalJobId();
    const terms = { buyer: { wallet: buyer }, seller: { claim: 'did:demos:agent:' + '4'.repeat(64) }, network: 'testnet',
      domain: { network: 'testnet', chainIdentity: FIXTURE_PROFILE.chainIdentity }, protocol: { jobId, wireProfile: oldProfile } };
    const saved = JSON.parse(w.db.prepare('SELECT state FROM operations WHERE id = ?').get(op.id).state);
    w.db.prepare('UPDATE operations SET job_id = ?, terms = ?, terms_hash = ?, state = ? WHERE id = ?')
      .run(jobId, JSON.stringify(terms), dacs.contentHash(terms), JSON.stringify({ ...saved, protocol: { ...saved.protocol, stage: w.ops.get(accountId, op.id).status } }), op.id);
    w.db.prepare('VACUUM INTO ?').run(dbPath);
    const j = openDurableWalletJournal({ path: journalPath, mode: 'create' });
    await j.put(intentFor(finishedOld), finishedOld);
    j.close();
    return { dir, dbPath, journalPath, opId: op.id };
  };

  // Refused when reading fails, moves A->B->A, or times out: message names open purchase, files byte-identical.
  for (const [label, opts] of [
    ['read-error', { onCall: name => name === 'getNetworkInfo' ? Promise.reject(new Error('offline')) : undefined }],
    ['identity-after', { blockHash: (n, c) => n ? 'a'.repeat(64) : c.includes('getNetworkInfo') ? 'f'.repeat(64) : first }],
    ['timeout', { timeoutMs: 60, onCall: name => name === 'getNetworkInfo' ? new Promise(resolve => setTimeout(() => resolve(Response.json({ result: 200, response: networkInfo(true, 0), require_reply: false, extra: null })), 200)) : undefined }],
  ]) {
    const { dir, dbPath, journalPath, opId } = await makeDir();
    const j = openDurableWalletJournal({ path: journalPath, mode: 'open' });
    const beforeDb = storeDigest(dir).find(([n]) => n === 'purchases.sqlite')[1];
    const beforeRows = j.entriesSync();
    try {
      const { transport } = makeTransport(t, j, opts);
      await assert.rejects(() => assertBuyerStoreReady(dbPath, journalPath, { transport, journal: j, now }), err => {
        assert.equal(err.code, 'previous_purchase_open', label);
        assert.ok(err.message.includes(opId), label);
        assert.ok(err.message.includes('Nothing was changed.'), label);
        return true;
      });
      assert.equal(storeDigest(dir).find(([n]) => n === 'purchases.sqlite')[1], beforeDb, label);
      assert.deepEqual(j.entriesSync(), beforeRows, label);
    } finally { j.close(); }
  }

  // Handed-out purchase makes zero node calls and refuses with named message.
  const ho = await makeDir('handoff');
  const hj = openDurableWalletJournal({ path: ho.journalPath, mode: 'open' });
  const hoBefore = storeDigest(ho.dir);
  try {
    const { transport, calls } = makeTransport(t, hj);
    await assert.rejects(() => assertBuyerStoreReady(ho.dbPath, ho.journalPath, { transport, journal: hj, now }), err => {
      assert.equal(err.code, 'previous_purchase_open');
      assert.ok(err.message.includes(ho.opId));
      return true;
    });
    assert.deepEqual(calls, []);
    assert.deepEqual(storeDigest(ho.dir), hoBefore);
  } finally { hj.close(); }

  // Healthy old-row store succeeds after ONE fresh reading and leaves files untouched; survives restart cleanly.
  const good = await makeDir();
  const oj = openDurableWalletJournal({ path: good.journalPath, mode: 'open' });
  const okBeforeDb = storeDigest(good.dir).find(([n]) => n === 'purchases.sqlite')[1];
  const okBeforeRows = oj.entriesSync();
  try {
    const { transport, calls } = makeTransport(t, oj);
    const recheck = await assertBuyerStoreReady(good.dbPath, good.journalPath, { transport, journal: oj, now });
    assert.equal(calls.filter(c => c === 'getNetworkInfo').length, 1);
    assert.deepEqual(calls, ['getBlockByNumber', 'getNetworkInfo', 'getBlockByNumber']);
    assert.equal(typeof recheck, 'function');
    const db = new DatabaseSync(good.dbPath, { readOnly: true });
    try { checkBuyerStart(db, { journal: oj }, now); } finally { db.close(); }
    assert.equal(storeDigest(good.dir).find(([n]) => n === 'purchases.sqlite')[1], okBeforeDb);
    assert.deepEqual(oj.entriesSync(), okBeforeRows);
  } finally { oj.close(); }

  // Real child killed right after start check leaves files identical and next start reaches the same answer.
  const childBefore = storeDigest(good.dir);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { openDurableWalletJournal } from ${JSON.stringify(new URL('../src/wallet/durable-journal.mjs', import.meta.url).href)};
    import { assertBuyerStoreReady } from ${JSON.stringify(new URL('../src/wallet/durable-journal.mjs', import.meta.url).href)};
    import { createDevnetAgreementTransport } from ${JSON.stringify(new URL('../src/wallet/devnet-native-transport.mjs', import.meta.url).href)};
    import { writingBoundary } from ${JSON.stringify(new URL('./helpers/transport-boundary.mjs', import.meta.url).href)};
    import { networkInfo } from ${JSON.stringify(new URL('./helpers/network-info.mjs', import.meta.url).href)};
    const j = openDurableWalletJournal({ path: ${JSON.stringify(good.journalPath)}, mode: 'open' });
    const ctx = () => ({ network: 'testnet', endpoint: ${JSON.stringify(expected.endpoint)}, transportAuthority: 'test', connectionId: 'test' });
    const owner = { getContext: ctx, acquireConnectionFence: () => ({ context: ctx(), release() {} }) };
    const transport = createDevnetAgreementTransport({ expected: ${JSON.stringify(expected)}, transportOwner: owner, journal: j, now: () => ${now()}, inclusionWaitMs: 0,
      boundary: writingBoundary({ owner, journal: j }), fetchImpl: async (_u, init) => {
        const { message, data } = JSON.parse(init.body).params[0];
        if (message === 'getBlockByNumber') return Response.json({ result: 200, response: { number: data.blockNumber, status: 'confirmed', hash: data.blockNumber ? 'a'.repeat(64) : ${JSON.stringify(first)}, content: { ordered_transactions: [] } }, require_reply: false, extra: null });
        return Response.json({ result: 200, response: networkInfo(true, 0), require_reply: false, extra: null });
      } });
    await assertBuyerStoreReady(${JSON.stringify(good.dbPath)}, ${JSON.stringify(good.journalPath)}, { transport, journal: j, now: () => ${now()} });
    process.kill(process.pid, 'SIGKILL');
  `], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal(storeDigest(good.dir).find(([n]) => n === 'purchases.sqlite')[1], childBefore.find(([n]) => n === 'purchases.sqlite')[1]);
});

test('resolved transfer filtering and saved signature domains apply together', async t => {
  const settleRow = (w, row) => {
    const content = row.signedTransaction.content, binding = row.networkBinding;
    const settled = approved(w);
    w.db.prepare('UPDATE operations SET status = ?, terms = ? WHERE id = ?').run(
      'settled_verified',
      JSON.stringify({ buyer: { wallet: buyer }, network: binding.network, domain: { network: binding.network, chainIdentity: binding.chainIdentity } }),
      settled.id,
    );
    w.db.prepare(`INSERT INTO write_coordinates (operation_id, kind, network, from_address, nonce_fence, expected_nonce, target, amount_os, payload, payload_hash, reported_tx_hash, verified_at, saved_at)
      VALUES (?, 'payment', ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?)`).run(
      settled.id, binding.network, content.from, row.nonce - 1, row.nonce, content.to, String(content.amount), digest({ kind: 'settled' }), row.hash, new Date(now()).toISOString(), new Date(now()).toISOString(),
    );
  };
  const taggedRows = await writtenTransfers(t, 'native', 0, 'observed', { chainIdentity: first, offset: 41 });
  const taggedOpen = taggedRows.find(([path, row]) => path === intentFor(row) && row.stage === 'broadcast-accepted')[1];

  // Without a saved domain or tagged witness, a settled untagged domain-signed row stays unknown.
  const w1 = world(t), op1 = approved(w1);
  settleRow(w1, openOld);
  await w1.journal.put(intentFor(openOld), openOld);
  const prove1 = createProvenUnpaid({ db: w1.db, journal: w1.journal, claimsKey, now });
  assert.equal(walletFactsSync(w1.journal, options).signed, 'unknown');
  assert.equal(prove1(op1), false);

  // With the matching domain in memory, raw walletFactsSync reads present while provenUnpaid ignores the settled row.
  journalDomains.set(w1.journal, new Map([[first, 0]]));
  assert.equal(walletFactsSync(w1.journal, options).signed, 'present');
  assert.equal(prove1(op1), true);

  // A wrong or conflicting domain in memory keeps provenUnpaid closed.
  for (const value of [null, 17]) {
    journalDomains.set(w1.journal, new Map([[first, value]]));
    assert.equal(walletFactsSync(w1.journal, options).signed, 'unknown');
    assert.equal(prove1(op1), false);
  }

  // A resolved tagged row still supplies the domain for an untagged row placed before it.
  const w2 = world(t), op2 = approved(w2);
  settleRow(w2, taggedOpen);
  const journal2 = { entriesSync: () => [[intentFor(openOld), openOld], [intentFor(taggedOpen), taggedOpen]] };
  const prove2 = createProvenUnpaid({ db: w2.db, journal: journal2, claimsKey, now });
  assert.equal(walletFactsSync(journal2, options).signed, 'present');
  assert.equal(prove2(op2), false);
  settleRow(w2, openOld);
  assert.equal(prove2(op2), true);

  // An ordinary observation can retain an earlier failure. Only verified
  // settlement of that signed transfer lets the next purchase use the wallet.
  const w3 = world(t), op3 = approved(w3);
  const proof = { blockNumber: 7, nonceFence: finishedOld.nonce - 1 };
  const observed = { ...finishedOld, failure: proof };
  const write = row => w3.journal.put(intentFor(observed), row);
  const prove3 = createProvenUnpaid({ db: w3.db, journal: w3.journal, claimsKey, now });
  journalDomains.set(w3.journal, new Map([[first, 0]]));
  await write(observed);
  assert.equal(prove3(op3), false);
  settleRow(w3, observed);
  assert.equal(walletFactsSync(w3.journal, options).signed, 'unknown');
  assert.equal(prove3(op3), true);
  for (const change of [
    { failure: { unsent: true } }, { failure: { ...proof, nonceFence: observed.nonce } },
    { failure: { ...proof, extra: true } }, { receipt: { ...observed.receipt, hash: '0'.repeat(64) } },
  ]) {
    await write({ ...observed, ...change });
    assert.equal(prove3(op3), false);
  }
  await write(observed);
  w3.db.prepare("UPDATE operations SET terms = json_set(terms, '$.protocol', json_object('partyCheck', 'two-sided')) WHERE status = 'settled_verified'").run();
  assert.equal(prove3(op3), false);

});

test('issued readback applies one shared signature check by number, by hash, and for history records', async t => {
  const mkRow = ({ chainIdentity = first, chainId = 0, tagged = false, bare = false, offset = 0 } = {}) => {
    const row = untagged(transfer('observed', 'native', buyer, 'Agreement', { nonce: 2, timestamp: now() + offset }));
    const pins = { network: 'testnet', chainIdentity, pinVersion: 'v1', transportAuthority: 'test', endpoint: 'https://rpc.invalid/' };
    row.networkBinding = { ...pins, bindingVersion: DEMOS_NETWORK_BINDING_VERSION, bindingId: bindingId(pins), connectionId: 'test',
      observedAt: now(), expiresAt: now() + 10000, source: { kind: 'block-zero-hash', blockNumber: 0, blockHash: chainIdentity, fallbackDocumentation: null } };
    row.receipt.network = 'testnet';
    row.receipt.chainIdentity = chainIdentity;
    row.signedTransaction.signature.data = signText(buyer, bare ? row.hash : `demos-tx:v1:${chainId}:${row.hash}`);
    if (tagged) row.signatureChainId = chainId;
    return row;
  };
  const capFor = (journal, pins) => ({ journal, pins: { network: pins.network, chainIdentity: pins.chainIdentity, pinVersion: pins.pinVersion } });
  const coordsFor = ({ nonce, signedTransaction: { content } }) => ({
    from: buyer, expectedNonce: nonce, target: content.to, amountOs: content.amount, payload: { content },
  });
  const historyJournal = (row, pinVersion = row.networkBinding.pinVersion) => {
    const lane = nativeWalletLaneKey(row.networkBinding, buyer);
    const artifactHash = digest(row.signedTransaction);
    const bytes = Buffer.from(JSON.stringify(row.signedTransaction)).toString('base64');
    const key = `eb/${encodeURIComponent(lane)}/${artifactHash}/p1/signed`;
    const record = { lane, artifactHash, passId: 'p1', state: 'signed', bytes, pinVersion };
    return { entries: async () => [[key, record]], entriesSync: () => [[key, record]] };
  };
  const operation = { id: 'TEST-op', terms: { protocol: { partyCheck: 'two-sided' } } };
  const checkBoth = async (row, { pins = row.networkBinding, domains, expectOk, label, laneRow } = {}) => {
    const rows = [[intentFor(row), row], ...(laneRow ? [[nativeWalletLaneKey(pins, buyer), laneRow]] : [])];
    const journal = { entries: async () => rows, entriesSync: () => rows };
    if (domains !== undefined) journalDomains.set(journal, domains);
    const sc = capFor(journal, pins), coordinates = coordsFor(row);
    const byNumber = () => findIssuedNativeTransfer({ sourceCapability: sc, operation, coordinates, events: [] });
    const byHash = () => findIssuedNativeTransfer({ sourceCapability: sc, operation, coordinates, events: [], expectedHash: row.hash });
    if (expectOk) {
      assert.equal((await byNumber()).hash, row.hash, `${label} by number`);
      assert.equal((await byHash()).hash, row.hash, `${label} by hash`);
    } else {
      await assert.rejects(byNumber, { code: 'payment_recovery_uncertain' }, `${label} by number`);
      await assert.rejects(byHash, { code: 'payment_recovery_uncertain' }, `${label} by hash`);
    }
  };
  const checkHistory = async (row, { pins = row.networkBinding, domains, pinVersion = pins.pinVersion, expectOk, label } = {}) => {
    const journal = historyJournal(row, pinVersion);
    if (domains !== undefined) journalDomains.set(journal, domains);
    const run = () => findIssuedNativeTransfer({ sourceCapability: capFor(journal, pins), operation, coordinates: coordsFor(row), events: [], expectedHash: row.hash });
    if (expectOk) assert.equal((await run()).hash, row.hash, `${label} history`);
    else await assert.rejects(run, { code: 'payment_recovery_uncertain' }, `${label} history`);
  };

  // Old rows without signatureChainId (bare-signed and domain-signed).
  const oldBare = mkRow({ bare: true, offset: 51 });
  const oldDomain = mkRow({ chainId: 0, offset: 52 });
  await checkBoth(oldBare, { expectOk: true, label: 'old bare no rig' });
  await checkHistory(oldBare, { expectOk: true, label: 'old bare no rig' });
  await checkBoth(oldDomain, { expectOk: false, label: 'old domain unknown' });
  await checkHistory(oldDomain, { expectOk: false, label: 'old domain unknown' });
  await checkBoth(oldDomain, { domains: new Map([[first, 0]]), expectOk: true, label: 'old domain saved match' });
  await checkHistory(oldDomain, { domains: new Map([[first, 0]]), expectOk: true, label: 'old domain saved match' });
  for (const bad of [null, 17]) {
    await checkBoth(oldDomain, { domains: new Map([[first, bad]]), expectOk: false, label: `old domain saved ${bad}` });
    await checkHistory(oldDomain, { domains: new Map([[first, bad]]), expectOk: false, label: `old domain saved ${bad}` });
  }

  // New rows with signatureChainId and malformed/disagreeing tags.
  const newRow = mkRow({ chainId: 0, tagged: true, offset: 53 });
  await checkBoth(newRow, { expectOk: true, label: 'new row valid' });
  const negZero = structuredClone(newRow);
  Object.defineProperty(negZero, 'signatureChainId', { value: -0, enumerable: true });
  await checkBoth(negZero, { expectOk: false, label: 'new row -0' });
  const ownUndef = structuredClone(newRow);
  Object.defineProperty(ownUndef, 'signatureChainId', { value: undefined, enumerable: true });
  await checkBoth(ownUndef, { expectOk: false, label: 'new row own undefined' });
  await checkBoth(newRow, { laneRow: negZero, expectOk: false, label: 'lane -0 disagrees with intent 0' });
  await checkBoth(oldBare, { laneRow: Object.defineProperty(structuredClone(oldBare), 'signatureChainId', { value: undefined, enumerable: true }), expectOk: false, label: 'lane own undefined disagrees with untagged intent' });

  // Rows of another network or pinVersion.
  const otherPins = { network: 'testnet', chainIdentity: second, pinVersion: 'v1' };
  const badVersionPins = { network: 'testnet', chainIdentity: first, pinVersion: 'v2' };
  await checkBoth(oldBare, { pins: otherPins, expectOk: false, label: 'other chainIdentity' });
  await checkBoth(newRow, { pins: otherPins, expectOk: false, label: 'new row other chainIdentity' });
  await checkBoth(newRow, { pins: badVersionPins, expectOk: false, label: 'new row other pinVersion' });
  await checkHistory(oldBare, { pinVersion: 'v2', expectOk: false, label: 'history other pinVersion' });

  // Active rig profile checks: bare refused, matching domain accepted, wrong chain/id refused.
  const net = await ownNetwork(t);
  await net.run(async () => {
    const rigId = net.rig.record.chainIdentity, rigChainId = net.rig.signatureChainId;
    const rigOldBare = mkRow({ chainIdentity: rigId, bare: true, offset: 61 });
    const rigOldDomain = mkRow({ chainIdentity: rigId, chainId: rigChainId, offset: 62 });
    const rigNew = mkRow({ chainIdentity: rigId, chainId: rigChainId, tagged: true, offset: 63 });
    const rigWrong = mkRow({ chainIdentity: rigId, chainId: rigChainId + 1, tagged: true, offset: 64 });
    const foreign = mkRow({ chainIdentity: second, chainId: rigChainId, tagged: true, offset: 65 });
    await checkBoth(rigOldBare, { expectOk: false, label: 'rig old bare' });
    await checkHistory(rigOldBare, { expectOk: false, label: 'rig old bare' });
    await checkBoth(rigOldDomain, { expectOk: true, label: 'rig old domain' });
    await checkHistory(rigOldDomain, { expectOk: true, label: 'rig old domain' });
    await checkBoth(rigOldDomain, { domains: new Map([[rigId, rigChainId + 1]]), expectOk: false, label: 'rig old domain conflict' });
    await checkBoth(rigNew, { expectOk: true, label: 'rig new matching' });
    await checkBoth(rigWrong, { expectOk: false, label: 'rig new wrong id' });
    await checkBoth(foreign, { expectOk: false, label: 'rig foreign chainIdentity' });
    await checkHistory(foreign, { expectOk: false, label: 'rig foreign chainIdentity' });
  });
});

const realTwoSidedOperation = (pins, content, id = 'TEST-op') => {
  const jobId = dacs.generateCanonicalJobId();
  const seller = 'did:demos:agent:' + '4'.repeat(64);
  const wireProfile = { base: dacs.DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS };
  const requirement = { required: [], optional: [] };
  const agesResult = dacs.readAgeSetting(undefined);
  assert.equal(agesResult.ok, true);
  const domain = { network: pins.network, rail: PURCHASE_RAIL, mode: 'public-chain-read', chainIdentity: pins.chainIdentity };
  const preparedAt = new Date(now()).toISOString();
  const approvalExpiresAt = new Date(now() + 3600000).toISOString();
  const baseTerms = {
    profile: PURCHASE_PROFILE,
    operation: 'purchase',
    network: domain.network,
    rail: domain.rail,
    domain,
    buyer: { accountId, wallet: buyer },
    seller: { claim: seller, payee: content.to },
    listing: { listingId: 'TEST-listing', version: 1, contentHash: digest({ listing: 'TEST-listing' }), anchor: { blockNumber: 0 } },
    price: { amountOs: String(content.amount), asset: 'DEM' },
    preparedAt,
    approvalExpiresAt,
  };
  const protocol = {
    wireProfile,
    profile: OFFLINE_AGREEMENT_PROFILE,
    orchestration: ORCHESTRATION,
    sellerAgent: 'https://seller.example',
    substrate: 'source-pinned-native-fixed-price-demo; finality-held',
    transportBinding: pins,
    agreementContext: DEM_DELIVERY_CONTEXT_SOURCE,
    nativeDelivery: NATIVE_DEM_DELIVERY_SOURCE,
    sellerCommitment: DEVNET_NATIVE_COMMITMENT_MARKER,
    sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION,
    nativePayment: NATIVE_AGREEMENT_PAYMENT,
    nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE,
    sellerTransport: {
      profile: DACS_SELLER_HTTP_V1,
      authority: 'TEST-authority',
      request: DACS_SELLER_HTTP_DOMAINS.request,
      delegation: DACS_SELLER_HTTP_DOMAINS.delegation,
      response: DACS_SELLER_HTTP_DOMAINS.response,
      durability: 'seller-intent-journal',
    },
    partyCheck: 'two-sided',
    requirement,
    requirementHash: dacs.requirementHash(requirement),
    credentialLimits: dacs.ageLimits(agesResult.value),
    jobId,
  };
  const terms = { ...baseTerms, protocol };
  return { id, terms, termsHash: dacs.contentHash(terms) };
};

test('matching lane and intent without the signing number cannot prove a numbered signature', async () => {
  const { networkBinding: pins, signedTransaction: { content }, nonce } = finishedOld;
  const rows = [[intentFor(finishedOld), finishedOld], [nativeWalletLaneKey(pins, buyer), structuredClone(finishedOld)]];
  const sourceCapability = { pins, journal: { entries: async () => rows } };
  const coordinates = { from: buyer, expectedNonce: nonce, target: content.to, amountOs: content.amount, payload: { content } };
  const operation = realTwoSidedOperation(pins, content);
  const read = expectedHash => findIssuedNativeTransfer({ sourceCapability, operation, coordinates, events: [], expectedHash });
  await assert.rejects(read(), { code: 'payment_recovery_uncertain' });
  await assert.rejects(read(finishedOld.hash), { code: 'payment_recovery_uncertain' });
  journalDomains.set(sourceCapability.journal, new Map([[pins.chainIdentity, 0]]));
  assert.equal((await read()).hash, finishedOld.hash);
  assert.equal((await read(finishedOld.hash)).hash, finishedOld.hash);
});

test('the same order without terms behaves as on phase 0 issued-readback.mjs', async () => {
  const { networkBinding: pins, signedTransaction: { content }, nonce } = finishedOld;
  const rows = [[intentFor(finishedOld), finishedOld], [nativeWalletLaneKey(pins, buyer), structuredClone(finishedOld)]];
  const sourceCapability = { pins, journal: { entries: async () => rows } };
  const coordinates = { from: buyer, expectedNonce: nonce, target: content.to, amountOs: content.amount, payload: { content } };
  const operation = { id: 'TEST-op' };
  // Phase 0 (b38fa65c9d592700d52a9a57b3bf89bdd1c6e14b) issued-readback.mjs:175,212 returns the matching
  // row directly without checking signatureChainId or journalDomains, and ignores expectedHash.
  const expected = { status: 'issued', hash: finishedOld.hash, signedTransaction: finishedOld.signedTransaction, journalStage: finishedOld.stage };
  assert.deepEqual(await findIssuedNativeTransfer({ sourceCapability, operation, coordinates, events: [] }), expected);
  assert.deepEqual(await findIssuedNativeTransfer({ sourceCapability, operation, coordinates, events: [], expectedHash: finishedOld.hash }), expected);
});
