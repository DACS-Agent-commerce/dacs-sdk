// Spies for the seller host's start, served by host-start-spies-hook.mjs to a spied copy of src/host.mjs. The copy's ownership
// controller, stages, state lock, durable syncs, discovery publisher, HTTP servers, connection tracker and startup abort watcher come from here: each records what the host did
// with it, in order, and a test can make one step fail. Unshipped, like the guard hook.
import { register } from 'node:module';
import { createServer as createRealHttpServer } from 'node:http';
import { createServer as createRealHttpsServer } from 'node:https';
import { createHostOwnership as createRealOwnership } from '../../src/dacs/host-ownership.mjs';
import { openSellerStages as openRealStages } from '../../src/dacs/host-stages.mjs';
import { createSellerAgent as createRealAgent } from '../../src/dacs/seller-agent.mjs';
import { DURABLE_SYNC as REAL_SYNC } from '../../src/devnet-demo/durable-file.mjs';
import { acquireSellerStateLock as acquireRealLock } from '../../src/devnet-demo/seller-state-lock.mjs';
import { createDiscoveryPublisher as createRealPublisher } from '../../src/discovery-document.mjs';
import { trackConnections as trackRealConnections } from '../../src/host-connections.mjs';
import { watchStartupAbort as watchRealStartupAbort } from '../../src/host-startup-abort.mjs';
export { hostStartUnsettled } from '../../src/dacs/host-ownership.mjs';
export { receiptFeeCeilingsConfig } from '../../src/dacs/seller-agent.mjs';

const SPY_QUERY = '?host-start-spy';

/**
 * What the spied host did, in order: `ownership`, `adopt:<name>`, `close:<name>`, `release:state-lock`, `sync:<path>`, `listen`
 * and `connections:closeServer`.
 */
export const events = [];
/**
 * What the spied host made, in order: its state-lock handles, discovery publishers, HTTP servers and lease signals, the
 * `serve()` outcomes the publisher spy started, the real store closers a `storeClose` fault kept from running, the leases its
 * controllers gave out, 'open' and 'close' for each opening and close() of its stages, each input of its seller agent and
 * each agent made from it, its ownership controllers, each trackConnections call (see `trackConnections` below), each lease the
 * host's phases extended (`hostLeases`: with its signals, stop check and local admission hook), and the name of each awaited
 * startup step as the host starts it (`steps`).
 */
export const records = { locks: [], publishers: [], servers: [], signals: [], serves: [], unclosedStores: [], leases: [], stages: [], agentInputs: [], agents: [],
  ownerships: [], connections: [], hostLeases: [], steps: [] };
/**
 * Faults a test sets. `beforeSync(path)`, awaited before each directory sync, fails that sync by throwing. `storeClose` is the
 * error the adopted store's closer rejects with, its real close left unrun. `artifactDrain` is the error the host's artifact
 * drain rejects with. `discoverySigning()`, when set, is called as the publisher's read-only signer is asked for: the signer
 * then never answers, and the spy starts one `serve()` on each publisher as it is made. `beforeLockRelease()`, when set, is
 * called synchronously just before the controller releases the state lock. `holdStep(name)`, when set, may return a promise that the
 * startup step `name` also waits for: its own work runs at once, and the host sees its result only once both settled.
 * `afterStep(name)`, when set, is called once step `name` resolved and before the host's code after it runs. `holdListen` is a
 * promise each server's listen() waits for before it really listens.
 */
export const faults = { beforeSync: null, storeClose: null, artifactDrain: null, discoverySigning: null, beforeLockRelease: null, holdStep: null, afterStep: null,
  holdListen: null };

// Kept across resetSpies(): what a failed cleanup left open, which releaseRetainedState() ends.
const RETAINED = new Set(['locks', 'unclosedStores']);

/** Clears the events, the records other than the retained state, and every fault. */
export function resetSpies() {
  events.length = 0;
  for (const [name, list] of Object.entries(records)) if (!RETAINED.has(name)) list.length = 0;
  for (const name of Object.keys(faults)) faults[name] = null;
}

/** Closes each store a `storeClose` fault left open, then releases each lock handle still held, and forgets both. */
export function releaseRetainedState() {
  for (const close of records.unclosedStores.splice(0)) close();
  for (const lock of records.locks.splice(0)) if (lock.held()) lock.release();
}

/**
 * The real controller over a lock whose release is recorded, with each adopted closer recorded as it is called. Its lease records
 * each registration as `adopt:lease:<n>` and its closer as `close:lease:<n>`, and each lease it makes is pushed onto `records.leases`.
 */
export function createHostOwnership(lock) {
  events.push('ownership');
  const ownership = createRealOwnership(Object.freeze({ ...lock, release: () => { faults.beforeLockRelease?.(); lock.release(); events.push('release:state-lock'); } }));
  records.ownerships.push(ownership);
  const adopt = (name, close, settled) => {
    events.push(`adopt:${name}`);
    const failure = name === 'store' ? faults.storeClose : null;
    if (failure !== null) records.unclosedStores.push(close);
    ownership.adopt(name, () => { events.push(`close:${name}`); return failure === null ? close() : Promise.reject(failure); }, settled);
  };
  let registered = 0;
  const lease = (dataDirectory) => {
    const real = ownership.lease(dataDirectory);
    const register = (close, settled) => {
      const name = `lease:${registered + 1}`;
      real.register(typeof close === 'function' ? () => { events.push(`close:${name}`); return close(); } : close, settled);
      registered += 1;
      events.push(`adopt:${name}`);
    };
    const recorded = Object.freeze({ ...real, register });
    records.leases.push(recorded);
    return recorded;
  };
  return Object.freeze({ ...ownership, adopt, lease });
}

/** The real seller agent, the input it is made with pushed onto `records.agentInputs` and the agent onto `records.agents`. */
export async function createSellerAgent(input) {
  records.agentInputs.push(input);
  const agent = await createRealAgent(input);
  records.agents.push(agent);
  return agent;
}

/** The real stages, each opening counted as `records.stages` 'open' and each call of their close() as 'close'. */
export async function openSellerStages(input) {
  records.stages.push('open');
  const stages = await openRealStages(input);
  return Object.freeze({ ...stages, close: () => { records.stages.push('close'); return stages.close(); } });
}

/** The real state lock, its handle recorded. */
export async function acquireSellerStateLock(...args) {
  const lock = await acquireRealLock(...args);
  records.locks.push(lock);
  return lock;
}

/** The real durable syncs; each completed directory sync is recorded, after `faults.beforeSync` had its say. */
export const DURABLE_SYNC = Object.freeze({ ...REAL_SYNC, directory: async (path) => {
  await faults.beforeSync?.(path);
  await REAL_SYNC.directory(path);
  events.push(`sync:${path}`);
} });

/** The real discovery publisher, recorded; with `faults.discoverySigning` set its signer stalls and one `serve()` starts. */
export function createDiscoveryPublisher(options) {
  const signing = faults.discoverySigning;
  const stalled = signing === null ? options : { ...options, readSigner: () => { signing(); return new Promise(() => {}); } };
  const publisher = createRealPublisher(stalled);
  records.publishers.push(publisher);
  if (signing !== null) records.serves.push(publisher.serve().then(() => 'served', (error) => error));
  return publisher;
}

const recorded = (server) => {
  records.servers.push(server);
  const listen = server.listen;
  server.listen = function recordedListen(...args) {
    events.push('listen');
    const hold = faults.holdListen;
    if (hold === null) return listen.apply(this, args);
    hold.then(() => listen.apply(this, args));
    return this;
  };
  return server;
};

/** The real startup abort watcher, recorded; each step's name is pushed onto `records.steps` and passes `faults.holdStep` and `faults.afterStep`. */
export function watchStartupAbort(options) {
  const real = watchRealStartupAbort(options);
  const step = (name, promise, own) => {
    records.steps.push(name);
    const hold = faults.holdStep?.(name);
    const held = hold === undefined ? promise : Promise.all([promise, hold]).then(([value]) => value);
    return real.step(name, held, own).then((value) => { faults.afterStep?.(name); return value; });
  };
  return Object.freeze({ ...real, step });
}
/** node:http's createServer, the server recorded and its listen() calls recorded. */
export const createHttpServer = (...args) => recorded(createRealHttpServer(...args));
/** node:https's createServer, the server recorded and its listen() calls recorded. */
export const createHttpsServer = (...args) => recorded(createRealHttpsServer(...args));

/**
 * The real connection tracker, each call pushed onto `records.connections` as `{ server, options, real, tracker, responses, counts }`:
 * `tracker` is what the host gets, the real one with each request's response pushed onto `responses` and its `onOwedChange`,
 * `owedCount`, `endUnstarted` and `closeServer` calls counted in `counts`; each closeServer call is also the event
 * `connections:closeServer`. A test reads `real` so its own reads are not counted.
 */
export function trackConnections(server, options) {
  const counts = { onOwedChange: 0, owedCount: 0, endUnstarted: 0, closeServer: 0 }, responses = [];
  const real = trackRealConnections(server, { ...options, onOwedChange: () => { counts.onOwedChange++; options.onOwedChange(); } });
  const tracker = Object.freeze({ ...real,
    requestStarted: (req, res) => { responses.push(res); real.requestStarted(req, res); },
    owedCount: () => { counts.owedCount++; return real.owedCount(); },
    endUnstarted: () => { counts.endUnstarted++; real.endUnstarted(); },
    closeServer: () => { counts.closeServer++; events.push('connections:closeServer'); return real.closeServer(); } });
  records.connections.push({ server, options, real, tracker, responses, counts });
  return tracker;
}

let spiedHost = null;
/** A copy of src/host.mjs whose ownership, lock, syncs, publisher, servers and connection tracker come from this module. */
export async function importSpiedHost() {
  if (spiedHost === null) {
    register('./host-start-spies-hook.mjs', import.meta.url, { data: { spyUrl: import.meta.url, query: SPY_QUERY } });
    spiedHost = await import(`../../src/host.mjs${SPY_QUERY}`);
  }
  return spiedHost;
}
