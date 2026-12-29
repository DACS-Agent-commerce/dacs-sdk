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

test('a landed payment reads back as included from the recorded node answers', async (t) => {
  const signed = signedPayment(), world = await paidWorld(t, signed);
  assert.equal(Object.hasOwn(world.reads.getTxByHash.content, 'reference_block'), false, 'the node returns the reference block beside the content');
  const result = await world.readback();
  assert.equal(result.disposition, 'included');
  assert.equal(result.receipt.hash, signed.hash);
  assert.equal(result.receipt.blockNumber, 193149);
  assert.equal((await world.row()).stage, 'observed');
  assert.equal(await world.pending(), null, 'the wallet is free again');
  assert.deepEqual((await world.row()).signedTransaction, signed, 'the stored transaction is unchanged');
});

test('the scripted node form of a signed transaction is the recorded one', () => {
  const { status, blockNumber, ...rest } = recorded.reads.getTxByHash;
  assert.deepEqual(nodeTransactionAnswer(signedPayment(), { status, blockNumber }), { ...rest, status, blockNumber });
});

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

test('a reopened payment needs its signed reference height beside the recorded content', async (t) => {
  const signed = signedPayment(), world = await paidWorld(t, signed), body = world.reads.getTxByHash;
  assert.equal(Object.hasOwn(body.content, 'reference_block'), false);
  assert.equal(body.attrs.reference_block, signed.content.reference_block);
  world.reads.getTxByHash = { ...body, attrs: {} };
  await staysUnverified(world, 'no reference height');
  await world.restart();
  await staysUnverified(world, 'no reference height after reopen');
  world.reads.getTxByHash = { ...body, attrs: { reference_block: signed.content.reference_block + 1 } };
  await staysUnverified(world, 'another reference height after reopen');
  world.reads.getTxByHash = body;
  assert.equal((await world.readback()).disposition, 'included');
  assert.equal(await world.pending(), null);
  assert.deepEqual((await world.row()).signedTransaction, signed);
  assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });
});

test('a payment whose reference block is not proved by the answer stays unverified and is read again', async (t) => {
  const signed = signedPayment(), world = await paidWorld(t, signed), served = world.reads.getTxByHash;
  const { attrs: { reference_block: value }, content } = served;
  const refused = {
    ...unprovedReferenceBlocks(served, value), 'null attrs': { attrs: null }, 'attrs as a list': { attrs: [value] }, 'the attrs of another payment': { attrs: otherPayment.attrs },
    'another value in the content and the signed one in attrs': { content: { ...content, reference_block: value - 1 } },
    'the signed value in the content and text in attrs': { content: { ...content, reference_block: value }, attrs: { reference_block: String(value) } },
  };
  for (const [name, change] of Object.entries(refused)) {
    world.reads.getTxByHash = { ...served, ...change };
    await staysUnverified(world, name);
  }
  world.reads.getTxByHash = served;
  assert.equal((await world.readback()).disposition, 'included', 'the same payment is confirmed once the node returns the signed value');
});

test('a payment that differs in any signed field stays unverified', async (t) => {
  const signed = signedPayment(), world = await paidWorld(t, signed), served = world.reads.getTxByHash, { content } = served;
  const other = `0x${'a'.repeat(64)}`, edits = (index, change) => content.gcr_edits.map((edit, at) => (at === index ? { ...edit, ...change } : edit));
  const changes = {
    type: 'storageProgram', from: other, to: other, from_ed25519_address: other, amount: content.amount + 1, nonce: '2', timestamp: String(Number(content.timestamp) + 1),
    data: ['native', { nativeOperation: 'send', args: [other, content.data[1].args[1]] }],
    'transaction_fee network': { ...content.transaction_fee, network_fee: 1 }, 'transaction_fee rpc': { ...content.transaction_fee, rpc_fee: 1 },
    'transaction_fee additional': { ...content.transaction_fee, additional_fee: 1 }, 'transaction_fee address': { ...content.transaction_fee, rpc_address: other },
    'gcr_edits amount': edits(0, { amount: '2' }), 'gcr_edits account': edits(1, { account: other }), 'gcr_edits hash': edits(2, { txhash: 'e'.repeat(64) }),
    'gcr_edits order': content.gcr_edits.toReversed(), 'gcr_edits missing': content.gcr_edits.slice(1),
  };
  for (const [name, value] of Object.entries(changes)) {
    world.reads.getTxByHash = { ...served, content: { ...content, [name.split(' ')[0]]: value } };
    await staysUnverified(world, name);
  }
  for (const member of Object.keys(content)) {
    const rest = Object.fromEntries(Object.entries(content).filter(([key]) => key !== member));
    world.reads.getTxByHash = { ...served, content: rest };
    await staysUnverified(world, `without ${member}`);
  }
  world.reads.getTxByHash = { ...served, content: { ...content, extra: 1 } };
  await staysUnverified(world, 'a member that was not signed');
});

/** A key pair of a test sender: its address, and `sign(text)` in the form of a transaction signature. */
function testSender() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { address: `0x${publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex')}`,
    sign: (text) => ({ type: 'ed25519', data: `0x${sign(null, Buffer.from(text), privateKey).toString('hex')}` }) };
}

test('a payment with the right hash and a signature its sender did not make stays unverified', async (t) => {
  const signed = signedPayment(), world = await paidWorld(t, signed), served = world.reads.getTxByHash;
  const refused = { 'another sender\'s valid signature': testSender().sign(signed.hash), 'no signature': undefined, 'an empty signature': { type: 'ed25519', data: '' },
    'another signature type': { ...served.signature, type: 'falcon' }, 'the signature of another payment': otherPayment.signature };
  for (const [name, signature] of Object.entries(refused)) {
    world.reads.getTxByHash = { ...served, signature };
    await staysUnverified(world, name);
  }
});

/** The recorded payment as a new sender signs it: its content and hash, and its signature over the hash alone, with chain id 1 and with another one. */
function paymentOfNewSender() {
  const sender = testSender(), { content } = signedPayment(), from = content.from;
  Object.assign(content, { from: sender.address, from_ed25519_address: sender.address });
  for (const edit of content.gcr_edits) if (edit.account === from) edit.account = sender.address;
  const hash = sha(JSON.stringify(content));
  return { hash, content, forms: { hash: sender.sign(hash), domain: sender.sign(`demos-tx:v1:1:${hash}`), 'another chain': sender.sign(`demos-tx:v1:2:${hash}`) } };
}

test('the signature of a payment covers what the node\'s signature domain says for its block, or the hash alone when the wallet signed it so', async (t) => {
  const { hash, content, forms } = paymentOfNewSender(), block = recorded.reads.getTxByHash.blockNumber;
  const inactive = { activated: false, activationHeight: null }, from_ = (activationHeight) => ({ activated: true, activationHeight });
  for (const [name, signatureDomain, chainId, ...accepted] of [
    ['inactive', inactive, 1, 'hash'], ['active from this block', from_(block), 1, 'domain', 'hash'], ['active from a later block', from_(block + 1), 1, 'hash'],
    ['active without a height', from_(null), 1], ['active without a chain id', from_(block), undefined], ['not reported', undefined, 1],
  ]) {
    for (const [form, signature] of Object.entries(forms)) {
      const signed = { hash, content, signature }, reads = structuredClone(recorded.reads);
      reads.getTxByHash = nodeTransactionAnswer(signed, { blockNumber: block });
      reads.getBlockByNumber.content.ordered_transactions = [hash];
      Object.assign(reads.getNetworkInfo, { chainId, forks: { ...reads.getNetworkInfo.forks, signatureDomain } });
      const world = await paidWorld(t, signed, reads);
      if (accepted.includes(form)) assert.equal((await world.readback()).disposition, 'included', `${name}, signed over the ${form} form`);
      else await staysUnverified(world, `${name}, signed over the ${form} form`);
    }
  }
});

// The chain-bound form is active from block A. Blocks A to A+50 can still hold a payment signed over the hash alone.
for (const [name, past] of [['A-1', -1], ['A', 0], ['A+49', 49], ['A+50', 50], ['A+51', 51]]) {
  test(`a retained payment signed over the hash alone is read in that form in block ${name}, by every reader`, async (t) => {
    const { hash, content, forms } = paymentOfNewSender(), block = recorded.reads.getTxByHash.blockNumber, signatureDomain = { activated: true, activationHeight: block - past };
    const worldOf = async (signature) => {
      const signed = { hash, content, signature }, reads = structuredClone(recorded.reads);
      reads.getTxByHash = nodeTransactionAnswer(signed, { blockNumber: block });
      reads.getBlockByNumber.content.ordered_transactions = [hash];
      Object.assign(reads.getNetworkInfo, { chainId: 1, forks: { ...reads.getNetworkInfo.forks, signatureDomain } });
      const world = await paidWorld(t, signed, reads);
      return { ...world, signed, passive: () => world.capability.chainReader().observePassiveTransfer(hash) };
    };
    const bare = await worldOf(forms.hash);
    assert.equal(Object.hasOwn(bare.reads.getTxByHash.content, 'reference_block'), false, 'the node returns the reference block beside the content');
    assert.equal((await bare.passive()).status, 'included');
    assert.equal((await bare.readback()).disposition, 'included');
    assert.equal(await bare.pending(), null, 'the wallet is free again');
    const purchased = await worldOf(forms.hash), purchase = sentPurchase(t, purchased, purchased.signed);
    assert.equal(await purchase.verify(), 'verified');
    const failed = await worldOf(forms.hash);
    failed.reads.getTxByHash = { ...failed.reads.getTxByHash, status: 'failed' };
    assert.deepEqual(await failed.readback(), { disposition: 'failed', hash, nonce: content.nonce, noResend: true, resolved: false });
    for (const world of [bare, purchased, failed]) assert.deepEqual(world.sent, { confirms: [], broadcasts: [] }, 'nothing is signed or sent again');

    // Only the retained bytes name the form. A signature of the same key in another form, in the node's answer alone, proves nothing.
    const otherForm = await worldOf(forms.hash);
    otherForm.reads.getTxByHash.signature = forms['another chain'];
    await staysUnverified(otherForm, 'served over another chain id');
    const bound = await worldOf(forms.domain);
    if (past < 0) return staysUnverified(bound, 'signed in the chain-bound form, in a block before A');
    bound.reads.getTxByHash.signature = forms.hash;
    await staysUnverified(bound, 'signed in the chain-bound form, served over the hash alone');
    bound.reads.getTxByHash.signature = forms.domain;
    assert.equal((await bound.readback()).disposition, 'included', 'signed in the chain-bound form');
  });

  test(`a payment only the wallet's history holds is read in the form of its own signature in block ${name}`, async (t) => {
    const { hash, content, forms } = paymentOfNewSender(), block = recorded.reads.getTxByHash.blockNumber, signatureDomain = { activated: true, activationHeight: block - past };
    const readOf = async (signature, served) => {
      const reads = structuredClone(recorded.reads);
      reads.getTxByHash = nodeTransactionAnswer({ hash, content, signature: served }, { blockNumber: block });
      reads.getBlockByNumber.content.ordered_transactions = [hash];
      Object.assign(reads.getNetworkInfo, { chainId: 1, forks: { ...reads.getNetworkInfo.forks, signatureDomain } });
      const world = await paidWorld(t, { hash, content, signature }, reads, { historyOnly: true });
      assert.deepEqual([await world.row(), await world.pending()], [undefined, null], 'no row holds the payment');
      const answer = await world.capability.chainReader().observeRetainedTransfer({ from: content.from, payload: { content } }).then(({ sourceDisposition }) => sourceDisposition, ({ code }) => code);
      assert.deepEqual(world.sent, { confirms: [], broadcasts: [] }, 'nothing is signed or sent');
      return answer;
    };
    assert.equal(await readOf(forms.hash, forms.hash), 'included', 'signed over the hash alone');
    assert.equal(await readOf(forms.hash, forms['another chain']), 'readback_unverified', 'served over another chain id');
    assert.equal(await readOf(forms.domain, forms.domain), past < 0 ? 'readback_unverified' : 'included', 'signed in the chain-bound form');
    if (past >= 0) assert.equal(await readOf(forms.domain, forms.hash), 'readback_unverified', 'signed in the chain-bound form, served over the hash alone');
  });
}

test('a payment stays retained when the signature domain cannot be read', async (t) => {
  const world = await paidWorld(t, signedPayment()), before = await world.row();
  world.reads.getNetworkInfo = null;
  await assert.rejects(world.readback(), { code: 'upstream_unavailable' });
  assert.deepEqual(await world.row(), before);
  assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });
});

test('content that already has the signed reference block is compared as served, with no further read', async (t) => {
  const signed = signedPayment();
  for (const attrs of [undefined, {}, { reference_block: signed.content.reference_block }, { reference_block: null }]) {
    const world = await paidWorld(t, signed), served = world.reads.getTxByHash;
    world.reads.getTxByHash = { ...served, attrs, content: { ...served.content, reference_block: signed.content.reference_block } };
    assert.equal((await world.readback()).disposition, 'included');
    assert.equal(world.asked.includes('getNetworkInfo'), false);
  }
});

test('a payment signed without a reference block reads back whatever attrs holds, with no further read', async (t) => {
  const { hash, signature, content: served, blockNumber } = otherPayment, os = String;
  const { network_fee, rpc_fee, additional_fee, rpc_address } = served.transaction_fee;
  const content = { type: served.type, from: served.from, to: served.to, amount: os(served.amount), data: served.data, nonce: Number(served.nonce), timestamp: Number(served.timestamp),
    transaction_fee: { network_fee: os(network_fee), rpc_fee: os(rpc_fee), additional_fee: os(additional_fee), rpc_address }, from_ed25519_address: served.from_ed25519_address,
    gcr_edits: served.gcr_edits.map((edit) => ({ ...edit, txhash: '' })) };
  assert.equal(sha(JSON.stringify(content)), hash, 'the recorded payment was signed without the field');
  const reads = { getTransactionStatus: { state: 'included', blockNumber }, getTxByHash: otherPayment, getBlockByNumber: { ...recorded.reads.getBlockByNumber, number: blockNumber, content: { ordered_transactions: [hash] } } };
  for (const attrs of [otherPayment.attrs, { reference_block: 7 }, { reference_block: 'text' }, undefined]) {
    const world = await paidWorld(t, { hash, content, signature: { ...signature } }, { ...reads, getTxByHash: { ...otherPayment, attrs } });
    assert.equal((await world.readback()).disposition, 'included');
    assert.equal(world.asked.includes('getNetworkInfo'), false);
  }
});

test('a passive read of a payment follows the same comparison', async (t) => {
  const signed = signedPayment(), world = await paidWorld(t, signed), served = world.reads.getTxByHash;
  const passive = () => world.capability.chainReader().observePassiveTransfer(signed.hash);
  const { status, payer, payee, amountOs, blockNumber, sourceDisposition } = await passive();
  assert.deepEqual({ status, payer, payee, amountOs, blockNumber, sourceDisposition },
    { status: 'included', payer: signed.content.from.slice(2), payee: signed.content.to.slice(2), amountOs: '1000000000', blockNumber: 193149, sourceDisposition: 'included' });
  for (const change of [{ attrs: {} }, { attrs: { reference_block: 193148 } }, { signature: testSender().sign(signed.hash) }]) {
    world.reads.getTxByHash = { ...served, ...change };
    await assert.rejects(passive(), { code: 'readback_unverified' });
  }
  assert.equal((await world.row()).stage, 'broadcast-accepted', 'a passive read stores nothing');
});

test('a native payment the node recorded as failed is reported failed, and frees its nonce, only when its content is proved', async (t) => {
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
  assert.deepEqual([(await freeNonce()).resolved, (await world.row()).stage], [false, 'broadcast-accepted'], 'the status says included');
  Object.assign(world.reads, { getNetworkInfo: releaseNetworkInfo(), getTransactionStatus: { ...world.reads.getTransactionStatus, state: 'failed' } });
  assert.equal((await freeNonce()).resolved, true);
  assert.equal((await world.row()).stage, 'failed');
});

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

test('a purchase keeps a landed payment that cannot be verified as sent and unread, and settles it once the answer proves it', async (t) => {
  const signed = signedPayment(), world = await paidWorld(t, signed), served = world.reads.getTxByHash, purchase = sentPurchase(t, world, signed);
  for (const change of [{ attrs: {} }, { attrs: { reference_block: 193148 } }, { signature: testSender().sign(signed.hash) }, { content: { ...served.content, timestamp: '1' } }]) {
    world.reads.getTxByHash = { ...served, ...change };
    assert.equal(await purchase.verify(), 'chain_unavailable');
    assert.deepEqual(purchase.kept(), { status: 'broadcast_reported', hash: signed.hash, verified: false, usedNumber: false });
    assert.equal((await world.pending()).hash, signed.hash);
  }
  world.reads.getTxByHash = served;
  assert.equal(await purchase.verify(), 'verified');
  assert.deepEqual(purchase.kept(), { status: 'settled_verified', hash: signed.hash, verified: true, usedNumber: true });
  assert.equal(await world.pending(), null);
  assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });
});

test('a purchase keeps its payment as sent, and records no used number, when the answer is for another transaction or block, names no payer account or changes the signed transfer', async (t) => {
  const signed = signedPayment(), { content } = recorded.reads.getTxByHash, noAccount = Object.fromEntries(Object.entries(content).filter(([key]) => key !== 'from_ed25519_address')), [method, call] = content.data;
  for (const [name, change] of Object.entries({
    'another transaction': { hash: otherPayment.hash }, 'another block': { blockNumber: recorded.reads.getTxByHash.blockNumber + 1 },
    'no payer account': { content: noAccount }, 'an unreadable payer account': { content: { ...content, from_ed25519_address: 'TEST' } },
    'another amount': { content: { ...content, amount: content.amount + 1 } }, 'another payee': { content: { ...content, to: content.from } },
    'no transfer': { content: { ...content, data: [method, { ...call, nativeOperation: 'TEST' }] } },
  })) {
    const world = await paidWorld(t, signed), served = world.reads.getTxByHash, purchase = sentPurchase(t, world, signed);
    world.reads.getTxByHash = { ...served, ...change };
    await purchase.verify();
    assert.deepEqual(purchase.kept(), { status: 'broadcast_reported', hash: signed.hash, verified: false, usedNumber: false }, name);
    assert.equal((await world.pending()).hash, signed.hash, name);
    world.reads.getTxByHash = served;
    assert.equal(await purchase.verify(), 'verified', name);
  }
});

test('a purchase keeps its payment as sent when an answer that is not proved calls it failed, or places it in no block', async (t) => {
  const signed = signedPayment(), { content } = recorded.reads.getTxByHash, failed = { status: 'payment_uncertain', hash: signed.hash, verified: false, usedNumber: false };
  const unproved = { 'no attrs': { attrs: {} }, 'another value in attrs': { attrs: { reference_block: 193148 } }, 'another sender\'s signature': { signature: testSender().sign(signed.hash) },
    'another nonce': { content: { ...content, nonce: '2' } }, 'another payer': { content: { ...content, from_ed25519_address: content.to } } };
  for (const state of ['included', 'failed']) {
    const world = await paidWorld(t, signed), served = { ...world.reads.getTxByHash }, purchase = sentPurchase(t, world, signed);
    world.reads.getTransactionStatus = { ...world.reads.getTransactionStatus, state };
    for (const status of ['failed', 'pending', 'TEST']) for (const [name, change] of Object.entries(unproved)) {
      world.reads.getTxByHash = { ...served, ...change, status };
      assert.equal(await purchase.verify(), 'chain_unavailable', `${state}, ${status}, ${name}`);
      assert.deepEqual(purchase.kept(), { ...failed, status: 'broadcast_reported' }, `${state}, ${status}, ${name}`);
      assert.equal((await world.pending()).hash, signed.hash, `${state}, ${status}, ${name}`);
    }
    world.reads.getTxByHash = { ...served, status: 'failed' };
    assert.equal(await purchase.verify(), 'execution_failed', 'a proved failure is still reported');
    assert.deepEqual(purchase.kept(), failed);
    assert.equal((await world.pending()).hash, signed.hash);
    assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });
  }
});

test('a purchase whose signed payment only the lane row holds acts on an answer that calls it failed or invalid only when that answer is of the signed bytes', async (t) => {
  const signed = signedPayment(), { content } = recorded.reads.getTxByHash, { from_ed25519_address: payer, ...noPayer } = content, [method, call] = content.data;
  const sent = { status: 'broadcast_reported', hash: signed.hash, verified: false, usedNumber: false }, failed = { ...sent, status: 'payment_uncertain' };
  const unproved = {
    'failed, with the payer and no block in attrs': { status: 'failed', attrs: {} }, 'failed, with the payer and another nonce': { status: 'failed', content: { ...content, nonce: '2' } },
    'failed, without a payer': { status: 'failed', content: noPayer }, 'failed, with a malformed payer': { status: 'failed', content: { ...content, from_ed25519_address: 'TEST' } },
    'failed, with another payer': { status: 'failed', content: { ...content, from_ed25519_address: content.to } },
    'placed in its block, with the payer, and no transfer': { content: { ...content, data: [method, { ...call, nativeOperation: 'TEST' }] } },
    'placed in its block, without a payer, and no transfer': { content: { ...noPayer, data: [method, { ...call, nativeOperation: 'TEST' }] } },
  };
  assert.equal(payer, signed.content.from);
  const world = await paidWorld(t, signed, undefined, { laneOnly: true, extraRow: ['devnet/non-lane/test', { hash: signed.hash }] }), served = world.reads.getTxByHash, purchase = sentPurchase(t, world, signed);
  assert.equal(await world.row(), undefined, 'no intent row');
  for (const [name, change] of Object.entries(unproved)) {
    world.reads.getTxByHash = { ...served, ...change };
    assert.equal(await purchase.verify(), 'chain_unavailable', name);
    assert.deepEqual(purchase.kept(), sent, name);
    assert.equal((await world.pending()).hash, signed.hash, `${name}: the wallet still waits for it`);
  }
  world.reads.getTxByHash = { ...served, status: 'failed' };
  assert.equal(await purchase.verify(), 'execution_failed', 'a proved failure is reported');
  assert.deepEqual(purchase.kept(), failed);
  assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });

  // This source cannot read a row of another pin version, network or chain identity back, so those rows decide nothing about the answer.
  for (const [name, rowBinding] of [
    ['another pin version', { pinVersion: 'TEST-earlier-pin' }],
    ['another network', { network: 'devnet' }],
    ['another chain identity', { chainIdentity: 'a'.repeat(64) }],
  ]) {
    const other = await paidWorld(t, signed, undefined, { laneOnly: true, rowBinding }), otherPurchase = sentPurchase(t, other, signed);
    other.reads.getTxByHash = { ...served, status: 'failed' };
    assert.equal(await otherPurchase.verify(), 'execution_failed', `a lane row of ${name}`);
  }
});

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

test('a storage CREATE reads back as included with its reference block from attrs, and only with the signed one', async (t) => {
  const { world, answers, tx } = await createdWorld(t), served = answers.getTxByHash.response;
  assert.deepEqual(['network', 'chainIdentity', 'reference_block'].filter((member) => Object.hasOwn(served.content, member)), []);
  const refused = { ...unprovedReferenceBlocks(served, 41), 'another network': { content: { ...served.content, network: 'devnet', chainIdentity: tx.content.chainIdentity } },
    'another program': { content: { ...served.content, to: `stor-${'a'.repeat(40)}` } }, 'another signature': { signature: testSender().sign(tx.hash) } };
  for (const [name, change] of Object.entries(refused)) {
    answers.getTxByHash = reply({ ...served, ...change });
    await assert.rejects(world.readback(tx.hash), { code: 'readback_unverified' }, name);
  }
  answers.getTxByHash = reply(served);
  assert.equal((await world.readback(tx.hash)).disposition, 'included');
  assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });
});

for (const [place, after] of [['one block below the switch', -1], ['at the switch', 0], ['49 blocks after it', 49], ['50 blocks after it', 50], ['51 blocks after it', 51]]) {
  test(`a kept storage CREATE reads back in the form of its own signature when the chain lists it ${place}`, async (t) => {
    const activationHeight = 43, block = activationHeight + after;
    for (const [prefix, otherPrefix] of [['', 'demos-tx:v1:1:'], ['demos-tx:v1:1:', '']]) {
      const { world, answers, tx } = await createdWorld(t, prefix), { getNetworkInfo, getBlockByNumber } = structuredClone(answers);
      Object.assign(getNetworkInfo.response, { chainId: 1, forks: { ...getNetworkInfo.response.forks, signatureDomain: { activated: true, activationHeight } } });
      getBlockByNumber.response.number = block;
      const served = nodeTransactionAnswer(tx, { blockNumber: block });
      Object.assign(answers, { getNetworkInfo, getBlockByNumber, getTransactionStatus: reply({ state: 'included', blockNumber: block }) });
      const refused = { 'other content': { content: { ...served.content, timestamp: Number(served.content.timestamp) + 1 } }, 'another reference block': { attrs: { reference_block: 40 } },
        'the other form of the signature': { signature: { type: 'ed25519', data: world.wallet.signHex(`${otherPrefix}${tx.hash}`) } } };
      for (const [name, change] of Object.entries(refused)) {
        answers.getTxByHash = reply({ ...served, ...change });
        await assert.rejects(world.readback(tx.hash), { code: 'readback_unverified' }, `${name}, signed over '${prefix}'`);
      }
      answers.getTxByHash = reply(served);
      assert.equal((await world.readback(tx.hash)).disposition, 'included', `signed over '${prefix}'`);
      assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });
    }
  });
}

test('a storage CREATE the node recorded as failed is matched with its reference block from attrs', async (t) => {
  const { world, answers, tx } = await createdWorld(t), code = 'TEST_CODE';
  assert.equal(Object.hasOwn(answers.getTxByHash.response.content, 'network'), false);
  answers.getTxByHash = reply(nodeTransactionAnswer(tx, { blockNumber: 42, status: 'failed', attrs: { reference_block: 41, code } }));
  const failed = await world.readback(tx.hash);
  assert.deepEqual([failed.disposition, failed.failure.code, failed.failure.referenceBlock, failed.resolved], ['failed', code, 41, false]);
  answers.getTxByHash = reply(nodeTransactionAnswer(tx, { blockNumber: 42, status: 'failed', attrs: { reference_block: 40, code } }));
  await assert.rejects(world.readback(tx.hash), { code: 'readback_unverified' });
  assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });
});

test('only the retained payment selects its own signature form after activation', async t => {
  const { hash, content, forms } = paymentOfNewSender(), reads = structuredClone(recorded.reads);
  const signed = { hash, content, signature: forms.hash }, blockNumber = reads.getTxByHash.blockNumber;
  reads.getNetworkInfo.forks.signatureDomain = { activated: true, activationHeight: blockNumber };
  reads.getNetworkInfo.chainId = 1;
  reads.getBlockByNumber.content.ordered_transactions = [hash];
  reads.getTxByHash = nodeTransactionAnswer(signed, { blockNumber });
  const foreign = await paidWorld(t, signed, reads, { historyOnly: true });
  const reader = foreign.capability.chainReader();
  assert.equal((await reader.observePassiveTransfer(hash, { allowUnretained: true })).status, 'unavailable');
  assert.equal((await reader.observeTransfer(hash)).status, 'unavailable');
  const kept = await paidWorld(t, signed, reads);
  const before = await kept.row();
  for (const change of [{ signature: forms.domain }, { content: { ...reads.getTxByHash.content, nonce: '0' } }]) {
    reads.getTxByHash = { ...nodeTransactionAnswer(signed, { blockNumber }), ...change };
    await assert.rejects(kept.capability.chainReader().observePassiveTransfer(hash), { code: 'readback_unverified' });
    assert.deepEqual(await kept.row(), before);
  }
  assert.deepEqual(kept.sent, { confirms: [], broadcasts: [] });
});

test('a passive issued payment with only the wallet lane keeps the intent requirement', async t => {
  const signed = signedPayment(), { hash, content } = signed;
  const world = await paidWorld(t, signed, undefined, { laneOnly: true });
  const before = await world.capability.journal.entries();
  const read = () => readIssuedWallet({ sourceCapability: world.capability, address: content.from, hash });
  await assert.rejects(read, { code: 'readback_unverified' });
  world.reads.getTxByHash.signature.data = '01';
  await assert.rejects(read, { code: 'readback_unverified' });
  assert.deepEqual(await world.capability.journal.entries(), before);
  assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });
});

test('a lane-only observation authenticates the saved binding before reading the transaction', async t => {
  const signed = signedPayment(), rowBinding = { bindingId: 'TEST-corrupt' };
  const world = await paidWorld(t, signed, undefined, { laneOnly: true, rowBinding });
  const before = await world.capability.journal.entries();
  world.reads.getTransactionStatus = { state: 'pending' };
  const reader = world.capability.chainReader();
  await assert.rejects(reader.observeTransfer(signed.hash), { code: 'binding_mismatch' });
  await assert.rejects(reader.observePurchaseTransfer(signed.hash), { code: 'binding_mismatch' });
  assert.deepEqual(world.asked, []);
  assert.deepEqual(await world.capability.journal.entries(), before);
  assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });
});
