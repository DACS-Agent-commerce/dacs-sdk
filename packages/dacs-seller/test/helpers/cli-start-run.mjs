import { onWindowDeployment } from './order-deployment.mjs';
// Unshipped test harness: `dacs-seller start` (runStart) in this process over a purchase world (cli-start-purchase-world.mjs), with
// the world's CLI fixture node as `fetch`, the fixture clock as `Date.now` and the fixture evidence of cli-start-evidence-stand-in.mjs.
// Importing it registers the factory stand-ins' recorders, the evidence redirect and a recorder of start's startSellerHost call, so
// a test file imports it before any seller module. A stop is a SIGTERM emitted in this process, which reaches only start's handlers.
import { get } from 'node:http';
import { installFactoryStandIns, sessionBuilds, walletSessionCalls } from './cli-start-factory-stand-ins.mjs';
import { recordCalls, redirectImport } from './cli-start-hooks.mjs';

installFactoryStandIns();
redirectImport({ target: '/src/cli/seller-composition.mjs', from: '/src/cli/start.mjs', replacement: new URL('./cli-start-evidence-stand-in.mjs', import.meta.url).href });
/** Each startSellerHost call start made, `{ args, result }`. */
export const hostStarts = recordCalls({ target: '/src/host.mjs', from: '/src/cli/start.mjs', name: 'startSellerHost' });
const { ENDPOINT, T0 } = await import('./seller-node-wallet-world.mjs');
const { buyerDriver } = await import('./cli-start-purchase-world.mjs');
const { fixtureIdentity } = await import('./listing-publish-command-world.mjs');
const { runStart } = await import('../../src/cli/start.mjs');
/** The evidence and factory recorder of cli-start-evidence-stand-in.mjs, the module start imports the composition through. */
export const { startEvidence } = await import('./cli-start-evidence-stand-in.mjs');
export { fixtureIdentity, runStart };

/**
 * Until `t` ends, `Date.now` answers the fixture clock and `fetch` answers the fixture node's endpoint, or that of
 * `startEvidence.deployment`, from `world.node`, passing every other URL (the host's loopback) through. Both are plain functions: the
 * kit refuses a proxied clock, which a node:test mock is.
 */
export function useWorldNode(t, world) {
  const { now } = Date, loopback = globalThis.fetch, endpoint = startEvidence.deployment?.endpoint ?? ENDPOINT;
  Date.now = () => T0 + (world.wall?.offsetMs ?? 0);
  globalThis.fetch = (url, init) => (String(url).startsWith(endpoint) ? world.node.fetch(url, init) : loopback(url, init));
  t.after(() => { Date.now = now; globalThis.fetch = loopback; });
}

/**
 * A stdout whose writes complete through their callback: `{ text, lines(), write(chunk, callback) }`. `failWrites(error)` makes
 * every later write call back with `error`; `written(pattern)` resolves once the text matches `pattern`.
 */
export function callbackSink() {
  const waiters = [];
  let failure = null;
  const sink = { text: '', lines: () => sink.text.split('\n').filter(Boolean),
    write(chunk, callback) {
      if (failure === null) sink.text += String(chunk);
      for (const waiter of [...waiters]) {
        if (waiter.pattern.test(sink.text)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(); }
      }
      queueMicrotask(() => callback?.(failure));
      return failure === null;
    },
    failWrites: (error) => { failure = error; },
    written: (pattern) => (pattern.test(sink.text) ? Promise.resolve() : new Promise((resolve) => { waiters.push({ pattern, resolve }); })),
  };
  return sink;
}

/**
 * Resolves `{ status, body }` of a GET of `path` on `host` (a started host) with its public origin's Host header, `body` as text.
 * Rejects when the connection fails, also when it is cut before the body ends.
 */
export const routeAnswer = (host, path) => new Promise((resolve, reject) => {
  get(new URL(path, host.url), { headers: { host: new URL(host.publicOrigin).host } }, (response) => {
    let body = '';
    response.setEncoding('utf8').on('data', (chunk) => { body += chunk; }).on('end', () => resolve({ status: response.statusCode, body }))
      .on('error', reject)
      .on('close', () => { if (!response.complete) reject(Object.assign(new Error('the response closed before its body ended'), { code: 'ECONNRESET' })); });
  }).on('error', reject);
});

/** Resolves the status of a GET of `path` on `host` (a started host) with its public origin's Host header. */
export const routeStatus = async (host, path) => (await routeAnswer(host, path)).status;

/** Sends SIGTERM to this process's listeners, as the operator's service manager would to the process. */
export const sendStop = () => process.emit('SIGTERM', 'SIGTERM');

/**
 * Runs start (`run`, the shipped runStart by default) over `world` (purchaseWorld's) with `identity` (the fixture identity by
 * default) until it listens or ends, with useWorldNode's clock and fetch. Resolves
 * `{ outcome, stdout, host, started, stop() }`: `outcome` resolves `{ error }` (null when start resolved) once start ends; `host`
 * is the started host and `started` the purchase world's `{ host, walletSession, buyerAccess, approve, binding, buyer }` over it,
 * both null when start ended first; `stop()` sends SIGTERM and resolves `outcome`. After the test a running start is stopped.
 */
export async function runStartOver(t, world, { identity = fixtureIdentity, stdout = callbackSink(), run = runStart } = {}) {
  useWorldNode(t, world);
  const starts = hostStarts.length;
  const outcome = onWindowDeployment(run, { dataDirectory: world.dataDirectory, identity, stdout }).then(() => ({ error: null }), (error) => ({ error }));
  let ended = false;
  outcome.then(() => { ended = true; });
  const stop = () => { if (!ended) sendStop(); return outcome; };
  t.after(stop);
  await Promise.race([outcome, stdout.written(/^listening: /m)]);
  if (ended || hostStarts.length === starts) return { outcome, stdout, host: null, started: null, stop };
  const host = await hostStarts.at(-1).result;
  const { args: [walletOptions], result: walletSession } = walletSessionCalls().at(-1);
  const { args: [inputs] } = sessionBuilds.at(-1);
  const started = { host, walletSession, buyerAccess: walletOptions.buyerAccess, approve: walletOptions.approve, binding: inputs.session.transport.transportBinding };
  started.buyer = await buyerDriver(world, started);
  return { outcome, stdout, host, started, stop };
}
