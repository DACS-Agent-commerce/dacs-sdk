// The source read of all storage programs the node lists for one wallet: a whole list, or a refusal that decides nothing.
// The real transport and journal run against a scripted TEST node. No network, chain or funds.
import './helpers/transport-boundary.mjs'; // first: it installs the purchase-admission hook before any source module loads
import assert from 'node:assert/strict';
import test from 'node:test';
const { jsonResponse, ok, sourceReadWorld } = await import('./helpers/source-read-world.mjs');

const OWNER = `0x${'a'.repeat(64)}`, STRANGER = `0x${'b'.repeat(64)}`, MESSAGE = 'getStorageProgramsByOwner';
const PAGE = 50, MOST = 1000;
const at = index => `stor-${index.toString(16).padStart(40, '0')}`;
const program = (index, more = {}) => ({ storageAddress: at(index), programName: `TEST-${index}`, encoding: 'json', sizeBytes: 748, ...more });
const list = count => Array.from({ length: count }, (_, index) => program(index));

// A node that lists `programs` of the asked owner, page by page; `page(rows, data)` may change one answer.
function world(t, programs, page = rows => jsonResponse(JSON.stringify(ok(rows)))) {
  const w = sourceReadWorld(t), asked = [];
  w.node.intercept = row => {
    const call = row.body?.params?.[0];
    if (call?.message !== MESSAGE) return undefined;
    asked.push(call.data);
    return page(programs.slice(call.data.offset, call.data.offset + call.data.limit), call.data);
  };
  return { ...w, asked, read: (data = { owner: OWNER }, options) => w.transport.readRpc('/', { method: 'nodeCall', params: [{ message: MESSAGE, data }] }, options) };
}
const UNDECIDED = { code: 'indeterminate' };

test('the programs of one wallet are read page by page until an empty page, and answered as one list', async t => {
  for (const count of [0, 3, PAGE, 120]) {
    const programs = list(count), w = world(t, programs);
    const answer = await w.read({ owner: OWNER, known: programs.slice(0, 2).map(({ storageAddress }) => storageAddress) });
    assert.equal(answer.result, 200);
    assert.deepEqual(answer.response, programs);
    const offsets = count ? [...Array.from({ length: Math.max(1, Math.ceil((count - 1) / (PAGE - 1))) }, (_, page) => page * (PAGE - 1)), count - 1, count] : [0];
    assert.deepEqual(w.asked, offsets.map(offset => ({ owner: OWNER, limit: PAGE, offset })));
  }
});

test('a node that gives shorter pages than asked is read to its end', async t => {
  const programs = list(45), w = world(t, programs, rows => jsonResponse(JSON.stringify(ok(rows.slice(0, 20)))));
  assert.deepEqual((await w.read()).response, programs);
  assert.deepEqual(w.asked.map(({ offset }) => offset), [0, 19, 38, 44, 45]);
});

test('a wallet with as many programs as are read is answered, and one with more is undecided', async t => {
  assert.equal((await world(t, list(MOST)).read()).response.length, MOST);
  const w = world(t, list(MOST + 1));
  await assert.rejects(w.read(), UNDECIDED);
  assert.equal(w.asked.length, MOST / PAGE + 1);
});

for (const [name, page, data] of [
  ['an entry names another owner', rows => jsonResponse(JSON.stringify(ok(rows.map((row, index) => ({ ...row, owner: index === 1 ? STRANGER : OWNER })))))],
  ['an entry has no readable address', rows => jsonResponse(JSON.stringify(ok(rows.map((row, index) => (index === 1 ? { ...row, storageAddress: 'stor-1' } : row)))))],
  ['an entry has no name', rows => jsonResponse(JSON.stringify(ok(rows.map(row => ({ ...row, programName: undefined })))))],
  ['an entry is no record', () => jsonResponse(JSON.stringify(ok([null])))],
  ['a program is listed twice', () => jsonResponse(JSON.stringify(ok([program(0), program(1)])))],
  ['a page is longer than asked', () => jsonResponse(JSON.stringify(ok(list(PAGE + 1))))],
  ['the answer is no list', () => jsonResponse(JSON.stringify(ok({ programs: [] })))],
  ['the node refuses the read', () => jsonResponse(JSON.stringify({ result: 400, response: 'TEST-refused', require_reply: false, extra: null }))],
  ['the read fails', () => { throw new Error('TEST-read-failed'); }],
  ['a later page fails', (rows, { offset }) => { if (offset > 0) throw new Error('TEST-read-failed'); return jsonResponse(JSON.stringify(ok(rows))); }],
  ['a known program is not listed', undefined, { owner: OWNER, known: [at(0), at(7)] }],
]) {
  test(`the programs of a wallet are undecided when ${name}`, async t => {
    const w = world(t, list(3), page);
    await assert.rejects(w.read(data), UNDECIDED);
  });
}

test('the byte limit of the read counts for all pages together', async t => {
  const programs = list(120), bytes = Buffer.byteLength(JSON.stringify(ok(programs.slice(0, PAGE))));
  const w = world(t, programs);
  await assert.rejects(w.read({ owner: OWNER }, { maxBytes: bytes + 1000 }), UNDECIDED);
  assert.equal(w.asked.length, 2);
  assert.equal((await w.read({ owner: OWNER }, { maxBytes: bytes * 4 })).response.length, 120);
});

test('a read the caller ends rejects with the caller\'s reason', async t => {
  const controller = new AbortController(), reason = new Error('TEST-ended');
  const w = world(t, list(3), rows => { controller.abort(reason); return jsonResponse(JSON.stringify(ok(rows))); });
  await assert.rejects(w.read({ owner: OWNER }, { signal: controller.signal }), error => error === reason);
});

test('a read that names no wallet, pages itself or names a malformed known program asks nothing', async t => {
  const w = world(t, list(3));
  for (const data of [undefined, null, {}, { owner: 'TEST' }, { owner: OWNER, limit: 10 }, { owner: OWNER, offset: 50 }, { owner: OWNER, known: at(0) }, { owner: OWNER, known: ['stor-1'] },
    { owner: OWNER, known: list(MOST + 1).map(({ storageAddress }) => storageAddress) }]) {
    await assert.rejects(w.read(data === undefined ? null : data), { code: 'invalid_params' }, JSON.stringify(data)?.slice(0, 80));
  }
  assert.deepEqual(w.asked, []);
});

test('the byte budget counts the original JSON of every owner page', async t => {
  const programs = list(1);
  const encode = rows => JSON.stringify(ok(rows)) + ' '.repeat(128);
  const w = world(t, programs, rows => jsonResponse(encode(rows)));
  const size = 2 * Buffer.byteLength(encode(programs)) + Buffer.byteLength(encode([]));
  await assert.rejects(w.read({ owner: OWNER }, { maxBytes: size - 1 }), UNDECIDED);
  assert.deepEqual((await w.read({ owner: OWNER }, { maxBytes: size })).response, programs);
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('a second order reads the name index during a 21-page scan on the real source lock', async t => {
  const w = sourceReadWorld(t), programs = list(MOST), first = deferred(), requests = [];
  w.node.intercept = async row => {
    const { message, data } = row.body?.params[0] ?? {};
    if (message === 'searchStoragePrograms') {
      requests.push(data.query);
      return Response.json(ok([]));
    }
    if (message !== MESSAGE) return;
    requests.push(data.offset);
    first.resolve();
    await new Promise(resolve => setTimeout(resolve, 105));
    return Response.json(ok(programs.slice(data.offset, data.offset + data.limit)));
  };
  const read = (message, data) => w.transport.readRpc('/', { method: 'nodeCall', params: [{ message, data }] });
  const scan = read(MESSAGE, { owner: OWNER });
  await first.promise;
  assert.ok(w.journal.inspectLocks().some(lock => lock.key === w.lockKey));
  const start = performance.now();
  const next = await read('searchStoragePrograms', { query: 'second-order', options: { exactMatch: true, offset: 0, limit: 50 } });
  assert.deepEqual(next.response, []);
  assert.ok(performance.now() - start < 2000);
  assert.ok(requests.length < 22);
  assert.equal((await scan).response.length, MOST);
  assert.deepEqual(requests.filter(Number.isInteger), [...Array.from({ length: 21 }, (_, i) => i * (PAGE - 1)), MOST - 1, MOST]);
  assert.equal(requests.filter(value => value === 'second-order').length, 1);
  assert.ok(performance.now() - start > 2000);
});

for (const extra of [{ more: true }, { next: 1 }, { extra: 'partial' }, { require_reply: true }]) {
  test('unexpected owner page metadata holds ' + JSON.stringify(extra), async t => {
    const w = world(t, [], () => Response.json({ ...ok([]), ...extra }));
    await assert.rejects(w.read(), UNDECIDED);
    assert.equal(w.asked.length, 1);
  });
}
