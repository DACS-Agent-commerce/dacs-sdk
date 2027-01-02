// The buyer's search for the seller's signed CREATE, against a node that lists an address's history as the real one does:
// every transaction from OR to it, newest first by the signed time, failed ones too, in pages cut short.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { nodeStorageAnswer, nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { recordPorts } from '../src/host/two-sided-composition.mjs';
import { createAuthenticatedReceiptReader } from '../src/dacs/sr2-receipts.mjs';
import { T0, ok } from './helpers/tp1-node-fixture.mjs';
import { agreementConfiguration, reply, SECOND_JOB } from './helpers/agreement-bridge-world.mjs';
import { buyerWallet, recordStore } from './helpers/buyer-record-stop.mjs';

const nextJob = '01M5YKPJG0248H248H248H248H', stranger = '0x' + '7'.repeat(64);
// Later than any time a wallet signs in this test.
const LATER = T0 * 2;
const hashOf = n => sha256Hex('TEST-row:' + n);

function openNode(w) {
  const normal = w.node.intercept;
  const c = { asked: [], reset() { Object.assign(c, { rows: [], history: null, strangers: [], names: () => ({}), transaction: null, silent: () => false }); } };
  c.reset();
  const created = () => [...w.node.applied.values()];
  w.node.intercept = async call => {
    const { message, data } = call.body?.params[0] ?? {};
    const asked = call.body === null ? 'program' : message;
    if (asked === undefined) return normal(call);
    c.asked.push(asked);
    if (c.silent(asked, data)) throw Error('TEST-no-answer');
    if (asked === 'program') {
      const at = new URL(call.url).pathname.split('/storage-program/')[1], tx = created().find(row => row.content.to === at);
      const other = c.strangers.find(row => row.storageAddress === at);
      if (other) return reply(other);
      return tx ? reply({ ...nodeStorageAnswer(tx), createdByTx: tx.hash, interactionTxs: [tx.hash], ...c.names(tx) }) : normal(call);
    }
    if (message === 'getTransactionHistory') {
      const rows = (c.history ?? [...c.rows, ...created().map(tx => nodeTransactionAnswer(tx))])
        .filter(({ content }) => content?.from === data.address || content?.to === data.address)
        .sort((a, b) => Number(b.content.timestamp) - Number(a.content.timestamp));
      return reply(ok(rows.slice(data.start, data.start + Math.min(data.limit, 7))));
    }
    if (message === 'searchStoragePrograms') {
      const { offset, limit } = data.options;
      const rows = [...c.strangers, ...created().map(tx => nodeStorageAnswer(tx))].filter(row => row.programName === data.query);
      return reply(ok(rows.slice(offset, offset + limit).map(({ storageAddress, programName }) => ({ storageAddress, programName }))));
    }
    if (message === 'getStorageProgramsByOwner') {
      const rows = created().filter(tx => tx.content.from === data.owner)
        .map(tx => ({ storageAddress: tx.content.to, programName: tx.content.data[1].programName }));
      return reply(ok(rows.slice(data.offset, data.offset + data.limit)));
    }
    if (c.transaction && c.transaction.hash === data?.hash) {
      return reply(ok(message === 'getTxByHash' ? c.transaction : { state: 'included', blockNumber: c.transaction.blockNumber }));
    }
    return normal(call);
  };
  return c;
}

/** The wallet's record, read by the other side: its writer is now the seller. `open()` is a buyer that kept nothing. */
async function written(w, job) {
  const { receipt } = await w.buy(job);
  const tx = w.node.applied.get(receipt.transactionRef.value), record = tx.content.data[1].data;
  const buyer = '0x' + record.evaluatedParty.slice(-64), seller = record.signature.signer;
  const open = () => recordPorts({ ...recordStore(), walletAgreement: agreementConfiguration(w), now: () => receipt.observedAt,
    operationFor: jobId => ({ terms: { buyer: { wallet: buyer }, seller: { claim: seller }, protocol: { jobId } },
      state: { protocol: { versionAdmission: { jobId, role: 'seller', party: seller, admittedAt: T0 } } } }) });
  return { job, receipt, tx, record, open, seller };
}

async function found({ job, record, receipt, open }, ports = open()) {
  const read = await ports.records.fetch(job);
  assert.deepEqual([...read.copies], [{ from: 'chain', record }]);
  const candidate = await read.receiptOf(record);
  assert.deepEqual(candidate, { from: 'chain', receipt });
  return { ports, candidate };
}
async function goesOn(order, kept) {
  const { ports, candidate } = await found(order, kept);
  assert.equal(await (await ports.proofFor(order.job, order.record, candidate.receipt)).verifyReceipt(candidate.receipt), 'valid');
}
async function waits({ job, record, open }, ports = open()) {
  const read = await ports.records.fetch(job);
  assert.throws(() => [...read.copies], { code: 'two_sided_peer_unreadable' });
  assert.equal(await read.receiptOf(record), null);
}
const row = (n, content = {}, members = {}) => ({ hash: hashOf(n), status: 'confirmed', blockNumber: 1,
  content: { type: 'storageProgram', from: stranger, timestamp: String(LATER + n), data: ['storageProgram', { operation: 'WRITE_STORAGE' }], ...content }, ...members });

test('the seller record of a two-sided order', async t => {
  const w = await buyerWallet(t), c = openNode(w), order = await written(w, SECOND_JOB), next = await written(w, nextJob);
  const step = (name, run) => t.test(name, () => { c.reset(); return run(); });
  const seller = order.tx.content.from, { programName } = order.tx.content.data[1];
  const histories = {
    'a malformed row of a stranger': [{ hash: 'not a hash', status: 'confirmed', content: { from: stranger, to: seller, timestamp: String(LATER) } }],
    'a pending row of a stranger': [row(1, { to: seller }, { status: 'pending' })],
    '2,100 later rows of strangers': Array.from({ length: 2100 }, (_, n) => row(n, { to: seller })),
    'a seller with 2,100 later records': Array.from({ length: 2100 }, (_, n) => row(2100 + n, { from: seller, to: 'stor-' + hashOf(n).slice(0, 40),
      data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', metadata: { logicalAddress: 'TEST:' + n } }] })),
  };
  for (const [name, rows] of Object.entries(histories)) await step(name + ' holds no order, also when read again and after a restart', async () => {
    c.rows = rows;
    const { ports } = await found(order);
    await goesOn(order, ports);
    // Nothing is saved between two reads. A new buyer finds the record by its name alone.
    await found(order);
  });
  await step('all of these rows together hold neither the next purchase nor the first', async () => {
    c.rows = Object.values(histories).flat();
    await goesOn(next);
    await found(order);
  });
  await step('the history is never asked', () => assert.equal(c.asked.includes('getTransactionHistory'), false));

  for (const count of [1, 400]) await step(count + ' programs of strangers with the same name hold no order', async () => {
    c.strangers = Array.from({ length: count }, (_, n) => ({ success: true, storageAddress: 'stor-' + hashOf('other' + n).slice(0, 40),
      owner: stranger, programName, data: {}, metadata: {} }));
    await goesOn(order);
  });

  await step('no answer, then an answer: the order goes on', async () => {
    const ports = order.open();
    for (const silent of ['program', 'searchStoragePrograms', 'getTxByHash']) {
      c.silent = (asked, data) => asked === silent && (asked !== 'searchStoragePrograms' || data.query === programName);
      await waits(order, ports);
      c.silent = () => false;
      await found(order, ports);
    }
  });
  await step('a program without both provenance fields: one write in the seller history goes on; none, two or only a stranger\'s waits', async () => {
    const ports = order.open(), answer = nodeTransactionAnswer(order.tx), other = nodeTransactionAnswer(next.tx);
    const strangers = answer => [row(1, { to: seller }, { status: 'pending' }), { ...row(2, { to: seller }), hash: 'not a hash' },
      { ...answer, hash: hashOf(3), content: { ...answer.content, from: stranger } }];
    c.names = tx => tx.hash === order.tx.hash ? { createdByTx: undefined, interactionTxs: undefined } : {};
    for (const [rows, one] of [[[answer, other], true], [[...strangers(answer), answer, other], true],
      [[...Array.from({ length: 60 }, (_, n) => row(10 + n, { to: seller })), answer, other], true],
      [[other], false], [[answer, { ...answer, hash: hashOf(4) }, other], false], [strangers(answer), false]]) {
      c.history = rows;
      c.asked.length = 0;
      await (one ? goesOn(order, ports) : waits(order, ports));
      assert.equal(c.asked.includes('getTransactionHistory'), true);
    }
    // The other order still names its CREATE, so its read asks for no history.
    c.asked.length = 0;
    await goesOn(next);
    assert.equal(c.asked.includes('getTransactionHistory'), false);
  });
  await step('a program without both provenance fields in a busy seller history: the search ends after the page of its first write', async () => {
    const ports = order.open(), answer = nodeTransactionAnswer(order.tx), signedAt = Number(order.tx.content.timestamp);
    const own = (n, timestamp, to = 'stor-' + hashOf(n).slice(0, 40), operation = 'CREATE_STORAGE_PROGRAM') => row(n, { from: seller, to, timestamp: String(timestamp),
      data: ['storageProgram', { operation, storageAddress: to }] });
    const rows = (count, at) => Array.from({ length: count }, (_, n) => own(3000 + n, at(n)));
    const older = rows(2100, n => signedAt - 1 - n), newer = rows(2100, n => LATER + n);
    c.names = tx => tx.hash === order.tx.hash ? { createdByTx: undefined, interactionTxs: undefined } : {};
    const pages = () => c.asked.filter(asked => asked === 'getTransactionHistory').length;
    c.history = [answer, ...older];
    c.asked.length = 0;
    await found(order, ports);
    assert.equal(pages(), 1);
    c.history = [answer, ...newer];
    await found(order, ports);
    // Not one write alone on the page of the first write, or not the CREATE: no page after it is read.
    const write = own(1, LATER * 2, order.tx.content.to, 'WRITE_STORAGE');
    for (const history of [[write, answer], [write, ...newer, answer]]) {
      c.history = history;
      c.asked.length = 0;
      await waits(order, ports);
      assert.equal(pages(), 1);
    }
    c.history = [own(2, LATER), answer];
    c.history[0].status = 'pending';
    await waits(order, ports);
    c.history = older;
    c.asked.length = 0;
    await waits(order, ports);
    assert.equal(c.asked.includes('getTxByHash'), false, 'without a write there is no transaction to ask for');
    c.history = [answer];
    await goesOn(order, ports);
  });
  await step('a program that names its creating transaction wrongly: the order waits and goes on once it does', async () => {
    const ports = order.open();
    for (const names of [{ createdByTx: undefined }, { interactionTxs: undefined, createdByTx: null }, { createdByTx: null }, { createdByTx: 'x' }]) {
      c.names = () => names;
      await waits(order, ports);
    }
    c.names = () => ({});
    await found(order, ports);
  });
  await step('a node that does not list the program yet: no copy and no refusal, and the next read finds it', async () => {
    const ports = order.open(), applied = [...w.node.applied];
    w.node.applied.clear();
    const early = await ports.records.fetch(order.job);
    assert.deepEqual([...early.copies], []);
    assert.equal(await early.receiptOf(order.record), null);
    for (const [hash, tx] of applied) w.node.applied.set(hash, tx);
    await found(order, ports);
  });

  const changed = members => {
    const content = { ...order.tx.content, ...members };
    return nodeTransactionAnswer({ ...order.tx, content, hash: sha256Hex(JSON.stringify(content)) });
  };
  for (const [name, answer] of Object.entries({
    'another writer': changed({ from: stranger }), 'another order': nodeTransactionAnswer(next.tx), 'another network': changed({ network: 'elsewhere' }),
    'another chain': changed({ chainIdentity: 'e'.repeat(64) }), 'a failed write': nodeTransactionAnswer(order.tx, { status: 'failed' }),
    'another signature': nodeTransactionAnswer(order.tx, { signature: { type: 'ed25519', data: '0'.repeat(128) } }),
  })) await step('a program that names a transaction of ' + name + ' is refused', async () => {
    c.transaction = answer;
    c.names = tx => tx.hash === order.tx.hash ? { createdByTx: answer.hash, interactionTxs: [answer.hash] } : {};
    await waits(order);
  });

  await step('a read that names no CREATE to look for asks the node exactly what it asked before', async () => {
    const { rpcUrl, sourceCapability } = agreementConfiguration(w);
    const reader = createAuthenticatedReceiptReader({ rpcUrl, sourceCapability, now: () => order.receipt.observedAt });
    c.asked.length = 0;
    const read = await reader.read(order.receipt.logicalAddress, { expectedWriter: order.seller, signedProjection: order.tx });
    assert.deepEqual(read.receipt, order.receipt);
    assert.deepEqual(c.asked.filter(asked => !['getBlockByNumber', 'getNetworkInfo'].includes(asked)),
      ['program', 'getTxByHash', 'getTransactionStatus', 'searchStoragePrograms']);
  });
  await step('a reference block of null counts as left out, as in the signed content reader', async () => {
    const { reference_block: signed, ...content } = order.tx.content, hash = sha256Hex(JSON.stringify(content));
    assert.equal(Number.isSafeInteger(signed), true);
    const { ports, candidate } = await found(order), proof = await ports.proofFor(order.job, order.record, candidate.receipt);
    for (const [transaction, attrs, reads] of [[{ ...order.tx, content, hash }, null, true], [{ ...order.tx, content, hash }, signed, false], [order.tx, null, false]]) {
      c.transaction = nodeTransactionAnswer(transaction, { attrs: { reference_block: attrs } });
      const read = proof.readTransaction(transaction.hash);
      if (reads) assert.deepEqual((await read).row.content, content);
      else await assert.rejects(read);
    }
  });

  for (const [name, interactionTxs] of [['missing', undefined], ['mismatched', [next.tx.hash]]]) {
    await step('the right createdByTx with ' + name + ' interactionTxs waits for repair', async () => {
      const ports = order.open();
      c.names = tx => tx.hash === order.tx.hash ? { interactionTxs } : {};
      await waits(order, ports);
      await waits(order, ports);
      await waits(order);
      await goesOn(next);
      c.names = () => ({});
      await goesOn(order, ports);
    });
  }

  for (const metadata of [{ artifactKind: 'Agreement' }, { logicalAddress: next.receipt.logicalAddress }]) {
    await step('a seller CREATE with another ' + Object.keys(metadata)[0] + ' is refused before authentication', async () => {
      const { ports, candidate } = await found(order);
      const proof = await ports.proofFor(order.job, order.record, candidate.receipt);
      const [tag, op] = order.tx.content.data;
      const data = [tag, { ...op, metadata: { ...op.metadata, ...metadata } }];
      const answer = changed({ data });
      c.transaction = answer;
      c.names = tx => tx.hash === order.tx.hash ? { createdByTx: answer.hash, interactionTxs: [answer.hash] } : {};
      // The projection can be rebuilt. Refuse its scope before a second GET could reject the stale signature.
      assert.deepEqual((await proof.readTransaction(answer.hash)).row.content.data, data);
      c.asked.length = 0;
      await waits(order, ports);
      assert.equal(c.asked.filter(call => call === 'getTxByHash').length, 1);
      await waits(order, ports);
      await waits(order);
      await goesOn(next);
      c.reset();
      await goesOn(order, ports);
    });
  }

  await step('a signed reference block in content survives null in attrs', async () => {
    const answer = nodeTransactionAnswer(order.tx, { attrs: { reference_block: null } });
    answer.content.reference_block = order.tx.content.reference_block;
    c.transaction = answer;
    const { ports } = await found(order);
    await goesOn(order, ports);
    await goesOn(order);
    await goesOn(next);
  });
  assert.equal(w.node.broadcasts.length, 2);
});

test('an unreadable second seller program blocks only the peer lookup', async t => {
  const w = await buyerWallet(t), c = openNode(w), order = await written(w, SECOND_JOB), next = await written(w, nextJob);
  const ports = order.open();
  // List another address under exactly the same writer and name, after the readable one.
  const second = structuredClone(order.tx);
  second.content.to = second.content.data[1].storageAddress = 'stor-' + hashOf('second').slice(0, 40);
  second.hash = sha256Hex(JSON.stringify(second.content));
  w.node.applied.set(second.hash, second);
  c.names = tx => tx.hash === second.hash ? { success: false } : {};

  // A Phase 0 caller pinning the CREATE can still authenticate the first program.
  const { rpcUrl, sourceCapability } = agreementConfiguration(w);
  const reader = createAuthenticatedReceiptReader({ rpcUrl, sourceCapability, now: () => order.receipt.observedAt });
  const pinned = await reader.read(order.receipt.logicalAddress, { expectedWriter: order.seller, signedProjection: order.tx });
  assert.deepEqual(pinned.receipt, order.receipt);

  await waits(order, ports);
  await waits(order, ports);
  await waits(order);
  await goesOn(next);
  c.names = () => ({});
  await waits(order, ports); // Both readable and owned by the seller.
  c.names = tx => tx.hash === second.hash ? { owner: stranger } : {};
  await goesOn(order, ports); // The other address must be settled as foreign.
  assert.equal(w.node.broadcasts.length, 2);
});

test('the public reader refuses competing or malformed CREATE sources before lookup', async t => {
  const w = await buyerWallet(t), c = openNode(w), order = await written(w, SECOND_JOB), next = await written(w, nextJob);
  const { rpcUrl, sourceCapability } = agreementConfiguration(w);
  const open = () => createAuthenticatedReceiptReader({ rpcUrl, sourceCapability, now: () => order.receipt.observedAt });
  const reader = open();
  let called = 0;
  const signedCreateOf = async () => { called++; return order.tx; };
  const read = (reader, options) => reader.read(order.receipt.logicalAddress, { expectedWriter: order.seller, ...options });
  c.asked.length = 0;
  for (const options of [{ signedProjection: order.tx, signedCreateOf }, { signedCreateOf: true }, { signedCreateOf: null }]) {
    for (const current of [reader, reader, open()]) await assert.rejects(read(current, options), { code: 'invalid' });
  }
  assert.equal(called, 0);
  assert.deepEqual(c.asked, []);
  assert.deepEqual((await read(reader, { signedProjection: order.tx })).receipt, order.receipt);
  assert.deepEqual((await read(reader, { signedCreateOf })).receipt, order.receipt);
  assert.equal(called, 1);
  await goesOn(next);
  assert.equal(w.node.broadcasts.length, 2);
});
