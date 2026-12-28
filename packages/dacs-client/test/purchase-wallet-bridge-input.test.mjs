// Input refusals of the public purchase wallet bridge that need no wallet world: options that are not an object, and a
// configuration callback that is not synchronous. Each is refused with wallet-required and leaves no unhandled rejection.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPurchaseWalletBridge } from '../src/purchase/wallet-bridge.mjs';
import { DemosSr2BridgeError } from '../src/dacs/demos-sr2-wallet-bridge.mjs';

const walletRequired = pattern => error => error instanceof DemosSr2BridgeError && error.code === 'wallet-required' && pattern.test(error.message);
const macrotask = () => new Promise(resolve => setImmediate(resolve));

// Runs `work` and collects the unhandledRejection events seen until two macrotasks later.
async function unhandledDuring(work) {
  const seen = [];
  const listener = reason => { seen.push(reason); };
  process.on('unhandledRejection', listener);
  try {
    work();
    await macrotask();
    await macrotask();
  } finally {
    process.off('unhandledRejection', listener);
  }
  return seen;
}

test('null, primitive and array options refuse wallet-required', () => {
  for (const options of [null, 42, 'x', []]) {
    assert.throws(() => createPurchaseWalletBridge(options), walletRequired(/configuration object is required/));
  }
});

test('an async wallet factory that resolves refuses wallet-required as not synchronous', async () => {
  let calls = 0;
  const seen = await unhandledDuring(() => {
    assert.throws(() => createPurchaseWalletBridge({ walletFactory: async () => { calls += 1; return { requestWallet: () => ({}) }; } }), walletRequired(/must be synchronous/));
  });
  assert.equal(calls, 1);
  assert.deepEqual(seen, []);
});

test('an async wallet factory that rejects refuses wallet-required and leaves no unhandled rejection', async () => {
  const seen = await unhandledDuring(() => {
    assert.throws(() => createPurchaseWalletBridge({ walletFactory: async () => { throw new Error('TEST-async-configuration-failed'); } }), walletRequired(/must be synchronous/));
  });
  assert.deepEqual(seen, []);
});

test('a custom thenable that rejects later refuses wallet-required and its rejection is handled', async () => {
  let rejected = 0;
  const thenable = { then(_, onReject) { queueMicrotask(() => { rejected += 1; onReject(new Error('boom')); }); } };
  const seen = await unhandledDuring(() => {
    assert.throws(() => createPurchaseWalletBridge({ walletFactory: () => thenable }), walletRequired(/must be synchronous/));
  });
  assert.equal(rejected, 1, 'the rejection reached the no-op handler');
  assert.deepEqual(seen, []);
});

test('the bridge reads then once and invokes that function on the configuration', async () => {
  let reads = 0, receiver;
  const configuration = {
    get then() {
      reads++;
      const promise = Promise.reject(new Error('TEST-load'));
      return function (resolve, reject) { receiver = this; return promise.then(resolve, reject); };
    },
  };
  const seen = await unhandledDuring(() => {
    assert.throws(() => createPurchaseWalletBridge({ walletFactory: () => configuration }), walletRequired(/must be synchronous/));
  });
  assert.equal(reads, 1);
  assert.equal(receiver, configuration);
  assert.deepEqual(seen, []);
});

test('a throwing then getter leaves the configuration checks in charge', () => {
  const walletFactory = () => ({ get then() { throw new Error('TEST-getter'); } });
  assert.throws(() => createPurchaseWalletBridge({ walletFactory }), walletRequired(/no requestWallet/));
});

test('a promise rejected by an async then method is handled', async () => {
  const walletFactory = () => ({ async then() { throw new Error('TEST-async-then'); } });
  const seen = await unhandledDuring(() => {
    assert.throws(() => createPurchaseWalletBridge({ walletFactory }), walletRequired(/must be synchronous/));
  });
  assert.deepEqual(seen, []);
});
