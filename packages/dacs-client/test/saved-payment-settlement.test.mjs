// Which transaction hash may settle a purchase: own native payments require matching signed bytes in the wallet's intent row or
// dispatch history, competing hashes at the same nonce stay independent, contradicting entries for the same hash stay unknown,
// externally signed payments follow the base rule, and an unreadable/empty journal holds the payment open without clearing it.
import { BOUND_PIN_VERSION, NOW, signPayment } from './helpers/native-payment-relay.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, IDENTITY, transferContent } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
const { createLocalPurchaseAccount, createSqlitePurchaseStore } = await import('../src/index.mjs');
const { createPurchaseService } = await import('../src/purchases.mjs');

const CHILD = fileURLToPath(new URL('./fixtures/saved-payment-child.mjs', import.meta.url));
const RELAY_CHILD = fileURLToPath(new URL('./fixtures/payment-relay-child.mjs', import.meta.url));
const OTHER_HASH = '8'.repeat(64);
const CONFIRMING = [['p1', 'signed'], ['p1', 'confirm-started']];
const verify = (w, p, txHash) => w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, ...(txHash ? { txHash } : {}) });
const laneOf = (w) => nativeWalletLaneKey(w.native.source.pins, w.wallet.address);
const intentOf = (hash) => `devnet/native-transfer/${hash}`;
const usedByWallet = (w) => [...new Set(JSON.parse(w.table('wallet_nonce_consumptions')).map((row) => row.tx_hash))];

async function issued(t, name = 'TEST-payment') {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
  return { w, p: await w.issue(name) };
}
function includes(w, p, request) {
  w.node.set(p, { hash: request.hash, mode: 'executed', content: request.tx.content });
  w.chainNonce = p.expectedNonce;
}
function killChild(script, args) {
  const child = spawnSync(process.execPath, [...process.execArgv, script, JSON.stringify(args)], {
    encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' },
  });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
}
async function putIntent(w, request, { stage = 'broadcast-accepted', pinVersion = BOUND_PIN_VERSION, tx = request.tx } = {}) {
  const row = { stage, hash: tx.hash, nonce: tx.content.nonce, signedTransaction: tx, networkBinding: { ...await w.native.source.observeBinding(), pinVersion } };
  await w.durable.put(intentOf(tx.hash), row);
  await w.durable.put(laneOf(w), row);
  return row;
}
// Build a second valid signed transfer using a different wallet address, timestamp, or content change.
async function signedVariant(w, p, { address = w.wallet.address, sign = w.wallet.signHex, change = {} } = {}) {
  const base = w.coordinates.get(p.operationId).payload.content;
  const content = { ...transferContent({ ...w.coordinates.get(p.operationId), from: address }), timestamp: base.timestamp, ...change };
  const hash = sha256Hex(JSON.stringify(content));
  return { hash, tx: { hash, content, signature: { type: 'ed25519', data: sign(hash) }, status: '', blockNumber: null } };
}

for (const killAt of ['confirm-started', 'dispatch-started', 'intent']) {
  test(`own payment killed at ${killAt} settles from the journal after restart`, async (t) => {
    const { w, p } = await issued(t), request = await signPayment(w, p);
    const script = killAt === 'intent' ? CHILD : RELAY_CHILD;
    killChild(script, { journalPath: w.journalPath, clock: killAt === 'intent' ? NOW : NOW - 60_000, request, killAt });
    await w.restart();
    const hasIntent = (await w.durable.get(intentOf(request.hash))) !== undefined;
    assert.equal(hasIntent, killAt === 'intent');
    includes(w, p, request);
    const { operation, verification } = await verify(w, p, request.hash);
    assert.deepEqual([operation.status, verification.outcome, usedByWallet(w), w.sends()], ['settled_verified', 'verified', [request.hash], 0]);
  });
}

test('two signed transfers at the same nonce only settle their own asked hash', async (t) => {
  const { w, p } = await issued(t), request = await signPayment(w, p);
  const other = await w.parallelHandoff(p, 'TEST-other', '3000000000');
  const otherRequest = await signPayment(w, other);
  await w.recordPasses(otherRequest.tx, CONFIRMING);
  await putIntent(w, otherRequest);
  await w.recordPasses(request.tx, CONFIRMING);
  await putIntent(w, request);
  w.node.set(p, { hash: otherRequest.hash, mode: 'executed', content: otherRequest.tx.content });
  w.chainNonce = p.expectedNonce;
  const wrong = await verify(w, p, otherRequest.hash);
  assert.notEqual(wrong.operation.status, 'settled_verified');
  assert.equal(wrong.verification.outcome, 'mismatch_unproven');
  includes(w, p, request);
  const right = await verify(w, p, request.hash);
  assert.deepEqual([right.operation.status, right.verification.outcome], ['settled_verified', 'verified']);
});

test('contradicting records for the same hash stay unknown without clearing the pointer', async (t) => {
  const { w, p } = await issued(t), request = await signPayment(w, p);
  await w.recordPasses(request.tx, CONFIRMING);
  const altered = { ...request.tx, status: 'tampered' };
  await putIntent(w, request, { tx: altered });
  includes(w, p, request);
  const { operation, verification } = await verify(w, p, request.hash);
  assert.deepEqual([operation.status, verification.outcome, w.coordinates.get(p.operationId).reportedTxHash, w.sends()],
    ['broadcast_reported', 'transaction_unconfirmed', request.hash, 0]);
});

test('a row whose wrapper hash disagrees with its signed transaction stays unknown', async (t) => {
  for (const [target, wrapperHash, txHash] of [
    ['intent-wrapper', OTHER_HASH, 'own'],
    ['intent-tx', 'own', OTHER_HASH],
    ['lane-wrapper', OTHER_HASH, 'own'],
    ['lane-tx', 'own', OTHER_HASH],
  ]) {
    const { w, p } = await issued(t), request = await signPayment(w, p);
    const networkBinding = { ...await w.native.source.observeBinding(), pinVersion: BOUND_PIN_VERSION };
    const signed = txHash === 'own' ? request.tx : { ...request.tx, hash: txHash };
    const row = { stage: 'broadcast-accepted', hash: wrapperHash === 'own' ? request.hash : wrapperHash, nonce: request.tx.content.nonce, signedTransaction: signed, networkBinding };
    if (target.startsWith('lane')) {
      await putIntent(w, request);
      await w.durable.put(laneOf(w), row);
    } else {
      await w.durable.put(intentOf(row.hash), row);
      if (wrapperHash !== 'own') await w.durable.put(intentOf(request.hash), { ...row, hash: request.hash, signedTransaction: request.tx });
    }
    if (target === 'lane-tx') {
      const coords = w.coordinates.get(p.operationId);
      w.node.answer(request.hash, {
        observation: { status: 'included', txHash: request.hash, payer: coords.from, payee: coords.target, amountOs: coords.amountOs, blockNumber: 7, sourceDisposition: 'included' },
        body: { hash: request.hash, status: 'confirmed', blockNumber: 7, content: request.tx.content },
      });
      w.chainNonce = p.expectedNonce;
    } else includes(w, p, request);
    const { operation, verification } = await verify(w, p, request.hash);
    assert.deepEqual([operation.status, verification.outcome, w.coordinates.get(p.operationId).reportedTxHash, w.sends()],
      ['broadcast_reported', 'transaction_unconfirmed', request.hash, 0], target);
  }
});

test('unreadable or empty journal holds an own payment open and settles once readable', async (t) => {
  const { w, p } = await issued(t), request = await signPayment(w, p);
  includes(w, p, request);
  const empty = await verify(w, p, request.hash);
  assert.deepEqual([empty.operation.status, empty.verification.outcome, w.coordinates.get(p.operationId).reportedTxHash, w.sends()],
    ['broadcast_reported', 'transaction_unconfirmed', request.hash, 0]);
  await putIntent(w, request);
  const entries = w.durable.entries.bind(w.durable);
  w.durable.entries = async () => { throw new Error('TEST-journal-unreadable'); };
  const broken = await verify(w, p);
  assert.deepEqual([broken.operation.status, broken.verification.outcome, w.coordinates.get(p.operationId).reportedTxHash, w.sends()],
    ['broadcast_reported', 'transaction_unconfirmed', request.hash, 0]);
  w.durable.entries = entries;
  const settled = await verify(w, p);
  assert.deepEqual([settled.operation.status, settled.verification.outcome, w.sends()], ['settled_verified', 'verified', 0]);
});

test('externally signed non-native payment settles and replaces a hash under the base rule', async (t) => {
  const { w } = await issued(t), from = w.wallet.address, to = w.seller.address, amountOs = '2500000000';
  const terms = { buyer: { accountId: w.accountId, wallet: from }, seller: { claim: w.seller.claim, payee: to }, price: { amount: '2.5', amountOs },
    network: 'testnet', rail: 'demos-native:DEM', listing: { listingId: 'TEST-ext', version: 1, contentHash: 'a'.repeat(64) },
    domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: IDENTITY } };
  const { operation } = w.ops.createIdempotent({ accountId: w.accountId, kind: 'purchase', idempotencyKey: 'TEST-ext-key', request: {}, status: 'payment_handoff',
    terms, termsHash: 'd'.repeat(64), expiresAt: new Date(NOW + 1_800_000).toISOString() });
  const payload = buildNativeTransferPayload({ from, to, amountOs, nonce: 7, timestamp: NOW, encoding: 'os-string' });
  w.coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: 'testnet', from, nonceFence: 6, expectedNonce: 7, target: to, amountOs, payload });
  w.chainNonce = 6;
  const store = createSqlitePurchaseStore();
  const service = createPurchaseService({ db: w.db, ops: w.ops, coordinates: w.coordinates, store, verifier: w.verifier, chain: w.chain,
    accounts: createLocalPurchaseAccount({ db: w.db, store, wallet: from, now: () => NOW }),
    challenges: { issue: () => ({}), verifyAndConsume: () => ({}) }, protocol: null,
    purposes: { APPROVE_PURCHASE: 'TEST-approve' }, config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.example.invalid' },
    now: () => NOW, feeCeilingOs: '100000000000', paymentInclusionMarginMs: 180_000 });
  w.node.answer(OTHER_HASH, { observation: { status: 'not-found' } });
  const first = await service.verifyDeal({ accountId: w.accountId, operationId: operation.id, txHash: OTHER_HASH });
  assert.equal(first.verification.outcome, 'awaiting_inclusion');
  const content = { ...payload.content, from_ed25519_address: from };
  const realHash = sha256Hex(JSON.stringify(content));
  w.node.set({ operationId: operation.id }, { hash: realHash, mode: 'executed', content });
  w.chainNonce = 7;
  const settled = await service.verifyDeal({ accountId: w.accountId, operationId: operation.id, txHash: realHash });
  assert.deepEqual([settled.operation.status, settled.verification.outcome], ['settled_verified', 'verified']);
});

test('controls: bytes of another purchase, another timestamp, another signer, and a changed payload do not settle', async (t) => {
  // 1. Bytes of another purchase
  {
    const { w, p } = await issued(t);
    const other = await w.parallelHandoff(p, 'TEST-other-buy', '3000000000');
    const otherRequest = await signPayment(w, other);
    await putIntent(w, otherRequest);
    w.node.set(p, { hash: otherRequest.hash, mode: 'executed', content: otherRequest.tx.content });
    w.chainNonce = p.expectedNonce;
    const res = await verify(w, p, otherRequest.hash);
    assert.notEqual(res.operation.status, 'settled_verified');
  }
  // 2. Another timestamp
  {
    const { w, p } = await issued(t), coords = w.coordinates.get(p.operationId);
    const alt = await signedVariant(w, p, { change: { timestamp: coords.payload.content.timestamp + 1 } });
    await putIntent(w, alt);
    includes(w, p, alt);
    const res = await verify(w, p, alt.hash);
    assert.deepEqual([res.operation.status, res.verification.outcome], ['broadcast_reported', 'transaction_unconfirmed']);
  }
  // 3. Another signer (payer's address, another key's signature)
  {
    const { w, p } = await issued(t);
    const alt = await signedVariant(w, p, { sign: w.seller.signHex });
    await putIntent(w, alt);
    includes(w, p, alt);
    const res = await verify(w, p, alt.hash);
    assert.deepEqual([res.operation.status, res.verification.outcome], ['broadcast_reported', 'transaction_unconfirmed']);
  }
  // 4. Changed saved payload
  {
    const { w, p } = await issued(t), request = await signPayment(w, p);
    await putIntent(w, request);
    includes(w, p, request);
    const coords = w.coordinates.get(p.operationId);
    const changed = { ...coords.payload, content: { ...coords.payload.content, timestamp: coords.payload.content.timestamp + 5 } };
    w.db.prepare('UPDATE write_coordinates SET payload = ? WHERE operation_id = ?').run(canonicalize(changed), p.operationId);
    const res = await verify(w, p, request.hash);
    assert.deepEqual([res.operation.status, res.verification.outcome], ['broadcast_reported', 'transaction_unconfirmed']);
  }
});
