// The end of an open sign line whose key was asked and whose signature nobody saved, over the real policy ledger, the real seller lock
// and a scripted chain: it is held until the chain proves that nothing signed for it can run, each missing part keeps it held, a used
// number ends it only when exactly the approved write used it or when the hash the history holds of it is proven over, and the operator is
// told what it waits for and that it has ended.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { JOBS, NONCE, REFERENCE_BLOCK, WINDOW_BUILD, askedLineSeller as openAskedLineSeller, knownVersion, scriptedChain, toldLines, walletKey, windowNetworkInfo } from './helpers/asked-line-world.mjs';
import { sourceBinding, T0 } from './helpers/d5-policy-fixtures.mjs';
import { closedCommitmentProof } from '../src/devnet-demo/never-signed-line.mjs';
import { OperationError } from '../src/operations.mjs';
import { runAheadOperation } from '../src/devnet-demo/create-operation.mjs';
import { announceWalletAsk, recordWalletAsk } from '../src/devnet-demo/wallet-asks.mjs';
import { parsePolicyLedger } from '../src/devnet-demo/operator-approval.mjs';

// The key's transaction names block 100, so its closing block is read at block 111 or later and the proof 16 blocks after that one.
const CLOSES_AT = REFERENCE_BLOCK + 11, OVER_AT = CLOSES_AT + 16;
const CLOSED_FORMAT = 'dacs-node2-seller-policy-wallet-closed/v1', ASKED_FORMAT = 'dacs-node2-seller-policy-wallet-asked/v1';
const SIGN_FORMAT = 'dacs-node2-seller-policy-sign-authorization/v1', ENDED_FORMAT = 'dacs-node2-seller-policy-attempt/v1', APPROVAL_FORMAT = 'dacs-node2-operator-approval-evidence/v1';
const LEGACY_BUILD = 'e6af8f4023fa4e77f482503dae97f1ca00834bf9';
// The node names the last block it searched for a transaction it does not hold, as 1.0.0-rc.33 does.
const askedLineSeller = (t, options) => openAskedLineSeller(t, { searched: true, ...options });
const linesOf = async (seller, format) => (await seller.text()).trim().split('\n').map((line) => JSON.parse(line)).filter((line) => line.format === format);
const endsOf = async (seller) => (await seller.text()).trim().split('\n').map((line) => JSON.parse(line)).filter((line) => line.outcome && line.reservationId === seller.reservationId).map(({ outcome, reason }) => ({ outcome, reason }));
// Whether another write is approved at the line's number.
const numberFree = async (seller) => (await seller.policy().decide(seller.requestOf({ job: JOBS[1] }))).outcome === 'approved';
// The seller whose closing block is saved, with its chain at the first block that can prove the line over. `play` sets its first node.
async function closedSeller(t, options, play = () => {}) {
  const seller = await askedLineSeller(t, options);
  play(seller);
  seller.chain.head = CLOSES_AT;
  assert.deepEqual(await seller.reconcile(), { released: [], held: ['wallet-asked'] });
  seller.chain.head = OVER_AT;
  return seller;
}
async function assertHeld(seller, reason) {
  assert.deepEqual(await seller.reconcile(), { released: [], held: [reason] });
  assert.equal((await seller.line()).outcome, null, 'the line is open');
  assert.equal(await numberFree(seller), false, 'its number is taken');
}
async function assertEnds(seller) {
  assert.deepEqual(await seller.reconcile(), { released: [seller.reservationId], held: [] });
  assert.deepEqual(await endsOf(seller), [{ outcome: 'released', reason: 'never-executed' }]);
}

test('an asked line is held while blocks must pass, its closing block is saved once, and a proven window ends it once and frees its number for a new approval', async (t) => {
  const seller = await askedLineSeller(t), told = toldLines(t), approval = seller.policy();
  for (const head of [REFERENCE_BLOCK, CLOSES_AT - 1]) {
    seller.chain.head = head;
    assert.deepEqual(await seller.reconcile(approval), { released: [], held: ['wallet-asked'] });
  }
  assert.deepEqual(await linesOf(seller, CLOSED_FORMAT), [], 'no block before the end of the first window closes it');
  seller.chain.head = CLOSES_AT;
  for (const head of [CLOSES_AT, OVER_AT - 1]) {
    seller.chain.head = head;
    assert.deepEqual(await seller.reconcile(approval), { released: [], held: ['wallet-asked'] });
  }
  assert.deepEqual((await linesOf(seller, CLOSED_FORMAT)).map(({ reservationId, closingBlock }) => ({ reservationId, closingBlock })),
    [{ reservationId: seller.reservationId, closingBlock: { number: CLOSES_AT, hash: seller.chain.blockHash(CLOSES_AT), build: WINDOW_BUILD } }]);
  seller.chain.head = OVER_AT;
  await assertEnds(seller);
  assert.deepEqual(await seller.reconcile(), { released: [], held: [] }, 'a later start has nothing to end');
  assert.equal((await endsOf(seller)).length, 1);
  assert.equal(await numberFree(seller), true, 'a new write is approved at the number');
  assert.deepEqual(told().map(({ state, reason }) => [state, reason]), [['open', 'wallet-asked'], ['ended', 'never-executed']], 'one message while it is held and one when it has ended');
});

test('the operator is told the entry, its order and account number, that it is held and which blocks must pass, and later that the number is free', async (t) => {
  const seller = await askedLineSeller(t), told = toldLines(t);
  await seller.reconcile();
  seller.chain.head = CLOSES_AT;
  await seller.reconcile(seller.policy());
  seller.chain.head = OVER_AT;
  await seller.reconcile(seller.policy());
  const [held, , ended] = told(), entry = `entry ${seller.reservationId}, the Deliverable of order ${JOBS[0]}, account number ${NONCE}: `;
  assert.deepEqual([held.state, held.reason, held.jobId, held.artifactKind, held.reservationId], ['open', 'wallet-asked', JOBS[0], 'Deliverable', seller.reservationId]);
  assert.ok(held.says.startsWith(entry), held.says);
  assert.match(held.says, /It is held and nothing is signed again for it\./);
  assert.match(held.says, new RegExp(`every block up to ${OVER_AT} or later is confirmed and read\\. The chain is at block ${REFERENCE_BLOCK}, so at least ${OVER_AT - REFERENCE_BLOCK} more blocks must pass\\.`));
  assert.ok(ended.says.startsWith(entry), ended.says);
  assert.equal(ended.state, 'ended');
  assert.match(ended.says, new RegExp(`account number ${NONCE} is free\\. Nothing is signed for it by itself; a new write is approved as usual\\.`));
  for (const { says } of [held, ended]) assert.doesNotMatch(says, /second|minute|hour|soon/, 'no time is promised');
});

test('the operator is told once of each block a line waits for: again when its closing block was read later than expected, and not at every check', async (t) => {
  const seller = await askedLineSeller(t), told = toldLines(t), approval = seller.policy(), late = CLOSES_AT + 30;
  for (const head of [REFERENCE_BLOCK, REFERENCE_BLOCK + 1, late, late + 1, late + 15]) {
    seller.chain.head = head;
    assert.deepEqual(await seller.reconcile(approval), { released: [], held: ['wallet-asked'] });
  }
  assert.deepEqual(told().map(({ says }) => /every block up to (\d+) or later/.exec(says)?.[1]), [String(OVER_AT), String(late + 16)]);
  seller.chain.head = late + 16;
  await assertEnds(seller);
});

// Makes every append to the seller's ledger fail as on a full disk while the returned object's `full` is true.
function fillingDisk(t, seller) {
  const { openSync } = fs, disk = { full: true };
  t.after(() => { fs.openSync = openSync; syncBuiltinESMExports(); });
  fs.openSync = (path, flags, ...rest) => {
    if (disk.full && flags === 'a+' && path === seller.path) throw Object.assign(new Error('TEST the disk is full'), { code: 'ENOSPC' });
    return openSync(path, flags, ...rest);
  };
  syncBuiltinESMExports();
  return disk;
}
for (const [what, prepared, included, later] of [
  ['closing block', async (t) => { const seller = await askedLineSeller(t); seller.chain.head = CLOSES_AT; return seller; }, null, { held: 'wallet-asked', closed: 1, outcome: null }],
  ['proven end', closedSeller, null, { closed: 1, outcome: 'released' }],
  ['inclusion on the chain', askedLineSeller, async () => true, { closed: 0, outcome: 'spent' }],
]) test(`a start whose ledger cannot save the ${what} of an open line tells the operator and keeps the line held, and the next start saves it`, async (t) => {
  const seller = await prepared(t), told = toldLines(t), before = await seller.text(), disk = fillingDisk(t, seller);
  const start = async () => (await seller.policy().reconcile(included, seller.prove)).held.map((row) => row.openBecause);
  assert.deepEqual(await start(), ['ledger-unwritable']);
  assert.equal(await seller.text(), before, 'the ledger is unchanged');
  assert.deepEqual(told().map(({ state, reason, reservationId }) => [state, reason, reservationId]), [['open', 'ledger-unwritable', seller.reservationId]]);
  assert.match(told()[0].says, /the approval ledger could not be written \(ENOSPC\), so what is proven of it is not saved\. It is held and nothing is signed again for it\./);
  await assert.rejects(seller.policy().decide(seller.requestOf({ job: JOBS[1] })), { code: 'ENOSPC' }, 'no other write is decided');
  disk.full = false;
  assert.equal(await numberFree(seller), false, 'the number is taken');
  assert.deepEqual(await start(), later.held ? [later.held] : []);
  assert.deepEqual([(await linesOf(seller, CLOSED_FORMAT)).length, (await seller.line()).outcome], [later.closed, later.outcome]);
});

test('a line written after the time the clock shows is held without a read, and is judged once the clock has passed it', async (t) => {
  const seller = await closedSeller(t);
  seller.chain.reads.length = 0;
  seller.clock.now = T0 - 1;
  await assertHeld(seller, 'clock-before-line');
  assert.deepEqual(seller.chain.reads, []);
  seller.clock.now = T0;
  await assertEnds(seller);
});

test('an asked line keeps its number reserved while its write is undecided', async (t) => {
  const seller = await askedLineSeller(t), approval = seller.policy();
  assert.deepEqual(await seller.reconcile(approval), { released: [], held: ['wallet-asked'] });
  seller.chain.include(seller.otherWrite(), REFERENCE_BLOCK);
  const next = await approval.decide(seller.requestOf({ job: JOBS[1] }));
  assert.deepEqual([next.outcome, next.reason], ['refused', 'sign-authorization-open']);
  assert.deepEqual([await endsOf(seller), (await seller.line()).outcome], [[], null], 'the line stays open');
});

for (const [label, spoil, missing] of [
  ['is not confirmed', (seller) => { seller.chain.answer = (message, { blockNumber }) => (message === 'getBlockByNumber' ? { number: blockNumber, status: 'pending', hash: seller.chain.blockHash(blockNumber) } : undefined); }, `block ${CLOSES_AT} cannot be read as confirmed`],
  ['is another block', (seller) => { seller.chain.answer = (message, { blockNumber }) => (message === 'getBlockByNumber' ? { number: blockNumber - 1, status: 'confirmed', hash: seller.chain.blockHash(blockNumber - 1) } : undefined); }, `block ${CLOSES_AT} cannot be read as confirmed`],
  ['is read while the connection changes', (seller) => { seller.chain.answer = (message) => { if (message === 'getBlockByNumber') seller.chain.connectionId = 'TEST-another-connection'; }; }, 'the connection changed during the proof'],
]) test(`a closing block that ${label} is not saved, and the line stays held`, async (t) => {
  const seller = await askedLineSeller(t), told = toldLines(t);
  seller.chain.head = CLOSES_AT;
  spoil(seller);
  await assertHeld(seller, 'chain-unproven');
  assert.ok(told()[0].says.includes(missing), told()[0].says);
  assert.deepEqual(await linesOf(seller, CLOSED_FORMAT), []);
});

test('a saved closing block less than one window after the reference block proves nothing', async (t) => {
  const seller = await closedSeller(t), told = toldLines(t), near = CLOSES_AT - 1;
  const closed = (number) => JSON.stringify({ number, hash: seller.chain.blockHash(number), build: WINDOW_BUILD });
  await writeFile(seller.path, (await seller.text()).replace(closed(CLOSES_AT), closed(near)));
  assert.equal((await seller.line()).closingBlock.number, near);
  seller.chain.head = OVER_AT * 10;
  await assertHeld(seller, 'chain-unproven');
  assert.ok(told()[0].says.includes('the saved closing block is too close to the reference block'), told()[0].says);
});

test('a proof whose 30 seconds end before its last check keeps the line held, and a later check ends it', async (t) => {
  const seller = await askedLineSeller(t), limit = new AbortController(), { timeout } = AbortSignal;
  seller.chain.include(seller.ownWrite(), REFERENCE_BLOCK);
  const limited = t.mock.method(AbortSignal, 'timeout', (ms) => (ms === 30_000 ? limit.signal : Reflect.apply(timeout, AbortSignal, [ms])));
  let at;
  Object.defineProperty(seller.chain, 'connectionId', { get() {
    const accounts = seller.chain.reads.filter(message => message === 'getAddressNonce').length;
    if (accounts === 2 && !limit.signal.aborted) {
      at = seller.chain.reads.at(-1);
      limit.abort(new Error('TEST the time is over'));
    }
    return 'TEST-connection';
  } });
  await assertHeld(seller, 'number-used');
  assert.deepEqual([at, limit.signal.aborted], ['getAddressNonce', true]);
  assert.deepEqual(await endsOf(seller), []);
  limited.mock.restore();
  assert.deepEqual(await seller.reconcile(), { released: [], held: [] });
  assert.deepEqual(await endsOf(seller), [{ outcome: 'spent', reason: undefined }]);
});

// A read of the node that throws, or answers what `response` is, from its `from`th time on.
const reading = (message, response, from = 1) => (seller) => {
  seller.chain.answer = (asked, _data, count) => {
    if (asked !== message || count < from) return undefined;
    if (response instanceof Error) throw response;
    return response;
  };
};
const lost = new Error('TEST the read failed'), READ_FAILED = 'a read of the chain failed';
for (const [label, spoil, missing, reason = 'chain-unproven'] of [
  ['the account number cannot be read', reading('getAddressNonce', lost), READ_FAILED],
  ['the last read of the account number fails', reading('getAddressNonce', lost, 3), READ_FAILED],
  ['the last read shows the account number as used', reading('getAddressNonce', NONCE, 3), 'the account number changed during the proof'],
  ['the last block cannot be read', reading('getLastBlockNumber', lost), READ_FAILED],
  ['the saved closing block cannot be read', (seller) => { seller.chain.answer = (message, { blockNumber }) => { if (message === 'getBlockByNumber' && blockNumber === CLOSES_AT) throw lost; }; }, READ_FAILED],
  ['one block of the window cannot be read', (seller) => { seller.chain.answer = (message, { blockNumber }) => { if (message === 'getBlockByNumber' && blockNumber === OVER_AT - 5) throw lost; }; }, READ_FAILED],
  ['one block of the window is not confirmed', (seller) => { seller.chain.answer = (message, { blockNumber }) => (message === 'getBlockByNumber' && blockNumber === OVER_AT ? { number: OVER_AT, status: 'pending', content: { previousHash: seller.chain.blockHash(OVER_AT - 1), ordered_transactions: [] } } : undefined); }, `block ${OVER_AT} cannot be read`],
  ['the chain went back below the closing block and its window', (seller) => { seller.chain.head = CLOSES_AT - 1; }, `The chain is at block ${CLOSES_AT - 1}`, 'wallet-asked'],
  ['the chain went back between two reads of its last block', reading('getLastBlockNumber', OVER_AT - 1, 2), `the chain is at ${OVER_AT - 1}`],
  ['the chain has another block at the saved closing block', (seller) => { const { blockHash } = seller.chain; seller.chain.blockHash = (block) => (block === CLOSES_AT ? 'f'.repeat(64) : blockHash(block)); }, `the saved closing block ${CLOSES_AT} cannot be verified on this chain`],
  ['the node reports a reference block window that is not known', (seller) => { seller.chain.forks = { ...seller.chain.forks, referenceBlockRoom12: { activated: true } }; }, 'an unknown reference block window fork (referenceBlockRoom12)'],
  ['the node reports no window and no qualified build', (seller) => { delete seller.chain.forks.referenceBlockRoom10; }, 'the qualified build evidence does not match a known reference block window'],
  ['the qualified build is another one', (seller) => { delete seller.chain.forks.referenceBlockRoom10; seller.chain.build = { commit: 'a'.repeat(40), connectionGeneration: seller.chain.connectionId }; }, 'the qualified build evidence does not match a known reference block window'],
  ['the qualified build was read on another connection', (seller) => { delete seller.chain.forks.referenceBlockRoom10; seller.chain.build = { commit: LEGACY_BUILD, connectionGeneration: 'TEST-another-connection' }; }, 'the qualified build evidence does not match a known reference block window'],
  ['the qualified build cannot be read', (seller) => { delete seller.chain.forks.referenceBlockRoom10; seller.chain.build = () => { throw lost; }; }, READ_FAILED],
  ['the node build changes during the proof', (seller) => {
    seller.chain.build = { commit: LEGACY_BUILD, connectionGeneration: seller.chain.connectionId };
    reading('getNetworkInfo', { nodeVersion: { version: '0.9.8' }, forks: { osDenomination: { activated: true } }, chainId: 1 }, 3)(seller);
  }, 'the node build changed during the proof'],
  ['the connection changes during the proof', (seller) => { seller.chain.answer = (message) => { if (message === 'getNetworkInfo') seller.chain.connectionId = 'TEST-another-connection'; }; }, 'the connection changed during the proof'],
  ['the node is on another chain', (seller) => { seller.chain.identity = 'c'.repeat(64); }, 'the node is not shown to be on the bound chain'],
]) test(`an asked line whose window has passed stays held when ${label}, and ends once every part is shown`, async (t) => {
  const seller = await closedSeller(t), { chain } = seller, whole = { ...chain, forks: { ...chain.forks } }, told = toldLines(t);
  spoil(seller);
  await assertHeld(seller, reason);
  assert.ok(told()[0].says.includes(missing), told()[0].says);
  assert.deepEqual(await endsOf(seller), []);
  Object.assign(chain, whole);
  await assertEnds(seller);
});

test('an asked line waits for the fresh checks when the build read times out', async (t) => {
  const seller = await closedSeller(t), told = toldLines(t);
  delete seller.chain.forks.referenceBlockRoom10;
  seller.chain.build = () => { throw new DOMException('build read timed out', 'TimeoutError'); };
  await assertHeld(seller, 'chain-unproven');
  assert.match(told()[0].says, /the fresh chain checks must finish in one call/);
  assert.deepEqual(await endsOf(seller), []);
});

test('an unpaid commitment records a deadline inside the proof of the build', async () => {
  const chain = scriptedChain({ head: OVER_AT });
  delete chain.forks.referenceBlockRoom10;
  const closingBlock = { number: CLOSES_AT, hash: chain.blockHash(CLOSES_AT), time: T0, account: 0, build: LEGACY_BUILD };
  chain.answer = (message) => message === 'getBlockByNumber'
    ? { number: CLOSES_AT, hash: closingBlock.hash, status: 'confirmed', content: { timestamp: T0, previousHash: chain.blockHash(CLOSES_AT - 1), ordered_transactions: [] } }
    : undefined;
  const tx = { content: { reference_block: REFERENCE_BLOCK, nonce: NONCE, data: ['storageProgram', {}] } };
  for (const timeout of [
    new DOMException('build read timed out', 'TimeoutError'),
    new OperationError('deployment_unqualified', 'build read timed out', 'node_build_timeout'),
  ]) {
    let calls = 0;
    chain.build = () => {
      if (++calls === 1) return { commit: LEGACY_BUILD, connectionGeneration: chain.connectionId };
      throw timeout;
    };
    const result = await closedCommitmentProof({ chain: chain.proof, pins: sourceBinding, address: '0x' + 'a'.repeat(64), tx,
      closingBlock, unpaid: { tx: { blockNumber: REFERENCE_BLOCK }, deadline: T0 }, save: assert.fail });
    assert.equal(calls, 2);
    assert.deepEqual(result, { timedOut: true });
  }
});

test('on the qualified old build without the room fork an asked line with no saved signature holds its number without signing or sending and only a person can close it', async (t) => {
  const seller = await closedSeller(t), told = toldLines(t);
  delete seller.chain.forks.referenceBlockRoom10;
  seller.chain.build = { commit: LEGACY_BUILD, connectionGeneration: seller.chain.connectionId };
  const sign = t.mock.method(seller.key, 'signHex'), rpc = t.mock.method(seller.chain.proof.source, 'fetchImpl');
  await assertHeld(seller, 'wallet-asked');
  const sends = rpc.mock.calls.filter(({ arguments: [, { body }] }) => ['confirmTx', 'broadcastTx'].includes(JSON.parse(body).params[0].extra));
  assert.deepEqual({ signatures: sign.mock.callCount(), sends: sends.length }, { signatures: 0, sends: 0 });
  assert.match(told()[0].says, /On this node only a person can close it\./);
});

test('a closing block is saved only from a confirmed read of an unused number, and a line it is not saved for is not ended by blocks that pass', async (t) => {
  const seller = await askedLineSeller(t);
  seller.chain.head = OVER_AT + 100;
  reading('getBlockByNumber', lost)(seller);
  await assertHeld(seller, 'chain-unproven');
  assert.deepEqual(await linesOf(seller, CLOSED_FORMAT), []);
  seller.chain.answer = () => undefined;
  await assertHeld(seller, 'wallet-asked');
  assert.deepEqual((await linesOf(seller, CLOSED_FORMAT)).map(({ closingBlock }) => closingBlock.number), [OVER_AT + 100], 'the window is counted from the block that was read and saved');
});

test('a saved signature, a history that cannot be read or a lock that is not held keeps an asked line held whatever the chain shows', async (t) => {
  const seller = await closedSeller(t);
  seller.saveSigned(seller.ownWrite(), 'TEST-operation-delivery');
  await assertHeld(seller, 'wallet-asked');
  seller.history.length = 0;
  seller.historyError = new Error('TEST the journal is busy');
  await assertHeld(seller, 'history-unreadable');
  seller.historyError = null;
  seller.lockLost = true;
  await assertHeld(seller, 'seller-lock-not-held');
  seller.lockLost = false;
  seller.chain.answer = (message) => { if (message === 'getNetworkInfo') seller.lockLost = true; };
  await assertHeld(seller, 'seller-lock-not-held');
  Object.assign(seller, { lockLost: false });
  seller.chain.answer = () => undefined;
  await assertEnds(seller);
});

test('an asked line beside another saved signature requires its own window', async (t) => {
  for (const used of [false, true]) {
    const seller = await askedLineSeller(t), earlier = seller.otherWrite(seller.key, { reference_block: REFERENCE_BLOCK });
    seller.saveSigned(earlier, 'TEST-operation-earlier');
    if (used) seller.chain.include(earlier, REFERENCE_BLOCK);
    seller.chain.head = CLOSES_AT;
    await assertHeld(seller, used ? 'number-used' : 'wallet-asked');
    seller.chain.head = OVER_AT;
    if (used) await assertHeld(seller, 'number-used');
    else await assertEnds(seller);
  }
});

test('a signature another operation saved at the number of an asked line for a later block keeps the number until that one cannot run either', async (t) => {
  // Once with the later signature saved before the line has its closing block, and once after it.
  for (const saved of [false, true]) {
    const seller = saved ? await closedSeller(t) : await askedLineSeller(t), later = CLOSES_AT + 5;
    seller.saveSigned(seller.otherWrite(seller.key, { reference_block: later }), 'TEST-operation-later');
    for (const head of [later - 1, later, later + 15]) {
      seller.chain.head = head;
      await assertHeld(seller, 'wallet-asked');
    }
    seller.chain.head = later + 16;
    await assertEnds(seller);
  }
  const seller = await closedSeller(t), told = toldLines(t);
  seller.saveSigned(seller.otherWrite(), 'TEST-operation-unnamed');
  await assertHeld(seller, 'chain-unproven');
  assert.ok(told()[0].says.includes('another signature saved at this number names no reference block'), told()[0].says);
});

test('a signature of the operation of an asked line that was given to a node to confirm and not sent leaves the line to the chain: it ends after its window, or as spent by exactly that transaction', async (t) => {
  for (const states of [[], ['confirm-started'], ['confirm-started', 'confirm-unknown'], ['confirm-started', 'confirm-acknowledged'], ['confirm-withheld']]) {
    const seller = await askedLineSeller(t);
    seller.saveSigned(seller.ownWrite(), 'TEST-operation-delivery', states);
    for (const head of [CLOSES_AT, OVER_AT - 1]) {
      seller.chain.head = head;
      await assertHeld(seller, 'wallet-asked');
    }
    seller.chain.head = OVER_AT;
    await assertEnds(seller);
  }
  const seller = await askedLineSeller(t);
  seller.saveSigned(seller.ownWrite(), 'TEST-operation-delivery', ['confirm-started', 'confirm-unknown']);
  seller.chain.include(seller.ownWrite(), REFERENCE_BLOCK);
  assert.deepEqual(await seller.reconcile(), { released: [], held: [] });
  assert.deepEqual(await endsOf(seller), [{ outcome: 'spent', reason: undefined }]);
});

test('a signature of the operation of an asked line that was sent, or that is not the transaction the line names, keeps the line held at any height, and no block is read for it', async (t) => {
  const told = toldLines(t), confirmed = ['confirm-started', 'confirm-unknown'];
  for (const [change, states] of [
    [undefined, ['confirm-started', 'dispatch-started']], [undefined, ['confirm-started', 'dispatch-withheld']], [undefined, [...confirmed, 'recovery-confirm-started']], [undefined, ['signed-held']],
    [(content) => { content.nonce = NONCE + 1; }, confirmed], [(content) => { content.reference_block = REFERENCE_BLOCK + 1; }, confirmed],
  ]) {
    const seller = await closedSeller(t);
    seller.saveSigned(seller.ownWrite(change), 'TEST-operation-delivery', states);
    seller.chain.head = OVER_AT * 100;
    seller.chain.reads.length = 0;
    await assertHeld(seller, 'wallet-asked');
    assert.match(told().at(-1).says, /holds a signature of its operation, so the signed transaction may run\. It is held and nothing is signed again for it\. It ends once the chain shows this write/);
    assert.deepEqual(seller.chain.reads, []);
    seller.history.length = 0;
    await assertEnds(seller);
  }
});

test('the wallet, the account number and the reference block of a confirmed write are read from its signed bytes, and one that is missing, unreadable or different from the line in any saved record of its operation keeps the line held at any height, with no block read for it', async (t) => {
  const confirmed = ['confirm-started', 'confirm-unknown'], operation = 'TEST-operation-delivery', other = walletKey();
  // Each saves what the history holds of the operation; the second item is the reason the line stays open for.
  for (const [label, save, reason = 'wallet-asked'] of [
    ['another wallet', (seller) => seller.saveSigned(signedTransaction({ ...seller.ownWrite().content, from: other.address, from_ed25519_address: other.address }, other.signHex), operation, confirmed)],
    ['no reference block', (seller) => { const tx = seller.ownWrite(); delete tx.content.reference_block; seller.saveSigned(signedTransaction(tx.content, seller.key.signHex), operation, confirmed); }],
    ['a reference block that is no number', (seller) => seller.saveSigned(seller.ownWrite((content) => { content.reference_block = String(REFERENCE_BLOCK); }), operation, confirmed)],
    ['another block in the bytes than in the columns beside them', (seller) => {
      seller.saveSigned(seller.ownWrite((content) => { content.reference_block = REFERENCE_BLOCK + 1; }), operation, confirmed);
      for (const [, record] of seller.history) Object.assign(record, { nonce: NONCE, referenceBlock: REFERENCE_BLOCK, reference_block: REFERENCE_BLOCK });
    }],
    ['a second signature for another block', (seller) => { seller.saveSigned(seller.ownWrite(), operation, confirmed); seller.saveSigned(seller.ownWrite((content) => { content.reference_block = REFERENCE_BLOCK + 1; }), operation, []); }],
    ['a second signature at another number', (seller) => { seller.saveSigned(seller.ownWrite((content) => { content.nonce = NONCE + 1; }), operation, []); seller.saveSigned(seller.ownWrite(), operation, confirmed); }],
    ['no account number', (seller) => { const tx = seller.ownWrite(); delete tx.content.nonce; seller.saveSigned(tx, operation, confirmed); }, 'history-unreadable'],
    ['no signed bytes', (seller) => { seller.saveSigned(seller.ownWrite(), operation, confirmed); seller.history.shift(); }, 'history-unreadable'],
    ['bytes that are not the ones the record names', (seller) => { seller.saveSigned(seller.ownWrite(), operation, confirmed); seller.history[0][1].bytes = Buffer.from(JSON.stringify(seller.otherWrite())).toString('base64'); }, 'history-unreadable'],
  ]) {
    const seller = await closedSeller(t);
    seller.chain.head = OVER_AT * 100;
    seller.chain.reads.length = 0;
    save(seller);
    assert.deepEqual(await seller.reconcile(), { released: [], held: [reason] }, label);
    assert.deepEqual([(await seller.line()).outcome, await numberFree(seller), seller.chain.reads], [null, false, []], label);
    seller.history.length = 0;
    seller.saveSigned(seller.ownWrite(), operation, confirmed);
    await assertEnds(seller);
  }
});

// The lines another entry of the wallet, for order JOBS[1], has in the ledger: `named` are the members of its request's content.
const besideLines = (seller, { named = {}, asked = false, retained = false } = {}) => {
  const request = structuredClone(seller.requestOf({ job: JOBS[1], ...(retained ? { artifactKind: 'SettlementEvidence', phase: 'pay-dem' } : {}) })), reservationId = randomUUID();
  Object.assign(request.content, named);
  const requestBytes = JSON.stringify(request), ids = { reservationId, approvalHash: createHash('sha256').update(requestBytes).digest('hex') }, recordedAt = T0;
  return { reservationId, open: [{ format: SIGN_FORMAT, ...ids, requestBytes, totalOs: request.content.debit.totalOs, recordedAt, ...(retained ? { retained } : {}), ...(asked ? { operationId: 'TEST-operation-beside' } : {}) },
    ...(asked ? [{ format: ASKED_FORMAT, ...ids, recordedAt, nonce: NONCE, referenceBlock: REFERENCE_BLOCK }] : [])],
  // As a build without sign lines approved it: one confirmed approval, open until its completion line.
  earlier: [{ format: APPROVAL_FORMAT, ...ids, requestBytes, method: request.method, address: request.address, totalOs: request.content.debit.totalOs, decision: 'approved', approvalMode: 'policy', recordedAt }],
  ended: { format: ENDED_FORMAT, ...ids, outcome: 'released', reason: 'wallet-released', recordedAt } };
};
const append = async (seller, lines) => writeFile(seller.path, `${await seller.text()}${lines.map((line) => `${JSON.stringify(line)}\n`).join('')}`);

for (const [label, options, stage = 'open'] of [
  ['whose key was not asked', {}],
  ['whose key was asked', { asked: true }],
  ['of a payment\'s evidence', { retained: true }],
  ['that names no account number', { named: { nonce: undefined } }],
  ['that has no sign line', {}, 'earlier'],
]) test(`another open entry ${label} at the number of an asked line keeps the line held in both checks of its proof, and the line ends once that entry has ended`, async (t) => {
  // Once at the check that saves the closing block, and once at the one that ends the line.
  for (const closed of [false, true]) {
    const seller = closed ? await closedSeller(t) : await askedLineSeller(t), told = toldLines(t), beside = besideLines(seller, options), before = (await linesOf(seller, CLOSED_FORMAT)).length;
    await append(seller, beside[stage]);
    seller.chain.head = closed ? OVER_AT : CLOSES_AT;
    const { released, held } = await seller.reconcile();
    assert.deepEqual([released, held[0]], [[], 'wallet-asked']);
    assert.ok(told()[0].says.includes(`entry ${beside.reservationId}, the ${options.retained ? 'SettlementEvidence' : 'Deliverable'} of order ${JOBS[1]}, is open at the same account number`), told()[0].says);
    assert.deepEqual([await endsOf(seller), (await linesOf(seller, CLOSED_FORMAT)).length, await numberFree(seller)], [[], before, false]);
    await append(seller, [beside.ended]);
    if (!closed) {
      await assertHeld(seller, 'wallet-asked');
      assert.equal((await linesOf(seller, CLOSED_FORMAT)).length, 1, 'its closing block is saved now');
      seller.chain.head = OVER_AT;
    }
    await assertEnds(seller);
  }
});

test('an open entry at another number or of another wallet does not hold an asked line, and a proof that is not given the other entries ends none', async (t) => {
  for (const named of [{ nonce: NONCE + 1 }, { wallet: walletKey().address }]) {
    const seller = await closedSeller(t);
    await append(seller, besideLines(seller, { named }).open);
    const { released } = await seller.reconcile();
    assert.deepEqual(released, [seller.reservationId]);
  }
  const seller = await closedSeller(t), alone = await seller.prove(await seller.line(), seller.path);
  assert.deepEqual([alone.outcome, alone.reason], [undefined, 'wallet-asked']);
  assert.match(alone.says, /the other entries of the approval ledger were not read/);
  await assertEnds(seller);
});

test('a signature the signer of the payment evidence keeps at the number of an asked line keeps the line held, as does a reservation that cannot be judged; a reservation that signed nothing, and waits for the number, does not', async (t) => {
  const key = (seller) => `devnet/signer-reservation/${JSON.stringify(['TEST', 'TEST', seller.key.address])}`;
  const signed = { txHash: 'a'.repeat(64) };
  for (const closed of [false, true]) {
    const seller = closed ? await closedSeller(t) : await askedLineSeller(t), told = toldLines(t), record = { signer: seller.key.address, floor: 0, active: { nonce: NONCE, signed } };
    seller.chain.head = closed ? OVER_AT : CLOSES_AT;
    seller.history.push([key(seller), record]);
    await assertHeld(seller, 'wallet-asked');
    assert.match(told()[0].says, /the signer of the payment evidence keeps a signature at the same account number/);
    assert.equal((await linesOf(seller, CLOSED_FORMAT)).length, closed ? 1 : 0);
  }
  for (const [record, ends] of [[{ active: null }, true], [{ active: { nonce: NONCE, signed: null } }, true], [{ active: { nonce: NONCE + 1, signed } }, true], [{ signer: walletKey().address, active: { nonce: NONCE, signed } }, true],
    [{}, false], [{ active: {} }, false], [{ active: { nonce: NONCE } }, false], [{ active: { signed } }, false], [{ signer: undefined, active: null }, false]]) {
    const seller = await closedSeller(t);
    seller.history.push([key(seller), { signer: seller.key.address, floor: 0, ...record }]);
    if (!ends) await assertHeld(seller, 'history-unreadable');
    seller.history.length = ends ? 1 : 0;
    await assertEnds(seller);
  }
});

for (const [label, spoil, missing] of [
  ['the account number cannot be read', reading('getAddressNonce', lost), READ_FAILED],
  ['the node is on another chain', (seller) => { seller.chain.identity = 'c'.repeat(64); }, 'the node is not shown to be on the bound chain'],
  ['the node build cannot be read', reading('getNetworkInfo', lost), READ_FAILED],
  ['the node reports no forks', reading('getNetworkInfo', { chainId: 1 }), 'the node does not report a reference block window'],
  ['the node reports a reference block window that is not known', (seller) => { seller.chain.forks = { ...seller.chain.forks, referenceBlockRoom12: { activated: true } }; }, 'an unknown reference block window fork (referenceBlockRoom12)'],
  ['the node reports its window in no known form', (seller) => { seller.chain.forks = { ...seller.chain.forks, referenceBlockRoom10: {} }; }, 'the node does not report a valid referenceBlockRoom10 fork'],
  ['the node reports no window and no qualified build', (seller) => { delete seller.chain.forks.referenceBlockRoom10; }, 'the qualified build evidence does not match a known reference block window'],
  ['the qualified build was read on another connection', (seller) => { delete seller.chain.forks.referenceBlockRoom10; seller.chain.build = { commit: LEGACY_BUILD, connectionGeneration: 'TEST-another-connection' }; }, 'the qualified build evidence does not match a known reference block window'],
]) test(`the closing block of an asked line is not saved while ${label}, and it is once every part is shown`, async (t) => {
  const seller = await askedLineSeller(t), { chain } = seller, told = toldLines(t);
  chain.head = CLOSES_AT;
  const whole = { ...chain, forks: { ...chain.forks } };
  spoil(seller);
  await assertHeld(seller, 'chain-unproven');
  assert.ok(told()[0].says.includes(missing), told()[0].says);
  assert.deepEqual(await linesOf(seller, CLOSED_FORMAT), []);
  Object.assign(chain, whole);
  await assertHeld(seller, 'wallet-asked');
  assert.equal((await linesOf(seller, CLOSED_FORMAT)).length, 1);
});

test('an asked line that names no reference block stays readable and held, and no block is read for it', async (t) => {
  const seller = await askedLineSeller(t, { named: false }), told = toldLines(t);
  seller.chain.head = OVER_AT * 10;
  await assertHeld(seller, 'wallet-asked');
  assert.deepEqual([(await seller.line()).walletAsked, (await seller.line()).referenceBlock, seller.chain.reads], [true, null, []]);
  assert.match(told()[0].says, /does not name the block its transaction refers to, so the chain cannot prove that it is over, and it stays held\./);
});

test('a used number on an unrecognized build leaves the reservation open', async (t) => {
  const seller = await askedLineSeller(t), { chain } = seller;
  chain.include(seller.otherWrite(), REFERENCE_BLOCK);
  delete chain.forks.referenceBlockRoom10;
  chain.build = { commit: 'a'.repeat(40), connectionGeneration: chain.connectionId };
  const sign = t.mock.method(seller.key, 'signHex'), rpc = t.mock.method(chain.proof.source, 'fetchImpl');
  const { released, held } = await seller.reconcile();
  const sends = rpc.mock.calls.filter(({ arguments: [, { body }] }) => ['confirmTx', 'broadcastTx'].includes(JSON.parse(body).params[0].extra));
  assert.deepEqual({ signatures: sign.mock.callCount(), sends: sends.length, releases: released.length },
    { signatures: 0, sends: 0, releases: 0 });
  assert.deepEqual(held, ['number-used']);
  assert.equal((await seller.line()).outcome, null);
  assert.deepEqual(await endsOf(seller), []);
});

test('an asked line waits for its own write after another wallet transaction', async (t) => {
  const seller = await askedLineSeller(t), told = toldLines(t), hash = seller.chain.include(seller.otherWrite(), REFERENCE_BLOCK);
  await assertHeld(seller, 'number-used');
  const [{ state, says }] = told();
  assert.equal(state, 'open');
  assert.ok(says.includes(`Transaction ${hash} in block ${REFERENCE_BLOCK} used account number ${NONCE}`), says);
  assert.doesNotMatch(says, /is free/, 'a used number is not free');
});

test('a number used by another transaction of the wallet keeps the line held before and after its window, and the operator is told that transaction and that the hash of the line is unknown', async (t) => {
  for (const seller of [await askedLineSeller(t), await closedSeller(t)]) {
    const told = toldLines(t), hash = seller.chain.include(seller.otherWrite(), REFERENCE_BLOCK);
    for (const head of [seller.chain.head, OVER_AT, OVER_AT * 100]) {
      seller.chain.head = head;
      await assertHeld(seller, 'number-used');
    }
    assert.deepEqual(await endsOf(seller), []);
    const [{ state, says }, ...more] = told();
    assert.deepEqual([state, more.map((notice) => notice.says)], ['open', [says, says]], 'told once at each start');
    assert.ok(says.includes(`Transaction ${hash} in block ${REFERENCE_BLOCK} used account number ${NONCE}, and it is another write of this wallet`), says);
    assert.match(says, /It is held and nothing is signed again for it\..*The hash of a transaction signed for it is unknown/);
    assert.doesNotMatch(says, /is free/, 'a used number is not free');
  }
});

// The policy's answer to a write at the next account number, asked by a new operation.
async function askNext(seller, operationId, options = {}) {
  const approval = seller.policy();
  await seller.reconcile(approval);
  const request = seller.requestOf({ nonce: NONCE + 1, ...options });
  announceWalletAsk(request);
  const { outcome, reason = null } = await runAheadOperation({ operationId, operationClass: 'job-create', currentAuthorization: () => true }, () => approval.decide(request));
  return [outcome, reason];
}
test('an active wallet request holds its record at the next account number until the writer finishes', async (t) => {
  const seller = await askedLineSeller(t), job = JOBS[1];
  const request = seller.requestOf({ job, nonce: NONCE + 1 });
  await seller.approve(request, 'TEST-operation-active');
  recordWalletAsk(request, { nonce: NONCE + 1, referenceBlock: REFERENCE_BLOCK });
  const held = await seller.reconcile();
  assert.ok(held.held.includes('writer-running'));
  assert.deepEqual(await askNext(seller, 'TEST-operation-later', { job, nonce: NONCE + 2 }), ['refused', 'sign-authorization-open']);
  assert.equal((await seller.rows()).filter((row) => row.signAuthorized && row.jobId === job).length, 1);
});

test('while a line whose key was asked is held, its record is approved at no other account number, and another record is', async (t) => {
  const seller = await askedLineSeller(t);
  assert.deepEqual(await askNext(seller, 'TEST-operation-next'), ['refused', 'sign-authorization-open'], 'its own number is unused');
  seller.chain.include(seller.otherWrite(), REFERENCE_BLOCK);
  assert.deepEqual(await askNext(seller, 'TEST-operation-next'), ['refused', 'sign-authorization-open'], 'another transaction used its number');
  seller.chain.answer = (message) => { if (message === 'getLastBlockNumber' || message === 'getTransactionHistory') throw lost; };
  assert.deepEqual(await askNext(seller, 'TEST-operation-next'), ['refused', 'sign-authorization-open'], 'the chain cannot be read');
  assert.equal((await seller.rows()).filter((row) => row.signAuthorized).length, 1, 'no second sign line');
  assert.deepEqual(await askNext(seller, 'TEST-operation-other-record', { job: JOBS[1] }), ['approved', null]);
});
test('a line whose sent transaction the history holds does not decide about its record at another account number: that transaction is judged by its own hash', async (t) => {
  const seller = await askedLineSeller(t);
  seller.saveSigned(seller.ownWrite(), 'TEST-operation-delivery');
  seller.chain.include(seller.otherWrite(), REFERENCE_BLOCK);
  assert.deepEqual(await askNext(seller, 'TEST-operation-next'), ['approved', null]);
  assert.deepEqual(await endsOf(seller), [], 'the line itself stays open');
});
test('a line that ends as spent while its record is asked at another account number still refuses that write', async (t) => {
  const seller = await askedLineSeller(t), approval = seller.policy(), request = seller.requestOf({ nonce: NONCE + 1 });
  await seller.reconcile(approval);
  seller.chain.include(seller.ownWrite(), REFERENCE_BLOCK);
  announceWalletAsk(request);
  const { outcome, reason } = await runAheadOperation({ operationId: 'TEST-operation-next', operationClass: 'job-create', currentAuthorization: () => true }, () => approval.decide(request));
  assert.deepEqual([outcome, reason], ['refused', 'sign-authorization-open']);
  assert.deepEqual((await endsOf(seller)).map((end) => end.outcome), ['spent']);
});

// The line's own transaction, saved as confirmed and not sent, at a number another transaction used.
async function savedLine(t, play = () => {}) {
  const seller = await askedLineSeller(t), own = seller.ownWrite();
  play(seller);
  seller.saveSigned(own, 'TEST-operation-delivery', ['confirm-started', 'confirm-unknown']);
  seller.chain.include(seller.otherWrite(), REFERENCE_BLOCK);
  for (const head of [REFERENCE_BLOCK, CLOSES_AT - 1, CLOSES_AT, OVER_AT - 1]) {
    seller.chain.head = head;
    await assertHeld(seller, 'number-used');
  }
  assert.deepEqual((await linesOf(seller, CLOSED_FORMAT)).map(({ closingBlock }) => closingBlock.number), [CLOSES_AT]);
  seller.chain.head = OVER_AT;
  return { seller, own };
}
test('a line whose number another transaction used and whose own transaction the history holds ends once every block of its window shows that this hash never ran, and its number stays taken', async (t) => {
  const { seller, own } = await savedLine(t), told = toldLines(t);
  await assertEnds(seller);
  const [{ state, says }] = told();
  assert.equal(state, 'ended');
  assert.ok(says.includes(`the transaction ${own.hash} signed for it can never run`), says);
  assert.doesNotMatch(says, /is free/, 'a used number is not free');
  assert.deepEqual(await seller.reconcile(), { released: [], held: [] });
  assert.equal((await endsOf(seller)).length, 1);
  assert.deepEqual(await askNext(seller, 'TEST-operation-next'), ['approved', null], 'its record is approved again at the next number');
});
for (const [label, spoil] of [
  ['one block of the window cannot be read', (seller) => { seller.chain.answer = (message, { blockNumber }) => { if (message === 'getBlockByNumber' && blockNumber === REFERENCE_BLOCK + 3) throw lost; }; }],
  ['one block of the window is missing', (seller) => { seller.chain.answer = (message, { blockNumber }) => (message === 'getBlockByNumber' && blockNumber === OVER_AT - 5 ? null : undefined); }],
  ['the node reports a window that is not known', (seller) => { seller.chain.forks = { ...seller.chain.forks, referenceBlockRoom12: { activated: true } }; }],
  ['the connection changes', (seller) => { seller.chain.answer = (message) => { if (message === 'getTransactionStatus') seller.chain.connectionId = 'TEST-another-connection'; }; }],
  ['a block lists its own transaction', (seller, own) => { seller.chain.answer = (message, { blockNumber }) => (message === 'getBlockByNumber' && blockNumber === CLOSES_AT - 1 ? { number: blockNumber, status: 'confirmed', hash: seller.chain.blockHash(blockNumber), content: { previousHash: seller.chain.blockHash(blockNumber - 1), ordered_transactions: [own.hash] } } : undefined); }],
]) test(`a line whose number another transaction used and whose own hash is known stays held while ${label}, and ends once after a full read`, async (t) => {
  const { seller, own } = await savedLine(t), { chain } = seller, whole = { ...chain, forks: { ...chain.forks } };
  spoil(seller, own);
  await assertHeld(seller, 'number-used');
  assert.deepEqual(await endsOf(seller), []);
  Object.assign(chain, whole);
  await assertEnds(seller);
});

// Both ways to the end of an asked line: its closing block is saved and its window has passed.
const signedBuild = (version, room = { activated: true }) => ({ ...windowNetworkInfo(), forks: { ...windowNetworkInfo().forks, referenceBlockRoom10: room }, nodeVersion: { version } });
// The reviewed rc.35, the release before it with the same window and forks, and what the seller saves of a node of `version`. Only rc.35 proves an end.
const REVIEWED = windowNetworkInfo().nodeVersion, BEFORE = { version: '1.0.0-rc.33' };
const sameForksOn = (nodeVersion) => ({ ...windowNetworkInfo(), nodeVersion }), savedBuildOf = (version) => WINDOW_BUILD.replace(/^\S+/, version);
const otherForks = (room) => ({ ...signedBuild(REVIEWED.version, room), nodeVersion: REVIEWED });
const ONLY_REVIEWED = /only the reviewed clean rc\.35 build can prove the end of a write/;
// Counts what the line's key signs and what is given to the node to confirm or send.
function watchWrites(t, { key, chain }) {
  const sign = t.mock.method(key, 'signHex'), rpc = t.mock.method(chain.proof.source, 'fetchImpl');
  return () => ({ signatures: sign.mock.callCount(),
    sends: rpc.mock.calls.filter(({ arguments: [, { body }] }) => ['confirmTx', 'broadcastTx'].includes(JSON.parse(body).params[0].extra)).length });
}
for (const [way, used, prepared] of [['an unused number', false, (t, play) => closedSeller(t, {}, play)], ['its own hash', true, async (t, play) => (await savedLine(t, play)).seller]]) {
  test(`a line that ends by ${way} is saved with its closing block and node build in one line, and only a start on that build ends it`, async (t) => {
    const seller = await prepared(t), { chain } = seller, whole = { ...chain, forks: { ...chain.forks } }, told = toldLines(t);
    const closed = await linesOf(seller, CLOSED_FORMAT);
    assert.deepEqual(closed.map(({ closingBlock }) => closingBlock), [{ number: CLOSES_AT, hash: chain.blockHash(CLOSES_AT), build: WINDOW_BUILD }]);
    assert.equal((await seller.line()).outcome, null, 'a stop directly after the save leaves the line open');
    const other = /the node reports another build than the one its saved closing block was read on/;
    const writes = watchWrites(t, seller);
    // Another known build cannot replace a closing block ahead of its head.
    chain.head = CLOSES_AT - 1;
    reading('getNetworkInfo', sameForksOn(BEFORE))(seller);
    await assertHeld(seller, used ? 'number-used' : 'chain-unproven');
    assert.match(told().at(-1).says, other);
    assert.deepEqual([await endsOf(seller), await linesOf(seller, CLOSED_FORMAT)], [[], closed]);
    for (const [spoil, reason, says] of [
      [reading('getNetworkInfo', signedBuild('1.0.0-rc.36')), 'chain-unproven', /the node version and reference block window do not match a known build/],
      [reading('getNetworkInfo', otherForks({ activated: false })), 'chain-unproven', other],
      [reading('getNetworkInfo', otherForks({ activated: true, activationHeight: 5 })), 'chain-unproven', other],
      [({ chain: node }) => qualifyLegacy(node), 'wallet-asked', /on this node only a person can close it/i],
      [reading('getNetworkInfo', lost), 'chain-unproven', /a read of the chain failed/],
    ]) for (const head of [OVER_AT - 1, OVER_AT, OVER_AT * 10]) {
      Object.assign(chain, whole, { head, forks: { ...whole.forks } });
      spoil(seller);
      await assertHeld(seller, used ? 'number-used' : reason);
      assert.deepEqual(writes(), { signatures: 0, sends: 0 });
      assert.match(told().at(-1).says, says);
      assert.deepEqual([await endsOf(seller), await linesOf(seller, CLOSED_FORMAT)], [[], closed], 'the saved block stays');
    }
    Object.assign(chain, whole, { head: OVER_AT });
    await assertEnds(seller);
  });

  test(`a line that ends by ${way} waits a full window on rc.34`, async t => {
    // rc.34 takes a closing block of its own and proves nothing from it. Only the reviewed rc.35 ends the line, after one more whole window.
    const seller = await prepared(t), { chain } = seller, told = toldLines(t), writes = watchWrites(t, seller), waiting = used ? 'number-used' : 'wallet-asked';
    const closedAt = (number, build) => ({ number, hash: chain.blockHash(number), build });
    const blocks = [closedAt(CLOSES_AT, WINDOW_BUILD), closedAt(OVER_AT, savedBuildOf('1.0.0-rc.34'))];
    const held = async (head, because) => {
      chain.head = head;
      await assertHeld(seller, because);
      assert.deepEqual([await endsOf(seller), (await linesOf(seller, CLOSED_FORMAT)).map(row => row.closingBlock)], [[], blocks], `block ${head}`);
    };
    knownVersion(t, '1.0.0-rc.34');
    reading('getNetworkInfo', sameForksOn({ version: '1.0.0-rc.34' }))(seller);
    for (const head of [OVER_AT, OVER_AT + 15]) await held(head, waiting);
    await held(OVER_AT + 16, used ? 'number-used' : 'chain-unproven');
    assert.match(told().at(-1).says, ONLY_REVIEWED);
    const again = OVER_AT + 17;
    chain.answer = () => undefined;
    blocks.push(closedAt(again, WINDOW_BUILD));
    for (const head of [again, again + 15]) await held(head, waiting);
    chain.head++;
    await assertEnds(seller);
    assert.deepEqual(writes(), { signatures: 0, sends: 0 });
  });

  // Another reviewed release with the same window rules: the saved block frees nothing there, and a new one needs its own whole window.
  test(`a line that ends by ${way} ends on another known build only after the whole window of a new closing block, and an unknown build starts none`, async (t) => {
    const seller = await prepared(t, reading('getNetworkInfo', sameForksOn(BEFORE))), { chain } = seller, commit = '6efbaae1d337adc89009955b59585dc25bee568a', reason = used ? 'number-used' : 'wallet-asked';
    const node = { version: '1.0.0-rc.35', commit, dirty: false }, on = (nodeVersion) => reading('getNetworkInfo', sameForksOn(nodeVersion))(seller);
    const told = toldLines(t), writes = watchWrites(t, seller);
    const old = { number: CLOSES_AT, hash: chain.blockHash(CLOSES_AT), build: savedBuildOf(BEFORE.version) };
    const next = { number: OVER_AT, hash: chain.blockHash(OVER_AT), build: savedBuildOf(`1.0.0-rc.35@${commit}`) };
    const held = async (head, because, blocks, label) => {
      chain.head = head;
      await assertHeld(seller, because);
      assert.deepEqual([await endsOf(seller), (await linesOf(seller, CLOSED_FORMAT)).map(({ closingBlock }) => closingBlock)], [[], blocks], label);
    };
    const unknown = async (head, blocks) => {
      for (const info of [{ ...node, version: '1.0.0-rc.36' }, { ...node, commit: 'a'.repeat(40) }, { ...node, dirty: true }, { version: node.version }]) {
        on(info);
        await held(head, used ? 'number-used' : 'chain-unproven', blocks, JSON.stringify(info));
      }
    };
    await held(OVER_AT, used ? 'number-used' : 'chain-unproven', [old], 'the old build proves no end of its own window');
    assert.match(told().at(-1).says, ONLY_REVIEWED);
    await unknown(OVER_AT, [old]);
    on(node);
    await held(OVER_AT, reason, [old, next], 'the end of the old window');
    on(BEFORE);
    await held(OVER_AT, used ? 'number-used' : 'chain-unproven', [old, next], 'the old build again');
    on(node);
    await held(OVER_AT + 15, reason, [old, next], 'one block before the end of the new window');
    await unknown(OVER_AT + 16, [old, next]);
    on(node);
    await assertEnds(seller);
    assert.deepEqual(writes(), { signatures: 0, sends: 0 });
  });

  test(`a route check that names another connection ends no line by ${way} and saves no closing block`, async (t) => {
    const seller = await prepared(t), closed = await linesOf(seller, CLOSED_FORMAT);
    seller.chain.route = 'TEST-other-connection';
    await assertHeld(seller, 'chain-unproven');
    assert.deepEqual([await endsOf(seller), await linesOf(seller, CLOSED_FORMAT)], [[], closed]);
    seller.chain.route = undefined;
    await assertEnds(seller);
    const open = await askedLineSeller(t);
    open.chain.head = CLOSES_AT;
    open.chain.route = 'TEST-other-connection';
    await assertHeld(open, 'chain-unproven');
    assert.deepEqual(await linesOf(open, CLOSED_FORMAT), []);
  });

  test(`a build that changes during the proof by ${way} ends nothing`, async (t) => {
    const seller = await prepared(t), { chain } = seller;
    // At a used number the first read is before the proof and the second one is for the signature of the transaction that used it.
    for (const [from, to] of used ? [[1, 1], [3, 3], [4, 4], [3, 4]] : [[1, 1], [2, 2], [1, 2]]) {
      chain.answer = (message, _data, count) => (message === 'getNetworkInfo' && count >= from && count <= to ? signedBuild('1.0.0-rc.33', { activated: false }) : undefined);
      await assertHeld(seller, used ? 'number-used' : 'chain-unproven');
      assert.deepEqual(await endsOf(seller), []);
    }
    chain.answer = () => undefined;
    await assertEnds(seller);
  });

  test(`a closing block without a node build stays held by ${way}, is not replaced and leaves the ledger readable`, async (t) => {
    const seller = await prepared(t), told = toldLines(t), text = await seller.text();
    await writeFile(seller.path, text.replace(`,"build":${JSON.stringify(WINDOW_BUILD)}`, ''));
    const block = { number: CLOSES_AT, hash: seller.chain.blockHash(CLOSES_AT) };
    for (const head of [CLOSES_AT, OVER_AT, OVER_AT * 100]) {
      seller.chain.head = head;
      await assertHeld(seller, used ? 'number-used' : 'wallet-asked');
      assert.match(told().at(-1).says, new RegExp(`Its saved closing block ${CLOSES_AT} does not name the node build it was read on.*Only a person can close it\\.`));
      assert.deepEqual([await endsOf(seller), (await linesOf(seller, CLOSED_FORMAT)).map(({ closingBlock }) => closingBlock)], [[], [block]]);
    }
    assert.deepEqual((await seller.line()).closingBlock, block);
    assert.deepEqual(await askNext(seller, 'TEST-operation-other-record', { job: JOBS[1] }), ['approved', null], 'another write is still decided');
  });
}

test('a closing block is not saved when the node build differs or cannot be read again after it, by either way', async (t) => {
  for (const used of [false, true]) for (const [answer, missing] of [
    [signedBuild('1.0.0-rc.33', { activated: false }), 'the node build changed while the closing block was read'], [lost, READ_FAILED],
  ]) {
    const seller = await askedLineSeller(t), told = toldLines(t);
    if (used) {
      seller.saveSigned(seller.ownWrite(), 'TEST-operation-delivery', ['confirm-started', 'confirm-unknown']);
      seller.chain.include(seller.otherWrite(), REFERENCE_BLOCK);
    }
    seller.chain.head = CLOSES_AT;
    reading('getNetworkInfo', answer, used ? 3 : 2)(seller);
    await assertHeld(seller, used ? 'number-used' : 'chain-unproven');
    assert.ok(told()[0].says.includes(missing), told()[0].says);
    assert.deepEqual(await linesOf(seller, CLOSED_FORMAT), []);
    seller.chain.answer = () => undefined;
    await assertHeld(seller, used ? 'number-used' : 'wallet-asked');
    assert.equal((await linesOf(seller, CLOSED_FORMAT))[0].closingBlock.build, WINDOW_BUILD);
  }
});

test('a signed line at a used number saves no closing block on a build without an execution window, and its window starts on one that has it', async (t) => {
  const seller = await askedLineSeller(t), { chain } = seller, whole = { ...chain, forks: { ...chain.forks } }, told = toldLines(t);
  seller.saveSigned(seller.ownWrite(), 'TEST-operation-delivery', ['confirm-started', 'confirm-unknown']);
  chain.include(seller.otherWrite(), REFERENCE_BLOCK);
  qualifyLegacy(chain);
  for (const head of [CLOSES_AT, OVER_AT]) {
    chain.head = head;
    await assertHeld(seller, 'number-used');
    assert.match(told().at(-1).says, /on this node only a person can close it/i);
    assert.deepEqual(await linesOf(seller, CLOSED_FORMAT), []);
  }
  Object.assign(chain, { forks: whole.forks, build: null });
  for (const head of [OVER_AT, OVER_AT + 15]) {
    chain.head = head;
    await assertHeld(seller, 'number-used');
  }
  assert.deepEqual((await linesOf(seller, CLOSED_FORMAT)).map(({ closingBlock }) => closingBlock.number), [OVER_AT]);
  chain.head = OVER_AT + 16;
  await assertEnds(seller);
});

test('a closing line reads with a build, without one, and with no other form of it', async (t) => {
  const seller = await closedSeller(t), text = await seller.text(), named = JSON.stringify(WINDOW_BUILD);
  assert.equal((await seller.line()).closingBlock.build, WINDOW_BUILD);
  assert.equal(parsePolicyLedger(text.replace(`,"build":${named}`, '')).rows[0].closingBlock.build, undefined);
  for (const other of ['""', 'null', '33', '{}']) assert.throws(() => parsePolicyLedger(text.replace(`"build":${named}`, `"build":${other}`)), /evidence is malformed/, other);
});

// The member orders the wallet signs its other writes in: a payment it approved, with its members sorted, and a payment evidence.
for (const [label, order] of [
  ['an approved payment', ['amount', 'data', 'from', 'nonce', 'timestamp', 'to', 'transaction_fee', 'type', 'from_ed25519_address', 'gcr_edits', 'reference_block']],
  ['a payment evidence', ['type', 'from', 'to', 'amount', 'data', 'nonce', 'timestamp', 'transaction_fee', 'network', 'chainIdentity', 'from_ed25519_address', 'gcr_edits', 'reference_block']],
]) test(`an asked line stays open beside ${label} of the wallet, including after a changed answer`, async (t) => {
  const seller = await askedLineSeller(t), told = toldLines(t), { network, chainIdentity } = seller.request.content;
  const members = { ...seller.otherWrite().content, network, chainIdentity, reference_block: REFERENCE_BLOCK };
  const tx = signedTransaction(Object.fromEntries(order.map((member) => [member, members[member]])), seller.key.signHex);
  seller.chain.include({ ...tx, content: { ...tx.content, reference_block: REFERENCE_BLOCK + 1 } }, REFERENCE_BLOCK);
  await assertHeld(seller, 'number-used');
  seller.chain.include(tx, REFERENCE_BLOCK);
  await assertHeld(seller, 'number-used');
  assert.deepEqual(await endsOf(seller), []);
  const [unproven, proven] = told();
  assert.match(unproven.says, /the transaction that used it is not proven yet: the transaction that used the number cannot be rebuilt to its hash/);
  assert.ok(proven.says.includes(`Transaction ${tx.hash} in block ${REFERENCE_BLOCK} used account number ${NONCE}, and it is another write of this wallet`), proven.says);
});

test('a number used by exactly the approved write ends the line as spent, and nothing is released', async (t) => {
  const seller = await askedLineSeller(t), told = toldLines(t);
  seller.chain.include(seller.ownWrite(), REFERENCE_BLOCK);
  assert.deepEqual(await seller.reconcile(), { released: [], held: [] });
  assert.deepEqual(await endsOf(seller), [{ outcome: 'spent', reason: undefined }]);
  assert.match(told()[0].says, /it is exactly this approved write\. The entry is counted as spent/);
  // The spent write still counts: with room for one write in the hour, the next one waits.
  const next = await seller.policy({ maxWritesPerHour: 1 }).decide(seller.requestOf({ job: JOBS[1], nonce: NONCE + 1 }));
  assert.deepEqual([next.outcome, next.reason], ['held', 'hourly-write-limit']);
});

for (const [label, spoil, missing] of [
  ['writes the same record and is not exactly the approved write', (seller) => { seller.chain.include(seller.ownWrite((content) => { content.data[1].data.title = 'TEST another report'; }), REFERENCE_BLOCK); }, 'used the number for the same record, and it is not exactly the approved write'],
  ['is not shown in the wallet\'s history', (seller) => { seller.chain.include(seller.otherWrite(), REFERENCE_BLOCK); reading('getTransactionHistory', [])(seller); }, 'does not show which transaction used the number'],
  ['is signed by another key', (seller) => { seller.chain.include(seller.otherWrite(walletKey()), REFERENCE_BLOCK); }, 'is not shown to be signed by this wallet'],
  ['does not rebuild to its hash', (seller) => { const tx = seller.otherWrite(); seller.chain.include({ ...tx, content: { ...tx.content, timestamp: tx.content.timestamp + 1 } }, REFERENCE_BLOCK); }, 'cannot be rebuilt to its hash'],
  ['is not listed in its block', (seller) => { seller.chain.include(seller.otherWrite(), REFERENCE_BLOCK); seller.chain.answer = (message, { blockNumber }) => (message === 'getBlockByNumber' && blockNumber === REFERENCE_BLOCK ? { number: REFERENCE_BLOCK, status: 'confirmed', content: { ordered_transactions: [] } } : undefined); }, 'is not shown in its block'],
  ['cannot be read', (seller) => { seller.chain.include(seller.otherWrite(), REFERENCE_BLOCK); reading('getTxByHash', lost)(seller); }, READ_FAILED],
  ['is read while the connection changes', (seller) => { seller.chain.include(seller.otherWrite(), REFERENCE_BLOCK); seller.chain.answer = (message) => { if (message === 'getTxByHash') seller.chain.connectionId = 'TEST-another-connection'; }; }, 'the connection changed during the proof'],
  ['is no longer counted by the last read of the number', (seller) => { seller.chain.include(seller.otherWrite(), REFERENCE_BLOCK); reading('getAddressNonce', NONCE - 1, 2)(seller); }, 'the account number changed during the proof'],
]) test(`a line whose number is used stays held while the transaction that used it ${label}, also after its window`, async (t) => {
  const seller = await closedSeller(t), told = toldLines(t);
  spoil(seller);
  await assertHeld(seller, 'number-used');
  assert.deepEqual(await endsOf(seller), []);
  const [{ says }] = told();
  assert.match(says, /The chain shows this number as used, and the transaction that used it is not proven yet: /);
  assert.match(says, /The hash of a transaction signed for it is unknown/);
  assert.ok(says.includes(missing), says);
});

test('the wallet-asked line names the approved account number and the reference block, and the key is refused for another transaction of the same request', async (t) => {
  const seller = await askedLineSeller(t), [asked] = await linesOf(seller, ASKED_FORMAT);
  assert.deepEqual([asked.nonce, asked.referenceBlock], [NONCE, REFERENCE_BLOCK]);
  const signing = { nonce: NONCE, referenceBlock: REFERENCE_BLOCK }, before = await seller.text();
  recordWalletAsk(seller.request, signing);
  for (const other of [{ ...signing, referenceBlock: REFERENCE_BLOCK + 1 }, { ...signing, nonce: NONCE + 1 }, {}]) {
    assert.throws(() => recordWalletAsk(seller.request, other), /names another transaction; nothing was signed/);
  }
  assert.equal(await seller.text(), before, 'no second line');
  const next = seller.requestOf({ job: JOBS[1], nonce: NONCE + 1 });
  await seller.approve(next, 'TEST-operation-next');
  recordWalletAsk(next, { nonce: NONCE, referenceBlock: REFERENCE_BLOCK });
  const named = (await linesOf(seller, ASKED_FORMAT)).map((line) => line.referenceBlock ?? null);
  assert.deepEqual(named, [REFERENCE_BLOCK, null], 'numbers that are not the approved ones are not written');
});

test('a wallet-asked line without its numbers, or with another account number than the approved one, names no reference block; the ledger refuses one with a single or malformed number, and a closing block for a line that is unknown, unasked, ended, closed or names no reference block', async (t) => {
  const seller = await closedSeller(t), lines = (await seller.text()).trim().split('\n').map((line) => JSON.parse(line));
  const closed = lines.at(-1), asked = lines.find(({ format }) => format === ASKED_FORMAT), sign = lines.find((line) => line.reservationId === seller.reservationId);
  const ended = { format: 'dacs-node2-seller-policy-attempt/v1', reservationId: sign.reservationId, approvalHash: sign.approvalHash, outcome: 'released', reason: 'never-executed', recordedAt: T0 };
  const read = (...rows) => parsePolicyLedger(rows.map((row) => JSON.stringify(row)).join('\n')).rows;
  assert.deepEqual(read(sign, asked, closed, ended).map((row) => [row.referenceBlock, row.closingBlock, row.outcome]), [[REFERENCE_BLOCK, closed.closingBlock, 'released']]);
  const { nonce, referenceBlock, ...unnamed } = asked, block = (change) => ({ ...closed, closingBlock: { ...closed.closingBlock, ...change } });
  for (const other of [unnamed, { ...asked, nonce: nonce + 1 }]) assert.deepEqual(read(sign, other).map((row) => [row.walletAsked, row.referenceBlock]), [[true, null]]);
  for (const rows of [[sign, { ...unnamed, nonce }], [sign, { ...unnamed, referenceBlock }], [sign, { ...asked, nonce: '7' }], [sign, { ...asked, referenceBlock: -1 }], [sign, { ...asked, referenceBlock: '100' }],
    [closed], [sign, closed], [sign, unnamed, closed], [sign, { ...asked, nonce: nonce + 1 }, closed], [sign, asked, closed, closed], [sign, asked, ended, closed], [sign, asked, { ...closed, approvalHash: 'f'.repeat(64) }], [sign, asked, { ...closed, TEST: 1 }],
    [sign, asked, block({ number: referenceBlock })], [sign, asked, block({ hash: 'TEST' })], [sign, asked, block({ TEST: 1 })]]) {
    assert.throws(() => read(...rows), /evidence is malformed/, JSON.stringify(rows.map(({ format }) => format)));
  }
});

test('an open approval keeps its highest confirmed closing block across ledger reads', async t => {
  const seller = await closedSeller(t);
  const text = await seller.text(), [closed] = await linesOf(seller, CLOSED_FORMAT);
  const number = closed.closingBlock.number + 4;
  const closingBlock = { number, hash: seller.chain.blockHash(number), build: WINDOW_BUILD };
  const raised = text.trimEnd() + '\n' + JSON.stringify({ ...closed, closingBlock });
  const line = parsePolicyLedger(raised).rows.find(row => row.reservationId === closed.reservationId);
  assert.deepEqual(line.closingBlock, closingBlock);
  assert.equal(line.outcome, null);
  assert.throws(() => parsePolicyLedger(raised + '\n' + JSON.stringify(closed)), /evidence is malformed/);
});

test('a higher close on the same build starts a full window across reopen', async t => {
  const seller = await closedSeller(t);
  const [closed] = await linesOf(seller, CLOSED_FORMAT);
  const number = CLOSES_AT + 4, raised = { number, hash: seller.chain.blockHash(number), build: WINDOW_BUILD };
  const entry = closingBlock => ({ ...closed, closingBlock });
  const check = (text, block) => parsePolicyLedger(text + '\n' + JSON.stringify(entry(block)));
  const before = await seller.text();
  const legacy = before.replace(`,"build":${JSON.stringify(WINDOW_BUILD)}`, '');
  assert.throws(() => check(legacy, raised), /evidence is malformed/);
  const rejectsChanges = (text, saved) => {
    const next = { ...saved, number: saved.number + 1 };
    for (const block of [saved, { ...saved, number: saved.number - 1 },
      { ...next, build: 'another build' }, { number: next.number, hash: next.hash }]) {
      assert.throws(() => check(text, block), /evidence is malformed/);
    }
  };
  rejectsChanges(before, closed.closingBlock);
  await append(seller, [entry(raised)]);
  rejectsChanges(await seller.text(), raised);
  assert.deepEqual((await seller.line()).closingBlock, raised);
  await assertHeld(seller, 'wallet-asked');
  seller.chain.head = OVER_AT + 3;
  await assertHeld(seller, 'wallet-asked');
  seller.chain.head++;
  await assertEnds(seller);
});

function qualifyLegacy(chain) {
  delete chain.forks.referenceBlockRoom10;
  chain.build = { commit: LEGACY_BUILD, connectionGeneration: chain.connectionId };
}

for (const saved of [false, true]) test(`only a person can close an asked legacy line ${saved ? 'with' : 'without'} saved bytes at an unused number`, async t => {
  const seller = await closedSeller(t);
  if (saved) seller.saveSigned(seller.ownWrite(), 'TEST-operation-delivery', []);
  qualifyLegacy(seller.chain);
  const told = toldLines(t);
  await assertHeld(seller, 'wallet-asked');
  assert.match(told()[0].says, /on this node only a person can close it/i);
  assert.doesNotMatch(told()[0].says, /it ends once/i);
});

test('a legacy line never asked of the wallet closes from the checked wallet history', async t => {
  const seller = await askedLineSeller(t, { asked: false });
  qualifyLegacy(seller.chain);
  assert.deepEqual(await seller.reconcile(), { released: [seller.reservationId], held: [] });
  assert.deepEqual(await endsOf(seller), [{ outcome: 'released', reason: 'never-signed' }]);
});

test('a qualified legacy line waits for a person before a closing block is saved', async t => {
  const seller = await askedLineSeller(t), told = toldLines(t);
  qualifyLegacy(seller.chain);
  seller.chain.head = CLOSES_AT;
  await assertHeld(seller, 'wallet-asked');
  assert.match(told()[0].says, /on this node only a person can close it/i);
  assert.deepEqual(await linesOf(seller, CLOSED_FORMAT), []);
});
