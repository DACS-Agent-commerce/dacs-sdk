import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DACS_SELLER_HTTP_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { jobId, journalRows } from './helpers/wallet-journal-room-world.mjs';
import { roomShop } from './helpers/wallet-journal-room-shop.mjs';
import { T0, jsonResponse, ok } from './helpers/seller-node-wallet-world.mjs';

const { checkFiledRows, orderRows } = await import('./helpers/filed-order-rows.mjs');
const job = jobId(1), kind = 'FinalityCommitmentRecord';

// Supply the paid session and retirement records beside the shop's released allocation.
function retire(world, commitment, delivery) {
  const db = new DatabaseSync(join(world.directory, 'transport', 'transport.sqlite'));
  try {
    const seller = world.signer.claim, agreementHash = 'a'.repeat(64), txHash = 'c'.repeat(64);
    const session = { jobId: job, agreementHash, settlementBound: true, nativeEvidenceWork: { txHash },
      commitment: { anchorReceipt: commitment }, deliveryReady: { anchorReceipt: delivery } };
    const { record } = db.prepare("SELECT record FROM kit_allocations WHERE jobId = ? AND state = 'released'").get(job);
    const { buyer, listingPin } = JSON.parse(record);
    db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(txHash, job, 'payment');
    db.prepare('INSERT INTO kit_job_owners VALUES (?, ?, ?, ?, ?, 1)').run(job, buyer, seller, JSON.stringify(listingPin), agreementHash);
    db.prepare('INSERT INTO kit_terminal_closures VALUES (?, ?, ?, ?)').run(job, 'finalised', T0, 'cleanup');
    db.prepare('INSERT INTO kit_slot_retirements VALUES (?, 1, 1, NULL)').run(job);
    world.session.journalRoom.bindFiling({ db, seller, held: world.stateLock.held,
      agent: { durableSessionOf: id => id === job ? session : undefined },
      wireOperationView: ({ path }) => [paths.commitments, paths.payments].includes(path)
        ? { state: 'completed', outcome: { status: 200 } } : { state: 'none' } });
    assert.equal(world.session.journalRoom.report().ordersFit, 1);
  } finally { db.close(); }
}

test('a fresh commitment read resolves a lost dispatch answer for filing and the next order after restart', t => fileAfterReadback(t));
test('an empty block hash between omission and restart still allows a valid read, retry and filing', t => fileAfterReadback(t, true));

async function fileAfterReadback(t, emptyBeforeRestart = false) {
  const shop = await roomShop(t, { limits: { maxRecords: 72 }, manualOperator: () => true });
  const { world } = shop, { node, directory } = world;
  assert.equal(shop.accept(1), true);
  for (const name of ['buyerVet', 'sellerVet']) assert.equal((await shop.write(1, name)).status, 'present');
  shop.returned(1, paths.context);
  shop.returned(1, paths.proposals);

  // The scripted node applies the signed CREATE, but its reply never reaches the wallet.
  const accept = node.intercept;
  node.intercept = async row => {
    const reply = await accept(row);
    if (row.body?.params?.[0]?.extra === 'broadcastTx') throw new Error('TEST lost broadcast answer');
    return reply;
  };
  const lost = await shop.write(1, 'commitment');
  node.intercept = accept;
  assert.equal(lost.status, 'indeterminate', lost.reason);
  const { hash } = node.broadcasts.at(-1), before = shop.counts();
  const { key, value: { input } } = journalRows(directory).artifact.find(row => row.value.input?.artifactKind === kind);
  const history = journalRows(directory).history.filter(row => row.value.operationId === key).map(row => row.value.state);
  assert.ok(history.includes('dispatch-started') && !history.includes('dispatch-acknowledged'));
  const intent = () => journalRows(directory).native.find(row => row.key === 'devnet/native-transfer/' + hash).value;
  const read = () => world.port.artifactAnchor.read({ ...input, fresh: true });

  // Change only the transport's inclusion block. The artifact reader gets the full block.
  const number = node.blockOf(node.applied.get(hash)), reply = node.reply;
  const readWithoutUsableHash = async blockHash => {
    let seen = false;
    node.reply = row => {
      const call = row.body?.params?.[0];
      if (call?.message === 'getTxByHash' && call.data.hash === hash) seen = true;
      if (!seen || call?.message !== 'getBlockByNumber' || call.data.blockNumber !== number) return reply?.(row);
      node.reply = reply;
      return jsonResponse(ok({ number, status: 'confirmed', hash: blockHash, content: { ordered_transactions: [...node.applied.keys()] } }));
    };
    const result = await read();
    assert.equal(result.status, 'present', result.reason);
    assert.equal(node.reply, reply);
    assert.equal(intent().receipt.blockHash, null);
  };
  await readWithoutUsableHash();
  if (emptyBeforeRestart) {
    await readWithoutUsableHash('');
    await shop.restart();
    assert.equal(intent().receipt.blockHash, null);
  }
  const fresh = await read();
  assert.equal(fresh.status, 'present', fresh.reason);
  assert.equal(intent().receipt.blockHash, node.blockHash(number));
  assert.deepEqual(shop.counts(), before);
  shop.returned(1, paths.commitments);

  await shop.restart();
  assert.equal(intent().receipt.blockHash, node.blockHash(number));
  if (emptyBeforeRestart) {
    const retry = await read();
    assert.equal(retry.status, 'present', retry.reason);
    assert.equal(intent().receipt.blockHash, node.blockHash(number));
  }
  assert.deepEqual(shop.counts(), before);
  const delivered = await shop.deliver(1);
  assert.equal(delivered.status, 'present', delivered.reason);
  assert.equal(shop.accept(2), false);
  const saved = orderRows(directory, [job]);
  assert.ok(saved.length && saved.every(row => !row.archived));
  retire(world, fresh.receipt, delivered.receipt);
  checkFiledRows(directory, [job], saved);
  await shop.restart();
  assert.equal((await read()).status, 'present');
  assert.equal(shop.accept(2), true);
  checkFiledRows(directory, [job], saved);
  assert.deepEqual(shop.counts(), { signed: 4, sent: 4 });
}
