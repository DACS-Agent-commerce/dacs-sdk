// Plan through the real pinned transport against public fixture data. The node only observes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDevnetAgreementTransport } from '../src/wallet/devnet-native-transport.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../src/dacs/demos-sr2-adapter.mjs';
import { readOnlyBoundary } from './helpers/read-only-boundary.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/sr2-public-creates.json', import.meta.url)));
const { pins, owner, logical, artifact } = fixture, writer = 'did:demos:agent:' + owner.slice(2);
const programName = fixture.valid.content.data[1].programName;
const row = n => ({ storageAddress: 'stor-' + n.toString(16).padStart(40, '0'), programName: 'other-' + n, owner });
const stranger = { ...row(100), programName, owner: '0x' + '33'.repeat(32) };
const page = response => Response.json({ result: 200, response });

function world(t, { count = 0, index = [stranger], get, list, search, release } = {}) {
  const calls = [], gets = [], journal = createInMemoryDemosSr2Journal();
  const programs = Array.from({ length: count }, (_, n) => row(n + 1000));
  const context = { network: pins.network, endpoint: pins.endpoint, transportAuthority: pins.transportAuthority, connectionId: 'TEST-connection' };
  const now = () => 1790000020000;
  let writes = 0;
  const source = createDevnetAgreementTransport({
    boundary: readOnlyBoundary, expected: pins, now,
    journal: { get: async () => null, entries: async () => [], put: async () => { writes++; }, withWalletLock: (_key, fn) => fn() },
    transportOwner: { getContext: () => context, acquireConnectionFence: () => ({ context, release() { release?.(calls.at(-1)?.message, context); } }) },
    fetchImpl: async (url, options) => {
      if (!options.body) {
        const address = new URL(url).pathname.split('/').at(-1);
        gets.push(address);
        return get ? get(address, context) : Response.json({}, { status: 500 });
      }
      const { message, data } = JSON.parse(options.body).params[0];
      calls.push({ message, data });
      if (message === 'getBlockByNumber') return page({ number: 0, status: 'confirmed', hash: pins.chainIdentity, content: {} });
      if (message === 'getStorageProgramsByOwner') return list ? list(data, context) : page(programs.slice(data.offset, data.offset + data.limit));
      if (message === 'searchStoragePrograms') return search ? search(data) : page(index.slice(data.options.offset, data.options.offset + data.options.limit));
      if (message === 'getAddressNonce') return page(0);
      writes++;
      throw new Error('unexpected RPC ' + message);
    },
  });
  t.after(() => source.close());
  const open = () => createDemosSr2Adapter({ rpcUrl: pins.endpoint, sourceCapability: source, journal, now });
  let adapter = open();
  return { calls, gets, writes: () => writes, restart: () => { adapter = open(); },
    reads: name => calls.filter(c => c.message === name).map(c => c.data),
    plan: () => adapter.planWrite({ logicalAddress: logical, artifact: structuredClone(artifact), writer, artifactKind: 'Agreement' }) };
}

for (const count of [10, 1000]) test('clean buyer plan keeps the original five requests with ' + count + ' programs', async t => {
  const w = world(t, { count, index: [] });
  assert.equal((await w.plan()).stage, 'prepared');
  assert.deepEqual(w.calls.map(c => c.message), ['getBlockByNumber', 'getBlockByNumber', 'searchStoragePrograms', 'getBlockByNumber', 'getAddressNonce']);
  assert.deepEqual(w.gets, []);
  assert.equal(w.writes(), 0);
});

for (const mode of ['HTTP 500', 'unreadable', 'oversized', 'readable']) test('50 + 169 buyer plan past a foreign namesake, ' + mode, async t => {
  assert.notEqual(stranger.owner, owner);
  const get = {
    readable: () => Response.json({ ...stranger, success: true, data: artifact }),
    unreadable: () => Response.json({ success: false }),
    oversized: () => new Response(null, { headers: { 'content-length': '5000000', 'content-type': 'application/json' } }),
  }[mode];
  const w = world(t, { get });
  assert.equal((await w.plan()).stage, 'prepared');
  await w.plan();
  w.restart();
  assert.equal((await w.plan()).stage, 'prepared');
  assert.deepEqual(w.reads('getStorageProgramsByOwner'), mode === 'readable' ? [] : [{ owner, limit: 50, offset: 0 }]);
  assert.equal(w.reads('searchStoragePrograms').length, 1);
  assert.deepEqual(w.gets, [stranger.storageAddress]);
  assert.equal(w.reads('getAddressNonce').length, 1);
  assert.equal(w.writes(), 0);
});

test('400 distinct namesakes use the complete wallet list without opening unrelated programs', async t => {
  const index = Array.from({ length: 400 }, (_, n) => ({ storageAddress: row(n).storageAddress, programName }));
  const w = world(t, { index, count: 101 });
  assert.equal((await w.plan()).stage, 'prepared');
  assert.equal(w.reads('searchStoragePrograms').length, 8);
  assert.deepEqual(w.reads('getStorageProgramsByOwner').map(data => data.offset), [0, 49, 98, 100, 101]);
  assert.deepEqual(w.gets, []);
  assert.equal(w.reads('getAddressNonce').length, 1);
});

for (const [label, options, pages, gets] of [
  ['name refusal', { search: () => Response.json({ result: 500, response: null }) }, 0, 0],
  ['bad name page', { search: () => page([{}]) }, 0, 0],
  ['name connection lost', { search: () => { throw new Error('offline'); } }, 0, 0],
  ['GET connection lost', { get: () => { throw new Error('offline'); } }, 0, 1],
  ['GET timeout', { get: () => { throw new DOMException('late', 'TimeoutError'); } }, 0, 1],
  ['unreadable own reply', { get: () => Response.json({ owner, success: false }) }, 0, 1],
  ['own index claim', { index: [{ ...stranger, owner }] }, 0, 1],
  // The first row proves the failed address is ours. No further page or GET can settle it.
  ['own address listed', { list: data => page(data.offset ? [] : [{ ...stranger, owner }]) }, 1, 1],
  ['owner list refusal', { list: () => Response.json({ result: 500 }) }, 1, 1],
  ['incomplete list', { list: data => data.offset ? Response.json({ result: 500 }) : page([row(2)]) }, 2, 1],
  ['repeated row', { list: () => page([row(1)]) }, 2, 1],
  ['wrong owner', { list: () => page([stranger]) }, 1, 1],
  ['changed connection', { list: (data, context) => { context.connectionId = 'other'; return page([]); } }, 1, 1],
  ['foreign reply to listed own match', {
    list: data => page(data.offset ? [] : [{ ...row(1), programName }]),
    get: address => address === stranger.storageAddress ? Response.json({}) : Response.json({ ...stranger, storageAddress: address, success: true }),
  }, 2, 2],
]) test('no buyer plan on ' + label, async t => {
  const w = world(t, options);
  await assert.rejects(w.plan());
  assert.equal(w.reads('searchStoragePrograms').length, 1);
  assert.deepEqual(w.reads('getStorageProgramsByOwner'), (label === 'repeated row' ? [0, 0, 1, 0, 0, 1] : pages === 2 ? [0, 0, 1] : pages ? [0] : []).map(offset => ({ owner, limit: 50, offset })));
  assert.equal(w.gets.length, gets);
  assert.equal(w.reads('getAddressNonce').length, 0);
  assert.equal(w.writes(), 0);
});

test('a removal before the next page cannot hide the unreadable program or save a plan', async t => {
  const rows = [...Array.from({ length: 50 }, (_, n) => row(n)), { ...stranger, owner }];
  const w = world(t, { list: ({ offset, limit }) => page((offset ? rows.slice(1) : rows).slice(offset, offset + limit)) });
  for (let attempt = 1; attempt <= 2; attempt++) {
    await assert.rejects(w.plan(), { code: 'indeterminate' });
    assert.equal(w.reads('searchStoragePrograms').length, attempt);
    assert.deepEqual(w.reads('getStorageProgramsByOwner').map(data => data.offset), Array(attempt).fill([0, 49, 0, 49]).flat());
    assert.equal(w.reads('getAddressNonce').length, 0);
    w.restart();
  }
});

for (const [label, pages, offsets] of [
  ['a changed field at the boundary', [[row(1), row(2)], [{ ...row(2), programName: 'changed' }]], [0, 1]],
  ['an early empty page', [[row(1), row(2)], []], [0, 1]],
  ['a nonempty end', [[row(1), row(2)], [row(2)], [row(3)]], [0, 1, 2]],
]) test('restart once after ' + label + ' and use only a complete second list', async t => {
  for (const stable of [true, false]) {
    const replies = [...pages, ...(stable ? [[row(4), row(5)], [row(5)], []] : pages)];
    const w = world(t, { list: () => page(replies.shift()) });
    if (stable) assert.equal((await w.plan()).stage, 'prepared');
    else await assert.rejects(w.plan(), { code: 'indeterminate' });
    assert.deepEqual(w.reads('getStorageProgramsByOwner').map(data => data.offset), [...offsets, ...(stable ? [0, 1, 2] : offsets)]);
    assert.equal(w.reads('getAddressNonce').length, Number(stable));
  }
});

test('one thousand stable rows fit with overlap, the next row holds', async t => {
  for (const count of [1000, 1001]) {
    const w = world(t, { count });
    if (count === 1000) assert.equal((await w.plan()).stage, 'prepared');
    else await assert.rejects(w.plan());
    const offsets = Array.from({ length: 21 }, (_, n) => n * 49);
    if (count === 1000) offsets.push(999, 1000);
    assert.deepEqual(w.reads('getStorageProgramsByOwner').map(data => data.offset), offsets);
  }
});

for (const after of ['searchStoragePrograms', 'getStorageProgramsByOwner']) {
  test('a reconnect on release after ' + after + ' requires another lookup before planning', async t => {
    const w = world(t, {
      index: after === 'searchStoragePrograms' ? [] : [stranger],
      release(message, context) { if (message === after) context.connectionId = 'TEST-reconnected'; },
    });
    await assert.rejects(w.plan(), { code: 'indeterminate' });
    assert.equal(w.reads('getAddressNonce').length, 0);
    w.restart();
    assert.equal((await w.plan()).stage, 'prepared');
    assert.equal(w.reads('searchStoragePrograms').length, 2);
    assert.equal(w.reads('getStorageProgramsByOwner').length, after === 'searchStoragePrograms' ? 0 : 2);
    assert.equal(w.reads('getAddressNonce').length, 1);
    assert.equal(w.writes(), 0);
  });
}
