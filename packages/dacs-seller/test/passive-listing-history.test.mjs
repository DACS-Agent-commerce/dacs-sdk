// The passive Listing reader over a node whose program read names no creating transaction: the reader finds the CREATE in the
// writer's storage history, rebuilds the bytes that were signed and authenticates them. The node answers in the recorded form;
// nothing here opens a wallet, key, journal or socket.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { nodeStorageAnswer, nodeTransactionAnswer, unprovedReferenceBlocks } from '../../../test/helpers/node-transaction-answer.mjs';
import { installNoNetworkTrap } from './helpers/no-network-trap.mjs';

installNoNetworkTrap();

const { buyer, seller } = await import('./helpers/protocol-fixture.mjs');
const { RPC_URL, completeConfig, publishedCreate, scriptedNode, signedListing } = await import('./helpers/listing-publish-world.mjs');
const { authenticatedListingReadback } = await import('../src/devnet-demo/listing.mjs');
const { createPassiveListingReader } = await import('../src/devnet-demo/passive-listing-reader.mjs');
const { sellerDiagnostic } = await import('../src/seller-diagnostics.mjs');

const RECORD = TP1_APPROVED_IDENTITY_RECORD, HISTORY = 'getTransactionHistory';
const HISTORY_PAGE_ROWS = 50, HISTORY_MAX_PAGES = 40, HISTORY_PAGE_BYTES = 4 * 1024 * 1024, READ_DEADLINE_MS = 10_000;
const CONFIG = completeConfig('/TEST-data');
const reply = (response) => new Response(JSON.stringify({ result: 200, response, require_reply: false, extra: null }), { headers: { 'content-type': 'application/json' } });
const refusal = (promise) => promise.then(() => assert.fail('expected a refusal'), ({ code, message }) => ({ code, message }));
const signAs = (signer, hash) => ({ type: 'ed25519', data: `0x${signer.signBytes(Buffer.from(hash)).toString('hex')}` });

/** The seller's published Listing on a scripted node, and `read(options)`, which reads it as qualification and adoption do: with no signed CREATE. */
function world(t, { published = publishedCreate(signedListing(CONFIG).listing) } = {}) {
  const node = scriptedNode(published), reader = createPassiveListingReader({ endpoint: RPC_URL, fetchImpl: node.fetch });
  t.after(() => reader.close());
  const read = (options = {}) => reader.readPublishedListing({ logicalAddress: published.logicalAddress, writer: seller.claim, ...options });
  return { published, node, read, historyReads: () => node.calls.filter((message) => message === HISTORY).length };
}

/** `count` confirmed rows of the seller's writes to other programs. */
const otherRows = ({ tx }, count) => Array.from({ length: count }, (_, index) => {
  const row = structuredClone(tx), address = `stor-${String(index).padStart(40, '0')}`;
  row.hash = sha256Hex(`TEST other row ${index}`);
  row.content.to = address;
  row.content.data[1].storageAddress = address;
  return row;
});

test('a published Listing reads back from what the node returns, with the signed CREATE that proved it, and later reads with that CREATE need no history', async (t) => {
  const builders = { 'with a reference block': () => {}, 'without a reference block': (content) => { delete content.reference_block; } };
  for (const [name, alter] of Object.entries(builders)) {
    const { published, node, read, historyReads } = world(t, { published: publishedCreate(signedListing(CONFIG).listing, { alter }) });
    const before = structuredClone(published), result = await read();
    assert.deepEqual(result.listing, published.projection.content.data[1].data, name);
    assert.equal(result.receipt.transactionRef.value, published.projection.hash, name);
    // The exact bytes, member order included: a later read compares their hash.
    assert.deepEqual(result.signedProjection, published.projection, name);
    assert.equal(JSON.stringify(result.signedProjection.content), JSON.stringify(published.projection.content), name);
    assert.deepEqual(published, before, 'the answers are not changed');
    const reads = historyReads();
    assert.deepEqual((await read({ signedProjection: result.signedProjection })).receipt.transactionRef, result.receipt.transactionRef, name);
    assert.equal(historyReads(), reads, 'a given signed CREATE is compared without the history');
    assert.ok(!node.calls.includes('getTransactions'));
  }
});

test('a recorded kit Listing passes every check up to the pin version it was signed for, and a recorded Listing of another writer is refused by its artifact kind', async (t) => {
  for (const [file, message] of [['kit-listing.json', 'signed CREATE does not bind the approved identity record'], ['plain-listing.json', 'native readback binds another artifact kind']]) {
    const { reads } = JSON.parse(readFileSync(new URL(`../../../test/substrate/fixtures/demos-node-replies/transactions/${file}`, import.meta.url), 'utf8'));
    const { storageProgram: native, getTxByHash: tx, getBlockByNumber: block, searchStoragePrograms: rows, getTransactionHistory: history, getNetworkInfo: networkInfo } = reads;
    const { read } = world(t, { published: { native, tx, block, rows, history, networkInfo, logicalAddress: native.metadata.logicalAddress } });
    assert.deepEqual(await refusal(read({ writer: `did:demos:agent:${native.owner.slice(2)}` })), { code: 'invalid', message }, file);
  }
});

test('the CREATE is found behind other rows and failed writes on a later page', async (t) => {
  const { published, read, historyReads } = world(t);
  const failed = { ...structuredClone(published.tx), hash: sha256Hex('TEST failed write'), status: 'failed' };
  published.history = [failed, ...otherRows(published, 2 * HISTORY_PAGE_ROWS), published.tx];
  assert.equal((await read()).receipt.transactionRef.value, published.projection.hash);
  assert.equal(historyReads(), 5, 'three pages, the end of the history and its newest row');
});

test('a history that does not name exactly one creating transaction, or cannot be read whole, refuses the Listing', async (t) => {
  const write = (tx) => { const row = structuredClone(tx); row.hash = sha256Hex('TEST later write'); row.content.data[1].operation = 'WRITE_STORAGE'; return row; };
  const changed = (tx, change) => { const row = structuredClone(tx); change(row); return row; };
  const other = 'the storage history holds another write to the program', malformed = 'malformed storage history';
  const missing = 'the storage history does not hold the creating transaction';
  const cases = {
    'an empty history': [() => [], 'indeterminate', missing],
    'a history without the program': [(p) => otherRows(p, 3), 'indeterminate', missing],
    'a failed CREATE only': [({ tx }) => [{ ...tx, status: 'failed' }], 'indeterminate', missing],
    'a later write': [({ tx }) => [write(tx), tx], 'indeterminate', other],
    'a write and no CREATE': [({ tx }) => [write(tx)], 'indeterminate', other],
    'two creating rows': [({ tx }) => [{ ...tx, hash: sha256Hex('TEST second create') }, tx], 'indeterminate', other],
    'the same row twice': [({ tx }) => [tx, tx], 'indeterminate', other],
    'a row that is no record': [({ tx }) => [null, tx], 'indeterminate', malformed],
    'a row without a hash': [({ tx }) => [changed(tx, (row) => { delete row.hash; }), tx], 'indeterminate', malformed],
    'a row with a pending status': [({ tx }) => [{ ...tx, status: 'pending' }], 'indeterminate', malformed],
    'a row without a status': [({ tx }) => [changed(tx, (row) => { delete row.status; }), tx], 'indeterminate', malformed],
    'a row without content': [({ tx }) => [{ ...tx, content: null }, tx], 'indeterminate', malformed],
    'a row of another transaction type': [({ tx }) => [changed(tx, (row) => { row.content.type = 'native'; }), tx], 'indeterminate', malformed],
    'a row to the program for another address': [({ tx }) => [changed(tx, (row) => { row.content.data[1].storageAddress = `stor-${'0'.repeat(40)}`; })], 'indeterminate', malformed],
    'a row for the program to another address': [({ tx }) => [changed(tx, (row) => { row.content.to = `stor-${'0'.repeat(40)}`; })], 'indeterminate', malformed],
    'a row without an operation': [({ tx }) => [changed(tx, (row) => { delete row.content.data[1].operation; })], 'indeterminate', malformed],
  };
  for (const [name, [history, code, message]] of Object.entries(cases)) {
    const { published, node, read } = world(t);
    published.history = history(published);
    assert.deepEqual(await refusal(read()), { code, message }, name);
    assert.ok(!node.calls.includes('getTxByHash'), `${name}: no transaction is read`);
  }
});

test('a history that changes during the read, has a page of the wrong size, is over the bound or is no list refuses the Listing', async (t) => {
  const answers = {
    'a new newest row': [(rows, { limit }, reads) => (limit === 1 && reads === 3 ? [{ ...rows[0], hash: sha256Hex('TEST new head') }] : undefined), 'the storage history changed while it was read'],
    'a newest row that disappears': [(rows, { limit }, reads) => (limit === 1 && reads === 3 ? [] : undefined), 'the storage history changed while it was read'],
    'rows behind a short page': [(rows, { start }) => (start === 1 ? rows : undefined), 'incomplete storage history page'],
    'a page over its rows': [(rows, { limit }) => (limit === 1 ? undefined : Array(HISTORY_PAGE_ROWS + 1).fill(rows[0])), 'malformed storage history'],
    'an answer that is no list': [() => ({ rows: [] }), 'malformed storage history'],
    'no answer': [() => null, 'malformed storage history'],
  };
  for (const [name, [answer, message]] of Object.entries(answers)) {
    const { published, node, read, historyReads } = world(t);
    node.answer = (called, { call }) => {
      const response = called === HISTORY ? answer(published.history, call.data, historyReads()) : undefined;
      return response === undefined ? undefined : reply(response);
    };
    assert.deepEqual(await refusal(read()), { code: 'indeterminate', message }, name);
  }

  for (const size of [1999, 2000]) {
    const { published, read, historyReads } = world(t);
    published.history = [...otherRows(published, size - 1), published.tx];
    assert.equal((await read()).receipt.transactionRef.value, published.projection.hash, String(size));
    assert.equal(historyReads(), HISTORY_MAX_PAGES + 2, 'forty pages, end probe and newest hash');
  }

  const long = world(t);
  long.published.history = [long.published.tx, ...otherRows(long.published, HISTORY_PAGE_ROWS * HISTORY_MAX_PAGES)];
  assert.deepEqual(await refusal(long.read()), { code: 'indeterminate', message: 'the storage history is over 2000 rows' });
  assert.equal(long.historyReads(), HISTORY_MAX_PAGES + 1, 'row 2001 appears in the end probe');

  const large = world(t);
  large.published.history[0].padding = 'x'.repeat(HISTORY_PAGE_BYTES);
  assert.deepEqual(await refusal(large.read()), { code: 'indeterminate', message: 'SR-2 observation unavailable: response exceeds byte limit' });
});

test('a history whose pages take longer than the read\'s one deadline refuses the Listing, and nothing is read afterwards', async (t) => {
  const { published, node, read, historyReads } = world(t);
  published.history = [...otherRows(published, 2 * HISTORY_PAGE_ROWS), published.tx];
  let arrived;
  const secondPage = new Promise((resolve) => { arrived = resolve; });
  node.answer = (message, { init }) => {
    if (message !== HISTORY || historyReads() < 2) return undefined;
    arrived();
    return new Promise((_, fail) => init.signal.addEventListener('abort', () => fail(init.signal.reason), { once: true }));
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = refusal(read());
  await secondPage;
  t.mock.timers.tick(READ_DEADLINE_MS);
  assert.deepEqual(await pending, { code: 'indeterminate', message: 'SR-2 aggregate read deadline exceeded' });
  assert.equal(historyReads(), 2);
  assert.ok(!node.calls.includes('getTxByHash'), 'no transaction is read');
});

test('a history row is only a pointer: one naming another transaction, or a transaction the node does not return, refuses the Listing', async (t) => {
  const pointed = world(t), foreign = publishedCreate(signedListing(CONFIG, { version: 2 }).listing);
  // The other transaction is genuine and the seller's own, but it made another Listing.
  pointed.published.history[0].hash = foreign.projection.hash;
  pointed.node.answer = (message) => (message === 'getTxByHash' ? reply(foreign.tx) : undefined);
  assert.deepEqual(await refusal(pointed.read()), { code: 'invalid', message: 'transaction does not bind the logical address, native address and exact readback' });

  const unknown = world(t), rebuilt = { code: 'indeterminate', message: 'the signed CREATE cannot be rebuilt from the transaction the node returned' };
  unknown.published.history[0].hash = sha256Hex('TEST unknown transaction');
  assert.deepEqual(await refusal(unknown.read()), rebuilt);
  unknown.published.tx = null;
  assert.deepEqual(await refusal(unknown.read()), { code: 'indeterminate', message: 'transaction inclusion is not established' });
  const pending = world(t);
  pending.published.tx.status = 'pending';
  assert.deepEqual(await refusal(pending.read()), { code: 'indeterminate', message: 'transaction inclusion is not established' });
});

test('one changed byte in the Listing, its metadata, the signature or any rebuilt member refuses the Listing', async (t) => {
  const { published, read } = world(t, { published: publishedCreate(signedListing(CONFIG).listing, { alter: (signed) => { signed.reference_block = 5; } }) }), { tx, native } = structuredClone(published), { content } = tx, operation = content.data[1];
  const inOperation = (change) => ({ content: { ...content, data: [content.data[0], { ...operation, ...change }] } });
  const data = { ...operation.data, listingVersion: 2 }, metadata = { ...operation.metadata, contentHash: `${operation.metadata.contentHash.slice(1)}0` };
  const digit = tx.signature.data.at(-1) === '0' ? '1' : '0';
  const { 'the signed value in the content and another in attrs': bothValues, ...unproved } = unprovedReferenceBlocks(tx, 5);
  const cannotRebuild = { ...unproved, 'the data': inOperation({ data }), 'the metadata': inOperation({ metadata }),
    'the type': { content: { ...content, type: 'd402' } }, 'the target': { content: { ...content, to: `stor-${'0'.repeat(40)}` } },
    'the sender': { content: { ...content, from: buyer.address } }, 'the key': { content: { ...content, from_ed25519_address: buyer.address } },
    'the salt': inOperation({ salt: '1' }), 'only one of the network and the chain identity': { content: { ...content, network: RECORD.network } },
    'another network and chain identity': { content: { ...content, network: 'TEST-network', chainIdentity: RECORD.chainIdentity } },
    'the hash in an edit': { content: { ...content, gcr_edits: content.gcr_edits.map((edit) => ({ ...edit, txhash: sha256Hex('TEST edit') })) } } };
  for (const [name, change] of Object.entries(cannotRebuild)) {
    published.tx = { ...tx, ...change };
    assert.deepEqual(await refusal(read()), { code: 'indeterminate', message: 'the signed CREATE cannot be rebuilt from the transaction the node returned' }, name);
  }
  published.tx = { ...tx, ...bothValues };
  assert.deepEqual(await refusal(read()), { code: 'indeterminate', message: 'executed transaction names two reference blocks' });
  published.tx = { ...tx, signature: { ...tx.signature, data: `${tx.signature.data.slice(0, -1)}${digit}` } };
  assert.deepEqual(await refusal(read()), { code: 'invalid', message: 'transaction lacks the exact writer authorization' });
  published.tx = { ...tx, signature: signAs(buyer, tx.hash) };
  assert.deepEqual(await refusal(read()), { code: 'invalid', message: 'transaction lacks the exact writer authorization' });

  // The program itself differs from the transaction that made it.
  published.tx = tx;
  for (const [name, change] of Object.entries({ data: { data }, metadata: { metadata } })) {
    published.native = { ...native, ...change };
    assert.deepEqual(await refusal(read()), { code: 'invalid', message: 'transaction does not bind the logical address, native address and exact readback' }, name);
  }
  published.native = native;
  assert.equal((await read()).receipt.transactionRef.value, tx.hash);
});

test('a stored signed CREATE reads back in either form a node returns, and a node that leaves out its reference block is named', async (t) => {
  const { published, node, read } = world(t, { published: publishedCreate(signedListing(CONFIG).listing, { alter: (signed) => { signed.reference_block = 5; } }) });
  const { listing, signedProjection } = await read(), { tx } = published;
  const confirm = () => authenticatedListingReadback({ reader: { readPublishedListing: () => read({ signedProjection }) },
    logicalAddress: published.logicalAddress, listing, expectedReference: null, signedProjection });
  assert.equal((await confirm()).receipt.transactionRef.value, tx.hash);
  // The signed content as it was signed, with the reference block in it.
  published.tx = { ...tx, content: structuredClone(signedProjection.content) };
  assert.equal((await confirm()).receipt.transactionRef.value, tx.hash);
  node.calls.length = 0;
  published.tx = { ...tx, attrs: {} };
  await assert.rejects(confirm(), (error) => {
    assert.match(error.message, /reference-block-unproven/);
    assert.deepEqual(sellerDiagnostic(error.code, error), { code: 'listing_publication_unconfirmed', detail: 'reference-block-unproven' });
    return true;
  });
  assert.deepEqual(node.calls.filter((message) => !/^(get|search|GET )/.test(message)), [], 'only reads');
  published.tx = tx;
  assert.equal((await confirm()).receipt.transactionRef.value, tx.hash, 'a later read of the same CREATE confirms it');
});

test('another seller\'s Listing under this seller\'s name refuses, whatever the node says its owner is', async (t) => {
  // The CREATE is the buyer's own, genuinely signed, and holds this seller's Listing at this seller's logical address.
  const { published, read } = world(t), signed = structuredClone(published.projection);
  signed.content.from = signed.content.from_ed25519_address = buyer.address;
  signed.hash = sha256Hex(JSON.stringify(signed.content));
  signed.signature = signAs(buyer, signed.hash);
  published.tx = nodeTransactionAnswer(signed);
  published.history = [structuredClone(published.tx)];
  published.block.content.ordered_transactions = [signed.hash];
  published.native = nodeStorageAnswer(signed, { owner: seller.address });
  assert.deepEqual(await refusal(read()), { code: 'invalid', message: 'transaction lacks the exact writer authorization' });
  published.native = nodeStorageAnswer(signed);
  assert.deepEqual(await refusal(read()), { code: 'indeterminate', message: 'name-index visibility does not establish authenticated absence' });
});

test('a rebuilt CREATE that is not in its block, or was signed for another network, chain or pin version, refuses the Listing', async (t) => {
  const outside = world(t);
  outside.published.block.content.ordered_transactions = [sha256Hex('TEST another transaction')];
  assert.deepEqual(await refusal(outside.read()), { code: 'invalid', message: 'observed block does not establish source-bound inclusion' });

  const signedFor = (alter) => world(t, { published: publishedCreate(signedListing(CONFIG).listing, { alter }) });
  for (const member of [{ network: 'TEST-other-network' }, { chainIdentity: 'd'.repeat(64) }]) {
    const { read } = signedFor((content) => Object.assign(content, member));
    assert.deepEqual(await refusal(read()), { code: 'indeterminate', message: 'the signed CREATE cannot be rebuilt from the transaction the node returned' }, JSON.stringify(member));
  }
  for (const member of [{ network: 'TEST-other-network' }, { chainIdentity: 'd'.repeat(64) }, { pinVersion: 'TEST-other-pin' }]) {
    const { read } = signedFor((content) => Object.assign(content.data[1].metadata.networkBinding, member));
    assert.deepEqual(await refusal(read()), { code: 'invalid', message: 'signed CREATE does not bind the approved identity record' }, JSON.stringify(member));
  }
});

test('a program that changes while its history is read refuses the Listing', async (t) => {
  const { published, node, read } = world(t), path = `GET /storage-program/${published.native.storageAddress}`;
  node.answer = (message) => {
    if (message === HISTORY) published.native = { ...published.native, updatedAt: '2026-12-01T00:00:00.000Z' };
    return undefined;
  };
  assert.deepEqual(await refusal(read()), { code: 'indeterminate', message: 'the program changed while its history was read' });
  assert.equal(node.calls.filter((message) => message === path).length, 2);
});

test('a program answer that names its creating transaction is checked against that transaction, and one that names it in part is refused, both without the history', async (t) => {
  const { published, read, historyReads } = world(t), { hash } = published.projection;
  const named = { createdByTx: hash, interactionTxs: [hash] }, native = structuredClone(published.native), wrong = sha256Hex('TEST another transaction');
  // The content is served as it was signed, as an answer with these members is compared.
  published.tx = { ...structuredClone(published.projection), status: 'confirmed', blockNumber: 1 };
  published.native = { ...native, ...named };
  assert.equal((await read()).receipt.transactionRef.value, hash);
  for (const members of [{ createdByTx: hash }, { interactionTxs: [hash] }, { ...named, createdByTx: wrong }, { ...named, interactionTxs: [wrong] }, { ...named, interactionTxs: null }]) {
    published.native = { ...native, ...members };
    assert.equal((await refusal(read())).code, 'invalid', JSON.stringify(Object.keys(members)));
  }
  assert.equal(historyReads(), 0);
});

test('a readback accepts only the expected terms, and returns the signed CREATE that proved them', async (t) => {
  const { published, node } = world(t), { data: listing } = published.projection.content.data[1], { logicalAddress } = published;
  const reader = createPassiveListingReader({ endpoint: RPC_URL, fetchImpl: node.fetch });
  t.after(() => reader.close());
  const readback = () => authenticatedListingReadback({ reader, logicalAddress, listing, expectedReference: null, signedProjection: null });
  assert.deepEqual((await readback()).signedProjection, published.projection);
  // The same seller, address and version with another price, genuinely signed.
  Object.assign(published, publishedCreate(signedListing(CONFIG, { listing: { priceDem: '2.00' } }).listing));
  assert.equal(published.logicalAddress, logicalAddress);
  await assert.rejects(readback(), { code: 'listing_publication_unconfirmed', detail: 'mismatch' });
});
