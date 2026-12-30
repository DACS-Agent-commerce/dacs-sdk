// Readback of a signed native payment whose reference block the node returns in `attrs`, beside the content. The payment and
// the node's answers are recorded; the transport, journal and network binding are the real ones. No network, chain or funds.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { nodeTransactionAnswer, signedCreateContent, unprovedReferenceBlocks } from '../../../test/helpers/node-transaction-answer.mjs';
import { createWorld, JOB_IDS } from './helpers/native-create-world.mjs';
import { releaseNetworkInfo } from './helpers/network-info.mjs';
import { createCoordinateStore } from '../src/dacs/wallet-transactions.mjs';
import { nativeWalletLaneKey } from '../src/wallet/devnet-native-transport.mjs';
import { createEffectHistory } from '../src/wallet/effect-history.mjs';
import { createPurchaseService } from '../src/purchases.mjs';
import { readIssuedWallet } from '../src/devnet-demo/issued-readback.mjs';
import { isUniqueViolation, openDatabase, transaction } from './helpers/purchase-integrity-database.mjs';
import { createOperationStore } from './helpers/purchase-integrity-operations.mjs';

const recorded = JSON.parse(readFileSync(new URL('../../../test/substrate/fixtures/demos-node-replies/transactions/native-payment.json', import.meta.url), 'utf8'));
const sha = (text) => createHash('sha256').update(text).digest('hex');
const reply = (response) => ({ result: 200, response, require_reply: false, extra: null });

/** The recorded payment as its sender signed it. */
function signedPayment() {
  const { hash, signature } = recorded.reads.getTxByHash;
  const content = JSON.parse(recorded.listRowContent);
  for (const edit of content.gcr_edits) edit.txhash = '';
  assert.equal(sha(JSON.stringify(content)), hash, 'the recorded signed content hashes to the payment hash');
  return { hash, content, signature: { ...signature } };
}

/**
 * The transport over a fresh journal that holds `signed` as an accepted broadcast on its wallet's lane, and a node that answers with
 * `reads`. The test changes `reads` to change an answer. With `laneOnly` there is no intent row, `rowBinding` overrides the rows'
 * binding, and `extraRow` (`[key, value]`) is stored under the pinned binding before the lane row. With `historyOnly` there is no row, and
 * the wallet's history holds the signed bytes.
 */
async function paidWorld(t, signed, reads = structuredClone(recorded.reads), { laneOnly = false, rowBinding, extraRow, historyOnly = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'reference-block-'));
  let journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const asked = [];
  const start = () => createWorld({ journal, answer: (message, call) => {
    asked.push(message);
    if (message === 'getBlockByNumber') return call.data.blockNumber === reads.getBlockByNumber.number ? reply(reads.getBlockByNumber) : undefined;
    if (reads[message] === null) return { result: 500, response: 'TEST unavailable', require_reply: false, extra: null };
    return reads[message] === undefined ? undefined : reply(reads[message]);
  } });
  let world = start();
  const payer = signed.content.from, key = `devnet/native-transfer/${signed.hash}`;
  const { binding } = await world.capability.binding({ phase: 'bind', address: payer });
  const heldBinding = { ...binding, ...rowBinding };
  if (extraRow) await journal.put(extraRow[0], { ...extraRow[1], networkBinding: binding });
  for (const held of historyOnly ? [] : [...(laneOnly ? [] : [key]), nativeWalletLaneKey(heldBinding, payer)]) {
    await journal.put(held, { hash: signed.hash, nonce: signed.content.nonce, stage: 'broadcast-accepted', signedTransaction: structuredClone(signed),
      networkBinding: heldBinding });
  }
  if (historyOnly) {
    const text = JSON.stringify(signed);
    await createEffectHistory({ journal }).append({ lane: nativeWalletLaneKey(binding, payer), artifactHash: sha(text), passId: 'p1', state: 'signed', operationId: 'TEST-lease',
      pinVersion: binding.pinVersion, bytes: Buffer.from(text).toString('base64') });
  }
  asked.length = 0;
  return { reads, asked, get sent() { return world.sent; }, get capability() { return world.capability; }, row: () => journal.get(key),
    async restart() {
      await world.capability.close();
      const { path, journalId } = journal;
      journal.close();
      journal = openDurableWalletJournal({ path, mode: 'open', expectedJournalId: journalId });
      world = start();
    },
    pending: async () => (await world.capability.binding({ phase: 'bind', address: payer })).pending,
    signAnother: () => world.capability.binding({ phase: 'signature', address: payer, binding }),
    readback: () => world.capability.binding({ phase: 'readback', address: payer, hash: signed.hash }) };
}

/** `readback` is refused as unverified, and the payment stays the retained, sent one: no send, no other stage, and its wallet signs no other payment. */
async function staysUnverified(world, name) {
  const before = await world.row();
  await assert.rejects(world.readback(), { code: 'readback_unverified' }, name);
  assert.deepEqual(await world.row(), before, `${name}: the retained payment is unchanged`);
  assert.equal(before.stage, 'broadcast-accepted', name);
  assert.deepEqual(await world.pending(), { hash: before.hash, nonce: before.nonce, stage: 'broadcast-accepted' }, `${name}: the wallet still waits for it`);
  await assert.rejects(world.signAnother(), { code: 'outcome_unknown' }, `${name}: no second payment`);
  assert.deepEqual(world.sent, { confirms: [], broadcasts: [] }, `${name}: nothing is sent`);
}

const otherPayment = Object.values(JSON.parse(readFileSync(new URL('../../../test/fixtures/demos-node2-records.json', import.meta.url), 'utf8')).getTxByHash)[0].response;

/** A key pair of a test sender: its address, and `sign(text)` in the form of a transaction signature. */
function testSender() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { address: `0x${publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex')}`,
    sign: (text) => ({ type: 'ed25519', data: `0x${sign(null, Buffer.from(text), privateKey).toString('hex')}` }) };
}

/** The recorded payment as a new sender signs it: its content and hash, and its signature over the hash alone, with chain id 1 and with another one. */
function paymentOfNewSender() {
  const sender = testSender(), { content } = signedPayment(), from = content.from;
  Object.assign(content, { from: sender.address, from_ed25519_address: sender.address });
  for (const edit of content.gcr_edits) if (edit.account === from) edit.account = sender.address;
  const hash = sha(JSON.stringify(content));
  return { hash, content, forms: { hash: sender.sign(hash), domain: sender.sign(`demos-tx:v1:1:${hash}`), 'another chain': sender.sign(`demos-tx:v1:2:${hash}`) } };
}

/** A purchase whose payment `signed` was sent and is read back through the transport of `world`. */
function sentPurchase(t, world, { hash, content }) {
  const dir = mkdtempSync(join(tmpdir(), 'reference-block-purchase-')), db = openDatabase(join(dir, 'state.sqlite'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const ops = createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8) }), coordinates = createCoordinateStore({ db }), chainIdentity = 'c'.repeat(64);
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('TEST-buyer', 'TEST', 'TEST-buyer', new Date().toISOString());
  const reader = world.capability.chainReader();
  const chain = { network: 'testnet', pinnedIdentity: chainIdentity, rpcOrigin: 'https://rpc.invalid', evidenceMode: 'TEST-stub', networkIdentity: async () => ({ identity: chainIdentity, mode: 'public-chain-read' }),
    observeTransfer: (tx, options) => reader.observePurchaseTransfer(tx, options), getTransaction: async () => structuredClone(world.reads.getTxByHash) };
  const terms = { buyer: { wallet: content.from }, seller: { payee: content.to, claim: 'TEST-seller' }, price: { amountOs: content.amount, amount: '1' }, listing: { listingId: 'TEST-listing', version: 1, contentHash: chainIdentity },
    network: 'testnet', rail: 'demos-native:DEM', domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity } };
  const { id } = ops.createIdempotent({ accountId: 'TEST-buyer', kind: 'purchase', idempotencyKey: 'TEST-once', request: {}, status: 'broadcast_reported', terms, termsHash: chainIdentity, expiresAt: new Date(Date.now() + 3600000).toISOString() }).operation;
  coordinates.save({ operationId: id, kind: 'native-dem-transfer', network: 'testnet', from: content.from, nonceFence: content.nonce - 1, expectedNonce: content.nonce, target: content.to, amountOs: content.amount, payload: { content: { nonce: content.nonce } } });
  assert.equal(coordinates.reportHash(id, hash), true);
  const purchases = createPurchaseService({ db, ops, coordinates, config: {}, chain, store: { transaction, isUniqueViolation }, purposes: { APPROVE_PURCHASE: 'approve-purchase' } });
  return { verify: async () => (await purchases.verifyDeal({ accountId: 'TEST-buyer', operationId: id })).verification.outcome,
    kept: () => ({ status: ops.get('TEST-buyer', id).status, hash: coordinates.get(id).reportedTxHash, verified: Boolean(coordinates.get(id).verifiedAt),
      usedNumber: coordinates.walletConsumedSenderNonce(content.from, 'testnet', content.nonce).length === 1 }) };
}

/** A storage CREATE as a wallet signs it, over its hash after `prefix`, and the node's answers for it. */
async function createdWorld(t, prefix = '') {
  const dir = mkdtempSync(join(tmpdir(), 'reference-block-'));
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const answers = {};
  const world = createWorld({ journal, storageProgram: () => answers.program, answer: (message, call) => (message === 'getBlockByNumber' && call.data.blockNumber === 0 ? undefined : answers[message]) });
  const content = signedCreateContent((await world.makeCreate(JOB_IDS[0], 1)).content, { referenceBlock: 41, addressLast: true });
  const hash = sha(JSON.stringify(content)), tx = { hash, content, signature: { type: 'ed25519', data: world.wallet.signHex(`${prefix}${hash}`) } };
  await world.retain(tx, 'broadcast-accepted');
  const { data, metadata, programName } = content.data[1];
  Object.assign(answers, { program: { success: true, owner: world.wallet.address, storageAddress: content.to, programName, data, metadata },
    getNetworkInfo: reply(recorded.reads.getNetworkInfo), getTransactionStatus: reply({ state: 'included', blockNumber: 42 }), getTxByHash: reply(nodeTransactionAnswer(tx, { blockNumber: 42 })),
    getBlockByNumber: reply({ number: 42, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: [hash] } }) });
  return { world, answers, tx };
}




test('a native payment the node recorded as failed is reported failed only for proven content and stays held', async (t) => {
  const signed = signedPayment(), world = await paidWorld(t, signed), served = { ...world.reads.getTxByHash, status: 'failed' };
  const freeNonce = () => world.capability.binding({ phase: 'readback', address: signed.content.from, hash: signed.hash, failedNonceFence: signed.content.nonce - 1 });
  for (const change of [{ attrs: {} }, { attrs: { reference_block: 193148 } }, { signature: testSender().sign(signed.hash) }]) {
    world.reads.getTxByHash = { ...served, ...change };
    await staysUnverified(world, 'not proved');
    await assert.rejects(freeNonce(), { code: 'readback_unverified' });
    assert.equal((await world.row()).stage, 'broadcast-accepted');
  }
  world.reads.getTxByHash = served;
  assert.deepEqual(await world.readback(), { disposition: 'failed', hash: signed.hash, nonce: 1, noResend: true, resolved: false });
  assert.equal((await freeNonce()).resolved, false);
  assert.equal((await world.row()).stage, 'broadcast-accepted');
});
