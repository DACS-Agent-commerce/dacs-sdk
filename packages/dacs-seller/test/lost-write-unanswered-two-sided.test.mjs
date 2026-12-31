// A two-sided seller killed after its key signed the replacement of a lost write and before that signature was saved: a signed transaction
// may exist, so the write is held at its account number and nothing is signed again. An ordinary seller asks again, as in Phase 0
// (lost-write-release.test.mjs): its wallet saves a signature before the node sees it.
import './helpers/asked-line-deployment.mjs';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { modeImport, openTwoSidedAnchors } from './helpers/two-sided-anchor-mode.mjs';

openTwoSidedAnchors();
const { privateDataDirectory, replayNode, T0 } = await import('./helpers/seller-node-wallet-world.mjs');
const { lostWorld } = await import('./helpers/lost-write-release-world.mjs');
const { publishListing } = await import('./helpers/seller-publish-listing.mjs');
const { settled } = await import('./helpers/seller-withheld-world.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');

const ROW_TIMEOUT_MS = 120_000, CHILD = new URL('./helpers/lost-write-release-child.mjs', import.meta.url);
const eventsIn = (file) => readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
// A seller that lost its Listing and is killed at `cut` of its replacement; resolves its data directory, the node's state and its log files.
async function crashAt(t, cut) {
  const directory = privateDataDirectory(t), files = privateDataDirectory(t), stateFile = join(files, 'chain.json'), logFile = join(files, 'log.jsonl');
  const child = fork(CHILD, [directory, stateFile, cut, logFile], { execArgv: [...process.execArgv, '--import', modeImport], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(() => { child.kill('SIGKILL'); });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
  assert.deepEqual(await once(child, 'close'), [null, 'SIGKILL'], `${cut}: ${output}`);
  return { directory, stateFile, logFile, output };
}
const filesIn = (directory) => readdirSync(directory, { recursive: true }).map((name) => join(directory, name)).filter((path) => statSync(path).isFile());
const signedIn = (row) => { const { bytes } = JSON.parse(row); return { bytes, ...JSON.parse(Buffer.from(bytes, 'base64').toString()) }; };
// Whether `text` holds anything of the signed transaction `tx`: its hash, its signature or its recorded bytes.
const holdsAny = (text, tx) => [tx.hash, tx.signature.data.replace(/^0x/, ''), tx.bytes].some((part) => text.includes(part));
const UNANSWERED = /^the wallet did not answer for Listing .* so a signed transaction may exist\. It is held and nothing is signed again/;
// The saved intent without the closing block that the hold's own proof may save beside it.
const heldIntent = async (w) => { const intent = { ...await w.intent() }; delete intent.unansweredBlock; return intent; };

test('a replacement whose signature nobody has after a crash is held at its account number and not signed again', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const { directory, stateFile, logFile, output } = await crashAt(t, 'unrecorded'), row = eventsIn(logFile).at(-1).row.find((text) => text.startsWith('{')), first = signedIn(row);
  for (const path of [...filesIn(directory), stateFile]) assert.equal(holdsAny(readFileSync(path, 'latin1'), first), false, `${path} holds nothing of the first signature`);
  assert.equal(holdsAny(output, first), false, 'nothing of it was printed');
  const w = await lostWorld(t, { next: 'lands', directory, node: replayNode(stateFile), options: { journalMode: 'open' } }), [lost] = w.node.broadcasts;
  w.clock.time += 1000;
  for (let run = 0; run < 2; run += 1) {
    const { status, reason } = await w.publish();
    assert.equal(status, 'indeterminate');
    assert.match(reason, UNANSWERED);
    w.clock.time += 1000;
  }
  assert.equal(JSON.parse(row).operationId, `demo/replacement/${lost.hash}`);
  assert.equal((await w.intent()).transaction.content.nonce, first.content.nonce);
  assert.deepEqual([w.approvals(), w.effects(), await w.signedAs(`demo/replacement/${lost.hash}`)], [0, [0, 1], 0], 'nothing is asked, signed or sent');
});

test('a crash before recording a replacement signature cannot move the operation to another number', { timeout: ROW_TIMEOUT_MS }, async t => {
  const { directory, stateFile, logFile } = await crashAt(t, 'unrecorded');
  const { operationId } = JSON.parse(eventsIn(logFile).at(-1).row.find(text => text.startsWith('{')));
  const w = await lostWorld(t, { next: 'lands', directory, node: replayNode(stateFile), options: { journalMode: 'open' } });
  const intent = await w.intent();
  assert.equal(operationId, `demo/replacement/${intent.supersedes.hash}`);
  w.spend();
  await w.world.restart();
  w.clock.time += 1000;
  assert.equal((await w.publish()).status, 'indeterminate');
  assert.deepEqual(await heldIntent(w), intent);
  assert.deepEqual([w.approvals(), w.effects(), await w.signedAs(operationId)], [0, [0, 1], 0]);
});

test('after a crash with an unrecorded signature a different Listing conflicts and the original stays held when its number is spent', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const { directory, stateFile, logFile } = await crashAt(t, 'unrecorded');
  const row = eventsIn(logFile).at(-1).row.find(text => text.startsWith('{'));
  const { operationId } = JSON.parse(row), first = signedIn(row);
  const w = await lostWorld(t, { next: 'lands', directory, node: replayNode(stateFile), options: { journalMode: 'open' } }), [lost] = w.node.broadcasts;
  const intent = await w.intent();
  assert.equal(operationId, `demo/replacement/${lost.hash}`);
  assert.equal(intent.supersedes.hash, lost.hash);
  assert.equal(intent.transaction.content.nonce, first.content.nonce);
  w.clock.time += 1000;
  const other = await settled(publishListing(w.world, { ...w.listing, artifact: fixtureListing(w.world.signer, { now: T0 + 1000 }) }, () => true));
  assert.equal(other.code, 'conflict');
  assert.deepEqual([w.effects(), w.approvals()], [[0, 1], 0], 'another Listing asks and signs nothing');
  w.spend();
  assert.equal(w.node.nonce, first.content.nonce);
  await w.world.restart();
  assert.equal((await w.publish()).status, 'indeterminate');
  assert.deepEqual(await heldIntent(w), intent);
  assert.deepEqual([w.approvals(), w.effects(), await w.signedAs(operationId)], [0, [0, 1], 0]);
});
