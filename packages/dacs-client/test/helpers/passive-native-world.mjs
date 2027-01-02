import { nativeSendEdits } from '../../../../test/helpers/node-transaction-answer.mjs';
import { createDevnetAgreementTransport } from '../../src/wallet/devnet-native-transport.mjs';
import { releaseNetworkInfo } from './network-info.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';

import { sender, signedTransfer } from './signed-transfer.mjs';

export const NOW = 1_900_000_000_000, IDENTITY = 'f'.repeat(64);
export const PAYER = sender.address, PAYEE = '0x' + 'c'.repeat(64);
function payment(signer, payee, amount, change) {
  const content = { type: 'native', from: signer.address, to: payee, amount,
    data: ['native', { nativeOperation: 'send', args: [payee, amount] }], nonce: 7, timestamp: NOW,
    transaction_fee: { network_fee: '0', rpc_fee: '0', additional_fee: '0' }, from_ed25519_address: signer.address, gcr_edits: nativeSendEdits({ payer: signer.address, payee, amount }) };
  change?.(content);
  return signedTransfer(content, signer);
}
export const HASH = payment(sender, PAYEE, '1000000000').hash;
export const INTENT = `devnet/native-transfer/${HASH}`;
// The denomination fork active and the signature domain inactive, so a signature covers the hash alone.
const NETWORK_INFO = releaseNetworkInfo();
const json = (response) => new Response(JSON.stringify({ result: 200, response, require_reply: false, extra: null }), { headers: { 'content-type': 'application/json' } });

// The passive contract's fetch: a request held by onFetch rejects with its
// signal's reason once that signal aborts.
function abortHonouring(signal, work) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(work).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

// One TEST source over a fake node. onFetch(message, signal, data) may hold a
// request or return a Response to answer it; onFence() may hold the fence.
// payer, payee and amount set the retained transfer and its wallet lane; pinVersion is the pin label of the source, and pins
// replaces any of its other pins.
export function passiveNativeWorld({ transport = createDevnetAgreementTransport, change, onFetch = () => {}, onFence = () => {}, status = 'confirmed', state = status === 'failed' ? 'failed' : 'included', journal: durableJournal, signer = sender, payer = signer.address, payee = PAYEE, amount = '1000000000', pinVersion = 'TEST-pin', pins = {} } = {}) {
  const expected = { network: 'testnet', chainIdentity: IDENTITY, pinVersion,endpoint: 'https://rpc.invalid/', transportAuthority: 'TEST-owner', ...pins };
  const context = { network: expected.network, endpoint: expected.endpoint, transportAuthority: expected.transportAuthority, connectionId: 'TEST-connection' };
  const records = new Map(), writes = [], calls = [], lockKeys = [], locks = new Map(), fences = { acquired: 0, released: 0 };
  const memory = { entriesSync: () => structuredClone([...records]), get: async key => structuredClone(records.get(key)), entries: async () => structuredClone([...records]),
    put: async (key, value) => { writes.push(key); records.set(key, structuredClone(value)); }, withWalletLock: async (key, fn) => {
      lockKeys.push(key);
      const prior = locks.get(key) ?? Promise.resolve(); let release;
      const gate = new Promise(resolve => { release = resolve; }); locks.set(key, prior.then(() => gate));
      await prior; try { return await fn(); } finally { release(); }
    } };
  const journal = durableJournal ? { ...durableJournal, put: async (key, value) => { writes.push(key); await durableJournal.put(key, value); } } : memory;
  const signed = payment(signer, payee, amount, change), { hash, content } = signed;
  if (payer !== content.from) throw new Error('the transfer requires the test payer');
  const world = { signed, journal, context, records, writes, calls, lockKeys, fences, held: () => held,
    statusAnswer: ['included', 'failed'].includes(state) ? { state, blockNumber: 7 } : { state },
    // The node answers the signed amount as a number and the nonce and timestamp as text.
    transaction: { ...signed, content: { ...content, amount: Number(amount), nonce: String(content.nonce), timestamp: String(content.timestamp) }, status, blockNumber: 7 },
    block: { number: 7, status: 'confirmed', hash: 'd'.repeat(64), content: { ordered_transactions: [hash], timestamp: NOW / 1000 } },
    async seed({ laneOnly = false } = {}) {
      const networkBinding = await world.source.observeBinding();
      const row = { stage: laneOnly ? 'broadcast-started' : 'broadcast-accepted', hash, nonce: 7, signedTransaction: structuredClone(signed), networkBinding };
      await journal.put(`devnet/native-wallet/${JSON.stringify([expected.network, IDENTITY, payer])}`, structuredClone(row));
      if (!laneOnly) await journal.put(`devnet/native-transfer/${hash}`, structuredClone(row));
      await journal.put('TEST-claims', { claim: 'TEST-retained' });
      writes.length = 0; calls.length = 0; lockKeys.length = 0; fences.acquired = fences.released = 0;
    } };
  let held = false;
  world.source = transport({ boundary: readOnlyBoundary, expected, journal, now: () => NOW,
    // Under a signed profile the test sets `world.checkRoute`, as a node owner has it.
    transportOwner: { getContext: () => ({ ...context }), checkRoute: (...request) => world.checkRoute(...request), acquireConnectionFence: async () => {
      await onFence();
      if (held) throw new Error('TEST-double-fence');
      held = true; fences.acquired++;
      return { context: { ...context }, release() { held = false; fences.released++; } };
    } },
    fetchImpl: (_url, options) => abortHonouring(options.signal, async () => {
      const { message, data } = JSON.parse(options.body).params[0];
      calls.push(message);
      const answer = await onFetch(message, options.signal, data);
      if (answer instanceof Response) return answer;
      if (message === 'getBlockByNumber') return json(data.blockNumber === 0 ? { number: 0, status: 'confirmed', hash: IDENTITY } : world.block);
      if (message === 'getTransactionStatus') return json(world.statusAnswer);
      if (message === 'getTxByHash') return json(world.transaction);
      if (message === 'getAddressNonce') return json(Number(world.transaction.content.nonce) + 1);
      if (message === 'getTransactionHistory') return json([world.transaction]);
      if (message === 'getNetworkInfo') return json(NETWORK_INFO);
      throw new Error(`TEST-unexpected ${message}`);
    }) });
  return world;
}
