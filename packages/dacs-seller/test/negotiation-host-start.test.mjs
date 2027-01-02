import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();

// This process alone has a provisioned test relay. No socket leaves loopback.
const relay = { origin: 'wss://relay.example.invalid', nodeKey: 'ab'.repeat(32), l2psUid: 'dacs-p2-testnet' };
const negotiation = { relay, settings: { answerMode: 'ask' }, maxOpenTalks: 2, maxOpenPerBuyer: 1 };
const hook = registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!url.endsWith('/dist/wire/talkRelay.js')) return result;
    const source = Buffer.from(result.source).toString();
    const empty = 'export const installedRelays = deepFreeze([]);';
    assert.ok(source.includes(empty));
    return { ...result, source: source.replace(empty, 'export const installedRelays = deepFreeze([{ chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, chainId: 1, relay: ' + JSON.stringify(relay) + ' }]);') };
  },
});
const { ARTIFACT_SEPARATORS, signComponentArtifact } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS, installedRelays } = await import('@kynesyslabs/dacs/wire');
hook.deregister();
const { contextHostFixture } = await import('./helpers/host-context-client.mjs');
const { NOW, seller } = await import('./helpers/protocol-fixture.mjs');
const { fetchAsHost } = await import('./helpers/listener-host.mjs');
const { band } = await import('./helpers/range-listing.mjs');
const { createTalkStore } = await import('../src/dacs/negotiation/store.mjs');
const { createTalkReservations } = await import('../src/dacs/negotiation/reservations.mjs');
const { binding, clear, ok, request } = await import('./helpers/negotiation-places.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');

async function range(f) {
  const draft = structuredClone(f.config.listing);
  delete draft.signature;
  const { maxTurns, timeoutSec, rfqInitiator, ...price } = band();
  draft.pricing = { kind: 'negotiable', ...price };
  draft.pipeline[0] = { kind: 'negotiate-rfq', parameters: { maxTurns, timeoutSec, rfqInitiator } };
  draft.terms.deadlineSecAfterCommit = 21600;
  return signComponentArtifact(draft, ARTIFACT_SEPARATORS.Listing, { signer: seller.claim, algorithm: 'ed25519', sign: seller.signBytes });
}

const post = (host, method = 'POST') => fetchAsHost()(host.url + DACS_SELLER_HTTP_PATHS.entry,
  { method, headers: { 'content-type': 'application/json' }, ...(method === 'POST' && { body: '{}' }) });

test('fixed seller ignores negotiation, has no talk files or entry, and can restart', async t => {
  const f = await contextHostFixture(t);
  for (const options of [{}, { negotiation, negotiationPorts: () => assert.fail('fixed seller opened talks') }]) {
    const host = await f.start(options);
    assert.equal((await post(host)).status, 404);
    assert.equal(existsSync(join(f.dataDirectory, 'seller', 'negotiation')), false);
    await host.close();
  }
});

const unavailable = () => ({ ok: false, code: 'runtime' });
const ports = {
  inspect: () => ok(clear), readBinding: unavailable, cleanup: () => 'negotiate-failed',
  read: () => null, current: unavailable, authorize: unavailable,
  act: unavailable, resume: unavailable, processJob: unavailable, connectSocket: unavailable,
};

test('a configured range owns the worker from listen through drain and releases the lease', async t => {
  assert.deepEqual(installedRelays.map(row => row.relay), [relay]);
  const f = await contextHostFixture(t);
  const listing = await range(f);
  await assert.rejects(f.start({ listing }), /price talk is needed/);
  assert.equal(existsSync(join(f.dataDirectory, 'seller', 'negotiation')), false);
  const events = [];
  const negotiationPorts = () => ({ ...ports, connectSocket: async target => {
    events.push(target);
    return ok({ close: () => events.push('closed') });
  } });
  for (let n = 0; n < 2; n++) {
    const host = await f.start({ listing, negotiation, negotiationPorts });
    await wait(0);
    assert.deepEqual(events.splice(0), [{ account: seller.claim.split(":").at(-1), nodeKey: relay.nodeKey, subnet: relay.l2psUid }]);
    assert.ok(existsSync(join(f.dataDirectory, 'seller', 'negotiation', 'integrity.key')));
    await host.drain();
    await Promise.all([host.close(), host.close()]);
    assert.deepEqual(events.splice(0), ['closed']);
  }
});

test('restart resumes two durable jobs independently, drains their writers and admits the next job', { timeout: 120000 }, async t => {
  const f = await contextHostFixture(t);
  const listing = await range(f);
  const first = await f.start({ listing, negotiation });
  await first.close();
  const { talk } = await createTalkStore(f);
  const rows = [1, 2, 3].map(n => ({ ...request(n), seller: seller.claim, listingPin: listingPin(listing) }));
  const readBinding = input => ok({ ...binding(input), session: { id: input.jobId, expiresAt: NOW + 7200000 } });
  t.mock.getter(performance, 'timeOrigin', () => NOW);
  let proved = false;
  const inspect = row => ok({ ...clear, ...(proved && row.jobId === rows[0].jobId && { terminalCause: 'aborted' }) });
  const places = createTalkReservations(() => null, { ...ports, ...negotiation, listing, inspect, readBinding, talk, now: () => NOW, settingsRevision: 'initial' });
  for (const row of rows.slice(0, 2)) assert.ok((await places.reserve(row)).ok);
  assert.equal((await places.reserve(rows[2])).code, 'busy');
  const ended = new Set();
  for (let turn = 0; turn < 2; turn++) {
    const work = new Set(), both = Promise.withResolvers(), release = Promise.withResolvers();
    const negotiationPorts = ({ talk }) => ({
      ...ports, readBinding,
      inspect: row => ok({ ...clear, ...(ended.has(row.jobId) && { terminalCause: 'aborted' }) }),
      async processJob(id, event, signal) {
        const { record } = await talk.load('seller', id);
        if (record.terminalCause) return;
        work.add(id);
        if (work.size === 2) both.resolve();
        await release.promise;
        assert.ok(signal.aborted);
        work.delete(id);
      },
    });
    const host = await f.start({ listing, negotiation, negotiationPorts });
    try {
      await both.promise;
      assert.deepEqual(work, new Set(rows.slice(0, 2).map(row => row.jobId)));
      await host.drain();
      const closing = host.close();
      await wait(20);
      await assert.rejects(f.start({ listing, negotiation, negotiationPorts }), /lock/);
      release.resolve();
      await closing;
      assert.equal(work.size, 0);
    } finally { release.resolve(); await host.close(); }
  }
  ended.add(rows[0].jobId);
  const next = await f.start({ listing, negotiation, negotiationPorts: () => ({
    ...ports, inspect: row => ok({ ...clear, ...(ended.has(row.jobId) && { terminalCause: 'aborted' }) }),
  }) });
  await next.close();
  assert.equal((await talk.load('seller', rows[0].jobId)).record.terminalCause, 'aborted');
  assert.equal((await places.reserve(rows[2])).code, 'busy', 'an end without matching proof still holds the place');
  proved = true;
  assert.ok((await places.reserve(rows[2])).ok);
  assert.equal((await places.sweep()).value.used, 2);
});

test('range HTTP mounts only the exact signed entry POST and refuses replay and public proposal', async t => {
  const f = await contextHostFixture(t);
  const listing = await range(f);
  const host = await f.start({ listing, negotiation });
  assert.equal((await post(host, 'GET')).status, 405);
  const unsigned = await post(host);
  assert.equal(unsigned.status, 401, await unsigned.text());
  const request = (path, extra = {}) => fetchAsHost()(host.url + path, { method: 'POST',
    headers: { 'content-type': 'application/json', ...extra }, body: '{}' });
  for (const path of [DACS_SELLER_HTTP_PATHS.entry + '?extra', DACS_SELLER_HTTP_PATHS.proposals, DACS_SELLER_HTTP_PATHS.commitmentSignature]) {
    assert.equal((await request(path)).status, 404);
  }
  assert.equal((await request(DACS_SELLER_HTTP_PATHS.entry, { 'x-dacs-replay-only': '1' })).status, 403);
  await host.close();
});

test('delegated range HTTP requires a dispatched command on entry before and after restart', async t => {
  const { startSellerHost } = await import('../src/host.mjs');
  const f = await contextHostFixture(t, { startHost: options => startSellerHost({ ...options,
    delegatedSessions: { encryptionKey: new Uint8Array(32).fill(5) } }) });
  const listing = await range(f);
  for (let i = 0; i < 2; i++) {
    const host = await f.start({ listing, negotiation });
    const answer = await post(host);
    assert.equal(answer.status, 403);
    assert.equal((await answer.json()).error, 'seller_session_identity_required');
    await host.close();
  }
});

test('a bad private price or a mismatched pin refuses before opening talk ports or retaining the lease', async t => {
  const f = await contextHostFixture(t);
  const listing = await range(f);
  for (const change of [{ settings: { answerMode: 'rules', lowestPrice: '1.000' } },
    { relay: { ...relay, nodeKey: 'fe'.repeat(32) } }]) {
    const malformed = { listing, negotiation: { ...negotiation, ...change },
      negotiationPorts: () => assert.fail('opened with invalid policy') };
    await assert.rejects(f.start(malformed), /seller negotiation unavailable/);
    assert.equal(existsSync(join(f.dataDirectory, 'seller', 'negotiation')), false);
  }
  const next = await f.start({ listing, negotiation });
  await next.close();
});
