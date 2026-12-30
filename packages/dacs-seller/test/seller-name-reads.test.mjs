// The seller looks for an unpublished marker and the first evidence of a paid order.
// The same node can list the wallet by owner or search for an exact program name.
import '../../dacs-client/test/helpers/transport-boundary.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { contentHash, encodeAddressSegment, logicalToStorageProgramName, paymentEvidenceAddress } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';

const { createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } = await import('../../dacs-client/src/wallet/devnet-native-transport.mjs');
const { readOnlyBoundary } = await import('../../dacs-client/test/helpers/read-only-boundary.mjs');
const { memoryJournal, evidenceAdapter, evidenceChain, evidenceOf } = await import('../../dacs-client/test/helpers/evidence-write-chain.mjs');
const { NOW, protocolFixture, seller } = await import('./helpers/protocol-fixture.mjs');
const { createNodeChainReaders } = await import('../src/devnet-demo/node-chain-readers.mjs');
const { asOneRequest } = await import('../src/dacs/request-chain-check.mjs');
const { createNativePaymentEvidenceConsumer } = await import('../src/dacs/native-payment-evidence-consumer.mjs');

const { agreement, listing } = await protocolFixture();
const listingPin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
const marker = `dacs1-revoked:${encodeAddressSegment(seller.claim)}:${listingPin.listingId}:v${listingPin.version}`;
const evidence = paymentEvidenceAddress(agreement.jobId, 'demos-native:DEM', 2);
const { network, chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
const expected = { network, chainIdentity, pinVersion, endpoint: 'https://rpc.invalid/', transportAuthority: 'TEST-owner' };

function sellerReads(t, count, namesakes = 0, onPage, list) {
  const programs = Array.from({ length: count }, (_, n) => ({
    owner: seller.address, storageAddress: 'stor-' + n.toString(16).padStart(40, '0'), programName: 'other-' + n,
  }));
  const calls = [], gets = [], now = () => NOW;
  let namesake;
  const answer = response => Response.json({ result: 200, response, require_reply: false, extra: null });
  const fetchImpl = async (url, { body }) => {
    if (!body) {
      gets.push(new URL(url).pathname.split('/').at(-1));
      return Response.json({}, { status: 500 });
    }
    const { message, data } = JSON.parse(body).params[0];
    calls.push({ message, data });
    if (message === 'getBlockByNumber') return answer({ number: 0, status: 'confirmed', hash: chainIdentity, content: {} });
    if (message === 'getStorageProgramsByOwner') {
      await onPage?.(data);
      if (list) return answer(list(context, namesake));
      return answer(programs.filter(r => r.owner === data.owner).slice(data.offset, data.offset + data.limit));
    }
    assert.equal(message, 'searchStoragePrograms');
    const foreign = Array.from({ length: namesakes }, (_, n) => ({ storageAddress: 'stor-' + (2000 + n).toString(16).padStart(40, '0'), programName: data.query }));
    namesake = foreign[0];
    return answer(programs.filter(row => row.programName === data.query).concat(foreign).slice(data.options.offset, data.options.offset + data.options.limit));
  };
  const context = { network, endpoint: expected.endpoint, transportAuthority: expected.transportAuthority, connectionId: 'TEST-connection' };
  const transport = createDevnetSettlementTransport({ expected, now, fetchImpl, journal: memoryJournal(), boundary: readOnlyBoundary,
    transportOwner: { getContext: () => context, acquireConnectionFence: async () => ({ context, release() {} }) },
    settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', authority: 'TEST-settlement', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2 } });
  t.after(() => transport.close());
  const identity = { binding: { profile: { chainIdentity }, localDigest: 'TEST-local' }, observeIdentity: async () => chainIdentity };
  const { sessionAdmission } = createNodeChainReaders({ claim: () => seller.claim, chain: () => ({ transport, ...identity, clock: { now } }) });
  if (onPage) return sessionAdmission;
  const consumer = createNativePaymentEvidenceConsumer({ rpcUrl: expected.endpoint, sourceCapability: transport, ...identity, now });
  return async logicalAddress => {
    calls.length = gets.length = 0;
    if (logicalAddress === marker) {
      const result = await asOneRequest(() => sessionAdmission.readRevocationSurfaces({ listingPin, jobId: agreement.jobId }));
      assert.deepEqual(result, [{ kind: 'catalog', status: 'active', readStatus: 'unavailable', readFailureReason: list ? 'indeterminate' : 'name-index-miss' }]);
    } else {
      const result = await asOneRequest(() => consumer.readEvidence({ agreement, writer: seller.claim }));
      assert.equal(result.disposition, 'indeterminate');
      if (list) {
        assert.equal(result.nativeReadStatus, 'indeterminate');
        assert.equal(result.nativeObservation, undefined);
      } else {
        assert.equal(result.nativeObservation, 'name-index-miss');
        assert.equal(result.connectionId, context.connectionId);
      }
    }
    const offsets = namesakes ? [...Array.from({ length: Math.ceil((count - 1) / 49) }, (_, i) => 49 * i), ...(count ? [count - 1] : []), count] : [];
    assert.deepEqual(calls.map(c => c.message), ['getBlockByNumber', 'searchStoragePrograms', ...offsets.map(() => 'getStorageProgramsByOwner')]);
    assert.deepEqual(calls[1].data, { query: logicalToStorageProgramName(logicalAddress), options: { exactMatch: true, offset: 0, limit: 50 } });
    assert.deepEqual(calls.slice(2).map(c => c.data), offsets.map(offset => ({ owner: seller.address, offset, limit: 50 })));
    assert.deepEqual(gets, namesakes === 1 ? ['stor-' + (2000).toString(16).padStart(40, '0')] : []);
  };
}

for (const count of [10, 1000]) test('clean revocation and evidence each keep the original two requests with ' + count + ' programs', async t => {
  const read = sellerReads(t, count);
  await read(marker);
  await read(evidence);
});

for (const n of [1, 33]) test('revocation and evidence skip unrelated wallet programs with ' + n + ' namesakes', async t => {
  const read = sellerReads(t, 101, n);
  await read(marker);
  await read(evidence);
});

for (const when of ['before', 'during', 'after approval']) {
  test('a seller reconnect ' + when + ' cannot use the old name miss for a new number', async () => {
    const chain = evidenceChain(), connectionId = chain.connection, input = evidenceOf('reconnect');
    let reads = 0;
    const wallet = evidenceAdapter({ chain, handle: async body => {
      if (body.params?.[0]?.message === 'getAddressNonce') {
        reads++;
        if (when === 'during') chain.connection = 'TEST-new';
      }
      return chain.handle(body);
    } });
    if (when === 'before') chain.connection = 'TEST-new';
    const ask = () => wallet.adapter.approveAhead(input, { connectionId });
    if (when === 'after approval') {
      const { approval } = await ask();
      chain.connection = 'TEST-new';
      await assert.rejects(wallet.adapter.signCreate(input, { approval }), { code: 'connection_changed' });
    } else await assert.rejects(ask(), { code: 'connection_changed' });
    assert.equal(reads, when === 'before' ? 0 : 1);
    assert.equal(wallet.signatures, 0);
  });
}

for (const surface of [true, false]) for (const timeout of [false, true]) {
  test((surface ? 'surface' : 'direct marker') + ' stops owner pagination on ' + (timeout ? 'deadline' : 'caller abort'), async t => {
    const controller = new AbortController(), reason = new Error('TEST stop marker'), offsets = [];
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const admission = sellerReads(t, 51, 1, ({ offset }) => {
      offsets.push(offset);
      if (!timeout) controller.abort(reason);
      return pending;
    });
    const options = { signal: controller.signal, timeoutMs: timeout ? 400 : 5000 };
    const call = () => surface
      ? admission.readRevocationSurfaces({ listingPin, jobId: agreement.jobId }, options)
      : admission.readRevocationMarker({ kind: 'storage-program', locator: marker }, options);
    await assert.rejects(asOneRequest(call), error => timeout ? /within 400 ms/.test(error.message) : error === reason);
    release();
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.deepEqual(offsets, [0]);
  });
}

for (const [label, list] of [
  ['an unreadable program on the owner page', (_context, namesake) => [{ ...namesake, owner: seller.address }]],
  ['an owner page from another connection', context => { context.connectionId = 'other'; return []; }],
]) test('revocation and evidence hold on ' + label, async t => {
  await sellerReads(t, 0, 1, undefined, list)(marker);
  await sellerReads(t, 0, 1, undefined, list)(evidence);
});
