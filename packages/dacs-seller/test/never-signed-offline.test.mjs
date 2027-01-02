import test from 'node:test';
import assert from 'node:assert/strict';
import { closedCommitmentProof, createNeverSignedProof } from '../src/devnet-demo/never-signed-line.mjs';
import { scriptedChain, REFERENCE_BLOCK, WINDOW_BUILD, windowNetworkInfo } from './helpers/asked-line-world.mjs';
import { logicalToStorageProgramName } from '@kynesyslabs/dacs';
import { bindProofRoute } from '@kynesyslabs/dacs/substrate';
import { deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { windowProfiles } from '../../../test/rig/client-profile.mjs';
import { address, requestFor, sourceBinding } from './helpers/d5-policy-fixtures.mjs';

test('a never-signed line needs no new input and an asked line waits for the full window', async () => {
  const chain = scriptedChain({ head: REFERENCE_BLOCK + 11 });
  const path = import.meta.filename;
  const prove = createNeverSignedProof({ pins: sourceBinding, address, chain: chain.proof,
    journal: { entries: async () => [] }, stateLock: { path, held: () => true } });
  const line = { reservationId: 'offline', operationId: 'offline', request: requestFor(),
    referenceBlock: REFERENCE_BLOCK, walletAsked: false };
  assert.equal(await prove(line, path, []), null);
  assert.deepEqual(chain.reads, []);
  line.walletAsked = true;
  const held = await prove(line, path, []);
  assert.equal(held.reason, 'wallet-asked');
  assert.deepEqual(held.closingBlock, { number: chain.head, hash: chain.blockHash(chain.head), build: WINDOW_BUILD });
  await held.checkRoute();
  line.closingBlock = held.closingBlock;
  chain.head += 15;
  assert.equal((await prove(line, path, [])).reason, 'wallet-asked');
  chain.head++;
  const end = await prove(line, path, []);
  assert.equal(end.outcome, 'released');
  assert.equal(end.reason, 'never-executed');
  await end.checkRoute();
  chain.connectionId = 'replacement';
  await assert.rejects(end.checkRoute());
});

async function commitmentTurn(previous, pins = sourceBinding, rig) {
  const close = REFERENCE_BLOCK + 425;
  const chain = scriptedChain({ head: close + 16, number: 0, searched: true });
  const blocks = [];
  chain.identity = pins.chainIdentity;
  const info = { ...windowNetworkInfo(), chainId: rig?.chain.chainId ?? 1 };
  chain.answer = (message, data) => {
    if (message === 'getBlockByNumber') blocks.push(data.blockNumber);
    if (message === 'getNetworkInfo') return info;
  };
  if (rig) {
    const { commit, dirty } = rig.deployment.payload;
    Object.assign(info.nodeVersion, { commit, dirty });
    const local = Object.freeze({ endpoint: pins.endpoint, connectionId: chain.connectionId });
    const owner = bindProofRoute(() => local, pins.chainIdentity, async () => info);
    chain.proof.checkRoute = (signal, answer) => owner.checkRoute({ chainIdentity: pins.chainIdentity, signal }, answer);
  }
  const tx = { hash: 'ab'.repeat(32), content: { nonce: 1, reference_block: REFERENCE_BLOCK, data: ['storageProgram', {}] } };
  let saved;
  const result = await closedCommitmentProof({
    chain: chain.proof, pins, address, tx, sent: false,
    closingBlock: { number: close, hash: chain.blockHash(close), build: WINDOW_BUILD },
    checked: previous && JSON.parse(previous), checkpoint: async row => { saved = JSON.stringify(row); },
    save: async () => assert.fail('keep the original closing block'),
  });
  assert.equal(result.reason, 'reading confirmed blocks');
  assert.equal(result.proven, undefined);
  assert.equal(JSON.parse(saved).number, blocks.at(-1));
  assert.ok(!saved.includes(chain.connectionId));
  return { saved, blocks };
}

const commitmentRange = offset => Array.from({ length: offset ? 201 : 200 }, (_, i) => REFERENCE_BLOCK + offset + i);
test('a seller resumes a long ordinary commitment at its checked block on a new connection', async () => {
  const first = await commitmentTurn();
  assert.deepEqual(first.blocks, commitmentRange(0));
  const next = await commitmentTurn(first.saved);
  assert.deepEqual(next.blocks, commitmentRange(199));
});

test('the seller reads the commitment checkpoint written by e796241c', async () => {
  const close = '20d'.padStart(64, '0');
  const scope = JSON.stringify(['linked-v2', 'demos-devnet', 'd'.repeat(64), WINDOW_BUILD, 'ab'.repeat(32),
    100, null, 525, close, 525, close]);
  const migrated = await commitmentTurn(JSON.stringify({ scope, number: 299, hash: '12b'.padStart(64, '0') }));
  assert.deepEqual(migrated.blocks, [299, ...commitmentRange(0)]);
  const next = await commitmentTurn(migrated.saved);
  assert.deepEqual(next.blocks, commitmentRange(199));
});

// Turns over one long commitment on a node whose answers the test may change between or during turns.
function longCommitment(row) {
  const number = REFERENCE_BLOCK + 425, chain = scriptedChain({ head: number + 16, number: 0, searched: true });
  const world = { chain, row, blocks: [], unreadable: null, nodeVersion: windowNetworkInfo().nodeVersion,
    closing: { number, hash: chain.blockHash(number), build: WINDOW_BUILD } };
  chain.answer = (message, data) => {
    if (message === 'getNetworkInfo') return { ...windowNetworkInfo(), nodeVersion: world.nodeVersion };
    if (message !== 'getBlockByNumber') return undefined;
    world.blocks.push(data.blockNumber);
    if (data.blockNumber === world.unreadable) throw new Error('TEST-block-unreadable');
  };
  // Nothing stands at the commitment's address or under its name.
  const logicalAddress = 'dacs/TEST-long-commitment', programName = logicalToStorageProgramName(logicalAddress);
  const create = { storageAddress: deriveStorageAddress(address, programName, 1, ''), programName, metadata: { logicalAddress } };
  const { source } = chain.proof, answer = chain.answer;
  chain.answer = (message, data) => message === 'searchStoragePrograms' ? [] : answer(message, data);
  const proof = { ...chain.proof, source: { ...source, fetchImpl: async (url, options) =>
    new URL(url).pathname.startsWith('/storage-program/') ? Response.json({ success: false }, { status: 404 }) : source.fetchImpl(url, options) } };
  const tx = { hash: 'ab'.repeat(32), content: { nonce: 1, reference_block: REFERENCE_BLOCK, data: ['storageProgram', create] } };
  world.turn = () => {
    world.blocks = [];
    return closedCommitmentProof({ chain: proof, pins: sourceBinding, address, tx, sent: false, closingBlock: world.closing,
      checked: world.row && JSON.parse(JSON.stringify(world.row)), checkpoint: async value => { world.row = value; },
      save: async block => { world.closing = block; } });
  };
  // Reads on until the proof, and returns every block these turns read.
  world.finish = async () => {
    const read = new Set();
    let reason;
    for (let turns = 0; turns < 6; turns++) {
      const end = await world.turn();
      for (const block of world.blocks) read.add(block);
      if (end.proven) return read;
      reason = end.reason;
    }
    assert.fail('the window has no end: ' + reason);
  };
  return world;
}

test('a seller checkpoint of e796241c stays held and gives no credit while its reread is interrupted', async () => {
  const close = '20d'.padStart(64, '0');
  const scope = JSON.stringify(['linked-v2', 'demos-devnet', 'd'.repeat(64), WINDOW_BUILD, 'ab'.repeat(32), 100, null, 525, close, 525, close]);
  const old = { scope, number: 299, hash: '12b'.padStart(64, '0') }, w = longCommitment(old), { closing } = w;
  w.unreadable = 103;
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await w.turn()).proven, undefined);
    assert.deepEqual(w.blocks.slice(0, 2), [299, 100]);
    assert.deepEqual([w.row, w.closing], [old, closing]);
  }
  w.unreadable = null;
  const read = await w.finish();
  for (let number = 100; number <= 541; number++) assert.ok(read.has(number), 'missing block ' + number);
});

test('a node change inside a long commitment window frees nothing, and the new node reads the whole window', async () => {
  const w = longCommitment(undefined), commit = '6efbaae1d337adc89009955b59585dc25bee568a';
  w.nodeVersion = { version: '1.0.0-rc.33' };
  w.closing = { ...w.closing, build: WINDOW_BUILD.replace('1.0.0-rc.35@' + commit, '1.0.0-rc.33') };
  assert.equal((await w.turn()).proven, undefined);
  assert.equal(w.row.number, 299);
  w.nodeVersion = { version: '1.0.0-rc.35', commit, dirty: false };
  assert.equal((await w.turn()).proven, undefined);
  assert.deepEqual(w.closing, { number: 541, hash: w.chain.blockHash(541), build: WINDOW_BUILD.replace('1.0.0-rc.33', '1.0.0-rc.35@' + commit) });
  w.chain.head += 16;
  const read = await w.finish();
  for (let number = 100; number <= 557; number++) assert.ok(read.has(number), 'missing block ' + number);
});

test('the seller starts over on a different endpoint or chain', async () => {
  const { saved } = await commitmentTurn();
  for (const change of [{ endpoint: 'https://other.invalid/' }, { chainIdentity: 'a'.repeat(64) }]) {
    assert.deepEqual((await commitmentTurn(saved, { ...sourceBinding, ...change })).blocks, commitmentRange(0));
  }
});

test('the seller resumes on the same signed profile and starts over on a new profile hash', async t => {
  const { version, commit } = windowNetworkInfo().nodeVersion;
  const profile = await windowProfiles(t, sourceBinding.chainIdentity, { reportedVersion: version, commit });
  const turn = (saved, alternate) => profile(rig => commitmentTurn(saved,
    { ...sourceBinding, endpoint: rig.deployment.payload.endpoint }, rig), alternate);
  const first = await turn();
  assert.deepEqual(first.blocks, commitmentRange(0));
  assert.deepEqual((await turn(first.saved)).blocks, commitmentRange(199));
  assert.deepEqual((await turn(first.saved, true)).blocks, commitmentRange(0));
});
