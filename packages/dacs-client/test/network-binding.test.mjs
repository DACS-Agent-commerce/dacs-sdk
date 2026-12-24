import test from 'node:test';
import assert from 'node:assert/strict';
import { bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { createAuthorityFixture } from './fixtures/tp1-authority-reader.mjs';
import { shared, native, captured, record, local, ownLocal, hash, envelope, expected, NOW } from './helpers/chain-identity-fixture.mjs';
// Loaded after the admission hook, so the effect boundary under test sees the admission double.
const { deferred } = await import('./helpers/source-read-world.mjs');
const { createDemosNetworkBinder } = await import('../src/dacs/network-binding.mjs');
const { createHeldTransportFacade } = await import('../src/wallet/node-wallet-session.mjs');

test('the string-zero genesis is cross-checked against block one and the approved pin in the shared reader, the constructed held transport facade and native strict recovery', async t => {
  await t.test('documented fallback binds the recorded two-field genesis and uses typed heights', async () => {
    const h = shared();
    assert.equal((await h.binder.bind()).chainIdentity, record.chainIdentity);
    assert.deepEqual(h.heights, [0, '0', 1]);
  });
  const mutations = [
    ['hash', g => { g.response.hash = hash('TEST-other-genesis'); }, 'conflicting_identity'],
    ['number', g => { g.response.number = '0'; }, 'wrong_block'],
    ['status added', g => { g.response.status = 'confirmed'; }, 'malformed_observation'],
    ['missing hash', g => { delete g.response.hash; }, 'malformed_observation'],
    ['extra field', g => { g.response.genesisHash = g.response.hash; }, 'malformed_observation'],
    ['non-200', g => { g.result = 400; }, 'unavailable'],
    ['reply required', g => { g.require_reply = true; }, 'malformed_observation'],
    ['extra text', g => { g.extra = null; }, 'malformed_observation'],
    ['envelope field', g => { g.extraField = false; }, 'malformed_observation'],
    ['envelope missing', g => { delete g.require_reply; }, 'malformed_observation'],
    ['unavailable', g => { g.response = 'error'; }, 'malformed_observation'],
  ];
  await t.test('matching genesis and predecessor on an unapproved chain refuse', async () => {
    const wrong = hash('TEST-unapproved-chain');
    const h = shared({ answers: ['error', envelope({ number: 0, hash: wrong }), envelope({ number: 1, status: 'confirmed', hash: hash('TEST-unapproved-one'), content: { previousHash: wrong } })] });
    await assert.rejects(h.binder.bind(), { code: 'identity_mismatch' });
    assert.deepEqual(h.heights, [0, '0', 1]);
  });
  for (const [name, value] of [['null', null], ['non-200', { result: 503, response: 'error' }], ['unconfirmed', { number: 0, hash: record.chainIdentity }]]) await t.test(`a malformed or refused numeric zero never enables fallback: ${name}`, async () => {
    const h = shared({ answers: [value] });
    await assert.rejects(h.binder.bind());
    assert.deepEqual(h.heights, [0]);
  });
  for (const [name, change, code] of mutations) await t.test(`genesis ${name} refuses in shared, composed and strict readers`, async t => {
    const genesis = structuredClone(captured.genesis); change(genesis);
    const direct = shared({ answers: ['error', genesis] });
    await assert.rejects(direct.binder.bind(), { code });
    const h = native(t), binding = await h.transport.observeBinding();
    h.replies.set('0', genesis);
    await assert.rejects(h.transport.observeBinding());
    assert.equal(await h.recover(binding), false);
    assert.equal(h.effects(), 0);
  });
  await t.test('recorded captures bind through the held client facade and strict storage recovery with synthetic block two', async t => {
    const h = native(t), authority = createAuthorityFixture();
    const binding = await bindTp1Profile({ record, local: ownLocal, readAuthority: authority.read });
    const composed = createHeldTransportFacade({ admission: { binding, currentLocal: () => ownLocal }, transport: h.transport });
    const observation = await composed.observeBinding();
    assert.equal(observation.chainIdentity, record.chainIdentity);
    assert.deepEqual(h.heights, [0, '0', 1, 2]);
    assert.equal(await h.recover(observation), true, 'strict reader reached the absence check after binding');
    assert.deepEqual(h.heights, [0, '0', 1, 2]);
    assert.equal(h.effects(), 0);
  });
  for (const [name, change] of [
    ['unconfirmed block one', h => { h.replies.get(1).response.status = 'pending'; }],
    ['block-one predecessor', h => { h.replies.get(1).response.content.previousHash = hash('TEST-wrong-predecessor'); }],
    ['block-two predecessor', h => { h.replies.get(2).response.content.previousHash = record.chainIdentity; }],
    ['block-two reviewed hash', h => { h.replies.get(2).response.hash = hash('TEST-wrong-block-two'); }],
    ['block-two field set', h => { delete h.replies.get(2).response.hash; }],
  ]) await t.test(`${name} refuses through native composition and strict recovery`, async t => {
    const h = native(t), binding = await h.transport.observeBinding(); change(h);
    await assert.rejects(h.transport.observeBinding());
    assert.equal(await h.recover(binding), false);
    assert.equal(h.effects(), 0);
  });
  await t.test('ordinary strict block schema remains exact', async t => {
    const h = native(t), binding = await h.transport.observeBinding();
    delete h.replies.get(2).response.attrs;
    assert.equal(await h.recover(binding), false);
    assert.equal(h.effects(), 0);
  });
  for (const stage of ['context', 0, '0', 1]) await t.test(`context or block read timeout keeps its cause: ${typeof stage}:${stage}`, async () => {
    const cause = Object.assign(new Error('TEST-reader-timeout'), { code: 'ETIMEDOUT' });
    const h = shared({ getContext: () => { if (stage === 'context') throw cause; return { ...local }; },
      getBlock: height => { if (height === stage) throw cause; return height === 0 ? 'error' : captured.genesis; } });
    await assert.rejects(h.binder.bind(), error => error.code === 'unavailable' && error.cause === cause);
  });
  await t.test('one aggregate deadline includes the string-zero read', async t => {
    let elapsed = 0;
    t.mock.method(performance, 'now', () => elapsed);
    const h = shared({ timeoutMs: 10, getBlock: height => {
      elapsed += 4;
      return height === 0 ? 'error' : height === '0' ? captured.genesis : envelope({ number: 1, status: 'confirmed' });
    } });
    await assert.rejects(h.binder.bind(), error => error.code === 'unavailable' && error.cause?.code === 'unavailable');
    assert.deepEqual(h.heights, [0, '0', 1]);
  });
  await t.test('a stalled read times out without an eventual observation', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    const h = shared({ getBlock: () => { started(); return new Promise(() => {}); } });
    const assertion = assert.rejects(h.binder.bind(), error => error.code === 'unavailable' && error.cause?.code === 'unavailable');
    await ready; t.mock.timers.tick(10_000); await assertion;
  });
  for (const [name, value] of [['bytes', ' '.repeat(4 * 1024 * 1024 + 1)], ['list', envelope(Array(10_001).fill(0))]]) await t.test(`oversized genesis ${name} refuses without effects`, async t => {
    const h = native(t); h.replies.set('0', value);
    await assert.rejects(h.transport.observeBinding());
    assert.equal(h.effects(), 0);
  });
});

test('the node-wallet demosNetworkBindingId is the binder\'s own binding id function and names the id a bound record carries', async () => {
  const { bindingId } = await import('../src/dacs/network-binding.mjs');
  const { demosNetworkBindingId } = await import('@kynesyslabs/dacs-client/node-wallet');
  assert.equal(demosNetworkBindingId, bindingId);
  const blockZero = { number: 0, status: 'confirmed', hash: record.chainIdentity, content: {} };
  const bound = await createDemosNetworkBinder({ expected, now: () => NOW, reader: { getContext: () => ({ ...local }),
    getBlockByNumber: async () => ({ value: structuredClone(blockZero), context: { ...local }, observedAt: NOW, fromCache: false, redirected: false }) } }).bind();
  assert.equal(bound.bindingId, demosNetworkBindingId(expected));
  assert.equal(demosNetworkBindingId({ ...expected, endpoint: 'https://other-node.example.invalid/' }) === bound.bindingId, false, 'the endpoint is bound');
});

test('overlapping observations on one binder each finish, and only an exclusive binder refuses the second with binding_busy', async () => {
  const blockZero = { number: 0, status: 'confirmed', hash: record.chainIdentity, content: {} };
  const binderOver = (gate, exclusive) => createDemosNetworkBinder({ expected, now: () => NOW, exclusive, reader: {
    getContext: () => ({ ...local }),
    async getBlockByNumber() { await gate.promise; return { value: structuredClone(blockZero), context: { ...local }, observedAt: NOW, fromCache: false, redirected: false }; },
  } });
  const open = deferred(), overlapping = binderOver(open, false), pair = [overlapping.bind(), overlapping.bind()];
  open.resolve();
  const [first, second] = await Promise.all(pair);
  assert.equal(first.chainIdentity, record.chainIdentity);
  assert.equal(second.chainIdentity, record.chainIdentity);
  const held = deferred(), exclusive = binderOver(held, true), running = exclusive.bind();
  await assert.rejects(exclusive.bind(), { code: 'binding_busy' });
  held.resolve();
  assert.equal((await running).chainIdentity, record.chainIdentity);
});
