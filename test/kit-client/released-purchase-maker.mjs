// Makes released-purchase.json.br again: runs one purchase with the released client over the kit's own node and seller, with the kit's test
// keys, and keeps what that client saved in each of its states. Nothing leaves this process. Its arguments are the directories of the
// unpacked released packages dacs, dacs-client and dacs-node; released-purchase.md has the whole command.
import { register } from 'node:module';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, constants } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const NAMES = ['dacs', 'dacs-client', 'dacs-node'], VERSION = '0.1.0-alpha.2';
const SDK = new URL('../../node_modules/@kynesyslabs/demosdk/package.json', import.meta.url);
const directories = process.argv.slice(2).map((path) => resolve(path));
if (directories.length !== NAMES.length) throw new Error(`give the directories of the unpacked packages ${NAMES.join(', ')}, in this order`);
NAMES.forEach((name, i) => {
  const { name: found, version } = JSON.parse(readFileSync(join(directories[i], 'package.json'), 'utf8'));
  if (found !== `@kynesyslabs/${name}` || version !== VERSION) throw new Error(`${directories[i]} holds ${found} ${version}, not @kynesyslabs/${name} ${VERSION}`);
});
// The released sources are served first, then the kit's own loaders as in every kit test.
register('./released-client-hook.mjs', import.meta.url, { data: Object.fromEntries(NAMES.map((name, i) => [name, `${pathToFileURL(directories[i]).href}/`])) });
await import('./test-loader.mjs');
const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
const { nodeTransactionAnswer } = await import('../helpers/node-transaction-answer.mjs');
const { payCompletedPurchase, prepareCompletedPurchase, savedOperation, submitCompletedAgreement } = await import('./client-purchase.mjs');
const { firstProgram, loseAnswers, requestOf, run, snapshotOf } = await import('./restart-steps.mjs');
const { FIXTURE, RELEASED_STATES, readFiles, readRows } = await import('./released-purchase.mjs');

// The nodes of that release returned the reference block a wallet signed inside the content, the one form that client reads.
function answerWithReferenceBlock(node) {
  node.reply = async ({ body }) => {
    const { message, data } = body?.params?.[0] ?? {}, tx = message === 'getTxByHash' && node.applied.get(data.hash);
    if (!tx) return undefined;
    const answer = nodeTransactionAnswer(tx, { blockNumber: node.blockOf(tx) });
    answer.content.reference_block = tx.content.reference_block;
    return Response.json({ result: 200, response: answer, require_reply: false, extra: null });
  };
}

// The rows of an open database, read from a copy of one moment.
function rowsNow(path) {
  const copy = `${path}.copy`, db = new DatabaseSync(path);
  try { db.prepare('VACUUM INTO ?').run(copy); } finally { db.close(); }
  try { return readRows(copy); } finally { rmSync(copy); }
}

test(`a purchase of the released client ${VERSION}`, async (t) => {
  const setup = await firstProgram(t), { world, node, started, paths } = setup, purchase = await prepareCompletedPurchase(world), states = {};
  answerWithReferenceBlock(node);
  const keep = (state, status) => {
    assert.equal(savedOperation(world, purchase.operationId).status, status);
    const { nonces, applied } = node.exportState();
    states[state] = { nonces, transactions: applied.length, database: rowsNow(paths.dbPath), journal: rowsNow(paths.journalPath) };
  };
  await run(world, purchase);
  assert.ok(!Object.hasOwn(snapshotOf(world, purchase), 'valuesDigest'), 'the released client saves no digest of the terms and fee limits');
  await submitCompletedAgreement(world, purchase);
  keep('awaiting approval', 'awaiting_approval');
  const { sent } = await payCompletedPurchase(world, purchase);
  keep('handed out', 'payment_handoff');
  const lost = loseAnswers(setup.fixture, DACS_SELLER_HTTP_PATHS.payments);
  await world.service.reportWalletResult({ ...requestOf(purchase), txHash: sent.data.hash });
  assert.equal(lost.count, 1, 'the seller got the one report and its answer was lost');
  keep('paid', 'settled_verified');
  assert.deepEqual(Object.keys(states), [...RELEASED_STATES]);
  const { operationId, token, accountId, jobId, address } = purchase, chain = node.exportState().applied, vetRecords = node.sellerProducer.retained();
  await world.close();
  await started.host.close();
  await node.close();
  const text = JSON.stringify({ release: VERSION, demosdk: existsSync(SDK) ? JSON.parse(readFileSync(SDK, 'utf8')).version : null, purchase: { operationId, token, accountId, jobId, address }, chain, states, seller: { files: readFiles(started.dataDirectory), vetRecords } });
  writeFileSync(FIXTURE, brotliCompressSync(text, { params: { [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY, [constants.BROTLI_PARAM_LGWIN]: constants.BROTLI_MAX_WINDOW_BITS } }));
});
