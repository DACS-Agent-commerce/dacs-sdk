// The buyer of a whole purchase in a process of its own. The seller, the simulated node and the clock stay with the parent
// and are reached over the process channel. The passphrase comes over fd 3, the order from the saved store of the buyer.
// argv: ordinary | counterparty, the buyer's configuration file, kill | finish.
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { mock } from 'node:test';

const twoSided = process.argv[2] === 'counterparty';
const configPath = process.argv[3];

// Every answer carries the parent's time, so this process never reads a time before the answer it holds.
const waiting = new Map(), timers = new Map(), startedAt = performance.now();
let last = 0, time;
function setTime(next) {
  time = next;
  for (const [id, { at, fn }] of timers) if (at <= time.elapsed) { timers.delete(id); fn(); }
}
let begin;
const began = new Promise(resolve => { begin = resolve; });
process.on('message', message => {
  setTime(message.time);
  if (message.begin) begin(message.begin);
  const call = waiting.get(message.id);
  if (!call) return;
  waiting.delete(message.id);
  if (message.error) call.reject(Object.assign(new Error(message.error.message), message.error));
  else call.resolve(message.answer);
});
function ask(kind, value) {
  const id = ++last;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    process.send({ id, kind, value });
  });
}

async function fetchImpl(url, init = {}) {
  const { signal, headers, method, body, redirect } = init;
  signal?.throwIfAborted();
  const answer = ask('fetch', { url: String(url), method, body, redirect, headers: headers instanceof Headers ? Object.fromEntries(headers) : headers });
  const { status, headers: given, bytes } = await (signal ? Promise.race([answer, new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  })]) : answer);
  return new Response([101, 204, 205, 304].includes(status) ? null : bytes, { status, headers: given });
}

// The payment and its verified read are saved in a transaction of their own. The next one records the payment in the
// protocol step. End this process there, before its first row is written. Nothing is thrown, rolled back or closed.
function killBeforeProtocolStep() {
  const { prepare } = DatabaseSync.prototype;
  mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...rest) {
    const statement = Reflect.apply(prepare, this, [sql, ...rest]);
    if (!sql.startsWith('INSERT INTO operation_events')) return statement;
    const { run } = statement;
    statement.run = function (...values) {
      if (values.includes('protocol_native_transfer_observed')) {
        process.kill(process.pid, 'SIGKILL');
        throw new Error('the process outlived its end');
      }
      return Reflect.apply(run, this, values);
    };
    return statement;
  });
}

const plainError = error => error && { name: error.name, code: error.code, message: error.message, stack: error.stack, cause: plainError(error.cause) };
let opened;
try {
  process.send({ ready: true });
  const { input, recipes } = await began;
  if (twoSided) {
    // The simulated release of owner-switch.mjs, with the recipes of the parent, before the host is loaded.
    await import('../wire/privateProfile.mjs');
    register('./whole-purchase-inputs.mjs', import.meta.url);
    register('./seller-release-fixture.mjs', import.meta.url, { data: { omit: 'complete', early: true, declareProfile: true, sameRecipes: recipes } });
  }
  await import('./test-loader.mjs');
  register('./testnet-buy-https-loader.mjs', import.meta.url, {
    data: { url: new URL('../../packages/dacs-client/src/dacs/seller-https-connector.mjs', import.meta.url).href },
  });
  // A process has one clock. The journal stamps a lock with new Date() and later judges its holder by Date.now().
  const RealDate = Date;
  globalThis.Date = class Date extends RealDate {
    constructor(...values) { super(...(values.length ? values : [time.now])); }
    static now() { return time.now; }
  };
  if (twoSided) mock.method(performance, 'now', () => startedAt + time.elapsed);
  Object.assign(globalThis, { __dacsTestnetBuyFetchImpl: fetchImpl, __dacsTestnetBuyClock: {
    setTimer(fn, ms) { const id = {}; timers.set(id, { at: time.elapsed + ms, fn }); return id; },
    clearTimer: id => timers.delete(id),
  } });
  mock.method(globalThis, 'fetch', fetchImpl);
  const { setPurchaseAdmission, spyTransactionSignatures } = await import('../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs');
  // That helper serves a stand-in of the client's switch which starts held. Set the shipped value, as the parent's world does.
  setPurchaseAdmission('testnet-tp1');
  await spyTransactionSignatures(mock, tx => ask('signed', JSON.parse(JSON.stringify(tx))));
  if (process.argv[4] === 'kill') killBeforeProtocolStep();
  const { composeBuyer } = await import('../../scripts/qualification-client-driver.mjs');
  const { driveCompletedPublicPurchase } = await import('../../packages/dacs-client/src/drive-completed-public-purchase.mjs');
  const { simulatedBuyerRelease } = await import('./whole-purchase-release.mjs');
  if (JSON.parse(readFileSync(configPath, 'utf8')).buyerPassphraseFd !== '3') throw new Error('expected the passphrase on fd 3');
  opened = await composeBuyer({ configPath, input, stopped: () => false,
    ...(twoSided && { twoSided: await simulatedBuyerRelease({ early: true }) }),
    approval: request => ask('prompt', JSON.parse(JSON.stringify(request, (_key, value) => typeof value === 'bigint' ? String(value) : value))) });
  // Only the normal public command takes the next step.
  const { transcript } = await driveCompletedPublicPurchase(opened.purchase);
  await ask('done', JSON.parse(JSON.stringify(transcript)));
} catch (error) {
  await ask('failed', plainError(error));
  process.exitCode = 1;
} finally {
  await opened?.close();
  process.disconnect();
}
