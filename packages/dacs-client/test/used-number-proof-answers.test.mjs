// The proof of a used account number over recorded answers of real nodes: payments and storage CREATEs signed over their hash alone, and
// two of one wallet signed with the chain id. No network, chain or funds.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { rebuildDemosSignedTransaction } from '@kynesyslabs/dacs';
import { nativePaymentContent, nodeTransactionAnswer, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { signatureDomainPrefix } from '../src/dacs/transaction-signature-domain.mjs';
import * as proofs from '../src/wallet/used-number-proof.mjs';
import { networkIdentityRecord } from '../src/util/network-selection.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { approvedWrite, pins } from './helpers/paid-create-nonce.mjs';
import { end, first, fixture as retirement, held } from './helpers/retire-key-call.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { networkInfo } from './helpers/network-info.mjs';
import { block, envelope } from './helpers/used-number-node.mjs';

const { provenUsedNumberContent } = proofs;

test('the account number reader has no alternative transaction end proof', () => {
  assert.equal(Object.hasOwn(proofs, 'proveOtherTransaction'), false);
});

const fixture = (path) => JSON.parse(readFileSync(new URL(`../../../test/${path}`, import.meta.url), 'utf8'));
const recorded = (name) => fixture(`substrate/fixtures/demos-node-replies/transactions/${name}.json`);
const sha = (value) => createHash('sha256').update(value).digest('hex');
const CHAIN = 'c'.repeat(64);

const chainIdSigned = recorded('chain-id-signed'), listing = recorded('kit-listing').reads;
const [PAYMENT, CREATE] = Object.values(chainIdSigned.reads).map((read) => read.getTxByHash);
const OWN_PINS = { network: chainIdSigned.network, chainIdentity: chainIdSigned.chainIdentity }, PUBLIC_PINS = { network: 'testnet', chainIdentity: CHAIN };
const { network, chainIdentity } = listing.storageProgram.metadata.networkBinding;
const [SENT, REFUSED] = Object.values(fixture('fixtures/demos-node2-records.json').getTxByHash).map((envelope) => envelope.response);
const BARE = {
  'a payment': [recorded('native-payment').reads.getTxByHash, PUBLIC_PINS],
  'a payment of another wallet': [SENT, PUBLIC_PINS],
  'a storage CREATE with a network': [listing.getTxByHash, { network, chainIdentity }],
  'a storage CREATE without a network': [recorded('plain-listing').reads.getTxByHash, PUBLIC_PINS],
};

const signedOf = (transaction, pins) => rebuildDemosSignedTransaction({ hash: transaction.hash, transaction, ...pins });
// What a node's network information says of the signature domain: active for the recorded chain id from `activationHeight` on, or not active.
const activeFrom = (activationHeight) => ({ ...chainIdSigned.getNetworkInfo, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } } });
const ACTIVE = activeFrom(chainIdSigned.getNetworkInfo.forks.signatureDomain.activationHeight), INACTIVE = networkInfo();
// Proves `transaction` for the held write `held`, by default one the wallet signed in the same form, as read in the block `blockNumber`,
// by default its own, and counts the network reads.
async function prove(transaction, pins, { held = transaction, rows = [], info = INACTIVE, blockNumber = transaction.blockNumber } = {}) {
  let reads = 0;
  const content = await provenUsedNumberContent({ transaction, hash: transaction.hash, blockNumber, held: signedOf(held, pins), address: held.content.from, pins, rows,
    readNetworkInfo: async () => { reads += 1; return info; } });
  return { content, reads };
}

test('a recorded transaction signed over its hash is proven while the signature domain is not active', async () => {
  for (const [name, [transaction, pins]] of Object.entries(BARE)) {
    const { content, reads } = await prove(transaction, pins);
    assert.equal(sha(JSON.stringify(content)), transaction.hash, name);
    assert.equal(content.nonce, Number(transaction.content.nonce), name);
    assert.equal(reads, 1, name);
  }
  // Two recorded payments of one wallet: each is proven beside the other.
  assert.equal((await prove(SENT, PUBLIC_PINS, { held: REFUSED })).content.nonce, 28);
  assert.equal((await prove(REFUSED, PUBLIC_PINS, { held: SENT })).content.nonce, 9);
});

test('recorded transactions signed with a chain id are proven for a held write of the same wallet, only with that chain id', async () => {
  for (const [transaction, held] of [[PAYMENT, CREATE], [CREATE, PAYMENT]]) {
    const { content, reads } = await prove(transaction, OWN_PINS, { held, info: ACTIVE });
    assert.deepEqual([sha(JSON.stringify(content)), content.nonce, content.type, reads], [transaction.hash, transaction.content.nonce, transaction.content.type, 1]);
    for (const chainId of [1, 1338, '1337', null, undefined, -1337]) {
      assert.deepEqual(await prove(transaction, OWN_PINS, { held, info: { ...ACTIVE, chainId } }), { content: null, reads: 1 }, `chain id ${chainId}`);
    }
    await assert.rejects(provenUsedNumberContent({ transaction, hash: transaction.hash, blockNumber: transaction.blockNumber, held: signedOf(held, OWN_PINS), address: held.content.from, pins: OWN_PINS, rows: [],
      readNetworkInfo: async () => { throw new Error('TEST the node is down'); } }), /TEST the node is down/, 'a failed read is the caller\'s');
  }
});

test('the form of a recorded transaction follows from the block the caller read, never from the height in the answer', async () => {
  const height = PAYMENT.blockNumber, info = activeFrom(height), proven = { content: signedOf(PAYMENT, OWN_PINS).content, reads: 1 };
  assert.deepEqual(await prove(PAYMENT, OWN_PINS, { held: CREATE, info, blockNumber: height }), proven, 'at the activation height');
  assert.deepEqual(await prove(PAYMENT, OWN_PINS, { held: CREATE, info, blockNumber: height - 1 }), { content: null, reads: 1 }, 'the answer names the activation height, the block is below it');
  assert.deepEqual(await prove({ ...PAYMENT, blockNumber: height - 1 }, OWN_PINS, { held: CREATE, info, blockNumber: height }), proven, 'the answer names a block below the activation height');
  for (const blockNumber of [null, -1, 1.5, String(height)]) assert.deepEqual(await prove(PAYMENT, OWN_PINS, { held: CREATE, info, blockNumber }), { content: null, reads: 0 }, `block ${blockNumber}`);
  assert.deepEqual(await prove(PAYMENT, OWN_PINS, { held: CREATE, info: { ...info, forks: { ...info.forks, signatureDomain: { activated: true } } } }), { content: null, reads: 1 }, 'the node names no activation height');
});

test('a recorded transaction signed over its hash proves nothing from the activation height on', async () => {
  const height = SENT.blockNumber;
  for (const [activationHeight, proven] of [[height + 1, true], [height, false], [height - 50, false], [height - 51, false]]) {
    const { content, reads } = await prove(SENT, PUBLIC_PINS, { held: REFUSED, info: activeFrom(activationHeight) });
    assert.deepEqual([content !== null, reads], [proven, 1], `block ${height}, active from ${activationHeight}`);
  }
});

test('with its block given, a recorded transaction is proven only in the one form the node names for that block', async () => {
  const at = (activationHeight, chainId = chainIdSigned.getNetworkInfo.chainId) => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } }, chainId });
  const inactive = { forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } }, block = 500;
  const provenAt = async (transaction, pins, networkInfo) => (await provenUsedNumberContent({ transaction, hash: transaction.hash, held: signedOf(transaction, pins), address: transaction.content.from, pins, rows: [], blockNumber: block,
    readNetworkInfo: async () => networkInfo })) !== null;
  const forms = async (networkInfo) => [await provenAt(SENT, PUBLIC_PINS, networkInfo), await provenAt(PAYMENT, OWN_PINS, networkInfo)];
  assert.deepEqual(await forms(inactive), [true, false], 'only the bare hash while the fork is inactive');
  assert.deepEqual(await forms(at(block + 1)), [true, false], 'only the bare hash below the activation height');
  assert.deepEqual(await forms(at(block)), [false, true], 'only the chain id form from the activation height on');
  assert.deepEqual(await forms(at(block, 1)), [false, false], 'another chain id');
  for (const unreadable of [null, {}, { forks: { osDenomination: { activated: true } } }, at(undefined)]) assert.deepEqual(await forms(unreadable), [false, false], JSON.stringify(unreadable));
  await assert.rejects(provenUsedNumberContent({ transaction: SENT, hash: SENT.hash, held: signedOf(SENT, PUBLIC_PINS), address: SENT.content.from, pins: PUBLIC_PINS, rows: [], blockNumber: block,
    readNetworkInfo: async () => { throw new Error('TEST the node is down'); } }), /TEST the node is down/, 'a failed read is the caller\'s');
});

for (const [place, blockNumber] of [['before activation', 499], ['at activation', 500], ['after activation', 501]]) {
  test(`a competing payment ${place} proves its number only with a held signature of the same form`, async () => {
    const { address, signHex } = createEphemeralWallet();
    const info = activeFrom(500), prefix = signatureDomainPrefix(info.chainId);
    const payment = (amount, form) => signedTransaction(nativePaymentContent({ from: address, to: SENT.content.from, amount, nonce: 1, timestamp: 1_793_102_400_000 }), signHex, form);
    const [same, other] = blockNumber < 500 ? ['', prefix] : [prefix, ''];
    const transaction = payment('1', same);
    const check = (form) => prove(transaction, OWN_PINS, { held: payment('2', form), info, blockNumber });
    assert.deepEqual(await check(same), { content: transaction.content, reads: 1 });
    assert.deepEqual(await check(other), { content: null, reads: 1 });
  });
}

test('a kept consumer needs the held signature too, and a node cannot supply a missing profile pin', async () => {
  const { address, signHex } = createEphemeralWallet();
  const pins = networkIdentityRecord(), info = activeFrom(500);
  const payment = (amount, form, reference_block) => signedTransaction({
    ...nativePaymentContent({ from: address, to: SENT.content.from, amount, nonce: 1, timestamp: 1_793_102_400_000 }),
    reference_block,
  }, signHex, form);
  const bare = payment('2', '', 499), current = payment('1', signatureDomainPrefix(info.chainId), 500);
  for (const [held, transaction, blockNumber] of [[bare, current, 500], [current, bare, 499]]) {
    const row = { hash: transaction.hash, signedTransaction: transaction, networkBinding: pins };
    for (const rows of [[], [row]]) {
      const why = {};
      assert.equal(await provenUsedNumberContent({
        transaction, hash: transaction.hash, held, blockNumber, address, pins, rows, why, readNetworkInfo: async () => info,
      }), null);
      if (held === bare) assert.match(why.reason, /profile is missing a pinned signature chain id/);
    }
  }
});

test('a different transaction at the same number cannot retire a CREATE before its own proof', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'used-number-retirement-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const journal = openDurableWalletJournal({ path: join(directory, 'wallet.sqlite'), mode: 'create' });
  t.after(() => journal.close());
  const { address: from, signHex } = createEphemeralWallet();
  assert.equal((await approvedWrite(journal, { name: 'first', from })).calls, 1);
  const { key, row, node, source, retire } = await retirement(journal);
  await assert.rejects(retire(), held(/closing block is saved/));

  const other = signedTransaction(nativePaymentContent({
    from, to: SENT.content.from, amount: '1', nonce: row.nonce, timestamp: 1_793_102_400_000,
  }), signHex);
  assert.notEqual(other.hash, row.hash);
  await journal.put('devnet/native-transfer/' + other.hash, { stage: 'observed', nonce: row.nonce,
    hash: other.hash, signedTransaction: other, networkBinding: pins });
  const marked = await journal.get(key);
  marked.closing.proof = { numberUsedBy: other.hash, sameLogicalAddress: false };
  await journal.put(key, marked);
  node.nonce = row.nonce;
  // The node names the other transaction at the number: in its history, and confirmed in the last block that can run the CREATE.
  const shown = nodeTransactionAnswer(other, { blockNumber: first }), { readRpc } = source;
  source.readRpc = async (path, body, ...rest) => {
    const { message, data } = body.params[0], reply = await readRpc(path, body, ...rest);
    if (message === 'getTransactionHistory') return envelope(200, [shown], null);
    if (message === 'getBlockByNumber' && data.blockNumber === first) return envelope(200, block(first, [other.hash]), null);
    if (message === 'getTransactionStatus' && data.hash === other.hash) return envelope(200, { state: 'included', blockNumber: first }, '');
    return message === 'getTxByHash' && data.hash === other.hash ? envelope(200, shown, null) : reply;
  };
  // A saved proof that is not complete holds the key, also once the last block has passed. Only the node's version is read.
  for (const head of [end - 1, end]) {
    node.head = head;
    node.reads.length = 0;
    await assert.rejects(retire(), held(/does not name both fork facts/));
    assert.deepEqual(node.reads, ['getNetworkInfo']);
    assert.deepEqual(await journal.get(key), marked);
    assert.equal((await approvedWrite(journal, { from })).calls, 0);
  }
  // Without that proof the CREATE ends by its own blocks.
  const { proof, ...closing } = marked.closing, unproven = { ...marked, closing };
  assert.equal(proof.numberUsedBy, other.hash);
  await journal.put(key, unproven);
  node.head = end - 1;
  await assert.rejects(retire(), held(/once block/));
  assert.deepEqual(await journal.get(key), unproven);
  assert.equal((await approvedWrite(journal, { from })).calls, 0);
  node.head++;
  assert.deepEqual(await retire(), { numberUsedBy: null, sameLogicalAddress: false });
  assert.equal((await journal.get(key)).hash, row.hash);
});

test('a recorded answer that differs from the signed transaction in one member proves nothing', async () => {
  const changes = {
    type: (content) => ({ type: content.type === 'native' ? 'storageProgram' : 'native' }), from: () => ({ from: `0x${'a'.repeat(64)}` }), to: () => ({ to: `0x${'a'.repeat(64)}` }),
    from_ed25519_address: () => ({ from_ed25519_address: `0x${'a'.repeat(64)}` }), amount: () => ({ amount: 7 }), nonce: (content) => ({ nonce: Number(content.nonce) + 1 }),
    timestamp: () => ({ timestamp: 1 }), data: () => ({ data: ['native', {}] }), transaction_fee: () => ({ transaction_fee: null }),
    gcr_edits: ({ gcr_edits: edits }) => ({ gcr_edits: edits.map((edit) => (edit.type === 'nonce' ? { ...edit, amount: 2 } : edit)) }), network: () => ({ network: 'TEST-other' }),
  };
  const cases = [...Object.values(BARE).map(([transaction, pins]) => [transaction, pins, {}]), ...[PAYMENT, CREATE].map((transaction) => [transaction, OWN_PINS, { info: ACTIVE }])];
  for (const [transaction, pins, options] of cases) for (const [member, change] of Object.entries(changes)) {
    const changed = { ...transaction, content: { ...transaction.content, ...change(transaction.content) } };
    assert.deepEqual(await prove(changed, pins, { held: transaction, ...options }), { content: null, reads: 0 }, `${transaction.hash.slice(0, 8)} ${member}`);
  }
});

test('a recorded signature proves only its own transaction, and a kept row only the bytes it holds', async () => {
  const info = ACTIVE, networkBinding = { ...OWN_PINS, pinVersion: 'TEST' }, unsigned = { ...PAYMENT, signature: null };
  assert.equal((await prove({ ...PAYMENT, signature: CREATE.signature }, OWN_PINS, { held: CREATE, info })).content, null, 'the signature of another transaction of the wallet');
  assert.equal((await prove({ ...SENT, signature: recorded('native-payment').reads.getTxByHash.signature }, PUBLIC_PINS, { held: REFUSED })).content, null, 'a signature of another wallet');
  const kept = { networkBinding, signedTransaction: signedOf(PAYMENT, OWN_PINS) }, rows = (row) => ({ held: CREATE, rows: [undefined, row], info });
  assert.deepEqual(await prove(unsigned, OWN_PINS, rows(kept)), { content: kept.signedTransaction.content, reads: 1 }, 'the row holds the signed bytes');
  for (const [name, row] of Object.entries({
    'a row of another network': { ...kept, networkBinding: { ...networkBinding, network: 'TEST-other' } },
    'a row of another chain': { ...kept, networkBinding: { ...networkBinding, chainIdentity: CHAIN } },
    'a row without a binding': { ...kept, networkBinding: undefined },
    'a row with other bytes': { ...kept, signedTransaction: signedOf(CREATE, OWN_PINS) },
    'a row without bytes': { ...kept, signedTransaction: undefined },
  })) for (const answer of [unsigned, PAYMENT]) assert.deepEqual(await prove(answer, OWN_PINS, rows(row)), { content: null, reads: 0 }, name);
  assert.equal((await prove({ ...PAYMENT, content: null }, OWN_PINS, rows(kept))).content, null, 'a kept row does not replace the answer');
});
