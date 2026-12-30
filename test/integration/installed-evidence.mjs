// Runs in the temporary consumer. Both adapters share the installed client's transport registry.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Socket } from 'node:net';

const forbidden = [];
function refuse(name) {
  forbidden.push(name);
  throw new Error(`forbidden call: ${name}`);
}
globalThis.fetch = () => refuse('fetch');
Socket.prototype.connect = () => refuse('net.Socket.connect');
const sdk = new URL('./node_modules/@kynesyslabs/dacs/', import.meta.url);
assert.ok(import.meta.resolve('@kynesyslabs/dacs').startsWith(sdk.href), 'use the packed SDK');

const { createDevnetAgreementTransport, registerHeldTransportFacade } =
  await import('./node_modules/@kynesyslabs/dacs-client/src/wallet/devnet-native-transport.mjs');
const { pins, logical, writer, address, hash, olderHash, program, cases } = JSON.parse(readFileSync(0, 'utf8'));
const now = () => 1790000020000;
const context = { network: pins.network, endpoint: pins.endpoint, transportAuthority: pins.transportAuthority, connectionId: 'saved' };
const journal = {
  records: () => [], entries: () => [], get: () => null,
  acquire: () => refuse('journal.acquire'), put: () => refuse('journal.put'),
  withWalletLock: (_key, work) => work(),
};
const boundary = Object.fromEntries(['holdFence', 'withOperation', 'signPass', 'dispatchPass', 'signAuthentication', 'signerFor']
  .map(name => [name, () => refuse(name)]));

function savedFetch(saved) {
  const native = saved.storageReads[address];
  return async (url, options) => {
    const body = options.body && JSON.parse(options.body);
    const { message, data } = body?.params[0] ?? {};
    let value;
    if (!body && new URL(url).pathname === `/storage-program/${address}`) value = native;
    else if (message === 'getBlockByNumber' && data.blockNumber === 0) {
      value = { number: 0, hash: pins.chainIdentity, status: 'confirmed', content: {} };
    } else if (message === 'getBlockByNumber') value = saved.blocks[data.blockNumber];
    else if (message === 'getTxByHash') value = saved.transactions[data.hash];
    else if (message === 'getTransactionStatus' && data.hash === hash) value = saved.nodeCalls.getTransactionStatus;
    else if (message === 'getTransactionStatus' && data.hash === olderHash) value = saved.nodeCalls.olderStatus;
    else if (message === 'getNetworkInfo') {
      value = { forks: {
        osDenomination: { activationHeight: 0, activated: true, currentHeight: 101 },
        signatureDomain: { activationHeight: null, activated: false, currentHeight: 101 },
      } };
    } else if (message === 'searchStoragePrograms' && data.query === program && data.options.offset === 0) {
      value = native.throwError ? native : native.success ? [{ storageAddress: address, programName: program }] : [];
    }
    if (value === undefined) refuse(message ?? 'storage-program');
    if (value?.throwError) {
      if (value.throwError.status === undefined) throw new Error(value.throwError.message);
      return new Response(null, { status: value.throwError.status });
    }
    return new Response(JSON.stringify(body ? { result: 200, response: value } : value),
      { headers: { 'content-type': 'application/json' } });
  };
}

function savedSource(saved) {
  const fetchImpl = savedFetch(saved);
  const source = createDevnetAgreementTransport({
    boundary, expected: pins, now, fetchImpl, journal,
    transportOwner: { getContext: () => context, acquireConnectionFence: () => ({ context, release() {} }) },
  });
  // Count at the adapter boundary too, including questions the transport declines locally.
  const sourceCapability = Object.freeze({ ...source, readRpc(path, body, options) {
    const name = body?.params?.[0]?.message;
    if (body && (body.method !== 'nodeCall' || !['getBlockByNumber', 'getTxByHash', 'getTransactionStatus',
      'searchStoragePrograms', 'getNetworkInfo'].includes(name))) refuse(name ?? body.method);
    return source.readRpc(path, body, options);
  } });
  registerHeldTransportFacade(sourceCapability, source);
  return { sourceCapability, fetchImpl };
}

// Each request gets the error or success recorded for that request.
const reply = savedFetch({
  storageReads: { [address]: { throwError: { status: 503 } } },
  transactions: { [hash]: { throwError: { status: 502 } } },
  blocks: { 100: { throwError: { status: 504 } } },
  nodeCalls: { getTransactionStatus: { throwError: { message: 'unavailable' } } },
});
const call = (message, data) => reply(pins.endpoint, { body: JSON.stringify({ params: [{ message, data }] }) });
assert.equal((await call('getBlockByNumber', { blockNumber: 0 })).status, 200);
assert.equal((await call('getTxByHash', { hash })).status, 502);
assert.equal((await call('getBlockByNumber', { blockNumber: 100 })).status, 504);
await assert.rejects(call('getTransactionStatus', { hash }), /unavailable/);
assert.equal((await call('searchStoragePrograms', { query: program, options: { offset: 0 } })).status, 503);

const answers = {};
for (const side of ['client', 'seller']) {
  const { createDemosSr2Adapter, DemosSr2Error } =
    await import(`./node_modules/@kynesyslabs/dacs-${side}/src/dacs/demos-sr2-adapter.mjs`);
  answers[side] = [];
  for (const saved of cases) {
    const adapter = createDemosSr2Adapter({
      rpcUrl: pins.endpoint, journal, now, ...savedSource(saved),
      binding: { profile: { chainIdentity: pins.chainIdentity }, localDigest: 'saved' },
      observeIdentity: async () => pins.chainIdentity,
    });
    let today;
    try {
      const result = await adapter.read(logical, { expectedWriter: writer });
      if (result.status === 'absent') today = 'no receipt';
      else {
        assert.ok(result.status === 'present' && result.receipt && result.demosEvidence.transactionRef === hash, saved.name);
        today = 'receipt';
      }
    } catch (error) {
      if (!(error instanceof DemosSr2Error)) throw error;
      today = 'refused';
    }
    assert.deepEqual(forbidden, []);
    answers[side].push({ name: saved.name, today });
  }
}
process.stdout.write(JSON.stringify(answers));
