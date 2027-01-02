import test from 'node:test';
import assert from 'node:assert/strict';
import { nativePaymentContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';
import { BLOCK_SECONDS } from './helpers/agreement-create-node.mjs';
import { networkInfoBeforeNonceFork } from './helpers/network-info.mjs';
import { BARE_HASH_DOMAIN } from '../src/dacs/transaction-signature-domain.mjs';
import { agreementCreateWorldWithDomain as openWorld } from './helpers/agreement-create-world.mjs';

const { createPurchaseService } = await import('../src/purchases.mjs');
const { withTransaction } = await import('../src/dacs/transfer-record.mjs');
const { keyCallLane, walletLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');

async function refusedSignature(t) {
  const w = agreementCreateWorld(t), first = w.purchase();
  const sign = t.mock.method(w.buyer, 'signHex');
  w.wallet.outcome = 'self-refused';
  await w.submit(first);
  assert.equal(sign.mock.callCount(), 1);
  sign.mock.restore();
  const plan = await w.planOf(first);
  assert.deepEqual([plan.stage, w.wallet.requests, w.node.broadcasts], ['handoff-issued', 1, 0]);
  w.wallet.outcome = 'answers';
  w.node.nonce = plan.nonce + 1;
  await w.node.otherTransfer(w.source, plan);
  return { w, first, plan };
}

// The listing and seller commitment answer for the approved terms. The payment lane, handoff and verification use the purchase service.
async function pay(w, id) {
  const { terms, state: { protocol } } = w.row(id), { price, seller, listing } = terms;
  const sellerReceipt = { agreementHash: protocol.agreement.hash, reservedMaximumOs: String(BigInt(price.amountOs) + 3000n) };
  const at = new Date().toISOString();
  w.db.prepare('INSERT INTO challenges VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, id, 'TEST-approve', w.accountId, '{}', 'TEST', at, terms.approvalExpiresAt, at, w.buyer.address);
  w.db.prepare('INSERT INTO approvals VALUES (?,?,?,?,?,?,?)').run(id, id, id, w.buyer.address, w.row(id).termsHash, 'TEST', at);
  w.ops.transition(id, 'agreement_pending', 'approved', { state: { protocol: { ...protocol, sellerReceipt, commitment: { payee: seller.payee } } }, event: 'TEST-approved' });
  const transfers = [], blockNumber = 8;
  w.protocol.recheckCommitment = async () => {};
  const service = createPurchaseService({ ...w.options,
    verifier: { verify: async () => ({ transactable: true, price, payee: seller.payee, contentHash: listing.contentHash, evidence: { chainMode: terms.domain.mode } }) },
    chain: { ...w.options.chain, evidenceMode: terms.domain.mode,
      getTransaction: async hash => transfers.find(tx => tx.hash === hash),
      observeTransfer: async txHash => {
        const transfer = transfers.find(tx => tx.hash === txHash);
        const { from, to, amount, nonce } = transfer.content;
        return withTransaction({ status: 'included', execution: 'executed', nonce, txHash, blockNumber, payer: from, payee: to, amountOs: amount }, transfer);
      } } });
  const request = { operationId: id, token: w.ops.handoffTokenFor(id) };
  const offer = await service.prepareHandoff(request);
  assert.equal(offer.operation.status, 'payment_handoff', offer.refused);
  const key = walletLane({ network: terms.network, chainIdentity: terms.domain.chainIdentity, address: w.buyer.address });
  assert.equal((await service.nativePaymentLane({ ...request, key })).record.stage, 'broadcast-accepted');
  assert.equal((await service.prepareHandoff(request)).payload, null);
  const content = nativePaymentContent(offer.payload.content);
  assert.equal(content.nonce, w.node.nonce + 1);
  const tx = signedTransaction(content, w.buyer.signHex);
  transfers.push({ ...tx, status: 'confirmed', blockNumber });
  w.node.nonce = content.nonce;
  const paid = await service.reportWalletResult({ ...request, txHash: tx.hash });
  assert.deepEqual([paid.operation.status, paid.verification.outcome, transfers.length], ['settled_verified', 'verified', 1]);
  assert.equal(w.coordinates.get(id).reportedTxHash, tx.hash);
}

for (const restart of [false, true]) {
  test(`a later purchase waits after a refused signature whose transaction is unknown, also once another transfer used its number${restart ? ' and across a restart' : ''}`, async t => {
    const { w, first, plan } = await refusedSignature(t);
    if (restart) w.reopen();
    const second = w.purchase();
    for (let attempt = 0; attempt < 2; attempt++) {
      await w.submit(second);
      assert.deepEqual([await w.planOf(first), await w.planOf(second), w.wallet.requests, w.node.broadcasts], [plan, undefined, 1, 0]);
      assert.match(w.row(second).state.protocol.attempts.at(-1).reason, /the hash of its transaction is unknown/);
      w.node.head += 10 * (EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS);
      if (restart) w.reopen();
    }
  });
}

test('a partial broadcast record holds the handoff even with proof of another spend', async t => {
  const { w, first, plan } = await refusedSignature(t);
  const key = walletLaneKey(walletLane({ ...w.source.pins, address: plan.owner }));
  const partial = { stage: 'broadcast-started', nonce: plan.nonce };
  await w.journal.put(key, partial);
  await w.submit(w.purchase());
  assert.deepEqual(await w.planOf(first), plan);
  assert.deepEqual(await w.journal.get(key), partial);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 0]);
});

// Each case leaves one part out of what the wallet kept about another write of this account.
for (const [missing, keep] of [
  ['its signed bytes', () => ({ state: 'dispatch-started' })],
  ['its account number', (other) => { delete other.content.nonce; return { state: 'signed', bytes: Buffer.from(JSON.stringify(other)).toString('base64') }; }],
  ['its address', (other) => { delete other.content.to; return { state: 'signed', bytes: Buffer.from(JSON.stringify(other)).toString('base64') }; }],
]) {
  test(`a kept write without ${missing} leaves the claimed CREATE held`, async t => {
    const { w, first, plan } = await refusedSignature(t);
    const { createEffectHistory, nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
    const other = w.signCreate(plan.payload.content, { change: content => {
      content.to = `stor-${'1'.repeat(40)}`; content.nonce = plan.nonce + 5;
      content.data[1].metadata.logicalAddress = 'dacs4:deliverable:other';
    } });
    await createEffectHistory({ journal: w.journal }).append({ lane: nativeWalletLaneKey(w.source.pins, plan.owner), artifactHash: 'a'.repeat(64), passId: 'TEST-pass', ...keep(structuredClone(other)) });
    await w.submit(w.purchase()).catch(() => {});
    assert.deepEqual(await w.planOf(first), plan);
    assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 0]);
  });
}

test('a different CREATE using the same number keeps the next Agreement held after the number passes', async t => {
  const { w, first, plan } = await refusedSignature(t);
  const { createEffectHistory, nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
  const { walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');
  const { pins } = w.source;
  const content = structuredClone(plan.payload.content), create = content.data[1];
  create.metadata.logicalAddress = 'dacs4:deliverable:other';
  create.programName = logicalToStorageProgramName(create.metadata.logicalAddress);
  content.to = deriveStorageAddress(plan.owner, create.programName, plan.nonce, '');
  create.storageAddress = content.to;
  const other = w.signCreate(content), bytes = Buffer.from(JSON.stringify(other)), artifactHash = sha256Hex(bytes);
  await createEffectHistory({ journal: w.journal }).append({ lane: nativeWalletLaneKey(pins, plan.owner), operationId: `TEST-${artifactHash}`,
    kind: 'create', artifactHash, passId: 'TEST-pass', state: 'signed', bytes: bytes.toString('base64') });
  const key = walletLaneKey(walletLane({ ...pins, address: plan.owner }));
  await w.journal.put(key, { stage: 'broadcast-accepted', nonce: plan.nonce, hash: other.hash, signatureDomain: BARE_HASH_DOMAIN, signedTransaction: other });
  const second = w.purchase();
  await w.submit(second);
  assert.deepEqual([await w.planOf(first), await w.planOf(second), w.node.broadcasts], [plan, undefined, 0]);
});

const { agreementRequestHash, createDemosSr2WalletBridge } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
const { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE } = await import('../src/wallet/devnet-native-transport.mjs');
const { memoryJournal } = await import('./helpers/evidence-write-chain.mjs');
const { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } = await import('../src/wallet/storage-write-fate.mjs');
const { logicalToStorageProgramName, sha256Hex } = await import('@kynesyslabs/dacs');
const { deriveStorageAddress } = await import('../src/dacs/wallet-transactions.mjs');
const { recordKeyCalls, withOpenCreate } = await import('../src/wallet/key-calls.mjs');

// A session's two sets are shared by its permit and its approval view. An unrecognized permit supplies neither.
function permitBridge(w, { code, key = 'unused', journal = w.journal }) {
  const calls = { called: new Set(), closed: new Set() }, permit = {}, authorizePaidWrite = () => permit;
  recordKeyCalls(authorizePaidWrite, calls);
  if (key !== 'unknown') recordKeyCalls(permit, calls);
  const { network, endpoint } = w.source.pins;
  const wallet = {
    getPublicAccount: () => ({ address: w.buyer.address }),
    getWriteProfile: () => ({ profile: DEVNET_AGREEMENT_PROFILE, network, transactionKinds: [DEVNET_AGREEMENT_KIND] }),
    preparePaidWrite() {}, authorizePaidWrite,
    request: async ({ params: [approved] }, options) => {
      assert.equal(options.paidApproval, permit);
      w.wallet.requests++;
      if (key === 'taken') {
        const { from, to, nonce } = approved.transaction.content;
        const lane = keyCallLane({ ...w.source.pins, address: from, nativeAddress: to });
        await journal.put(walletLaneKey(lane), { stage: 'request-taken', requestId: 'TEST-request', requestHash: agreementRequestHash(approved), nonce });
      }
      if (key === 'lost' || key === 'self-refused') {
        const { content, hash } = w.signCreate(approved.transaction.content, {
          change: value => { value.reference_block = w.node.head; }, by: { signHex: () => undefined },
        });
        const lane = keyCallLane({ ...w.source.pins, address: content.from, nativeAddress: content.to });
        await journal.put(walletLaneKey(lane), called(content, agreementRequestHash(approved)));
        calls.called.add(content.to);
        if (key === 'self-refused') await withOpenCreate(journal, w.source.pins, { content, hash }, w.buyer.signHex.bind(w.buyer, hash));
      }
      if (key === 'called') {
        w.signCreate(approved.transaction.content);
        calls.called.add(approved.transaction.content.to);
      }
      return { success: false, error: { code } };
    },
  };
  const bridge = createDemosSr2WalletBridge({ network, rpcUrl: endpoint, journal, sourceCapability: w.source,
    walletFactory: () => wallet, obtainPaidWritePermit: () => permit });
  return { bridge, calls };
}

test('the next purchase completes unsigned retirement after the purchase and wallet stores reopen', async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  w.bridgeFor = () => permitBridge(w, { key: 'taken', code: 'outcome_unknown' }).bridge;
  await w.submit(id);
  w.bridgeFor = undefined;
  await w.cancel(id);
  const plan = await w.planOf(id), next = w.purchase();
  const key = walletLaneKey(keyCallLane({ ...w.source.pins, address: plan.owner, nativeAddress: plan.nativeAddress }));
  assert.equal((await w.journal.get(key)).stage, 'request-taken');
  w.onPut = (_, record) => {
    if (record.planId === plan.planId && record.stage === 'denied-unsigned') throw new Error('TEST stop before plan save');
  };
  await w.submit(next);
  assert.deepEqual([w.row(id).state.protocol.walletAnchor, (await w.journal.get(key)).stage, await w.planOf(id)], [null, 'key-closed', plan]);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 0]);
  w.onPut = undefined;
  w.reopen();
  await w.submit(next);
  assert.deepEqual([w.row(id).status, (await w.planOf(id)).stage, (await w.planOf(next)).stage], ['cancelled', 'denied-unsigned', 'verified']);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [2, 1]);
});

function inputOf(w, id) {
  const { draft, anchorAddress } = w.row(id).state.protocol.planned;
  return { writer: w.buyer.claim, logicalAddress: anchorAddress, artifactKind: 'Agreement', artifact: draft };
}

function called(content, requestHash) {
  const contentJson = JSON.stringify(content);
  return { stage: 'key-called', requestId: 'TEST-request', requestHash, nonce: content.nonce,
    hash: sha256Hex(contentJson), referenceBlock: content.reference_block, contentJson };
}

test('retirement proves an unused number across restart and a second purchase anchors and pays once', async t => {
  const w = agreementCreateWorld(t), first = w.purchase(), number = w.node.nonce;
  const { bridge, calls } = permitBridge(w, { key: 'lost', code: 'outcome_unknown' });
  w.bridgeFor = () => bridge;
  await w.submit(first);
  const plan = await w.planOf(first);
  assert.deepEqual([plan.stage, [...calls.called], w.wallet.requests, w.node.broadcasts], ['handoff-issued', [plan.nativeAddress], 1, 0]);
  await w.cancel(first);
  await assert.rejects(w.retire(first), { code: 'agreement_handoff_issued', message: /can be closed once block/ });
  w.node.head += EXECUTION_WINDOW_BLOCKS;
  w.node.searched = true;
  await assert.rejects(w.retire(first), { code: 'agreement_handoff_issued', message: /closing block is saved/ });
  w.reopen();
  w.bridgeFor = undefined;
  w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS - 1;
  await assert.rejects(w.retire(first), { code: 'agreement_handoff_issued', message: /once block/ });
  assert.deepEqual(await w.planOf(first), plan);
  w.node.head++;
  assert.deepEqual(await w.retire(first), { retired: true });
  const ended = { ...plan, stage: 'never-included', retirement: { reason: 'key-call-ended', proof: { numberUsedBy: null, sameLogicalAddress: false } } };
  assert.deepEqual(await w.planOf(first), ended);
  assert.deepEqual(await w.retire(first), { retired: true });
  assert.deepEqual([w.row(first).status, w.wallet.requests, w.node.broadcasts, w.node.nonce], ['cancelled', 1, 0, number]);
  const second = w.purchase();
  await w.submit(second);
  assert.deepEqual([(await w.planOf(second)).stage, w.wallet.requests, w.node.broadcasts], ['verified', 2, 1]);
  await pay(w, second);
  assert.deepEqual(await w.planOf(first), ended);
});

const OWN_WALLET_PROOF = { numberUsedBy: null, sameLogicalAddress: false };
const HELD_CALL = { code: 'agreement_handoff_issued' };
const BLOCK_SAVED = { ...HELD_CALL, message: /closing block is saved/ };
// The closing record names the node's build and the hash of the closing block itself.
const FORKS = { l2psSettlement: 0, referenceBlockRoom10: true };
const closingAt = (number) => ({ build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', block: { number, hash: number.toString(16).padStart(64, '0') } });

async function ownWalletPurchase(t) {
  const host = { reads: [], answer: record => record };
  const w = agreementCreateWorld(t, { readAgreementDelivery({ accountId, operationId }) {
    host.reads.push([accountId, operationId, inTransaction(w.db)]);
    return host.answer({ operationId, complete: true, delivery: { state: 'own-wallet', requestHash: row.requestHash } });
  } });
  const id = w.purchase(), { bridge } = permitBridge(w, { key: 'lost', code: 'outcome_unknown' });
  w.bridgeFor = () => bridge;
  await w.submit(id);
  w.bridgeFor = undefined;
  await w.cancel(id);
  const plan = await w.planOf(id);
  const key = walletLaneKey(keyCallLane({ ...w.source.pins, address: plan.owner, nativeAddress: plan.nativeAddress }));
  const row = await w.journal.get(key);
  assert.deepEqual([plan.stage, row.stage, w.wallet.requests, w.node.broadcasts], ['handoff-issued', 'key-called', 1, 0]);
  // The last block that can run the signed request is confirmed, and the node knows nothing of it.
  w.node.head = row.referenceBlock + EXECUTION_WINDOW_BLOCKS;
  w.node.fixedHashHeight = w.node.head;
  w.node.searched = true;
  const events = () => w.events(id, 'protocol_wallet_anchor_not_issued');
  const held = async (code = 'agreement_handoff_issued') => {
    const before = [w.row(id), await w.journal.get(key), w.node.calls.length];
    await assert.rejects(w.retire(id), { code });
    assert.deepEqual([w.row(id), await w.journal.get(key), w.node.calls.length], before);
    assert.deepEqual([await w.planOf(id), events(), w.wallet.requests, w.node.broadcasts], [plan, [], 1, 0]);
  };
  return { w, id, key, plan, row, host, events, held };
}

test('a wallet that declines its signed CREATE waits for its own closing proof across restart', async t => {
  const w = agreementCreateWorld(t), id = w.purchase(), sign = t.mock.method(w.buyer, 'signHex');
  w.bridgeFor = () => permitBridge(w, { key: 'self-refused', code: 'payload_mismatch' }).bridge;
  await w.submit(id);
  const plan = await w.planOf(id);
  assert.deepEqual([plan.stage, sign.mock.callCount(), w.wallet.requests, w.node.broadcasts], ['handoff-issued', 1, 1, 0]);
  const key = walletLaneKey(keyCallLane({ ...w.source.pins, address: plan.owner, nativeAddress: plan.nativeAddress }));
  const row = await w.journal.get(key);
  assert.deepEqual([row.stage, row.hash], ['key-called', sign.mock.calls[0].arguments[0]]);
  sign.mock.mockImplementation(() => assert.fail('the closing record must keep the key closed'));
  const checkClosed = () => assert.rejects(withOpenCreate(w.journal, w.source.pins,
    { content: JSON.parse(row.contentJson), hash: row.hash }, sign.bind(w.buyer, row.hash)), { code: 'paid_approval_used' });
  await w.cancel(id);
  w.reopen();
  w.node.head += EXECUTION_WINDOW_BLOCKS;
  w.node.fixedHashHeight = w.node.head;
  await assert.rejects(w.retire(id), BLOCK_SAVED);
  assert.deepEqual(await w.planOf(id), plan);
  const closing = closingAt(w.node.head);
  assert.deepEqual(await w.journal.get(key), { ...row, closing });
  await checkClosed();
  w.reopen();
  w.node.searched = true;
  w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.deepEqual((await w.planOf(id)).retirement, { reason: 'key-call-ended', proof: OWN_WALLET_PROOF });
  assert.deepEqual(await w.journal.get(key), { ...row, closing: { ...closing, proof: OWN_WALLET_PROOF, forks: FORKS } });
  await checkClosed();
  assert.deepEqual([sign.mock.callCount(), w.wallet.requests, w.node.broadcasts], [1, 1, 0]);
});

test('own-wallet closes the exact call, proves non-inclusion after restart and lets the next purchase pay once', async t => {
  const { w, id, key, plan, host, events } = await ownWalletPurchase(t);
  await assert.rejects(w.retire(id), BLOCK_SAVED);
  const closing = closingAt(w.node.head);
  assert.deepEqual((await w.journal.get(key)).closing, closing);
  assert.deepEqual([await w.planOf(id), events()], [plan, []]);
  w.reopen();
  w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  assert.deepEqual(await w.retire(id), { retired: true });
  const ended = { ...plan, stage: 'never-included', retirement: { reason: 'key-call-ended', proof: OWN_WALLET_PROOF } };
  assert.deepEqual(await w.planOf(id), ended);
  assert.deepEqual((await w.journal.get(key)).closing, { ...closing, proof: OWN_WALLET_PROOF, forks: FORKS });
  assert.deepEqual(events().map(event => event.reason), ['key-call-ended']);
  w.reopen();
  const calls = w.node.calls.length;
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.deepEqual(host.reads, Array(3).fill([w.accountId, id, true]));
  assert.deepEqual([w.node.calls.length, events().length, w.wallet.requests, w.node.broadcasts], [calls, 1, 1, 0]);
  const next = w.purchase();
  await w.submit(next);
  assert.deepEqual([(await w.planOf(next)).stage, w.wallet.requests, w.node.broadcasts], ['verified', 2, 1]);
  await pay(w, next);
  assert.deepEqual(await w.planOf(id), ended);
});

{
  const { build, block } = closingAt(100), proof = OWN_WALLET_PROOF;
  for (const [name, closing] of [
    ['null', null], ['array', []], ['string', ''], ['number', 0], ['boolean', false], ['unknown member', { extra: true }],
    ['build alone', { build }], ['block alone', { block }], ['proof alone', { proof }],
    ['missing build', { block, proof }], ['missing block', { build, proof }],
    ['empty block', { build, block: {} }], ['missing number', { build, block: { hash: block.hash } }],
    ['missing hash', { build, block: { number: block.number } }], ['empty proof', { build, block, proof: {} }],
    ['missing address check', { build, block, proof: { numberUsedBy: null } }],
    ['missing number check', { build, block, proof: { sameLogicalAddress: false } }],
    ['extra field', { build, block, proof, extra: true }],
  ]) {
    test(`own-wallet retirement refuses a closing record with ${name}`, async t => {
      const { w, key, row, held } = await ownWalletPurchase(t);
      await w.journal.put(key, { ...row, closing });
      await held();
    });
  }
}

test('own-wallet retirement resumes a bare mark only through its confirmed block, listed build and full window', async t => {
  const { w, id, key, row, plan, events } = await ownWalletPurchase(t);
  const mark = { ...row, closing: {} };
  await w.journal.put(key, mark);
  const pending = async (expected, error = HELD_CALL) => {
    await assert.rejects(w.retire(id), error);
    assert.deepEqual([await w.journal.get(key), await w.planOf(id), events(), w.wallet.requests, w.node.broadcasts],
      [expected, plan, [], 1, 0]);
  };
  w.node.head--;
  await pending(mark);
  w.reopen();
  await pending(mark);
  w.node.head++;
  w.node.version = 'unknown';
  await pending(mark);
  delete w.node.version;
  const saved = { ...row, closing: closingAt(w.node.head) };
  await pending(saved, BLOCK_SAVED);
  w.reopen();
  w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS - 1;
  await pending(saved);
  w.node.head++;
  await w.journal.put(key, { ...row, closing: { ...saved.closing, block: { ...saved.closing.block, hash: 'a'.repeat(64) } } });
  await pending(await w.journal.get(key));
  await w.journal.put(key, saved);
  w.reopen();
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.deepEqual((await w.journal.get(key)).closing, { ...saved.closing, proof: OWN_WALLET_PROOF, forks: FORKS });
  assert.equal((await w.planOf(id)).stage, 'never-included');
  const next = w.purchase();
  await w.submit(next);
  assert.deepEqual([(await w.planOf(next)).stage, w.wallet.requests, w.node.broadcasts], ['verified', 2, 1]);
});

test('own-wallet requires the same complete delivery in the purchase transaction before freeing the number', async t => {
  const { w, id, key, plan, host, events } = await ownWalletPurchase(t);
  await assert.rejects(w.retire(id), BLOCK_SAVED);
  const closed = await w.journal.get(key);
  w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  for (const change of [r => ({ ...r, complete: false }), r => ({ ...r, delivery: null }),
    r => ({ ...r, delivery: { ...r.delivery, state: 'claimed' } }), r => ({ ...r, delivery: { ...r.delivery, requestHash: '0'.repeat(64) } })]) {
    let reads = 0;
    host.answer = record => ++reads === 1 ? record : change(record);
    await assert.rejects(w.retire(id), HELD_CALL);
    assert.deepEqual([reads, await w.journal.get(key), await w.planOf(id), events()], [2, closed, plan, []]);
  }
  host.answer = record => record;
  assert.deepEqual(await w.retire(id), { retired: true });
});

test('own-wallet rechecks the delivery across stops between the closing mark, block, purchase, proof and plan saves', async t => {
  const { w, id, key, plan, host, events } = await ownWalletPurchase(t);
  const stop = matches => { w.onPut = (_, record) => { if (matches(record)) throw new Error('TEST-stop'); }; };
  stop(record => record.closing?.block);
  await assert.rejects(w.retire(id), HELD_CALL);
  assert.deepEqual((await w.journal.get(key)).closing, {});
  w.reopen();
  w.onPut = undefined;
  await assert.rejects(w.retire(id), BLOCK_SAVED);
  w.reopen();
  w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  stop(record => record.closing?.proof);
  await assert.rejects(w.retire(id), HELD_CALL);
  assert.deepEqual([events().length, (await w.journal.get(key)).closing.proof, await w.planOf(id)], [1, undefined, plan]);
  w.reopen();
  stop(record => record.stage === 'never-included');
  await assert.rejects(w.retire(id));
  assert.deepEqual([(await w.journal.get(key)).closing.proof, await w.planOf(id)], [OWN_WALLET_PROOF, plan]);
  w.reopen();
  w.onPut = undefined;
  host.answer = record => ({ ...record, complete: false });
  await assert.rejects(w.retire(id), HELD_CALL);
  assert.deepEqual(await w.planOf(id), plan);
  host.answer = record => record;
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.deepEqual([events().length, w.wallet.requests, w.node.broadcasts], [1, 1, 0]);
});

test('only a synchronous exact own-wallet answer permits checking a called key', async t => {
  const { host, held } = await ownWalletPurchase(t);
  const delivery = change => record => ({ ...record, delivery: { ...record.delivery, ...change } });
  for (const answer of [
    record => ({ ...record, complete: false }), () => { throw new Error('TEST-read'); }, async record => record,
    record => ({ ...record, operationId: 'other' }), delivery({ requestHash: '0'.repeat(64) }),
    record => ({ ...record, extra: true }), delivery({ extra: true }),
    ({ operationId, delivery }) => ({ operationId, delivery }), ({ complete, delivery }) => ({ complete, delivery }),
    ({ operationId, complete }) => ({ operationId, complete }), record => ({ ...record, delivery: { state: 'own-wallet' } }),
    record => ({ ...record, delivery: { requestHash: record.delivery.requestHash } }),
    record => ({ ...record, delivery: null }), ...['issued', 'claimed', 'retired', 'other'].map(state => delivery({ state })),
  ]) {
    host.answer = answer;
    await held();
  }
});

test('own-wallet requires the matching key-call row, content, number and reference block', async t => {
  const { w, key, row, held } = await ownWalletPurchase(t);
  w.rows = rows => rows.filter(([name]) => name !== key);
  await held('agreement_delivery_unproven');
  w.rows = undefined;
  await w.journal.put(key, { ...row, extra: true });
  await held('agreement_handoff_unproven');
  const { contentJson, ...withoutContent } = row;
  const changed = JSON.stringify({ ...JSON.parse(contentJson), timestamp: 0 });
  for (const value of [withoutContent, { ...row, requestHash: 'a'.repeat(64) }, { ...row, nonce: row.nonce + 1 },
    { ...row, referenceBlock: row.referenceBlock + 1 }, { ...row, contentJson: changed, hash: sha256Hex(changed) },
    { ...row, hash: 'b'.repeat(64) }, { ...row, closing: { extra: true } }]) {
    await w.journal.put(key, value);
    await held();
  }
});

test('a signed copy in either the wallet journal or dispatch history holds an own-wallet request', async t => {
  const { w, row, plan, held } = await ownWalletPurchase(t);
  const { createEffectHistory, nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
  const lane = nativeWalletLaneKey(w.source.pins, plan.owner), signedTransaction = { content: JSON.parse(row.contentJson) };
  const transfer = 'devnet/native-transfer/' + row.hash;
  await w.journal.put(transfer, { hash: row.hash, signedTransaction });
  await held();
  w.rows = rows => rows.filter(([name]) => name !== transfer);
  const bytes = Buffer.from(JSON.stringify(signedTransaction)).toString('base64');
  await createEffectHistory({ journal: w.journal }).append({ lane, artifactHash: 'a'.repeat(64), passId: 'TEST-pass', state: 'signed', bytes });
  await held();
});

async function retiredBlocker(t, metadata = { logicalAddress: 'direct' }, readAgreementDelivery) {
  const w = agreementCreateWorld(t, { readAgreementDelivery }), id = w.purchase(), from = w.buyer.address, to = 'stor-' + 'e'.repeat(40);
  const { network, chainIdentity } = w.source.pins;
  const key = keyCallLane({ network, chainIdentity, address: from, nativeAddress: to });
  const row = called({ network, chainIdentity, from, to, nonce: w.node.nonce + 1, type: 'storageProgram', reference_block: w.node.head,
    data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: to, programName: 'direct', metadata }] }, 'c'.repeat(64));
  await w.journal.put(key, row);
  await w.submit(id);
  assert.equal((await w.planOf(id)).blockedBy.key, key);
  await w.cancel(id);
  assert.deepEqual(await w.retire(id), { retired: true });
  w.node.head = row.referenceBlock + EXECUTION_WINDOW_BLOCKS;
  w.node.fixedHashHeight = w.node.head;
  w.node.searched = true;
  return { w, id, key, row };
}

test('the Agreement reader closes a recorded direct call in the transport journal under both number locks', async t => {
  const { retireUnsentAgreementCreate } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
  const w = agreementCreateWorld(t), id = w.purchase(), journal = memoryJournal();
  const { network, endpoint: rpcUrl, chainIdentity } = w.source.pins, from = w.buyer.address, to = 'stor-' + 'e'.repeat(40);
  const key = keyCallLane({ ...w.source.pins, address: from, nativeAddress: to });
  const row = called({ type: 'storageProgram', network, chainIdentity, from, to, nonce: w.node.nonce + 1, reference_block: w.node.head,
    data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: to, metadata: { logicalAddress: 'direct' } }] }, 'c'.repeat(64));
  await w.journal.put(key, row);
  const { bridge } = permitBridge(w, { journal, code: 'outcome_unknown' });
  await assert.rejects(bridge.anchor(inputOf(w, id)), { code: 'create-handoff-blocked' });
  const [, plan] = (await journal.entries()).find(([key]) => key.startsWith('sr2/adapter/'));
  assert.equal(plan.blockedBy.key, key);
  assert.equal(plan.blockedBy.journalId, w.journal.journalId);
  const retire = () => retireUnsentAgreementCreate({ network, rpcUrl, sourceCapability: w.source, journal },
    { writer: plan.writer, logicalAddress: plan.logicalAddress, agreementHash: plan.hash }, () => true);
  assert.deepEqual(await retire(), { retired: true });
  w.node.head += EXECUTION_WINDOW_BLOCKS;
  w.node.searched = true;
  const lane = walletLane({ ...w.source.pins, address: from });
  await w.journal.put(lane, { hash: row.hash });
  await assert.rejects(retire(), { code: 'agreement_handoff_issued', message: /signed bytes/ });
  assert.deepEqual(await w.journal.get(key), row);
  await w.journal.put(lane, null);
  await assert.rejects(retire(), BLOCK_SAVED);
  w.reopen();
  w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  assert.deepEqual(await retire(), { retired: true });
  assert.deepEqual((await w.journal.get(key)).closing.proof, OWN_WALLET_PROOF);
  assert.equal(await journal.get(key), undefined);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [0, 0]);
});

test('exclusive delivery for the original Agreement can prove its direct call after a restart', async t => {
  const { w, id, key, row, plan, host } = await ownWalletPurchase(t);
  const direct = keyCallLane({ ...w.source.pins, address: plan.owner, nativeAddress: plan.nativeAddress });
  await w.journal.put(direct, row);
  w.rows = rows => rows.filter(([name]) => name !== key);
  host.answer = answer => ({ ...answer, delivery: { ...answer.delivery, state: 'claimed' } });
  await assert.rejects(w.retire(id), HELD_CALL);
  assert.deepEqual(await w.journal.get(direct), row);
  host.answer = answer => answer;
  await assert.rejects(w.retire(id), BLOCK_SAVED);
  w.reopen();
  w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.deepEqual((await w.journal.get(direct)).closing.proof, OWN_WALLET_PROOF);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 0]);
});

test('a direct blocker reports the adapter hold through the purchase service', async t => {
  const { DemosSr2Error } = await import('../src/dacs/demos-sr2-adapter.mjs');
  const { w, id, key } = await retiredBlocker(t);
  await assert.rejects(w.retire(id), error => error.name === 'OperationError' && error.code === 'agreement_handoff_issued'
    && error.cause instanceof DemosSr2Error && error.cause.code === error.code && error.cause.message === error.message);
  assert.equal((await w.journal.get(key)).closing.block.number, w.node.head);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [0, 0]);
});

test('a direct blocker with unreadable signing content returns an operation error and stays held', async t => {
  const { w, id, key, row } = await retiredBlocker(t);
  for (const change of [{ hash: '0'.repeat(64) }, { contentJson: '{' }, { contentJson: '{}' }]) {
    const saved = { ...row, ...change };
    await w.journal.put(key, saved);
    await assert.rejects(w.retire(id), { name: 'OperationError', code: 'agreement_handoff_issued' });
    assert.deepEqual(await w.journal.get(key), saved);
  }
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [0, 0]);
});

test('a direct call without a logical address still checks its native destination', async t => {
  const { w, id, key, row } = await retiredBlocker(t, {});
  const { from, to } = JSON.parse(row.contentJson);
  const lane = walletLaneKey(walletLane({ ...w.source.pins, address: from }));
  const retain = address => w.journal.put(lane, { signedTransaction: { content: { to: address } } });
  await retain(to);
  await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued', message: /signed bytes/ });
  assert.deepEqual(await w.journal.get(key), row);
  await retain('stor-' + '3'.repeat(40));
  await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued', message: /closing block is saved/ });
  assert.equal((await w.journal.get(key)).closing.block.number, w.node.head);
});

test('host delivery retires only the unissued plan and leaves its direct blocker held', async t => {
  const { w, id, key, row } = await retiredBlocker(t, undefined, () => assert.fail('no handoff to check'));
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.deepEqual(await w.journal.get(key), row);
  const next = w.purchase();
  await w.submit(next);
  assert.deepEqual([(await w.planOf(next)).stage, w.wallet.requests, w.node.broadcasts], ['prepared', 0, 0]);
});

test('an ended purchase can retire only its recorded direct blocker while that call has no signed copy', async t => {
  for (const signed of [true, false]) {
    const w = agreementCreateWorld(t), first = w.purchase(), from = w.buyer.address, to = 'stor-' + 'e'.repeat(40);
    const { network, chainIdentity } = w.source.pins;
    const key = keyCallLane({ network, chainIdentity, address: from, nativeAddress: to });
    const content = { network, chainIdentity, from, to, nonce: w.node.nonce + 1, type: 'storageProgram', reference_block: w.node.head,
      data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: to, programName: 'direct', metadata: { logicalAddress: 'direct' } }] };
    const row = called(content, 'c'.repeat(64)), { hash, requestId, requestHash } = row;
    await w.journal.put(key, row);
    await w.submit(first);
    const plan = await w.planOf(first);
    assert.deepEqual([plan.stage, plan.blockedBy, w.wallet.requests], ['prepared', { key, hash, requestId, requestHash }, 0]);
    await w.cancel(first);
    assert.deepEqual(await w.retire(first), { retired: true });
    assert.equal((await w.planOf(first)).retirement.reason, 'purchase-ended-before-handoff');
    assert.deepEqual(await w.journal.get(key), row);
    if (signed) {
      await w.journal.put('devnet/native-transfer/' + hash, { hash, signedTransaction: { hash, content } });
      await assert.rejects(w.retire(first), { code: 'agreement_handoff_issued', message: /signed bytes/ });
      assert.deepEqual(await w.journal.get(key), row);
    } else {
      await assert.rejects(w.retire(first), { code: 'agreement_handoff_issued', message: /can be closed once block/ });
      w.node.head += EXECUTION_WINDOW_BLOCKS;
      w.node.searched = true;
      await assert.rejects(w.retire(first), { code: 'agreement_handoff_issued', message: /closing block is saved/ });
      assert.equal((await w.journal.get(key)).closing.block.number, w.node.head);
      w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
      assert.deepEqual(await w.retire(first), { retired: true });
      assert.deepEqual((await w.journal.get(key)).closing.proof, { numberUsedBy: null, sameLogicalAddress: false });
    }
    assert.deepEqual([w.row(first).status, w.wallet.requests, w.node.broadcasts], ['cancelled', 0, 0]);
  }
});

test('an unknown outcome with a permit keeps the handoff even without a key row', async t => {
  const w = agreementCreateWorld(t), id = w.purchase(), { bridge, calls } = permitBridge(w, { code: 'outcome_unknown' });
  const result = await bridge.anchor(inputOf(w, id));
  assert.deepEqual([result.status, result.code, (await w.planOf(id)).stage, calls.closed.size, w.wallet.requests, w.node.broadcasts],
    ['indeterminate', 'outcome_unknown', 'handoff-issued', 0, 1, 0]);
});

for (const code of ['create_number_held', 'upstream_unavailable', 'network_binding_required', 'network_binding_unavailable', 'payload_mismatch']) {
  test(`beside a permit ${code} frees a CREATE only with proof from its session`, async t => {
    const w = agreementCreateWorld(t), id = w.purchase(), input = inputOf(w, id);
    for (const key of ['called', 'unknown', 'unused']) {
      const journal = memoryJournal();
      const { bridge, calls } = permitBridge(w, { code, key, journal });
      const result = await bridge.anchor(input);
      const plan = await journal.get('sr2/adapter/' + result.plan.planId);
      assert.deepEqual([result.status, result.code, w.node.broadcasts], ['rejected', code, 0], key);
      assert.deepEqual([plan.stage, calls.closed.has(plan.nativeAddress)], key === 'unused' ? ['denied-unsigned', true] : ['handoff-issued', false], key);
    }
  });
}

test('a CREATE with a different storage address keeps its handoff and permit held', async t => {
  const w = agreementCreateWorld(t), first = w.purchase(), next = w.purchase(), journal = memoryJournal();
  const { bridge, calls } = permitBridge(w, { code: 'outcome_unknown', journal });
  const { plan } = await bridge.anchor(inputOf(w, first));
  const key = 'sr2/adapter/' + plan.planId, saved = await journal.get(key);
  saved.payload.content.data[1].storageAddress = 'stor-' + 'e'.repeat(40);
  await journal.put(key, saved);
  await w.node.otherTransfer(w.source, saved);
  w.node.nonce = plan.nonce + 1;
  await assert.rejects(bridge.anchor(inputOf(w, next)), { code: 'wallet-fenced' });
  assert.deepEqual(await journal.get(key), saved);
  assert.deepEqual([calls.closed.size, w.wallet.requests, w.node.broadcasts], [0, 1, 0]);
});

test('a storage proof keeps the handoff and permit held, whether it is behind the spend or not', async t => {
  const w = agreementCreateWorld(t), first = w.purchase(), next = w.purchase(), journal = memoryJournal();
  const { bridge, calls } = permitBridge(w, { code: 'outcome_unknown', journal });
  const { plan } = await bridge.anchor(inputOf(w, first));
  const proof = await w.node.otherTransfer(w.source, { ...plan, owner: w.buyer.address });
  w.node.nonce = plan.nonce + 1;
  for (const behind of [0, 1]) {
    proof.asOfBlock -= behind;
    await assert.rejects(bridge.anchor(inputOf(w, next)), { code: 'wallet-fenced' });
    assert.equal((await journal.get('sr2/adapter/' + plan.planId)).stage, 'handoff-issued');
    assert.deepEqual([calls.closed.size, w.wallet.requests, w.node.broadcasts], [0, 1, 0]);
  }
  assert.ok(!w.node.calls.includes('getStorageProof'), 'the spend shows nothing about the CREATE, so its proof is not read');
});

test('a used account number closes no permit session and keeps the CREATE held', async t => {
  const w = agreementCreateWorld(t), first = w.purchase(), next = w.purchase(), journal = memoryJournal();
  const original = permitBridge(w, { code: 'outcome_unknown', journal });
  const { plan } = await original.bridge.anchor(inputOf(w, first));
  const later = permitBridge(w, { code: 'outcome_unknown', journal });
  w.node.nonce = plan.nonce;
  await assert.rejects(later.bridge.anchor(inputOf(w, next)), { code: 'wallet-fenced' });
  assert.equal(original.calls.closed.size, 0);
  w.node.nonce++;
  await w.node.otherTransfer(w.source, { ...plan, owner: w.buyer.address });
  await assert.rejects(later.bridge.anchor(inputOf(w, next)), { code: 'wallet-fenced', message: /the hash of its transaction is unknown/ });
  assert.equal((await journal.get('sr2/adapter/' + plan.planId)).stage, 'handoff-issued');
  assert.deepEqual([original.calls.closed.size, later.calls.closed.size, w.wallet.requests], [0, 0, 1]);
});

test('a plan whose number the account passed by far is held and gets no reason of an end', async t => {
  const w = agreementCreateWorld(t), first = w.purchase(), next = w.purchase(), journal = memoryJournal();
  const { bridge } = permitBridge(w, { code: 'outcome_unknown', journal });
  const { plan } = await bridge.anchor(inputOf(w, first));
  w.node.nonce = plan.nonce + 20;
  await w.node.otherTransfer(w.source, { ...plan, owner: w.buyer.address });
  await assert.rejects(bridge.anchor(inputOf(w, next)), { code: 'wallet-fenced' });
  const saved = await journal.get('sr2/adapter/' + plan.planId);
  assert.deepEqual([saved.stage, saved.retirement], ['handoff-issued', undefined]);
});

test('a later call retries the full permit proof after a handoff readback fails', async t => {
  const w = agreementCreateWorld(t), id = w.purchase(), input = inputOf(w, id);
  for (const failAt of [1, 2]) {
    const journal = memoryJournal(), { get } = journal;
    const { bridge, calls } = permitBridge(w, { code: 'outcome_unknown', journal });
    let reads = 0, planKey;
    journal.get = async key => {
      const row = await get(key);
      if (row?.stage === 'handoff-issued' && ++reads === failAt) {
        planKey = key;
        throw new Error('TEST handoff readback unavailable');
      }
      return row;
    };
    await assert.rejects(bridge.anchor(input), /TEST handoff readback unavailable/);
    const saved = await get(planKey);
    assert.deepEqual([saved.stage, calls.closed.size, w.wallet.requests], ['handoff-issued', 0, 0]);
    const later = permitBridge(w, { code: 'outcome_unknown', journal });
    w.node.before = () => { throw new Error('TEST no node answer'); };
    await later.bridge.anchor(input);
    assert.deepEqual(await get(planKey), saved);
    w.node.before = undefined;
    await later.bridge.anchor(input);
    assert.deepEqual([(await get(planKey)).stage, [...calls.closed], w.wallet.requests, w.node.broadcasts],
      ['denied-unsigned', [saved.nativeAddress], 0, 0], String(failAt));
  }
});

const { createEffectHistory, nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
const heldCreate = { code: 'agreement_handoff_issued' };

async function signedStop(t, at = 'history', readAgreementDelivery, expired = false) {
  const w = agreementCreateWorld(t, { readAgreementDelivery }), id = w.purchase();
  const { bridge } = permitBridge(w, { key: 'lost', code: 'outcome_unknown' });
  w.bridgeFor = () => bridge;
  await w.submit(id);
  w.bridgeFor = undefined;
  const plan = await w.planOf(id), { owner: address, nativeAddress, nonce } = plan, { pins } = w.source;
  const key = walletLaneKey(keyCallLane({ ...pins, address, nativeAddress }));
  const { hash, contentJson } = await w.journal.get(key);
  const signedTransaction = { hash, content: JSON.parse(contentJson), signature: { type: 'ed25519', data: w.buyer.signHex(hash) } };
  const bytes = Buffer.from(JSON.stringify(signedTransaction)), lane = nativeWalletLaneKey(pins, address);
  const wallet = walletLaneKey(walletLane({ ...pins, address })), intent = 'devnet/native-transfer/' + hash;
  const issued = { hash, nonce, signedTransaction, stage: 'broadcast-started', networkBinding: await w.source.observeBinding() };
  const record = { ...issued, signatureDomain: BARE_HASH_DOMAIN };
  if (at !== 'wallet') await createEffectHistory({ journal: w.journal }).append({ lane, artifactHash: sha256Hex(bytes),
    passId: 'p1', operationId: 'TEST-' + hash, kind: 'create', pinVersion: pins.pinVersion, state: 'signed', bytes: bytes.toString('base64') });
  if (at !== 'history') await w.journal.put(wallet, record);
  if (at === 'issued') {
    await w.journal.put(lane, issued);
    await w.journal.put(intent, issued);
  }
  if (expired) w.ops.transition(id, 'agreement_pending', 'expired');
  else await w.cancel(id);
  w.node.searched = true;
  return { w, id, plan, hash, key, lane, wallet, intent, issued, record };
}

for (const copy of ['call', 'wallet']) {
  test(`a read-only purchase source waits for the full proof of the exact ${copy} record`, async t => {
    const { registerHeldTransportFacade } = await import('../src/wallet/devnet-native-transport.mjs');
    const { retireUnsentAgreementCreate } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
    const { w, id, key, plan } = copy === 'wallet' ? await signedStop(t, 'wallet') : await ownWalletPurchase(t);
    const { requestHash, referenceBlock } = await w.journal.get(key);
    let exclusive = false, checks = 0;
    const retire = () => {
      const { pins, journal, checkRoute, observeBinding, readRpc, binding } = w.source;
      const sourceCapability = Object.freeze({ pins, journal, checkRoute, observeBinding, readRpc, binding, transportBinding: w.source.transportBinding });
      registerHeldTransportFacade(sourceCapability, w.source);
      return retireUnsentAgreementCreate({ network: pins.network, rpcUrl: pins.endpoint, journal: w.journal, sourceCapability,
        readAgreementDelivery: () => assert.fail('delivery belongs to the purchase transaction') },
      { writer: plan.writer, logicalAddress: plan.logicalAddress, agreementHash: plan.hash }, (hash, unsigned, confirmed, called) => {
        checks++;
        assert.deepEqual([hash, unsigned, called], [requestHash, false, true]);
        return exclusive;
      });
    };
    w.node.head = referenceBlock + EXECUTION_WINDOW_BLOCKS;
    await assert.rejects(retire(), HELD_CALL);
    assert.ok(checks > 0);
    assert.deepEqual(await w.planOf(id), plan);
    exclusive = true;
    await assert.rejects(retire(), HELD_CALL);
    w.reopen();
    w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS - 1;
    await assert.rejects(retire(), HELD_CALL);
    assert.deepEqual(await w.planOf(id), plan);
    w.node.head++;
    assert.deepEqual(await retire(), { retired: true });
    assert.equal((await w.planOf(id)).stage, 'never-included');
    assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 0]);
  });
}

// The wallet record is read by the transport itself; its case is the connection switch between the own window and the closing proof.
test('a read-only purchase source on another connection keeps the call record held and unchanged', async t => {
  const { registerHeldTransportFacade } = await import('../src/wallet/devnet-native-transport.mjs');
  const { retireUnsentAgreementCreate } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
  const { w, id, key, plan } = await ownWalletPurchase(t);
  const { referenceBlock } = await w.journal.get(key);
  let lost = false, routeChecks = 0;
  const retire = () => {
    const { pins, journal, observeBinding, readRpc, binding, transportBinding } = w.source;
    const checkRoute = async (...request) => {
      routeChecks++;
      if (lost) throw new Error('The proof connection changed');
      return w.source.checkRoute(...request);
    };
    const sourceCapability = Object.freeze({ pins, journal, checkRoute, observeBinding, readRpc, binding, transportBinding });
    registerHeldTransportFacade(sourceCapability, w.source);
    return retireUnsentAgreementCreate({ network: pins.network, rpcUrl: pins.endpoint, journal: w.journal, sourceCapability,
      readAgreementDelivery: () => assert.fail('delivery belongs to the purchase transaction') },
    { writer: plan.writer, logicalAddress: plan.logicalAddress, agreementHash: plan.hash }, () => true);
  };
  w.node.head = referenceBlock + EXECUTION_WINDOW_BLOCKS;
  await assert.rejects(retire(), HELD_CALL);
  w.reopen();
  w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  const saved = await w.journal.get(key);
  lost = true; routeChecks = 0;
  await assert.rejects(retire());
  assert.ok(routeChecks > 0, 'the route check was asked');
  assert.deepEqual(await w.journal.get(key), saved);
  assert.deepEqual(await w.planOf(id), plan);
  lost = false;
  assert.deepEqual(await retire(), { retired: true });
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 0]);
});

for (const copy of ['call', 'wallet']) {
  test(`retirement and the next purchase require the saved block and hash of the ${copy} after restart`, async t => {
    const s = copy === 'wallet' ? await signedStop(t, 'wallet') : await ownWalletPurchase(t);
    const { w, id, key, plan } = s;
    if (copy === 'wallet') w.node.head += EXECUTION_WINDOW_BLOCKS;
    await assert.rejects(w.retire(id), HELD_CALL);
    w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
    assert.deepEqual(await w.retire(id), { retired: true });
    const target = s.intent ?? key, saved = await w.journal.get(target), next = w.purchase();
    const { block } = saved.closing;
    for (const change of [{ hash: '0'.repeat(64) }, { closing: {} }, { closing: { ...saved.closing, block: { number: block.number } } },
      { closing: { ...saved.closing, block: { ...block, number: 0 } } }]) {
      await w.journal.put(target, { ...saved, ...change });
      w.reopen();
      await assert.rejects(w.retire(id), HELD_CALL);
      await w.submit(next);
      assert.deepEqual([await w.planOf(next), w.wallet.requests, w.node.broadcasts], [undefined, 1, 0]);
      assert.equal((await w.planOf(id)).planId, plan.planId);
    }
    await w.journal.put(target, saved);
    assert.deepEqual(await w.retire(id), { retired: true });
    await w.submit(next);
    assert.equal((await w.planOf(next)).stage, 'verified');
    assert.equal(w.node.broadcasts, 1);
  });
}

// Another transfer of the wallet takes the number in the next block, inside the window of the signed CREATE, and one more block follows it.
async function otherSpend({ w, plan }) {
  w.node.nonce = plan.nonce;
  const proof = await w.node.otherTransfer(w.source, plan), shown = w.node.readSpend, { blockHash } = w.node;
  const at = w.node.head + 1, next = at + 1, { anchorParent: parent, anchor } = proof, [hash] = parent.content.ordered_transactions;
  w.node.head = next;
  proof.asOfBlock = at;
  Object.assign(parent, { number: at, hash: blockHash(at) });
  Object.assign(parent.content, { number: at, previousHash: blockHash(at - 1) });
  Object.assign(anchor, { number: next, hash: blockHash(next) });
  Object.assign(anchor.content, { number: next, previousHash: parent.hash, ordered_transactions: [] });
  Object.assign(shown({ message: 'getTxByHash', data: { hash } }), { blockNumber: at });
  Object.assign(shown({ message: 'getTransactionStatus', data: { hash } }), { blockNumber: at, checkedThroughBlock: next, resultCommittedInBlock: next });
  w.node.readSpend = request => (request?.message === 'getBlockByNumber' ? { [at]: parent, [next]: anchor }[request.data.blockNumber] : shown(request));
  return proof;
}

// The chain confirms the last block that can run the signed CREATE, one call saves it as the closing block, and the chain passes its whole window.
async function passOwnWindow({ w, id }) {
  w.node.head += EXECUTION_WINDOW_BLOCKS;
  await assert.rejects(w.retire(id), heldCreate);
  w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
}

test('an expired purchase waits for the signed CREATE in its history to be closed across restart', async t => {
  const stopped = await signedStop(t, 'history', undefined, true), { w, id, key, hash, plan } = stopped;
  w.reopen();
  assert.deepEqual([w.row(id).status, (await w.journal.get(key)).stage, w.node.broadcasts], ['expired', 'key-called', 0]);
  await passOwnWindow(stopped);
  assert.deepEqual(await w.planOf(id), plan);
  w.reopen();
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.deepEqual((await w.planOf(id)).retirement, { reason: 'signed-create-ended', proof: { hash, nonce: plan.nonce, neverExecuted: true } });
  assert.deepEqual([w.row(id).status, w.wallet.requests, w.node.broadcasts], ['expired', 1, 0]);
});

test('an ended signed CREATE stays held beside a committed replacement, and its own blocks release the wallet for one later payment', async t => {
  const stopped = await signedStop(t), { w, id, plan, hash, intent } = stopped;
  w.reopen();
  await otherSpend(stopped);
  const before = w.row(id);
  await assert.rejects(w.retire(id), heldCreate);
  assert.deepEqual(await w.planOf(id), plan);
  await passOwnWindow(stopped);
  assert.deepEqual(await w.retire(id), { retired: true });
  const ended = await w.planOf(id);
  assert.equal(ended.stage, 'never-included');
  assert.equal(ended.retirement.reason, 'signed-create-ended');
  assert.deepEqual(ended.retirement.proof, { hash, nonce: plan.nonce, neverExecuted: true });
  const { failure, closing } = await w.journal.get(intent);
  assert.deepEqual([failure.supersededByHash, failure.blockNumber], [undefined, closing.block.number]);
  assert.deepEqual([w.row(id), w.host.questions, w.wallet.requests, w.node.broadcasts], [before, 0, 1, 0]);
  assert.equal(before.status, 'cancelled');
  w.reopen();
  assert.deepEqual(await w.retire(id), { retired: true });
  const second = w.purchase();
  await w.submit(second);
  assert.deepEqual([(await w.planOf(second)).nonce, w.wallet.requests, w.node.broadcasts], [plan.nonce + 1, 2, 1]);
  await pay(w, second);
  assert.deepEqual(await w.planOf(id), ended);
});

const { issuanceWorld } = await import('./helpers/purchase-issuance-world.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');

async function saveOtherOrder(t, w) {
  const b = await issuanceWorld(t, { restored: true, jobId: '01M5YKPJG0248H248H248H248J' });
  assert.notEqual(b.operation.terms.buyer.wallet, w.buyer.address);
  assert.equal(b.rows.has(b.callKey), false);
  for (const [key, row] of b.rows) await w.journal.put(key, row);
  return b;
}

async function readWithTwoHandles(w, b, walletPath = w.journal.path) {
  const open = path => openDurableWalletJournal({ path, mode: 'open', expectedJournalId: w.journalId });
  const journal = open(w.journal.path);
  try {
    const wallet = open(walletPath);
    try { return await b.readFrom(journal, wallet); } finally { wallet.close(); }
  } finally { journal.close(); }
}

test('a retired signed CREATE leaves another wallet readable for issuance and Pay across restart and two handles', async t => {
  const stopped = await signedStop(t, 'wallet'), { w, id, key, wallet, hash, plan } = stopped;
  await passOwnWindow(stopped);
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.deepEqual((await w.planOf(id)).retirement, { reason: 'signed-create-ended', proof: { hash, nonce: plan.nonce, neverExecuted: true } });
  assert.equal(await w.journal.get(wallet), null);
  assert.equal(JSON.parse((await w.journal.get(key)).contentJson).to, plan.nativeAddress);
  const b = await saveOtherOrder(t, w), saved = await w.journal.entries();
  assert.deepEqual(await b.readFrom(w.journal), [b.proof, b.gate]);
  w.reopen();
  assert.deepEqual(await b.readFrom(w.journal), [b.proof, b.gate]);
  assert.deepEqual(await readWithTwoHandles(w, b), [b.proof, b.gate]);
  assert.deepEqual(await w.journal.entries(), saved);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts, b.node.broadcasts], [1, 0, 0]);
});

test('one closed call counts once through peer handles and twice in a copy with the same journal ID', async t => {
  const { join } = await import('node:path');
  const w = agreementCreateWorld(t), b = await saveOtherOrder(t, w), a = await issuanceWorld(t);
  const { requestHash } = a.rows.get(a.callKey);
  await w.journal.put(a.callKey, { stage: 'key-closed', requestHash });
  assert.deepEqual(await b.readFrom(w.journal), [b.proof, b.gate]);
  assert.deepEqual(await readWithTwoHandles(w, b), [b.proof, b.gate]);
  assert.deepEqual(await readWithTwoHandles(w, b, join(w.image(), 'journal.sqlite')), [null, null]);
});

test('a peer view must still agree on the order and return the required wallet lane', async t => {
  const w = agreementCreateWorld(t), b = await saveOtherOrder(t, w);
  const journal = openDurableWalletJournal({ path: w.journal.path, mode: 'open', expectedJournalId: w.journalId });
  try {
    const rows = await journal.entries();
    assert.deepEqual(await b.readFrom(journal, { ...journal }), [b.proof, b.gate]);
    assert.deepEqual(await b.readFrom(journal, { ...journal, entries: async () => rows.filter(([key]) => key !== b.intentKey) }), [null, null]);
    assert.deepEqual(await b.readFrom(journal, { ...journal, get: key => key === b.walletKey ? null : journal.get(key) }), [null, null]);
  } finally { journal.close(); }
});

test('a wallet copy alone closes at an unused number only after the full window across restart', async t => {
  const { w, id, plan, wallet, intent } = await signedStop(t, 'wallet');
  await assert.rejects(w.retire(id), heldCreate);
  w.node.head += EXECUTION_WINDOW_BLOCKS;
  await assert.rejects(w.retire(id), heldCreate);
  assert.ok((await w.journal.get(intent)).closing.block);
  w.reopen();
  w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS - 1;
  await assert.rejects(w.retire(id), heldCreate);
  assert.deepEqual(await w.planOf(id), plan);
  assert.ok(await w.journal.get(wallet));
  w.node.head++;
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.equal((await w.planOf(id)).retirement.proof.neverExecuted, true);
  assert.equal(await w.journal.get(wallet), null);
  const second = w.purchase();
  await w.submit(second);
  assert.deepEqual([(await w.planOf(second)).nonce, w.node.broadcasts], [plan.nonce, 1]);
});

test('an unused signed CREATE stays held while one block of its own window is missing, different or names it', async t => {
  const { w, id, plan, wallet, hash, record } = await signedStop(t, 'wallet'), reference = record.signedTransaction.content.reference_block;
  w.node.head += EXECUTION_WINDOW_BLOCKS + 2;
  await assert.rejects(w.retire(id), heldCreate);
  const closing = (await w.journal.get('devnet/native-transfer/' + hash)).closing.block;
  w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  const block = number => ({ number, status: 'confirmed', hash: w.node.blockHash(number),
    content: { previousHash: w.node.blockHash(number - 1), ordered_transactions: [] } });
  for (const [label, number, answer] of [
    ['the first block is missing', reference + 1, {}],
    ['a block in the middle is missing', reference + 5, {}],
    ['the last block is missing', reference + EXECUTION_WINDOW_BLOCKS, {}],
    ['another block is answered', reference + 5, block(reference + 6)],
    ['a block is not confirmed', reference + 5, { ...block(reference + 5), status: 'pending' }],
    ['a block has no list', reference + 5, { ...block(reference + 5), content: { previousHash: w.node.blockHash(reference + 4) } }],
    ['a block names the CREATE', reference + 5, { ...block(reference + 5), content: { previousHash: w.node.blockHash(reference + 4), ordered_transactions: [hash] } }],
    ['the closing block changed', closing.number, { ...block(closing.number), hash: 'c'.repeat(64) }],
  ]) {
    w.node.readSpend = ({ message, data }) => (message === 'getBlockByNumber' && data.blockNumber === number ? answer : undefined);
    await assert.rejects(w.retire(id), heldCreate, label);
    assert.deepEqual(await w.planOf(id), plan, label);
    assert.ok(await w.journal.get(wallet), label);
  }
  w.node.readSpend = undefined;
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 0]);
});

test('a signed CREATE without a reference block stays held however far the chain is', async t => {
  const { w, id, plan, key, wallet, record } = await signedStop(t, 'wallet');
  const content = structuredClone(record.signedTransaction.content), row = structuredClone(await w.journal.get(key));
  delete content.reference_block;
  delete row.referenceBlock;
  const contentJson = JSON.stringify(content), hash = sha256Hex(contentJson);
  const signedTransaction = { hash, content, signature: { type: 'ed25519', data: w.buyer.signHex(hash) } };
  await w.journal.put(key, { ...row, hash, contentJson });
  await w.journal.put(wallet, { ...record, hash, signedTransaction });
  for (let i = 0; i < 3; i++) {
    w.node.head += 10 * (EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS);
    await assert.rejects(w.retire(id), { ...heldCreate, message: new RegExp(`${hash} has no reference block\\. Only proof that it is included or that it failed in a confirmed block`) });
    w.reopen();
  }
  assert.deepEqual(await w.planOf(id), plan);
  assert.equal((await w.journal.get(wallet)).hash, hash);
  assert.ok(!await w.journal.get('devnet/native-transfer/' + hash));
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 0]);
});

for (const ownWallet of [false, true]) {
  test(`a called row without referenceBlock retires using signed bytes' reference_block (${ownWallet ? 'own-wallet' : 'direct'})`, async t => {
    let requestHash;
    const delivery = ownWallet ? ({ operationId }) => ({ operationId, complete: true, delivery: { state: 'own-wallet', requestHash } }) : undefined;
    const { w, id, plan, key, wallet, intent, record } = await signedStop(t, 'wallet', delivery);
    const row = structuredClone(await w.journal.get(key));
    requestHash = row.requestHash;
    delete row.referenceBlock;
    const reference = record.signedTransaction.content.reference_block;
    w.node.head = reference + EXECUTION_WINDOW_BLOCKS + 2;
    // A saved member that contradicts the signed bytes is refused before the closing mark.
    for (const wrong of [{ referenceBlock: reference + 1 }, { nonce: plan.nonce + 1 }]) {
      await w.journal.put(key, { ...row, ...wrong });
      await assert.rejects(w.retire(id), heldCreate, `mismatched ${Object.keys(wrong)[0]} stays held`);
      assert.equal(await w.journal.get(intent), undefined);
    }
    await w.journal.put(key, row);
    await assert.rejects(w.retire(id), heldCreate);
    w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
    assert.deepEqual(await w.retire(id), { retired: true });
    assert.equal((await w.planOf(id)).stage, 'never-included');
    assert.equal(await w.journal.get(wallet), null);
    assert.equal(plan.stage, 'handoff-issued');
  });
}

test('a called row without referenceBlock and without signed bytes stays held', async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  const { bridge } = permitBridge(w, { key: 'lost', code: 'outcome_unknown' });
  w.bridgeFor = () => bridge;
  await w.submit(id);
  w.bridgeFor = undefined;
  const plan = await w.planOf(id);
  const key = walletLaneKey(keyCallLane({ ...w.source.pins, address: plan.owner, nativeAddress: plan.nativeAddress }));
  const row = structuredClone(await w.journal.get(key));
  delete row.referenceBlock;
  await w.journal.put(key, row);
  await w.cancel(id);
  await assert.rejects(w.retire(id), { ...heldCreate, message: /reference block/i });
  assert.deepEqual(await w.planOf(id), plan);
  assert.deepEqual(await w.journal.get(key), row);
});

test('a competing spend keeps the signed plan and both lanes, whether the node is behind it or not, until the CREATE ends by its own blocks', async t => {
  const stopped = await signedStop(t, 'issued'), { w, id, plan } = stopped;
  const proof = await otherSpend(stopped), saved = await w.journal.entries();
  for (const behind of [1, 0]) {
    proof.asOfBlock -= behind;
    await assert.rejects(w.retire(id), heldCreate);
    assert.deepEqual(await w.journal.entries(), saved);
    assert.deepEqual(await w.planOf(id), plan);
    proof.asOfBlock += behind;
  }
  await passOwnWindow(stopped);
  assert.deepEqual(await w.retire(id), { retired: true });
});

test('an executed CREATE directs the caller to settlement and never retires', async t => {
  const { w, id, plan, record } = await signedStop(t, 'issued');
  w.node.take(record.signedTransaction);
  await assert.rejects(w.retire(id), { ...heldCreate, message: /settleRetainedAgreement/ });
  assert.deepEqual(await w.planOf(id), plan);
  assert.deepEqual([w.row(id).status, w.wallet.requests, w.node.broadcasts], ['cancelled', 1, 1]);
});

test('a host signer and a mismatched call each keep a signed plan held', async t => {
  for (const host of [true, false]) {
    const stopped = await signedStop(t, 'issued', host ? () => null : undefined);
    const { w, id, key } = stopped;
    if (!host) await w.journal.put(key, { ...await w.journal.get(key), hash: '0'.repeat(64) });
    await otherSpend(stopped);
    const before = await w.journal.entries();
    await assert.rejects(w.retire(id), heldCreate);
    assert.deepEqual(await w.journal.entries(), before);
  }
});

for (const cut of ['intent', 'lane', 'wallet', 'plan']) {
  test(`retirement repeats after a stop before saving the ${cut}`, async t => {
    const stopped = await signedStop(t, 'issued'), { w, id, plan, wallet, lane } = stopped;
    await otherSpend(stopped);
    await passOwnWindow(stopped);
    const target = cut === 'plan' ? 'sr2/adapter/' + plan.planId : stopped[cut];
    let hit = false;
    w.onPut = key => { if (key === target) { hit = true; throw new Error('TEST stop'); } };
    await assert.rejects(w.retire(id));
    assert.equal(hit, true);
    assert.deepEqual(await w.planOf(id), plan);
    w.onPut = undefined;
    w.reopen();
    assert.deepEqual(await w.retire(id), { retired: true });
    assert.equal(await w.journal.get(wallet), null);
    assert.equal((await w.journal.get(lane)).stage, 'failed');
    assert.deepEqual([w.row(id).status, w.wallet.requests, w.node.broadcasts], ['cancelled', 1, 0]);
  });
}

test('two simultaneous retirements save one signed end', async t => {
  const stopped = await signedStop(t), { w, id } = stopped;
  await otherSpend(stopped);
  await passOwnWindow(stopped);
  let saves = 0;
  w.onPut = (_key, value) => { if (value?.stage === 'never-included') saves++; };
  assert.deepEqual(await Promise.all([w.retire(id), w.retire(id)]), [{ retired: true }, { retired: true }]);
  assert.deepEqual([saves, w.wallet.requests, w.node.broadcasts], [1, 1, 0]);
});

test('a second program completes the saved closing window without opening a signer', async t => {
  const { fork } = await import('node:child_process'), { once } = await import('node:events');
  const { w, id } = await signedStop(t);
  w.node.head += EXECUTION_WINDOW_BLOCKS;
  await assert.rejects(w.retire(id), heldCreate);
  const child = fork(new URL('./helpers/agreement-create-child.mjs', import.meta.url), [], { execArgv: process.execArgv });
  t.after(() => { if (child.connected) child.kill(); });
  const exit = once(child, 'exit').then(([code]) => { throw new Error('child exited early: ' + code); });
  const reply = async data => {
    const message = once(child, 'message');
    child.send(data);
    return (await Promise.race([message, exit]))[0];
  };
  assert.deepEqual(await reply({ directory: w.directory, journalId: w.journalId, operationId: id, buyerAddress: w.buyer.address,
    node: { nonce: w.node.nonce, head: w.node.head + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS, searched: true, reviewed: true } }), { phase: 'ready' });
  assert.deepEqual(await reply('retire'), { retired: true, asked: 0, broadcasts: 0 });
  assert.equal((await w.planOf(id)).stage, 'never-included');
});

for (const part of ['mark', 'block']) {
  for (const side of ['intent', 'lane']) {
    test(`an unused CREATE keeps its number across a stop before saving the ${side} closing ${part}`, async t => {
      const stopped = await signedStop(t, 'issued'), { w, id, plan, wallet } = stopped;
      w.node.head += EXECUTION_WINDOW_BLOCKS;
      let hit = false;
      w.onPut = (key, value) => {
        if (key === stopped[side] && value.closing && Boolean(value.closing.block) === (part === 'block')) {
          hit = true;
          throw new Error('TEST stop');
        }
      };
      await assert.rejects(w.retire(id), heldCreate);
      assert.equal(hit, true);
      w.onPut = undefined;
      w.reopen();
      await assert.rejects(w.retire(id), heldCreate);
      assert.deepEqual(await w.planOf(id), plan);
      assert.ok(await w.journal.get(wallet));
      w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
      assert.deepEqual(await w.retire(id), { retired: true });
      assert.equal((await w.planOf(id)).retirement.proof.neverExecuted, true);
      assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 0]);
    });
  }
}

test('two own-wallet retirements record one signed end by its own blocks beside another transfer at its number', async t => {
  let requestHash;
  const stopped = await signedStop(t, 'issued', ({ operationId }) => ({
    operationId, complete: true, delivery: { state: 'own-wallet', requestHash },
  }));
  const { w, id, key, plan } = stopped;
  requestHash = (await w.journal.get(key)).requestHash;
  await otherSpend(stopped);
  await passOwnWindow(stopped);
  let saves = 0;
  w.onPut = (_, value) => { if (value?.stage === 'never-included') saves++; };
  assert.deepEqual(await Promise.all([w.retire(id), w.retire(id)]), [{ retired: true }, { retired: true }]);
  const { proof } = (await w.planOf(id)).retirement;
  assert.deepEqual([proof.neverExecuted, proof.consumedByHash], [true, undefined]);
  assert.deepEqual([saves, w.events(id, 'protocol_wallet_anchor_not_issued').length, w.wallet.requests, w.node.broadcasts], [1, 1, 1, 0]);
  const next = w.purchase();
  await w.submit(next);
  assert.deepEqual([(await w.planOf(next)).nonce, w.wallet.requests, w.node.broadcasts], [plan.nonce + 1, 2, 1]);
});

test('a signed CREATE requires exact own-wallet delivery and the matching session call before marking either journal', async t => {
  let answer;
  const stopped = await signedStop(t, 'issued', () => answer());
  const { w, id, plan, key } = stopped, row = await w.journal.get(key);
  const record = { operationId: id, complete: true, delivery: { state: 'own-wallet', requestHash: row.requestHash } };
  w.node.head += EXECUTION_WINDOW_BLOCKS;
  const held = async () => {
    const before = await w.journal.entries();
    await assert.rejects(w.retire(id), heldCreate);
    assert.deepEqual(await w.journal.entries(), before);
    assert.deepEqual([await w.planOf(id), w.events(id, 'protocol_wallet_anchor_not_issued')], [plan, []]);
  };
  for (const read of [() => undefined, () => { throw new Error('TEST-read'); }, async () => record,
    () => ({ ...record, complete: false }), () => ({ ...record, operationId: 'other' }),
    () => ({ ...record, delivery: { ...record.delivery, requestHash: '0'.repeat(64) } }),
    ...['issued', 'fetched', 'claimed', 'retired'].map(state => () => ({ ...record, delivery: { ...record.delivery, state } }))]) {
    answer = read;
    await held();
  }
  answer = () => record;
  for (const change of [{ hash: '0'.repeat(64) }, { requestId: 1 }, { closing: { extra: true } }]) {
    await w.journal.put(key, { ...row, ...change });
    await held();
  }
});

const { endedWrite } = await import('../src/wallet/create-end.mjs');
const { releaseFailedAgreement } = await import('../src/wallet/failed-agreement-create.mjs');

async function retiredUnusedSigned(t) {
  const stopped = await signedStop(t, 'issued');
  const { w, id, record } = stopped;
  w.node.head += EXECUTION_WINDOW_BLOCKS + 2;
  await assert.rejects(w.retire(id), heldCreate);
  w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.equal((await w.planOf(id)).stage, 'never-included');
  const bytes = Buffer.from(JSON.stringify(record.signedTransaction));
  const historyRecord = { pinVersion: w.source.pins.pinVersion, artifactHash: sha256Hex(bytes), bytes: bytes.toString('base64') };
  return { ...stopped, historyRecord };
}

test('a retired signed CREATE matches endedWrite only for the exact bytes, number and pins', async t => {
  const { w, hash, intent, record, historyRecord } = await retiredUnusedSigned(t);
  const { pins } = w.source;
  const saved = await w.journal.get(intent);
  const source = { journal: w.journal, pins };
  assert.equal(await endedWrite(source, record.signedTransaction, historyRecord), true);
  assert.equal(await endedWrite(source, { ...record.signedTransaction, signature: { type: 'ed25519', data: '0'.repeat(128) } }), false);
  for (const [label, change] of [
    ['other hash', { hash: '0'.repeat(64) }],
    ['other nonce', { nonce: saved.nonce + 1 }],
    ['other network', { networkBinding: { ...saved.networkBinding, network: 'other' } }],
    ['other chain identity', { networkBinding: { ...saved.networkBinding, chainIdentity: '0'.repeat(64) } }],
    ['other pin version', { networkBinding: { ...saved.networkBinding, pinVersion: 'other' } }],
    ['other signed bytes', { signedTransaction: { ...saved.signedTransaction, signature: { type: 'ed25519', data: '0'.repeat(128) } } }],
  ]) {
    await w.journal.put(intent, { ...saved, ...change });
    assert.equal(await endedWrite(source, record.signedTransaction, historyRecord), false, label);
  }
  await w.journal.put(intent, saved);
  assert.equal(await endedWrite({ journal: w.journal, pins: { ...pins, pinVersion: 'other' } }, record.signedTransaction), false);
  assert.equal((await w.journal.get('devnet/native-transfer/' + hash)).stage, 'failed');
});

for (const reopen of [false, true]) {
  const mode = reopen ? 'after restart' : 'same process';
  test(`a retired signed CREATE does not hold the next purchase refused before the key (${mode})`, async t => {
    const { w, plan } = await retiredUnusedSigned(t);
    if (reopen) w.reopen();
    const second = w.purchase(), third = w.purchase();
    const { bridge } = permitBridge(w, { code: 'user_rejected' });
    w.bridgeFor = () => bridge;
    await w.submit(second);
    w.bridgeFor = undefined;
    assert.equal((await w.planOf(second)).stage, 'denied-unsigned');
    assert.equal((await w.planOf(second)).nonce, plan.nonce);
    await w.submit(third);
    assert.equal((await w.planOf(third)).stage, 'verified');
    assert.equal((await w.planOf(third)).nonce, plan.nonce);
  });

  test(`a retired signed CREATE does not block settling a later CREATE included with a lost answer (${mode})`, async t => {
    const { w } = await retiredUnusedSigned(t);
    if (reopen) w.reopen();
    const second = w.purchase();
    w.wallet.outcome = 'lost';
    await w.submit(second);
    w.wallet.outcome = 'answers';
    assert.equal((await w.planOf(second)).stage, 'handoff-issued');
    const settled = await w.service.settleRetainedAgreement({ accountId: w.accountId, operationId: second });
    assert.equal(settled.verification.outcome, 'verified');
    assert.equal((await w.planOf(second)).stage, 'verified');
  });

  test(`a retired signed CREATE does not hold a later failed CREATE (${mode})`, async t => {
    const { w, plan, hash, record, historyRecord } = await retiredUnusedSigned(t);
    if (reopen) w.reopen();
    const second = w.purchase();
    const secondInput = inputOf(w, second);
    const { pins } = w.source;
    const { logicalToStorageProgramName } = await import('@kynesyslabs/dacs');
    const programName = logicalToStorageProgramName(secondInput.logicalAddress);
    const nativeAddress = 'stor-' + '2'.repeat(40);
    const txB = w.signCreate({
      type: 'storageProgram', from: plan.owner, to: nativeAddress, nonce: plan.nonce, reference_block: w.node.head,
      network: pins.network, chainIdentity: pins.chainIdentity,
      data: [0, { storageAddress: nativeAddress, programName, data: secondInput.artifact,
        metadata: { artifactKind: 'Agreement', logicalAddress: secondInput.logicalAddress, networkBinding: pins } }],
    });
    const lane = nativeWalletLaneKey(pins, plan.owner);
    const rowB = { stage: 'broadcast-started', hash: txB.hash, nonce: plan.nonce, signedTransaction: txB, networkBinding: await w.source.observeBinding() };
    await w.journal.put('devnet/native-transfer/' + txB.hash, rowB);
    await w.journal.put(lane, rowB);
    const planB = { owner: plan.owner, logicalAddress: secondInput.logicalAddress, programName, nativeAddress, nonce: plan.nonce, authorizedTransaction: txB };
    assert.equal(await endedWrite({ journal: w.journal, pins }, record.signedTransaction, historyRecord), true);
    let reachedNode = false;
    await releaseFailedAgreement({ plan: planB, journal: w.journal, requestHash: '1'.repeat(64) }, {
      journal: w.journal, pins, row: rowB, latest: rowB, binding: rowB.networkBinding,
      context: async () => rowB.networkBinding, recover: async () => rowB.networkBinding,
      node: async () => { reachedNode = true; throw new Error('stop-at-node'); },
      readStatus: async () => { reachedNode = true; throw new Error('stop-at-status'); },
      failedInBlock: () => false, verifiedInclusion: () => false, failedStorageWrite: async () => ({}),
      closeUnrun: async () => null, saveIntent: async () => {}, saveLane: async () => {},
      fetchImpl: async () => new Response('{}', { status: 404 }), timeoutMs: 1000,
    }).catch(e => assert.match(e.message, /^stop-at-/));
    assert.equal(reachedNode, true, hash);
  });

  test(`a retired signed CREATE does not hold a later failed payment at the same number (${mode})`, async t => {
    const { w, plan, hash, record, historyRecord } = await retiredUnusedSigned(t);
    if (reopen) w.reopen();
    const { pins } = w.source;
    assert.equal(await endedWrite({ journal: w.journal, pins }, record.signedTransaction, historyRecord), true);
    const payment = signedTransaction({
      ...nativePaymentContent({ from: plan.owner, to: w.seller.address, amount: '1000', nonce: plan.nonce, timestamp: BLOCK_SECONDS * 1000 }),
      network: pins.network, chainIdentity: pins.chainIdentity,
    }, h => w.buyer.signHex(h));
    const payRow = { stage: 'broadcast-started', hash: payment.hash, nonce: plan.nonce, signedTransaction: payment, networkBinding: await w.source.observeBinding() };
    await w.journal.put('devnet/native-transfer/' + payment.hash, payRow);
    await w.journal.put(nativeWalletLaneKey(pins, plan.owner), payRow);
    w.node.nonce = plan.nonce - 1;
    w.node.readSpend = ({ message, data }) => {
      if (message === 'getNetworkInfo') return networkInfoBeforeNonceFork();
      if (message === 'getTransactionStatus' && data.hash === payment.hash) return { state: 'failed', blockNumber: w.node.head };
      if (message === 'getTxByHash' && data.hash === payment.hash) return { ...payment, status: 'failed', blockNumber: w.node.head };
      if (message === 'getBlockByNumber' && data.blockNumber === w.node.head) {
        return { number: w.node.head, status: 'confirmed', hash: w.node.blockHash(w.node.head),
          content: { previousHash: w.node.blockHash(w.node.head - 1), ordered_transactions: [payment.hash] } };
      }
      return undefined;
    };
    const answer = await w.source.binding({ phase: 'readback', address: plan.owner, hash: payment.hash, failedNonceFence: plan.nonce - 1 });
    assert.equal(answer.disposition, 'failed', hash);
    assert.equal(answer.resolved, true);
    assert.equal(answer.neverExecuted, true);
  });
}

test('an unused signed CREATE holds on a connection switch, unlinked previousHash or changed overlapping closing block', async t => {
  const { w, id, plan, wallet, hash, record } = await signedStop(t, 'wallet');
  const reference = record.signedTransaction.content.reference_block;
  w.node.head = reference + EXECUTION_WINDOW_BLOCKS;
  await assert.rejects(w.retire(id), heldCreate);
  const closing = (await w.journal.get('devnet/native-transfer/' + hash)).closing.block;
  w.node.head = closing.number + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  const blockHash = n => n.toString(16).padStart(64, '0');
  const hashAt = n => n === closing.number ? closing.hash : blockHash(n);
  const linked = n => ({ number: n, status: 'confirmed', hash: hashAt(n), content: { ordered_transactions: [], previousHash: hashAt(n - 1) } });
  let reads = 0;
  // The node answers the chain's own first block itself.
  const isBlock = ({ message, data }) => message === 'getBlockByNumber' && data.blockNumber > 0;
  w.node.readSpend = ({ message, data }) => {
    if (!isBlock({ message, data })) return undefined;
    if (data.blockNumber === closing.number) {
      reads += 1;
      return reads === 1 ? { ...linked(data.blockNumber), hash: 'c'.repeat(64) } : linked(data.blockNumber);
    }
    return linked(data.blockNumber);
  };
  await assert.rejects(w.retire(id), heldCreate, 'different hash on overlapping closing block');
  assert.deepEqual(await w.planOf(id), plan);
  assert.ok(await w.journal.get(wallet));
  w.node.readSpend = ({ message, data }) => {
    if (!isBlock({ message, data })) return undefined;
    const b = linked(data.blockNumber);
    return data.blockNumber === reference + 4 ? { ...b, content: { ...b.content, previousHash: 'e'.repeat(64) } } : b;
  };
  await assert.rejects(w.retire(id), heldCreate, 'broken previousHash inside own window');
  assert.deepEqual(await w.planOf(id), plan);
  let blockReads = 0;
  w.node.readSpend = ({ message, data }) => {
    if (!isBlock({ message, data })) return undefined;
    blockReads += 1;
    if (blockReads === 1) w.connectionId = 'TEST-connection-2';
    return linked(data.blockNumber);
  };
  await assert.rejects(w.retire(id), heldCreate, 'connection switch between own window and closing proof');
  assert.deepEqual(await w.planOf(id), plan);
  w.connectionId = undefined;
  w.node.readSpend = request => (isBlock(request) ? linked(request.data.blockNumber) : undefined);
  assert.deepEqual(await w.retire(id), { retired: true });
});

test('a higher confirmed reference block is kept on the intent and its full window must be clear', async t => {
  const { w, id, plan, lane, hash, intent, record } = await signedStop(t, 'history');
  const signedRef = record.signedTransaction.content.reference_block, confirmedRef = signedRef + 4;
  const bytes = Buffer.from(JSON.stringify(record.signedTransaction));
  await createEffectHistory({ journal: w.journal }).append({
    lane, artifactHash: sha256Hex(bytes), passId: 'p1', operationId: 'TEST-' + hash, kind: 'create',
    pinVersion: w.source.pins.pinVersion, state: 'confirm-acknowledged',
    confirmation: { result: 200, response: { valid: true, data: { reference_block: confirmedRef } }, require_reply: false, extra: null },
  });
  w.node.head = signedRef + EXECUTION_WINDOW_BLOCKS;
  await assert.rejects(w.retire(id), heldCreate);
  assert.equal(await w.journal.get(intent), undefined, 'signed window alone does not close a higher confirmed reference');
  w.node.head = confirmedRef + EXECUTION_WINDOW_BLOCKS;
  await assert.rejects(w.retire(id), heldCreate);
  const saved = await w.journal.get(intent);
  assert.equal(saved.storageWriteReferenceBlock, confirmedRef);
  assert.ok(saved.closing.block.number >= confirmedRef + EXECUTION_WINDOW_BLOCKS);
  w.node.head = saved.closing.block.number + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  w.node.readSpend = ({ message, data }) => (message === 'getBlockByNumber' && data.blockNumber === confirmedRef + EXECUTION_WINDOW_BLOCKS ? {} : undefined);
  await assert.rejects(w.retire(id), heldCreate, 'missing block at end of confirmed window');
  assert.deepEqual(await w.planOf(id), plan);
  w.node.readSpend = undefined;
  assert.deepEqual(await w.retire(id), { retired: true });
});

for (const missing of [['contentJson'], ['contentJson', 'nonce'], ['contentJson', 'nonce', 'referenceBlock']]) for (const ownWallet of [false, true]) {
  test(`a signed CREATE with a legacy key-call row without ${missing.join(', ')} retires (${ownWallet ? 'own-wallet' : 'direct'})`, async t => {
    let requestHash;
    const stopped = await signedStop(t, 'issued', ownWallet
      ? ({ operationId }) => ({ operationId, complete: true, delivery: { state: 'own-wallet', requestHash } })
      : undefined);
    const { w, id, plan, key, wallet } = stopped;
    const legacy = await w.journal.get(key);
    for (const name of missing) delete legacy[name];
    requestHash = legacy.requestHash;
    await w.journal.put(key, { ...legacy, contentJson: null });
    w.node.head += EXECUTION_WINDOW_BLOCKS + 2;
    await assert.rejects(w.retire(id), heldCreate, 'explicit null contentJson stays held');
    await w.journal.put(key, legacy);
    await assert.rejects(w.retire(id), heldCreate);
    w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
    assert.deepEqual(await w.retire(id), { retired: true });
    assert.equal((await w.planOf(id)).stage, 'never-included');
    assert.equal(await w.journal.get(wallet), null);
    assert.equal(plan.stage, 'handoff-issued');
    // The saved row stays, and the wallet's next purchase writes its own Agreement.
    assert.deepEqual(await w.journal.get(key), legacy);
    const next = w.purchase();
    await w.submit(next);
    assert.equal(w.row(next).state.protocol.stage, 'agreement-anchored', w.row(next).state.protocol.attempts.at(-1)?.reason);
  });
}

test('retireSignedCreate distinguishes broadcast-accepted from proven inclusion', async t => {
  const { w, id, plan, wallet, record } = await signedStop(t, 'wallet');
  await w.journal.put(wallet, { ...record, stage: 'broadcast-accepted' });
  await assert.rejects(w.retire(id), error => error.code === 'agreement_handoff_issued'
    && !/was included/i.test(error.message) && /not yet proven/i.test(error.message) && /settleRetainedAgreement/.test(error.message));
  assert.deepEqual(await w.planOf(id), plan);
  assert.equal((await w.journal.get(wallet)).stage, 'broadcast-accepted');
});

test('retireBlocker refuses when a direct call has no storage address', async t => {
  const w = agreementCreateWorld(t), first = w.purchase(), from = w.buyer.address, to = 'stor-' + 'e'.repeat(40);
  const { network, chainIdentity } = w.source.pins;
  const key = keyCallLane({ network, chainIdentity, address: from, nativeAddress: to });
  const content = { network, chainIdentity, from, nonce: w.node.nonce + 1, type: 'storageProgram', reference_block: w.node.head,
    data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: to, programName: 'direct', metadata: { logicalAddress: 'direct' } }] };
  const row = called(content, 'c'.repeat(64));
  await w.journal.put(key, row);
  await w.submit(first);
  await w.cancel(first);
  assert.deepEqual(await w.retire(first), { retired: true });
  await assert.rejects(w.retire(first), { code: 'agreement_handoff_issued', message: /no storage address/i });
  assert.deepEqual(await w.journal.get(key), row);
});

test('retireSignedCreate checks history for contradictions, reads the account number and its user once, and enforces early inclusion and delivery checks', async t => {
  // 1. Window before closing: an earlier closing block cannot finish until head passes lastRunBlock.
  {
    const { w, id, intent, record } = await signedStop(t, 'issued');
    const ref = record.signedTransaction.content.reference_block;
    await w.journal.put(intent, { ...await w.journal.get(intent), closing: { block: { number: ref + 2, hash: 'a'.repeat(64) } } });
    w.node.head = ref + EXECUTION_WINDOW_BLOCKS - 1;
    await assert.rejects(w.retire(id), heldCreate, 'closing block before end of own window stays held');
    assert.equal((await w.journal.get(intent)).stage, 'broadcast-started');
  }
  // 2. the number: it changes between two reads, which neither ends nor holds the CREATE.
  {
    const stopped = await signedStop(t, 'issued'), { w, id, plan, intent } = stopped;
    let nonceReads = 0;
    w.node.readSpend = ({ message }) => {
      if (message !== 'getAddressNonce') return undefined;
      nonceReads += 1;
      return nonceReads === 1 ? plan.nonce - 1 : plan.nonce;
    };
    await assert.rejects(w.retire(id), heldCreate, 'nonce flip from unused to used stays held');
    assert.equal((await w.journal.get(intent)).stage, 'broadcast-started');
    await passOwnWindow(stopped);
    assert.deepEqual(await w.retire(id), { retired: true });
    assert.equal(nonceReads, 1);
  }
  // 3. Check the history page for contradictions, and read the status and body of the transaction that used the number once.
  {
    const stopped = await signedStop(t, 'issued'), { w, id, plan } = stopped;
    const other = await otherSpend(stopped), otherHash = other.anchorParent.content.ordered_transactions[0];
    const prev = w.node.readSpend, pages = [], lookups = [];
    let nonceReads = 0;
    w.node.readSpend = request => {
      if (request?.message === 'getAddressNonce') nonceReads += 1;
      if (request?.message === 'getTransactionHistory') pages.push(request.data);
      if (request?.data?.hash === otherHash) lookups.push(request.message);
      return prev?.(request);
    };
    await assert.rejects(w.retire(id), heldCreate);
    assert.deepEqual(await w.planOf(id), plan);
    await passOwnWindow(stopped);
    assert.deepEqual(pages, []);
    assert.deepEqual(await w.retire(id), { retired: true });
    assert.equal((await w.planOf(id)).retirement.proof.neverExecuted, true);
    assert.deepEqual(pages, [{ address: plan.owner, type: 'all', start: 0, limit: 10 }]);
    assert.equal(nonceReads, 1);
    assert.deepEqual(lookups, ['getTransactionStatus', 'getTxByHash']);
  }
  // 4. early included: a CREATE that is on the chain directs caller to settleRetainedAgreement.
  {
    const { w, id, plan, record } = await signedStop(t, 'issued');
    w.node.created.push(record.signedTransaction);
    await assert.rejects(w.retire(id), { ...heldCreate, message: /settleRetainedAgreement/ });
    assert.deepEqual(await w.planOf(id), plan);
  }
  // 5. delivery at start: claimed delivery before first RPC makes zero node reads.
  {
    let requestHash;
    const { w, id, plan, key } = await signedStop(t, 'issued', ({ operationId }) =>
      ({ operationId, complete: true, delivery: { state: 'claimed', requestHash } }));
    requestHash = (await w.journal.get(key)).requestHash;
    const before = w.node.calls.length;
    await assert.rejects(w.retire(id), heldCreate);
    assert.equal(w.node.calls.length, before, 'no node reads when delivery is claimed at start');
    assert.deepEqual(await w.planOf(id), plan);
  }
  // 6. a competing spend the node no longer knows: the CREATE stays held.
  {
    const stopped = await signedStop(t, 'issued'), { w, id, plan, intent } = stopped;
    const other = await otherSpend(stopped), otherHash = other.anchorParent.content.ordered_transactions[0];
    const prev = w.node.readSpend;
    let statusReads = 0;
    w.node.readSpend = request => {
      if (request?.message === 'getTransactionStatus' && request.data?.hash === otherHash && ++statusReads > 1) {
        return { state: 'unknown' };
      }
      return prev?.(request);
    };
    await assert.rejects(w.retire(id), heldCreate, 'unproven competing spend at closeUnrun stays held');
    assert.equal((await w.journal.get(intent)).stage, 'broadcast-started');
    assert.deepEqual(await w.planOf(id), plan);
  }
  // 7. delivery at each save: flipping delivery before closing mark, closing block and final save aborts each write.
  {
    let requestHash, state = 'own-wallet';
    const { w, id, plan, key, intent, wallet, record } = await signedStop(t, 'issued', ({ operationId }) =>
      ({ operationId, complete: true, delivery: { state, requestHash } }));
    requestHash = (await w.journal.get(key)).requestHash;
    const ref = record.signedTransaction.content.reference_block;
    for (const [label, head, check] of [
      ['closing mark', ref + EXECUTION_WINDOW_BLOCKS + 2, row => row?.closing && !row.closing.block],
      ['closing block', ref + EXECUTION_WINDOW_BLOCKS + 2, row => row?.closing?.block && row.stage !== 'failed'],
      ['final failed', ref + 2 * EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS + 2, row => row?.stage === 'failed'],
    ]) {
      w.node.head = head;
      w.onPut = (target, value) => { if (target === intent && check(value)) state = 'claimed'; };
      await assert.rejects(w.retire(id), heldCreate, label);
      assert.deepEqual(await w.planOf(id), plan, label);
      assert.ok(await w.journal.get(wallet), label);
      state = 'own-wallet';
      w.onPut = undefined;
    }
    assert.deepEqual(await w.retire(id), { retired: true });
  }
});

test('direct signed retirement checks the scoped receipt and holds the number at delivery and release', async t => {
  const { nonceLock } = await import('../src/wallet/key-calls.mjs');
  let requestHash, locked = false;
  const checks = [];
  const stopped = await signedStop(t, 'issued', ({ operationId }) => {
    checks.push(locked);
    return { operationId, complete: true, delivery: { state: 'own-wallet', requestHash } };
  });
  const { w, id, key, wallet, issued, record, plan, intent } = stopped, { pins } = w.source;
  const direct = keyCallLane({ ...pins, address: plan.owner, nativeAddress: plan.nativeAddress });
  const lane = walletLane({ ...pins, address: plan.owner }), row = await w.journal.get(key);
  requestHash = row.requestHash;
  await w.journal.put(direct, row);
  await w.journal.put(lane, record);
  w.rows = rows => rows.filter(([name]) => name !== key);
  const number = nonceLock(pins, record.signedTransaction.content);
  const { withWalletLock } = w.journal;
  w.journal.withWalletLock = (name, work) => withWalletLock(name, async owner => {
    if (name !== number) return work(owner);
    locked = true;
    try { return await work(owner); } finally { locked = false; }
  });
  for (const change of [{ stage: 'broadcast-accepted' }, { anchorReceipt: { transactionHash: record.hash } }]) {
    await w.journal.put(wallet, { ...record, ...change });
    await assert.rejects(w.retire(id), heldCreate);
    assert.deepEqual([await w.journal.get(intent), await w.journal.get(lane), await w.planOf(id)], [issued, record, plan]);
    assert.deepEqual(checks, []);
  }
  await w.journal.put(wallet, null);
  await passOwnWindow(stopped);
  let cleared = false;
  w.onPut = (name, value) => { if (name === lane && value === null) cleared = locked; };
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.ok(checks.length >= 2 && checks.every(Boolean));
  assert.deepEqual([cleared, await w.journal.get(lane), (await w.planOf(id)).stage, w.node.broadcasts], [true, null, 'never-included', 0]);
});

test('direct retirement rechecks the journal holding the call after taking the number lock', async t => {
  const { w, id, plan, key, row } = await ownWalletPurchase(t);
  const direct = keyCallLane({ ...w.source.pins, address: plan.owner, nativeAddress: plan.nativeAddress });
  await w.journal.put(direct, row);
  let moved = false;
  w.rows = rows => rows.filter(([name]) => name !== (moved ? direct : key));
  const { nonceLock } = await import('../src/wallet/key-calls.mjs');
  const number = nonceLock(w.source.pins, JSON.parse(row.contentJson));
  w.onLock = name => { if (name === number) moved = true; };
  await assert.rejects(w.retire(id), { ...heldCreate, message: /original CREATE call/ });
  assert.equal(moved, true);
  w.rows = undefined;
  assert.deepEqual([await w.journal.get(key), await w.journal.get(direct), await w.planOf(id)], [row, row, plan]);
});

test('signed retirement requires a closing record distinct from a failure in a block', async t => {
  const stopped = await signedStop(t, 'wallet'), { w, id, wallet, intent, plan, record } = stopped;
  await passOwnWindow(stopped);
  w.onPut = key => { if (key === wallet) throw new Error('stop before release'); };
  await assert.rejects(w.retire(id), /stop before release/);
  w.onPut = undefined;
  const saved = await w.journal.get(intent);
  const conflict = { ...saved, failure: { ...saved.failure, blockHash: 'a'.repeat(64) } };
  await w.journal.put(intent, conflict);
  await assert.rejects(w.retire(id), heldCreate);
  assert.deepEqual([await w.planOf(id), await w.journal.get(wallet)], [plan, record]);
  await w.journal.put(intent, saved);
  assert.deepEqual(await w.retire(id), { retired: true });
  await w.journal.put(intent, conflict);
  await assert.rejects(w.retire(id), heldCreate);
});

test('a saved confirmation height must name a valid block within the completed window', async t => {
  const stopped = await signedStop(t, 'wallet'), { w, id, intent } = stopped;
  await passOwnWindow(stopped);
  assert.deepEqual(await w.retire(id), { retired: true });
  const saved = await w.journal.get(intent), last = saved.closing.block.number;
  for (const storageWriteReferenceBlock of [null, -1, '1', 1.5, last]) {
    await w.journal.put(intent, { ...saved, storageWriteReferenceBlock });
    await assert.rejects(w.retire(id), heldCreate);
  }
  await w.journal.put(intent, { ...saved, storageWriteReferenceBlock: last - EXECUTION_WINDOW_BLOCKS });
  assert.deepEqual(await w.retire(id), { retired: true });
});

test('a saved key call needs the entire execution window and the matching retained plan', async t => {
  const { provedCreateEnd } = await import('../src/wallet/create-end.mjs');
  const { w, id, key, row, plan } = await ownWalletPurchase(t);
  const number = row.referenceBlock + EXECUTION_WINDOW_BLOCKS;
  const closed = height => ({ ...row, closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', block: { number: height, hash: 'b'.repeat(64) }, proof: OWN_WALLET_PROOF, forks: FORKS } });
  assert.equal(provedCreateEnd(closed(number - 1)), false);
  assert.equal(provedCreateEnd(closed(number)), true);
  await w.journal.put(key, closed(number));
  assert.deepEqual(await w.retire(id), { retired: true });
  const ended = await w.planOf(id), changed = structuredClone(ended);
  changed.payload.content.timestamp++;
  await w.journal.put('sr2/adapter/' + plan.planId, changed);
  await assert.rejects(w.retire(id), heldCreate);
  await w.journal.put('sr2/adapter/' + plan.planId, ended);
  assert.deepEqual(await w.retire(id), { retired: true });
});

test('a saved key call keeps the request hash of its Agreement on every read', async t => {
  const { w, id, key, row, events } = await ownWalletPurchase(t);
  const block = { number: row.referenceBlock + EXECUTION_WINDOW_BLOCKS, hash: 'b'.repeat(64) };
  const closed = { ...row, closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', block, proof: OWN_WALLET_PROOF, forks: FORKS } };
  await w.journal.put(key, closed);
  assert.deepEqual(await w.retire(id), { retired: true });
  const plan = await w.planOf(id);
  await w.journal.put(key, { ...closed, requestHash: 'a'.repeat(64) });
  await assert.rejects(w.retire(id), heldCreate);
  await w.journal.put(key, closed);
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.deepEqual([await w.planOf(id), events().map(event => event.reason), w.wallet.requests, w.node.broadcasts],
    [plan, ['key-call-ended'], 1, 0]);
});

test('the call, signed history and wallet wait for the same complete closing window', async t => {
  const { endedCall, unprovenCreate } = await import('../src/wallet/create-end.mjs');
  const { w, id, intent, key, record, historyRecord } = await retiredUnusedSigned(t);
  const row = await w.journal.get(intent), call = await w.journal.get(key), { pins } = w.source;
  const source = { journal: w.journal, pins };
  const check = async (value, complete) => {
    await w.journal.put(intent, value);
    assert.equal(endedCall(call, value, pins), complete);
    assert.equal(await endedWrite(source, record.signedTransaction, historyRecord), complete);
    assert.equal(unprovenCreate(value, pins), !complete);
    if (complete) assert.deepEqual(await w.retire(id), { retired: true });
    else await assert.rejects(w.retire(id), heldCreate);
  };
  for (const storageWriteReferenceBlock of [null, -1, '1', row.closing.block.number]) {
    await check({ ...row, storageWriteReferenceBlock }, false);
  }
  const number = record.signedTransaction.content.reference_block + EXECUTION_WINDOW_BLOCKS - 1;
  await check({ ...row, failure: { ...row.failure, blockNumber: number }, closing: { ...row.closing, block: { ...row.closing.block, number } } }, false);
  await check({ ...row, networkBinding: { ...row.networkBinding, pinVersion: 'other' } }, false);
  await check(row, true);
  assert.equal(endedCall({ ...call, contentJson: '{}' }, row, pins), false);
});

test('the wallet waits for the signed CREATE’s own result on a saved number observation', async t => {
  const { endedCall, unprovenCreate } = await import('../src/wallet/create-end.mjs');
  const { w, id, key, intent, record } = await retiredUnusedSigned(t);
  const saved = await w.journal.get(intent), call = await w.journal.get(key), { pins } = w.source;
  const observed = { ...saved, failure: { ...saved.failure, supersededByHash: 'b'.repeat(64) } };
  await w.journal.put(intent, observed);
  assert.equal(endedCall(call, observed, pins), false);
  assert.equal(await endedWrite(w.source, record.signedTransaction), false);
  assert.equal(unprovenCreate(observed, pins), true);
  await assert.rejects(w.retire(id), heldCreate);
  await w.journal.put(intent, saved);
  assert.equal(unprovenCreate(saved, pins), false);
  assert.deepEqual(await w.retire(id), { retired: true });
});

test('the closing proof stays with an identified key call', async () => {
  const { provedCreateEnd } = await import('../src/wallet/create-end.mjs');
  const row = called({ type: 'storageProgram', nonce: 1, reference_block: 5 }, 'c'.repeat(64));
  row.closing = { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', block: { number: 5 + EXECUTION_WINDOW_BLOCKS, hash: 'b'.repeat(64) }, proof: OWN_WALLET_PROOF, forks: FORKS };
  assert.equal(provedCreateEnd(row), true);
  for (const change of [{ requestHash: '' }, { requestId: '' }, { requestId: 1 }]) {
    assert.equal(provedCreateEnd({ ...row, ...change }), false);
  }
});

for (const key of ['taken', 'lost']) test(`an ended purchase checks its retained ${key === 'taken' ? 'uncalled request' : 'key call'} after restart`, async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  w.bridgeFor = () => permitBridge(w, { key, code: 'outcome_unknown' }).bridge;
  await w.submit(id);
  w.bridgeFor = undefined;
  await w.cancel(id);
  const plan = await w.planOf(id);
  const saved = { ...plan, stage: 'never-included', retirement: { reason: 'nonce-passed', observedAccountNonce: plan.nonce } };
  await w.journal.put('sr2/adapter/' + plan.planId, saved);
  w.reopen();
  if (key === 'taken') {
    const next = w.purchase();
    await w.submit(next);
    assert.deepEqual([(await w.planOf(id)).retirement.reason, (await w.planOf(next))?.stage], ['purchase-ended-key-never-called', 'verified']);
    assert.deepEqual([w.wallet.requests, w.node.broadcasts], [2, 1]);
  } else {
    w.node.head += EXECUTION_WINDOW_BLOCKS;
    w.node.searched = true;
    await assert.rejects(w.retire(id), BLOCK_SAVED);
    assert.deepEqual(await w.planOf(id), saved);
    w.reopen();
    w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
    assert.deepEqual(await w.retire(id), { retired: true });
    assert.deepEqual((await w.planOf(id)).retirement, { reason: 'key-call-ended', proof: OWN_WALLET_PROOF });
    assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 0]);
  }
  assert.deepEqual(await w.retire(id), { retired: true });
});

test('a signed own-wallet call with an interrupted stop needs its full window after restart', async t => {
  let requestHash;
  const stopped = await signedStop(t, 'wallet', ({ operationId }) => ({
    operationId, complete: true, delivery: { state: 'own-wallet', requestHash },
  }));
  const { w, id, key, wallet, hash, plan, record } = stopped;
  const row = await w.journal.get(key);
  requestHash = row.requestHash;
  await w.journal.put(key, { ...row, closing: {} });
  w.reopen();
  await passOwnWindow(stopped);
  const missing = record.signedTransaction.content.reference_block + 5;
  w.node.readSpend = ({ message, data }) => message === 'getBlockByNumber' && data.blockNumber === missing ? {} : undefined;
  await assert.rejects(w.retire(id), heldCreate);
  assert.deepEqual(await w.planOf(id), plan);
  assert.equal((await w.journal.get(wallet)).hash, hash);
  w.node.readSpend = undefined;
  w.reopen();
  assert.deepEqual(await w.retire(id), { retired: true });
  const ended = await w.planOf(id);
  assert.deepEqual([ended.stage, ended.retirement.proof.hash, await w.journal.get(wallet)], ['never-included', hash, null]);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 0]);
});

function agreementCreateWorld(t, options) {
  const world = openWorld(t, options);
  world.node.reviewed = true;
  return world;
}
test('on rc.33 a saved closing block cannot retire the signed key call', async t => {
  const w = openWorld(t), first = w.purchase();
  const { bridge } = permitBridge(w, { key: 'lost', code: 'outcome_unknown' });
  w.bridgeFor = () => bridge;
  await w.submit(first);
  await w.cancel(first);
  w.node.head += EXECUTION_WINDOW_BLOCKS;
  w.node.searched = true;
  await assert.rejects(w.retire(first), { code: 'agreement_handoff_issued' });
  w.reopen();
  w.node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  await assert.rejects(w.retire(first), { code: 'agreement_handoff_issued' });
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 0]);
});
