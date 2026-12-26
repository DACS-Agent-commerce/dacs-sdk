// The proof that a signed storage CREATE can never be executed: what the chain must show, and that every missing, unclear or changed
// part of it proves nothing. The reads are scripted; there is no network, chain or funds.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EXECUTION_WINDOW_BLOCKS, FATE_UNPROVEN, SAFETY_MARGIN_BLOCKS, proveNeverExecuted } from '../src/wallet/storage-write-fate.mjs';
import { causeText } from './helpers/evidence-write-chain.mjs';

const LEGACY_COMMIT = 'e6af8f4023fa4e77f482503dae97f1ca00834bf9';
const RECORDED_LEGACY_INFO = JSON.parse(readFileSync(new URL('../../dacs-seller/test/fixtures/testnet-network-info.json', import.meta.url), 'utf8')).response;

const HASH = 'a1'.repeat(32), OTHER = 'b2'.repeat(32), ADDRESS = `0x${'c'.repeat(64)}`, CLOSING = 100, CLOSING_HASH = 'e0'.repeat(32), NONCE = 5, END = 116;
const CLOSING_BLOCK = { number: CLOSING, hash: CLOSING_HASH };
const PINS = { network: 'demos-testnet', chainIdentity: 'd'.repeat(64) };
const CREATE = { storageAddress: `stor-${'1'.repeat(40)}`, programName: 'TEST-program', metadata: { logicalAddress: 'TEST-address' } };
const ROOM10_INFO = { forks: { osDenomination: { activated: true }, signatureDomain: { activated: false }, referenceBlockRoom10: { activated: true } } };
const envelope = (result, response, extra = null) => ({ result, response, require_reply: false, extra });

// A node on which nothing is known of the CREATE, its number is unused, the saved closing block matches, and block END is confirmed.
function node(change = {}) {
  const state = { head: END, numbers: [NONCE - 1], listed: {}, blockHashes: { [CLOSING]: CLOSING_HASH }, networkInfos: [ROOM10_INFO],
    own: { status: envelope(200, { state: 'unknown' }), body: envelope(400, 'error') }, history: { status: 'unknown' }, connections: ['TEST-1'], failedMatches: true, replies: {},
    other: { status: { state: 'included', blockNumber: 104 }, body: { hash: OTHER, status: 'confirmed', blockNumber: 104, content: { type: 'native', from: ADDRESS, from_ed25519_address: ADDRESS, to: ADDRESS, nonce: String(NONCE), data: [],
      gcr_edits: [{ type: 'nonce', operation: 'add', account: ADDRESS, amount: 1 }] } } }, ...change };
  if (change.networkInfo !== undefined) state.networkInfos = [change.networkInfo];
  const next = list => (list.length > 1 ? list.shift() : list[0]);
  const answers = {
    getNetworkInfo: () => envelope(200, next(state.networkInfos)),
    getLastBlockNumber: () => envelope(200, state.head),
    getAddressNonce: () => envelope(200, next(state.numbers)),
    getBlockByNumber: ({ blockNumber }) => envelope(200, { number: blockNumber, status: 'confirmed', hash: state.blockHashes[blockNumber] ?? 'f0'.repeat(32), content: { ordered_transactions: state.listed[blockNumber] ?? [] } }),
    getTransactionStatus: ({ hash }) => (hash === HASH ? state.own.status : envelope(200, state.other.status)),
    getTxByHash: ({ hash }) => (hash === HASH ? state.own.body : envelope(200, state.other.body)),
  };
  const asked = [], blocksRead = [];
  const call = async (message, data) => {
    asked.push(message);
    if (message === 'getBlockByNumber') blocksRead.push(data.blockNumber);
    return state.replies[message]?.(data) ?? answers[message](data);
  };
  return { state, asked, blocksRead, reads: { call, connection: async () => next(state.connections), transactionAt: async () => state.history, failedMatches: () => state.failedMatches, provenContent: async transaction => transaction.content,
    ...(state.qualifiedBuild !== undefined ? { qualifiedBuild: state.qualifiedBuild } : {}) } };
}
const prove = ({ reads }, change = {}) => proveNeverExecuted({ hash: HASH, nonce: NONCE, create: CREATE, closingBlock: CLOSING_BLOCK, address: ADDRESS, pins: PINS, reads, signal: new AbortController().signal, ...change });
const NEVER = { numberUsedBy: null, sameLogicalAddress: false };
const failedAt = (blockNumber, state) => ({ own: { status: envelope(200, { state, blockNumber }), body: envelope(200, { hash: HASH, status: 'failed', blockNumber }) }, listed: { [blockNumber]: [HASH] } });
const confirmedAt = blockNumber => ({ own: { status: envelope(200, { state: 'included', blockNumber }), body: envelope(200, { hash: HASH, status: 'confirmed', blockNumber }) }, listed: { [blockNumber]: [HASH] } });
const used = change => ({ numbers: [NONCE], history: { status: 'found', hash: OTHER }, listed: { 104: [OTHER] }, ...change });

test('a write is over once the chain confirmed 11 + 5 blocks past its saved closing block on the same chain with its number unused, and earlier heads are unproven', async () => {
  assert.equal(EXECUTION_WINDOW_BLOCKS, 11);
  assert.equal(SAFETY_MARGIN_BLOCKS, 5);
  assert.equal(CLOSING + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS, END);
  const full = node();
  assert.deepEqual(await prove(full), NEVER);
  assert.deepEqual(full.blocksRead, Array.from({ length: END - CLOSING + 1 }, (_, index) => CLOSING + index), 'the saved closing block and every block of the range are read');
  await assert.rejects(prove(node({ head: CLOSING + 7 })), error => error.code === FATE_UNPROVEN && /once block 116 is confirmed; the chain is at 107/.test(causeText(error)));
  await assert.rejects(prove(node({ head: END - 1 })), error => error.code === FATE_UNPROVEN && /once block 116 is confirmed; the chain is at 115/.test(causeText(error)));
  await assert.rejects(prove(node({ blockHashes: { [CLOSING + 1]: CLOSING_HASH } }), { closingBlock: { number: CLOSING + 1, hash: CLOSING_HASH } }), { code: FATE_UNPROVEN }, 'a later closing block moves the end');
  const inactive = { forks: { ...ROOM10_INFO.forks, referenceBlockRoom10: { activated: false } } };
  await assert.rejects(prove(node({ head: CLOSING + 7, networkInfo: inactive })), { code: FATE_UNPROVEN }, 'inactive room10 still requires 11 + 5 blocks');
  await assert.rejects(prove(node({ head: END - 1, networkInfo: inactive })), { code: FATE_UNPROVEN });
  assert.deepEqual(await prove(node({ networkInfo: inactive })), NEVER);
  // Both 400 and 404 not-found forms prove absence at END.
  const notFound404 = { own: { status: envelope(404, { state: 'unknown', checkedThroughBlock: END }, { reason: 'not_found' }), body: envelope(404, null, { reason: 'not_found', checkedThroughBlock: END }) } };
  assert.deepEqual(await prove(node(notFound404)), NEVER);
});

test('a write executed at closing + 9 or closing + 11 is never called over', async () => {
  for (const offset of [9, 11]) {
    const blockNumber = CLOSING + offset;
    await assert.rejects(prove(node(confirmedAt(blockNumber))), { code: FATE_UNPROVEN }, `confirmed at closing + ${offset}`);
    await assert.rejects(prove(node({ listed: { [blockNumber]: [HASH] } })), { code: FATE_UNPROVEN }, `listed in block closing + ${offset}`);
  }
});

test('the window proof requires a known build at start and end and holds on any other referenceBlockRoom* fork, active or inactive', async () => {
  const missing = {
    'no referenceBlockRoom10 entry': { networkInfo: { forks: { osDenomination: { activated: true } } } },
    'null referenceBlockRoom10': { networkInfo: { forks: { referenceBlockRoom10: null } } },
    'non-boolean activated': { networkInfo: { forks: { referenceBlockRoom10: { activated: 'true' } } } },
    'no forks object': { networkInfo: {} },
    'getNetworkInfo error': { replies: { getNetworkInfo: () => envelope(503, null) } },
    'referenceBlockRoom20 active beside room10': { networkInfo: { forks: { ...ROOM10_INFO.forks, referenceBlockRoom20: { activated: true } } } },
    'referenceBlockRoom20 inactive beside room10': { networkInfo: { forks: { ...ROOM10_INFO.forks, referenceBlockRoom20: { activated: false } } } },
    'second getNetworkInfo loses fork': { networkInfos: [ROOM10_INFO, { forks: { osDenomination: { activated: true } } }] },
    'second getNetworkInfo adds referenceBlockRoom20': { networkInfos: [ROOM10_INFO, { forks: { ...ROOM10_INFO.forks, referenceBlockRoom20: { activated: false } } }] },
    'recorded e6af8f4 without qualified build evidence': { networkInfo: RECORDED_LEGACY_INFO },
    'recorded e6af8f4 with another commit': { networkInfo: RECORDED_LEGACY_INFO, qualifiedBuild: async () => ({ commit: '1'.repeat(40), connectionGeneration: 'TEST-1' }) },
    'recorded e6af8f4 with another connection': { networkInfo: RECORDED_LEGACY_INFO, qualifiedBuild: async () => ({ commit: LEGACY_COMMIT, connectionGeneration: 'TEST-other' }) },
    'recorded e6af8f4 with referenceBlockRoom20 inactive': { networkInfo: { ...RECORDED_LEGACY_INFO, forks: { ...RECORDED_LEGACY_INFO.forks, referenceBlockRoom20: { activated: false } } }, qualifiedBuild: async () => ({ commit: LEGACY_COMMIT, connectionGeneration: 'TEST-1' }) },
    'recorded e6af8f4 with referenceBlockRoom20 active': { networkInfo: { ...RECORDED_LEGACY_INFO, forks: { ...RECORDED_LEGACY_INFO.forks, referenceBlockRoom20: { activated: true } } }, qualifiedBuild: async () => ({ commit: LEGACY_COMMIT, connectionGeneration: 'TEST-1' }) },
  };
  for (const [name, change] of Object.entries(missing)) {
    await assert.rejects(prove(node(change)), error => error.code === FATE_UNPROVEN && error.cause instanceof Error, name);
  }
  // Qualified evidence present at start and end proves on e6af8f4; gone on second read stays held.
  assert.deepEqual(await prove(node({ networkInfo: RECORDED_LEGACY_INFO, qualifiedBuild: async () => ({ commit: LEGACY_COMMIT, connectionGeneration: 'TEST-1' }) })), NEVER);
  let calls = 0;
  await assert.rejects(
    prove(node({ networkInfo: RECORDED_LEGACY_INFO, qualifiedBuild: async () => (++calls === 1 ? { commit: LEGACY_COMMIT, connectionGeneration: 'TEST-1' } : null) })),
    { code: FATE_UNPROVEN },
    'evidence gone at second read',
  );
});

for (const state of ['failed', 'included']) {
  test(`a write the chain recorded as failed is over when its status says ${state}`, async () => {
    assert.deepEqual(await prove(node(failedAt(103, state))), NEVER, 'recorded inside the blocks that are read');
    assert.deepEqual(await prove(node(failedAt(120, state))), NEVER, 'recorded in a later block');
    assert.deepEqual(await prove(node(used({ own: failedAt(103, state).own, listed: { 103: [HASH], 104: [OTHER] } }))), { numberUsedBy: OTHER, sameLogicalAddress: false }, 'its number was used later');
    await assert.rejects(prove(node({ ...failedAt(103, state), failedMatches: false })), { code: FATE_UNPROVEN }, 'the record is of other bytes');
    await assert.rejects(prove(node({ ...failedAt(120, state), listed: {} })), { code: FATE_UNPROVEN }, 'its block does not list it');
    await assert.rejects(prove(node({ ...failedAt(103, state), head: END - 1 })), { code: FATE_UNPROVEN }, 'the same write could still be sent');
  });
}

test('a node answer recorded for an expired write, included by its status and failed by its body, proves that write over once its margin has passed', async () => {
  // Closed at block 74001 with account number 16 of an account at 15, listed as failed in block 74004.
  const recorded = { status: envelope(200, { state: 'included', blockNumber: 74004 }, ''), body: envelope(200, { hash: HASH, status: 'failed', blockNumber: 74004,
    attrs: { code: 'TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE', message: 'Reference block expired. Expected: 74002 - 74003 got 74001', reference_block: 74001 } }, '') };
  const closeHash = 'ab'.repeat(32);
  const at = head => node({ head, numbers: [15], own: recorded, listed: { 74004: [HASH] }, blockHashes: { 74001: closeHash } }), write = { nonce: 16, closingBlock: { number: 74001, hash: closeHash } };
  assert.deepEqual(await prove(at(74017), write), NEVER);
  await assert.rejects(prove(at(74016), write), { code: FATE_UNPROVEN });
});

test('a write is over once another transaction used its number, and the proof names that transaction without needing the window or a closing block', async () => {
  const withoutFork = node(used({ head: 1, networkInfo: { forks: {} } }));
  assert.deepEqual(await prove(withoutFork, { closingBlock: null }), { numberUsedBy: OTHER, sameLogicalAddress: false }, 'the window and referenceBlockRoom10 do not matter then');
  assert.equal(withoutFork.asked.includes('getNetworkInfo'), false);
  const searchedAtBlock = used({ own: { status: envelope(200, { state: 'unknown' }), body: envelope(404, null, { reason: 'not_found', checkedThroughBlock: 104 }) } });
  assert.deepEqual(await prove(node(searchedAtBlock), { closingBlock: null }), { numberUsedBy: OTHER, sameLogicalAddress: false }, 'searched through the other transaction block');
  const searchedShort = used({ own: { status: envelope(200, { state: 'unknown' }), body: envelope(404, null, { reason: 'not_found', checkedThroughBlock: 103 }) } });
  await assert.rejects(prove(node(searchedShort), { closingBlock: null }), { code: FATE_UNPROVEN }, 'searched short of the other transaction block');
  const { other } = node().state;
  const atZero = used({ listed: { 0: [OTHER] }, other: { status: { state: 'included', blockNumber: 0 }, body: { ...other.body, blockNumber: 0 } },
    own: { status: envelope(200, { state: 'unknown' }), body: envelope(404, null, { reason: 'not_found', checkedThroughBlock: 0 }) } });
  assert.deepEqual(await prove(node(atZero), { closingBlock: null }), { numberUsedBy: OTHER, sameLogicalAddress: false }, 'other transaction at block 0');
  for (const [form, content] of Object.entries({ 'the same program': { to: CREATE.storageAddress, data: ['storageProgram', { programName: 'TEST-other' }] }, 'the same name': { data: ['storageProgram', { programName: CREATE.programName }] },
    'the same logical address': { data: ['storageProgram', { programName: 'TEST-other', metadata: CREATE.metadata }] }, 'an operation that cannot be read': { data: ['storageProgram'] } })) {
    const body = { ...other.body, content: { ...other.body.content, type: 'storageProgram', ...content } };
    assert.deepEqual(await prove(node(used({ other: { ...other, body } })), { closingBlock: null }), { numberUsedBy: OTHER, sameLogicalAddress: true }, form);
  }
});

const { other } = node().state;
const otherBody = change => used({ other: { ...other, body: { ...other.body, ...change } } });
const HELD = {
  'the last block cannot be read': { replies: { getLastBlockNumber: () => envelope(503, null) } },
  'the last block is not a number': { head: '116' },
  'the saved closing block has another hash': { blockHashes: { [CLOSING]: '11'.repeat(32) } },
  'the saved closing block is missing': { replies: { getBlockByNumber: ({ blockNumber }) => (blockNumber === CLOSING ? envelope(200, null) : undefined) } },
  'the saved closing block is not confirmed': { replies: { getBlockByNumber: ({ blockNumber }) => (blockNumber === CLOSING ? envelope(200, { number: CLOSING, status: 'derived', hash: CLOSING_HASH, content: { ordered_transactions: [] } }) : undefined) } },
  'a block of the window is missing': { replies: { getBlockByNumber: ({ blockNumber }) => (blockNumber === 110 ? envelope(200, null) : undefined) } },
  'the last block of the margin is missing': { replies: { getBlockByNumber: ({ blockNumber }) => (blockNumber === 116 ? envelope(200, null) : undefined) } },
  'a block of the window is not confirmed': { replies: { getBlockByNumber: ({ blockNumber }) => (blockNumber === 103 ? envelope(200, { number: 103, status: 'derived', hash: 'f0'.repeat(32), content: { ordered_transactions: [] } }) : undefined) } },
  'a block of the window has no list': { replies: { getBlockByNumber: ({ blockNumber }) => (blockNumber === 103 ? envelope(200, { number: 103, status: 'confirmed', hash: 'f0'.repeat(32), content: {} }) : undefined) } },
  'a block lists the write and nothing says it failed': { listed: { 102: [HASH] } },
  'the write is pending': { own: { status: envelope(200, { state: 'pending' }), body: envelope(400, 'error') } },
  'the write is dropped': { own: { status: envelope(200, { state: 'dropped' }), body: envelope(400, 'error') } },
  'the write is included': { own: { status: envelope(200, { state: 'included', blockNumber: 102 }), body: envelope(200, { hash: HASH, status: 'confirmed', blockNumber: 102 }) }, listed: { 102: [HASH] } },
  'the status is a busy answer': { own: { status: envelope(503, 'TEST-busy'), body: envelope(400, 'error') } },
  'the body is a busy answer': { own: { status: envelope(200, { state: 'unknown' }), body: envelope(503, null) } },
  'the body was not searched through the window': { own: { status: envelope(200, { state: 'unknown' }), body: envelope(404, null, { reason: 'not_found', checkedThroughBlock: END - 1 }) } },
  'the status was not searched through the window': { own: { status: envelope(404, { state: 'unknown', checkedThroughBlock: END - 1 }, { reason: 'not_found' }), body: envelope(404, null, { reason: 'not_found', checkedThroughBlock: END }) } },
  'the number cannot be read': { numbers: [null] },
  'the number is used while the proof runs': { numbers: [NONCE - 1, NONCE] },
  'the connection changes': { connections: ['TEST-1', 'TEST-2'] },
  'the history does not show who used the number': { numbers: [NONCE] },
  'the history shows the write itself': used({ history: { status: 'found', hash: HASH } }),
  'the other transaction is pending': used({ other: { ...other, status: { state: 'pending' } } }),
  'the other transaction failed': otherBody({ status: 'failed' }),
  'the other transaction has another number': otherBody({ content: { ...other.body.content, nonce: String(NONCE + 1) } }),
  'the other transaction has another sender': otherBody({ content: { ...other.body.content, from: `0x${'9'.repeat(64)}` } }),
  'the other transaction is not listed in its block': used({ listed: {} }),
  'the number is used and the write is pending': used({ own: { status: envelope(200, { state: 'pending' }), body: envelope(400, 'error') } }),
};
test('each missing, unclear or changed part of the proof keeps the write held', async () => {
  for (const [name, change] of Object.entries(HELD)) await assert.rejects(prove(node(change)), error => error.code === FATE_UNPROVEN && error.cause instanceof Error, name);
  for (const badClosing of [undefined, null, { number: CLOSING }, { number: CLOSING, hash: 'not-hex' }, { number: -1, hash: CLOSING_HASH }]) {
    await assert.rejects(prove(node(), { closingBlock: badClosing }), { code: FATE_UNPROVEN }, JSON.stringify(badClosing));
  }
  const failure = new Error('TEST-history unreadable'), unreadable = node(used());
  unreadable.reads.transactionAt = async () => { throw failure; };
  await assert.rejects(prove(unreadable), error => error === failure, 'an unreadable history keeps its own error');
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
  for (const height of [CLOSING + 1, CLOSING + 10, END]) {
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
