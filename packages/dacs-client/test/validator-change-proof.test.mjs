import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { blocks, changeSource, faults, genesisHash, payments, point, release, signing } from
  '../../../test/substrate/fixtures/validator-change-chain.mjs';

// Only the release block is supplied. The verifier, the walk and the host reader are the shipped ones.
registerHooks({ load(url, context, next) {
  if (!url.endsWith('/substrate/evidence/releaseBlocks.js')) return next(url, context);
  return { format: 'module', shortCircuit: true, source: 'export const RELEASE_BLOCKS = ' + JSON.stringify([release]) };
} });
const { advanceStart, startFor } = await import('../../../dist/substrate/evidence/start.js');
const { composePurchaseChecks, startBlockCatchUp } = await import('../src/host/purchase-checks.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { OWN_LIST_TABLE } = await import('../src/host/own-list-store.mjs');

const chain = { genesisHash };
const proofStart = advanceStart(startFor(chain, signing, null), [blocks[0]]);

function open(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(OWN_LIST_TABLE + `; CREATE TABLE checked_blocks(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, checked_at INTEGER);
    CREATE TABLE checked_block_refresh(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, pairs TEXT)`);
  return db;
}

function prove(t, { txHash, blockNumber, finalResultFrom }, fault) {
  const { purchaseChecks } = composePurchaseChecks({ db: open(t), chain, signing, nodeSource: changeSource(fault), finalResultFrom,
    store: createSqlitePurchaseStore(), accountId: 'local:buyer', claimsKey: () => 'claims', now: Date.now, credentialAges() {} });
  return purchaseChecks.provePayment({ txHash, blockNumber, proofStart });
}

for (const payment of payments) {
  test('the buyer proves a payment ' + payment.name, async t => {
    const { txHash, blockNumber } = payment;
    const block = point(blocks.find(({ number }) => number === blockNumber));
    assert.deepEqual(await prove(t, payment), { state: 'listed', txHash, block });
  });
  for (const fault of faults) test('the buyer still refuses a payment ' + payment.name + ' with ' + fault, async t => {
    assert.equal((await prove(t, payment, fault)).state, 'not-checked');
  });
}

test('the buyer reads on to a newest block with a validator change', async t => {
  const reader = startBlockCatchUp({ db: open(t), chain, signing, nodeSource: changeSource() });
  t.after(() => reader.stop());
  for (let tries = 0; tries < 200 && !reader.state().reachedTip && !reader.state().stopped; tries += 1) await wait(10);
  assert.deepEqual(reader.state(), { height: blocks[2].number, reachedTip: true, stopped: null });
});
