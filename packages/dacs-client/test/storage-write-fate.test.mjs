// The proof that a signed write can never be executed: what the chain must show for its exact hash, and that every missing, unclear or
// changed part of it proves nothing. The reads are scripted; there is no network, chain or funds.
import assert from 'node:assert/strict';
import { rc35NetworkInfo } from '../../../test/helpers/rc35-node-answer.mjs';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { proveNeverExecuted as proveStorageWriteNeverExecuted } from '@kynesyslabs/dacs/substrate';
import { EXECUTION_WINDOW_BLOCKS, FATE_UNPROVEN, SAFETY_MARGIN_BLOCKS, proveNeverExecuted, writeAtAddress } from '../src/wallet/storage-write-fate.mjs';
import { causeText } from './helpers/evidence-write-chain.mjs';

const LEGACY_COMMIT = 'e6af8f4023fa4e77f482503dae97f1ca00834bf9';
const RECORDED_LEGACY_INFO = JSON.parse(readFileSync(new URL('../../dacs-seller/test/fixtures/testnet-network-info.json', import.meta.url), 'utf8')).response;

const HASH = 'a1'.repeat(32), OTHER = 'b2'.repeat(32), ADDRESS = `0x${'c'.repeat(64)}`, CLOSING = 100, CLOSING_HASH = 'e0'.repeat(32), NONCE = 5, END = 116, REFERENCE = 89;
const CLOSING_BLOCK = { number: CLOSING, hash: CLOSING_HASH };
const PINS = { network: 'demos-testnet', chainIdentity: 'd'.repeat(64) };
const CREATE = { storageAddress: `stor-${'1'.repeat(40)}`, programName: 'TEST-program', metadata: { logicalAddress: 'TEST-address' } };
const ROOM10_INFO = rc35NetworkInfo();
const envelope = (result, response, extra = null) => ({ result, response, require_reply: false, extra });

const heightHash = number => number.toString(16).padStart(64, '0');

// A node on which nothing is known of the write, the saved closing block matches, and block END is confirmed. `numbers` and `history` are
// its account number and who used it, which the proof does not ask for.
function node(change = {}) {
  const state = { head: END, numbers: [NONCE - 1], listed: {}, blockHashes: { [CLOSING]: CLOSING_HASH }, networkInfos: [ROOM10_INFO],
    own: { status: envelope(404, { state: 'unknown', checkedThroughBlock: END }, { reason: 'not_found' }), body: envelope(404, null, { reason: 'not_found', checkedThroughBlock: END }) }, history: { status: 'unknown' }, connections: [change.qualifiedBuild ? 'TEST-1' : {}], failedMatches: true, replies: {},
    other: { status: { state: 'included', blockNumber: 104 }, body: { hash: OTHER, status: 'confirmed', blockNumber: 104, content: { type: 'native', from: ADDRESS, from_ed25519_address: ADDRESS, to: ADDRESS, nonce: String(NONCE), data: [],
      gcr_edits: [{ type: 'nonce', operation: 'add', account: ADDRESS, amount: 1 }] } } }, ...change };
  if (change.networkInfo !== undefined) state.networkInfos = [change.networkInfo];
  const next = list => (list.length > 1 ? list.shift() : list[0]);
  const blockHash = number => state.blockHashes[number] ?? heightHash(number);
  const answers = {
    getNetworkInfo: () => envelope(200, next(state.networkInfos)),
    getLastBlockNumber: () => envelope(200, state.head),
    getAddressNonce: () => envelope(200, next(state.numbers)),
    getTransactionHistory: () => envelope(200, state.history.status === 'found' ? [{ ...state.other.body, hash: state.history.hash, status: 'confirmed' }] : []),
    getBlockByNumber: ({ blockNumber }) => envelope(200, { number: blockNumber, status: 'confirmed', hash: blockHash(blockNumber),
      content: { previousHash: blockHash(blockNumber - 1), ordered_transactions: state.listed[blockNumber] ?? [] } }),
    getTransactionStatus: ({ hash }) => (hash === HASH ? state.own.status : envelope(200, state.other.status)),
    getTxByHash: ({ hash }) => (hash === HASH ? state.own.body : envelope(200, state.other.body)),
  };
  const asked = [], blocksRead = [], pages = [];
  const call = async (message, data, signal) => {
    if (message === 'getTransactionHistory') pages.push(data);
    asked.push(message);
    if (message === 'getBlockByNumber') blocksRead.push(data.blockNumber);
    return state.replies[message]?.(data, signal) ?? answers[message](data);
  };
  return { state, asked, blocksRead, pages, reads: { call, connection: async () => next(state.connections), transactionAt: async () => { asked.push('history'); return state.history; }, failedMatches: () => state.failedMatches,
    ...(state.qualifiedBuild !== undefined ? { qualifiedBuild: state.qualifiedBuild } : {}) } };
}
const prove = ({ reads }, change = {}) => proveNeverExecuted({ hash: HASH, nonce: NONCE, create: CREATE, signedReference: REFERENCE, closingBlock: CLOSING_BLOCK, address: ADDRESS, pins: PINS, reads, signal: new AbortController().signal, ...change });
const NEVER = { numberUsedBy: null, sameLogicalAddress: false };
const failedAt = (blockNumber, state) => ({ own: { status: envelope(200, { state, blockNumber }), body: envelope(200, { hash: HASH, status: 'failed', blockNumber }) }, listed: { [blockNumber]: [HASH] } });
const confirmedAt = blockNumber => ({ own: { status: envelope(200, { state: 'included', blockNumber }), body: envelope(200, { hash: HASH, status: 'confirmed', blockNumber }) }, listed: { [blockNumber]: [HASH] } });
const historyPage = { address: ADDRESS, type: 'all', start: 0, limit: 10 };
// The last questions of a proof that read everything, and of one that its history page stopped.
const COMPLETE = ['getLastBlockNumber', 'getTransactionHistory', 'getAddressNonce', 'getNetworkInfo'];
const ABSENT_IN_HISTORY = ['getTxByHash', 'getLastBlockNumber', 'getTransactionHistory'], LISTED_IN_HISTORY = ['getBlockByNumber', 'getLastBlockNumber', 'getTransactionHistory'];
function checkReads({ asked, pages }, expected, name) {
  const last = expected === true ? COMPLETE : expected || [];
  assert.deepEqual(asked.filter(message => ['getAddressNonce', 'history'].includes(message)), last.filter(message => message === 'getAddressNonce'), name);
  assert.deepEqual(pages, expected ? [historyPage] : [], name);
  if (expected) assert.deepEqual(asked.slice(-last.length), last, name);
}
const contradiction = error => error.code === FATE_UNPROVEN && causeText(error).includes(
  'the node contradicts itself: its history names ' + HASH + ', but its status, body and blocks do not show that it ran');
const used = change => ({ numbers: [NONCE], history: { status: 'found', hash: OTHER }, listed: { 104: [OTHER] }, ...change });

test('a write is over once the chain confirmed 11 + 5 blocks past its saved closing block on the same chain, and earlier heads are unproven', async () => {
  assert.equal(EXECUTION_WINDOW_BLOCKS, 11);
  assert.equal(SAFETY_MARGIN_BLOCKS, 5);
  assert.equal(CLOSING + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS, END);
  const full = node();
  assert.deepEqual(await prove(full), NEVER);
  assert.deepEqual(full.blocksRead, Array.from({ length: END - REFERENCE + 1 }, (_, index) => REFERENCE + index), 'every block from the signed reference block to the end is read');
  await assert.rejects(prove(node({ head: CLOSING + 7 })), error => error.code === FATE_UNPROVEN && /once block 116 is confirmed; the chain is at 107/.test(causeText(error)));
  await assert.rejects(prove(node({ head: END - 1 })), error => error.code === FATE_UNPROVEN && /once block 116 is confirmed; the chain is at 115/.test(causeText(error)));
  await assert.rejects(prove(node({ blockHashes: { [CLOSING + 1]: CLOSING_HASH } }), { closingBlock: { number: CLOSING + 1, hash: CLOSING_HASH } }), { code: FATE_UNPROVEN }, 'a later closing block moves the end');
  const inactive = { ...ROOM10_INFO, forks: { ...ROOM10_INFO.forks, referenceBlockRoom10: { activated: false } } };
  await assert.rejects(prove(node({ head: CLOSING + 7, networkInfo: inactive })), { code: FATE_UNPROVEN }, 'inactive room10 still requires 11 + 5 blocks');
  await assert.rejects(prove(node({ head: END - 1, networkInfo: inactive })), { code: FATE_UNPROVEN });
  assert.deepEqual(await prove(node({ networkInfo: inactive })), NEVER);
  // The not-found form that names the searched height proves absence at END.
  const notFound404 = { own: { status: envelope(404, { state: 'unknown', checkedThroughBlock: END }, { reason: 'not_found' }), body: envelope(404, null, { reason: 'not_found', checkedThroughBlock: END }) } };
  assert.deepEqual(await prove(node(notFound404)), NEVER);
});

test('a write executed in any block from its reference block to the end is never called over', async () => {
  for (const offset of [REFERENCE - CLOSING, REFERENCE + 1 - CLOSING, -1, 0, 9, 11, END - CLOSING]) {
    const blockNumber = CLOSING + offset;
    await assert.rejects(prove(node(confirmedAt(blockNumber))), { code: FATE_UNPROVEN }, `confirmed at closing + ${offset}`);
    await assert.rejects(prove(node({ listed: { [blockNumber]: [HASH] } })), { code: FATE_UNPROVEN }, `listed in block closing + ${offset}`);
  }
});

test('the window proof requires a known build at start and end and holds on any other referenceBlockRoom* fork, active or inactive', async () => {
  const missing = {
    'no referenceBlockRoom10 entry': { networkInfo: { ...ROOM10_INFO, forks: { osDenomination: { activated: true } } } },
    'null referenceBlockRoom10': { networkInfo: { ...ROOM10_INFO, forks: { referenceBlockRoom10: null } } },
    'non-boolean activated': { networkInfo: { ...ROOM10_INFO, forks: { referenceBlockRoom10: { activated: 'true' } } } },
    'no forks object': { networkInfo: {} },
    'getNetworkInfo error': { replies: { getNetworkInfo: () => envelope(503, null) } },
    'referenceBlockRoom20 active beside room10': { networkInfo: { ...ROOM10_INFO, forks: { ...ROOM10_INFO.forks, referenceBlockRoom20: { activated: true } } } },
    'referenceBlockRoom20 inactive beside room10': { networkInfo: { ...ROOM10_INFO, forks: { ...ROOM10_INFO.forks, referenceBlockRoom20: { activated: false } } } },
    'second getNetworkInfo loses fork': { networkInfos: [ROOM10_INFO, { ...ROOM10_INFO, forks: { osDenomination: { activated: true } } }] },
    'second getNetworkInfo adds referenceBlockRoom20': { networkInfos: [ROOM10_INFO, { ...ROOM10_INFO, forks: { ...ROOM10_INFO.forks, referenceBlockRoom20: { activated: false } } }] },
    'recorded e6af8f4 without qualified build evidence': { networkInfo: RECORDED_LEGACY_INFO },
    'recorded e6af8f4 with another commit': { networkInfo: RECORDED_LEGACY_INFO, qualifiedBuild: async () => ({ commit: '1'.repeat(40), connectionGeneration: 'TEST-1' }) },
    'recorded e6af8f4 with another connection': { networkInfo: RECORDED_LEGACY_INFO, qualifiedBuild: async () => ({ commit: LEGACY_COMMIT, connectionGeneration: 'TEST-other' }) },
    'recorded e6af8f4 with referenceBlockRoom20 inactive': { networkInfo: { ...RECORDED_LEGACY_INFO, forks: { ...RECORDED_LEGACY_INFO.forks, referenceBlockRoom20: { activated: false } } }, qualifiedBuild: async () => ({ commit: LEGACY_COMMIT, connectionGeneration: 'TEST-1' }) },
    'recorded e6af8f4 with referenceBlockRoom20 active': { networkInfo: { ...RECORDED_LEGACY_INFO, forks: { ...RECORDED_LEGACY_INFO.forks, referenceBlockRoom20: { activated: true } } }, qualifiedBuild: async () => ({ commit: LEGACY_COMMIT, connectionGeneration: 'TEST-1' }) },
  };
  for (const [name, change] of Object.entries(missing)) {
    await assert.rejects(prove(node(change)), error => error.code === FATE_UNPROVEN && error.cause instanceof Error, name);
  }
  // On e6af8f4 nothing is over, also with qualified evidence at start and end, and the refusal names the build and the write.
  await assert.rejects(prove(node({ networkInfo: RECORDED_LEGACY_INFO, qualifiedBuild: async () => ({ commit: LEGACY_COMMIT, connectionGeneration: 'TEST-1' }) })),
    error => error.code === FATE_UNPROVEN && causeText(error).includes(`the node build ${LEGACY_COMMIT} has no last block for a signed write, so ${HASH} stays held there`));
  let calls = 0;
  await assert.rejects(
    prove(node({ networkInfo: RECORDED_LEGACY_INFO, qualifiedBuild: async () => (++calls === 1 ? { commit: LEGACY_COMMIT, connectionGeneration: 'TEST-1' } : null) })),
    { code: FATE_UNPROVEN },
    'evidence gone at second read',
  );
});

test('a write the chain recorded as failed is over when its status, body and block say so and the node never applies a listed hash again', async () => {
  assert.deepEqual(await prove(node(failedAt(103, 'failed'))), NEVER, 'recorded inside the blocks that are read');
  assert.deepEqual(await prove(node(failedAt(120, 'failed'))), NEVER, 'recorded in a later block');
  assert.deepEqual(await prove(node(used({ own: failedAt(103, 'failed').own, listed: { 103: [HASH], 104: [OTHER] } }))), NEVER, 'whoever used its number');
  await assert.rejects(prove(node({ ...failedAt(103, 'failed'), failedMatches: false })), { code: FATE_UNPROVEN }, 'the record is of other bytes');
  await assert.rejects(prove(node({ ...failedAt(120, 'failed'), listed: {} })), { code: FATE_UNPROVEN }, 'its block does not list it');
  await assert.rejects(prove(node({ ...failedAt(103, 'failed'), head: END - 1 })), { code: FATE_UNPROVEN }, 'the same write could still be sent');
  await assert.rejects(prove(node({ ...failedAt(103, 'failed'), listed: { 103: [HASH], 105: [HASH] } })), { code: FATE_UNPROVEN }, 'a second block lists it');
  const rule = nonceEnforcement => ({ networkInfo: { ...ROOM10_INFO, forks: { ...ROOM10_INFO.forks, nonceEnforcement } } });
  assert.deepEqual(await prove(node({ ...failedAt(103, 'failed'), ...rule({ activated: true, activationHeight: 103 }) })), NEVER, 'active from its block on');
  for (const missing of [undefined, null, { activated: false, activationHeight: 0 }, { activated: true }, { activated: true, activationHeight: null }, { activated: true, activationHeight: 104 }]) {
    await assert.rejects(prove(node({ ...failedAt(103, 'failed'), ...rule(missing) })), error => error.code === FATE_UNPROVEN
      && /block 103 lists a1a1.*does not show that it failed for good/.test(causeText(error)), JSON.stringify(missing));
  }
});

test('a write whose status says included stays held, also when its body says failed', async () => {
  for (const blockNumber of [103, 120]) await assert.rejects(prove(node(failedAt(blockNumber, 'included'))), { code: FATE_UNPROVEN });
});

test('a node answer recorded for an expired write, included by its status and failed by its body, keeps that write held', async () => {
  // Closed at block 74001, listed as failed in block 74004.
  const recorded = { status: envelope(200, { state: 'included', blockNumber: 74004 }, ''), body: envelope(200, { hash: HASH, status: 'failed', blockNumber: 74004,
    attrs: { code: 'TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE', message: 'Reference block expired. Expected: 74002 - 74003 got 74001', reference_block: 74001 } }, '') };
  const closeHash = 'ab'.repeat(32);
  const at = head => node({ head, numbers: [15], own: recorded, listed: { 74004: [HASH] }, blockHashes: { 74012: closeHash } });
  const write = { nonce: 16, signedReference: 74001, closingBlock: { number: 74012, hash: closeHash } };
  for (const head of [74027, 74028]) await assert.rejects(prove(at(head), write), { code: FATE_UNPROVEN });
});

test('another transaction at its number neither ends a write nor keeps one held once the number and its user are read, and an unreadable number holds it', async () => {
  const early = node(used({ head: 1 }));
  await assert.rejects(prove(early), error => error.code === FATE_UNPROVEN && /once block 116 is confirmed; the chain is at 1/.test(causeText(error)));
  await assert.rejects(prove(node(used()), { closingBlock: null }), { code: FATE_UNPROVEN });
  await assert.rejects(prove(node(used({ networkInfo: { ...ROOM10_INFO, forks: {} } }))), { code: FATE_UNPROVEN });
  await assert.rejects(prove(node(used({ own: { status: envelope(200, { state: 'pending' }), body: envelope(400, 'error') } }))), { code: FATE_UNPROVEN }, 'the write is pending');
  const nobody = { numbers: [NONCE] }, unnamed = node(nobody), short = node({ ...nobody, head: END - 1 });
  await assert.rejects(prove(unnamed), error => error.code === FATE_UNPROVEN && /the account number was used without an identified transaction/.test(causeText(error)), 'used by nobody the history shows');
  checkReads(unnamed, ['getLastBlockNumber', 'getTransactionHistory', 'getAddressNonce'], 'used by nobody the history shows');
  await assert.rejects(prove(short), { code: FATE_UNPROVEN }, 'used by nobody the history shows');
  checkReads(short, false, 'used by nobody the history shows');
  const numberRead = COMPLETE.slice(0, -1), userRead = [...numberRead, 'getTransactionStatus', 'getTxByHash', 'getBlockByNumber', 'getNetworkInfo'];
  for (const [name, change, questions] of [['used by another transaction', used(), userRead], ['unreadable', { numbers: [null] }, numberRead], ['used while the proof runs', { numbers: [NONCE - 1, NONCE] }, true]]) {
    const over = node(change);
    if (name === 'unreadable') await assert.rejects(prove(over), error => error.code === FATE_UNPROVEN && /the account number cannot be read/.test(causeText(error)), name);
    else assert.deepEqual(await prove(over), NEVER, name);
    checkReads(over, questions, name);
    const incomplete = node({ ...change, head: END - 1 });
    await assert.rejects(prove(incomplete), { code: FATE_UNPROVEN }, name);
    checkReads(incomplete, false, name);
  }
});

test('used by the write itself, by the history, stays held on repeat reads and a fresh connection', async () => {
  const change = used({ history: { status: 'found', hash: HASH } }), first = node(change);
  for (const held of [first, first, node(change)]) {
    held.asked.length = held.pages.length = 0;
    await assert.rejects(prove(held), contradiction);
    checkReads(held, ABSENT_IN_HISTORY);
  }
  first.state.history = { status: 'found', hash: OTHER };
  assert.deepEqual(await prove(first), NEVER);
});

test('only an explicitly failed history row agrees with a listed failure, and none agrees with absence', async () => {
  for (const row of [{ hash: HASH }, { hash: HASH, status: 'confirmed' }, { hash: HASH, status: 'failed' },
    { hash: HASH.toUpperCase() }, { hash: '0x' + HASH }, { hash: '0X' + HASH.toUpperCase() },
    { hash: HASH, status: {}, content: null }, { hash: HASH, status: 'pending', nonce: -1 }]) {
    const replies = { getTransactionHistory: () => envelope(200, [null, { hash: OTHER }, row], '') };
    await assert.rejects(prove(node({ replies })), contradiction);
    const failed = node({ ...failedAt(103, 'failed'), replies });
    if (row.status === 'failed') assert.deepEqual(await prove(failed), NEVER);
    else await assert.rejects(prove(failed), contradiction);
    checkReads(failed, row.status === 'failed' || LISTED_IN_HISTORY);
  }
  const both = [{ hash: HASH, status: 'failed' }, { hash: HASH, status: 'confirmed' }];
  await assert.rejects(prove(node({ ...failedAt(103, 'failed'), replies: { getTransactionHistory: () => envelope(200, both) } })), contradiction);
});

test('one unreadable history page leaves the complete window proof intact', async () => {
  for (const getTransactionHistory of [
    () => envelope(503, [{ hash: HASH }]), () => envelope(200, { hash: HASH }), async () => undefined,
    () => envelope(200, Array(historyPage.limit + 1).fill({ hash: OTHER })),
    () => { throw new Error('unknown message'); },
    () => { throw Object.assign(new Error('too large'), { code: 'response_byte_limit' }); },
  ]) {
    const over = node({ replies: { getTransactionHistory } });
    assert.deepEqual(await prove(over), NEVER);
    checkReads(over, true);
  }
});

test('an overlong history page that names the write holds the window proof', async () => {
  const over = node({ replies: { getTransactionHistory: () => envelope(200, Array(historyPage.limit + 1).fill({ hash: HASH })) } });
  await assert.rejects(prove(over), contradiction);
  checkReads(over, ABSENT_IN_HISTORY);
});

test('a hanging history read expires even if the reader ignores cancellation', { timeout: 6000 }, async () => {
  let cancel;
  const over = node({ replies: { getTransactionHistory: (_, signal) => { cancel = signal; return new Promise(() => {}); } } });
  assert.deepEqual(await prove(over), NEVER);
  assert.equal(cancel.aborted, true);
  checkReads(over, true);
});

test('history preserves the proof abort and errors of the journal and connection', async () => {
  const controller = new AbortController(), reason = new Error('stop proof');
  const stopped = node({ replies: { getTransactionHistory: () => { controller.abort(reason); return new Promise(() => {}); } } });
  await assert.rejects(prove(stopped, { signal: controller.signal }), error => error === reason);
  for (const code of ['journal_error', 'journal-busy', 'connection_changed', 'transport_mismatch']) {
    const failure = Object.assign(new Error(code), { code });
    const held = node({ replies: { getTransactionHistory: () => { throw failure; } } });
    await assert.rejects(prove(held), error => error === failure);
  }
});

test('the proof needs the exact hash and its reference block, and a closing block past the last block that can run the write', async () => {
  const refused = (change, words) => assert.rejects(prove(node(), change), error => error.code === FATE_UNPROVEN && words.test(causeText(error)), JSON.stringify(change));
  for (const hash of [null, undefined, 'not-a-hash']) await refused({ hash }, /the hash of the signed write is unknown/);
  for (const signedReference of [null, undefined, -1, '89', 89.5]) await refused({ signedReference }, /the signed write a1a1.* names no reference block/);
  await refused({ signedReference: REFERENCE + 1 }, /the closing block 100 is below block 101/);
  await refused({ referenceBlock: REFERENCE + 1 }, /the closing block 100 is below block 101/);
  for (const referenceBlock of [undefined, null, REFERENCE, REFERENCE - 1]) assert.deepEqual(await prove(node(), { referenceBlock }), NEVER);
  const old = node();
  assert.deepEqual(await prove(old, { signedReference: 20 }), NEVER);
  assert.deepEqual(old.blocksRead, Array.from({ length: END - 20 + 1 }, (_, index) => 20 + index), 'no block between the reference block and the end is left out');
  await assert.rejects(prove(node({ listed: { 55: [HASH] } }), { signedReference: 20 }), { code: FATE_UNPROVEN });
});

const HELD = {
  'the last block cannot be read': { replies: { getLastBlockNumber: () => envelope(503, null) } },
  'the last block is not a number': { head: '116' },
  'the saved closing block has another hash': { blockHashes: { [CLOSING]: '11'.repeat(32) } },
  'the saved closing block is missing': { replies: { getBlockByNumber: ({ blockNumber }) => (blockNumber === CLOSING ? envelope(200, null) : undefined) } },
  'the saved closing block is not confirmed': { replies: { getBlockByNumber: ({ blockNumber }) => (blockNumber === CLOSING ? envelope(200, { number: CLOSING, status: 'derived', hash: CLOSING_HASH, content: { previousHash: heightHash(CLOSING - 1), ordered_transactions: [] } }) : undefined) } },
  'a block of the window is missing': { replies: { getBlockByNumber: ({ blockNumber }) => (blockNumber === 110 ? envelope(200, null) : undefined) } },
  'the last block of the margin is missing': { replies: { getBlockByNumber: ({ blockNumber }) => (blockNumber === 116 ? envelope(200, null) : undefined) } },
  'a block of the window is not confirmed': { replies: { getBlockByNumber: ({ blockNumber }) => (blockNumber === 103 ? envelope(200, { number: 103, status: 'derived', hash: heightHash(103), content: { previousHash: heightHash(102), ordered_transactions: [] } }) : undefined) } },
  'a block of the window has no list': { replies: { getBlockByNumber: ({ blockNumber }) => (blockNumber === 103 ? envelope(200, { number: 103, status: 'confirmed', hash: heightHash(103), content: { previousHash: heightHash(102) } }) : undefined) } },
  'a block lists the write and nothing says it failed': { listed: { 102: [HASH] } },
  'the write is pending': { own: { status: envelope(200, { state: 'pending' }), body: envelope(400, 'error') } },
  'the write is dropped': { own: { status: envelope(200, { state: 'dropped' }), body: envelope(400, 'error') } },
  'the write is included': { own: { status: envelope(200, { state: 'included', blockNumber: 102 }), body: envelope(200, { hash: HASH, status: 'confirmed', blockNumber: 102 }) }, listed: { 102: [HASH] } },
  'the status is a busy answer': { own: { status: envelope(503, 'TEST-busy'), body: envelope(400, 'error') } },
  'the body is a busy answer': { own: { status: envelope(200, { state: 'unknown' }), body: envelope(503, null) } },
  'the body was not searched through the window': { own: { status: envelope(200, { state: 'unknown' }), body: envelope(404, null, { reason: 'not_found', checkedThroughBlock: END - 1 }) } },
  'the status was not searched through the window': { own: { status: envelope(404, { state: 'unknown', checkedThroughBlock: END - 1 }, { reason: 'not_found' }), body: envelope(404, null, { reason: 'not_found', checkedThroughBlock: END }) } },
  'a block before the closing block is missing': { replies: { getBlockByNumber: ({ blockNumber }) => (blockNumber === 95 ? envelope(200, null) : undefined) } },
  'the block of the reference is missing': { replies: { getBlockByNumber: ({ blockNumber }) => (blockNumber === REFERENCE ? envelope(200, null) : undefined) } },
  'the window fork changes its state': { networkInfos: [ROOM10_INFO, { ...ROOM10_INFO, forks: { ...ROOM10_INFO.forks, referenceBlockRoom10: { activated: false } } }] },
  'the connection changes': { connections: ['TEST-1', 'TEST-2'] },
  'the number is used and the write is pending': used({ own: { status: envelope(200, { state: 'pending' }), body: envelope(400, 'error') } }),
};
test('each missing, unclear or changed part of the proof keeps the write held', async () => {
  for (const [name, change] of Object.entries(HELD)) {
    const held = node(change);
    await assert.rejects(prove(held), error => error.code === FATE_UNPROVEN && error.cause instanceof Error, name);
    checkReads(held, ['the connection changes', 'the window fork changes its state'].includes(name), name);
  }
  for (const badClosing of [undefined, null, { number: CLOSING }, { number: CLOSING, hash: 'not-hex' }, { number: -1, hash: CLOSING_HASH }]) {
    await assert.rejects(prove(node(), { closingBlock: badClosing }), { code: FATE_UNPROVEN }, JSON.stringify(badClosing));
  }
  const failure = new Error('TEST-head unreadable'), unreadable = node({ replies: { getLastBlockNumber: () => { throw failure; } } });
  await assert.rejects(prove(unreadable), error => error === failure, 'an unreadable head keeps its own error');
  const stopped = node(), reason = new Error('TEST-stopped');
  await assert.rejects(prove(stopped, { signal: AbortSignal.abort(reason) }), error => error === reason);
  assert.deepEqual(stopped.asked, [], 'nothing is read after a stop');
});

test('the previous hash links each confirmed block to its predecessor', async () => {
  const hashOf = number => number === CLOSING ? CLOSING_HASH : String(number).padStart(64, '0');
  const linked = mismatch => node({ replies: {
    getBlockByNumber: ({ blockNumber }) => envelope(200, {
      number: blockNumber, status: 'confirmed', hash: hashOf(blockNumber),
      content: { previousHash: blockNumber === mismatch ? OTHER : hashOf(blockNumber - 1), ordered_transactions: [] },
    }),
  } });
  assert.deepEqual(await prove(linked()), NEVER);
  for (const height of [REFERENCE + 1, CLOSING + 1, CLOSING + 10, END]) {
    await assert.rejects(prove(linked(height)), { code: FATE_UNPROVEN });
  }
});

// Two consecutive blocks as a node answered them. The proof must follow the field that links these, so a field no node sends turns it red.
test('the link between blocks is read from the field that recorded node replies carry', async () => {
  const recorded = JSON.parse(readFileSync(new URL('../../../test/rig/node-replies-b4f11ef.json', import.meta.url), 'utf8'))
    .filter(({ message, data }) => message === 'getBlockByNumber' && data.blockNumber > 0).map(({ raw }) => JSON.parse(raw).response);
  const [first, second] = recorded, links = (block, value) => Object.entries(block).flatMap(([key, field]) =>
    (field === value ? [[key]] : field && typeof field === 'object' && !Array.isArray(field) ? links(field, value).map(path => [key, ...path]) : []));
  assert.deepEqual([first.number, second.number], [1, 2]);
  const [path, ...more] = links(second, first.hash);
  assert.deepEqual(more, [], 'one field links the two recorded blocks');
  const hashOf = number => number === CLOSING ? CLOSING_HASH : String(number).padStart(64, '0');
  const replayed = mismatch => node({ replies: {
    getBlockByNumber: ({ blockNumber }) => {
      const block = structuredClone(second), at = path.slice(0, -1).reduce((part, key) => part[key], block);
      Object.assign(block, { number: blockNumber, status: 'confirmed', hash: hashOf(blockNumber) });
      at[path.at(-1)] = blockNumber === mismatch ? OTHER : hashOf(blockNumber - 1);
      return envelope(200, block);
    },
  } });
  assert.deepEqual(await prove(replayed()), NEVER);
  for (const height of [CLOSING + 1, END]) await assert.rejects(prove(replayed(height)), { code: FATE_UNPROVEN });
});

test('the rule for a listed failure must belong to the same known version on both reads', async () => {
  const unknown = { forks: ROOM10_INFO.forks };
  for (const networkInfos of [[unknown], [ROOM10_INFO, unknown]]) {
    await assert.rejects(prove(node({ ...failedAt(103, 'failed'), networkInfos })), { code: FATE_UNPROVEN });
  }
});

test('an address that names the signed CREATE in uppercase keeps the write held', async () => {
  const storageAddress = CREATE.storageAddress;
  const read = async () => ({ success: true, storageAddress, createdByTx: HASH.toUpperCase() });
  await assert.rejects(writeAtAddress(read, { hash: HASH, storageAddress }), { code: FATE_UNPROVEN });
});

test('a supplied confirmation height must be a nonnegative safe integer', async () => {
  for (const referenceBlock of [-1, 0.5, '91', Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(prove(node(), { referenceBlock }), { code: FATE_UNPROVEN });
  }
  assert.deepEqual(await prove(node(), { referenceBlock: null }), NEVER);
});

// Call the substrate without a signed reference to exercise the unused-number proof.
// The wallet wrapper treats a missing signed reference as a malformed signed write.
function proveByNumber({ reads }, closingBlock = CLOSING_BLOCK) {
  return proveStorageWriteNeverExecuted({ hash: HASH, nonce: NONCE, closingBlock, address: ADDRESS, pins: PINS, reads, signal: new AbortController().signal });
}

test('the unused-number proof holds a used number without consulting its history', async () => {
  const world = node(used());
  world.reads.transactionAt = async () => { throw new Error('TEST-history unreadable'); };
  for (const closing of [null, CLOSING_BLOCK]) {
    for (const read of ['first', 'second']) {
      await assert.rejects(proveByNumber(world, closing), error => error.code === FATE_UNPROVEN
        && causeText(error).includes('the account number is used, which does not show that the write can never run')
        && causeText(error).endsWith(`the account history is not read for the transaction at account number ${NONCE}, so the content of the other transaction is not proven; the account is at number ${NONCE}`), read);
    }
  }
  assert.deepEqual(world.asked, Array(4).fill('getAddressNonce'));
});

for (const [field, answer, reason] of [
  ['status', envelope(200, { state: 'pending' }), 'its status is not a clear not-found answer'],
  ['status', envelope(200, { state: 'unknown' }), 'its status names no searched block'],
  ['status', envelope(404, { state: 'unknown', checkedThroughBlock: END - 1 }, { reason: 'not_found' }), 'its status was searched only through block 115, behind block 116'],
  ['body', envelope(400, 'error'), 'its transaction is not a clear not-found answer'],
  ['body', envelope(404, null, { reason: 'not_found' }), 'its transaction names no searched block'],
  ['body', envelope(404, null, { reason: 'not_found', checkedThroughBlock: END - 1 }), 'its transaction was searched only through block 115, behind block 116'],
  ['body', envelope(404, {}, { reason: 'not_found', checkedThroughBlock: END }), 'its transaction answer has an unknown form'],
]) {
  test(`the unused-number proof holds when ${reason}`, async () => {
    const world = node();
    world.state.own[field] = answer;
    await assert.rejects(proveByNumber(world), error => error.code === FATE_UNPROVEN
      && error.cause.message === `the node does not clearly show that the write was not executed: ${reason}`);
  });
}

test('the same complete window stays held on rc.33', async () => {
  await assert.rejects(prove(node({ networkInfo: { ...ROOM10_INFO, nodeVersion: { version: '1.0.0-rc.33' } } })), { code: FATE_UNPROVEN });
});
