// One failed or busy node answer to the route check (src/substrate/operatorRoute.ts), then a healthy node: does the order go on, by
// itself or after the same command again? The real purchase command, buyer and seller run on a private network profile in this
// process; the command starts the seller, so the same command again also starts the seller again. The node answers recorded replies
// of a real private node. No other network, no funds.
// With ROUTEONCE_OUT set to a directory, each case appends its row to CASES.tsv there.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { register } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { installFactoryStandIns } from '../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs';

installFactoryStandIns();
// The seller's pinned HTTPS connector is exchanged for one that reaches the seller of this process.
register('./testnet-buy-https-loader.mjs', import.meta.url, { data: { url: new URL('../../packages/dacs-client/src/dacs/seller-https-connector.mjs', import.meta.url).href } });
const { createPaidWorld } = await import('./paid-world.mjs');
const { createScriptedTerminal } = await import('./testnet-buy-terminal.mjs');
const { ownPaidNetwork } = await import('./own-network-world.mjs');
const { readSellerSessionKey } = await import('../../packages/dacs-seller/src/cli/session-key.mjs');
const { T0 } = await import('../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs');
const { runTestnetBuy } = await import('../../scripts/testnet-buy.mjs');
const { default: replies } = await import('../rig/node-replies-b4f11ef.json', { with: { type: 'json' } });
const HEAD = JSON.parse(replies.find(({ message }) => message === 'getLastBlockNumber').raw).response;

const OUT = process.env.ROUTEONCE_OUT, SWEEP_MS = 60_000, POLLS_MS = new Set([2_000, 5_000]), RERUNS = 2, PAUSE_MS = 400, QUIET_MS = 300, LONGEST_WAIT_MS = 15_000, BLOCK_MS = 10_000, CASE_LIMIT_MS = 900_000;
const COLUMNS = ['case', 'side', 'moment', 'answer', 'goes_on_by_itself', 'after_same_command', 'payments', 'deliveries', 'signatures', 'sends', 'freed',
  'questions_buyer', 'questions_seller', 'failed_route_answers', 'route_checks_before', 'route_checks_after', 'asked_by', 'seller_answers', 'screen_words'];
const kindOf = ({ content }) => (content.type === 'native' ? 'native' : content.data[1].metadata.artifactKind);
const countOf = (list) => Object.entries(Object.groupBy(list, (name) => name)).map(([name, { length }]) => `${name}:${length}`).join(' ') || 'none';

// A connection the node cut, as fetch reports it.
const cut = () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) }); };
// The repository holds no recorded answer of a node with too many open calls. This status and text stand in for it; the route check
// refuses every status but 200 in the same way.
const busy = () => Response.json({ error: 'Too many open calls' }, { status: 429 });

// The scripted node names no searched height for a transaction it does not have, and without it no write can be proven absent. These are the
// replies of node build b4f11efe2, as in paid-delivery-resend.test.mjs.
async function unknownThrough(response, message, checkedThroughBlock) {
  const body = await response.clone().json();
  if (message === 'getTransactionStatus') return body.response?.state !== 'unknown' ? response
    : Response.json({ result: 404, response: { state: 'unknown', checkedThroughBlock }, require_reply: false, extra: { reason: 'not_found' } });
  return body.result !== 400 ? response : Response.json({ result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock } });
}

// Exchanges a method until `t` ends. A mock of the test runner keeps every call, which fills the memory for a clock.
function swap(t, object, name, method) {
  const before = Object.getOwnPropertyDescriptor(object, name);
  Object.defineProperty(object, name, { value: method, writable: true, configurable: true, enumerable: before?.enumerable ?? true });
  t.after(() => { if (before) Object.defineProperty(object, name, before); else delete object[name]; });
}

/**
 * The one clock of both programs: each wait between two questions to the seller passes in `PAUSE_MS`, and every timer and seller sweep due
 * by then runs. Work in progress keeps its real time: the jump waits until the node was asked nothing for `QUIET_MS`. `onMove(ms)` runs after each such wait.
 */
function fastClock(t, onMove) {
  let elapsed = 0;
  const { setInterval: every, setTimeout: after } = globalThis, real = performance.now.bind(performance), now = () => real() + elapsed;
  const timers = new Map(), sweeps = new Set();
  const move = (ms) => {
    elapsed += ms;
    onMove(ms);
    for (const [id, timer] of timers) if (timer.at <= now()) { timers.delete(id); clearTimeout(timer.handle); timer.run(); }
    for (const sweep of sweeps) {
      if (sweep.handle._destroyed) sweeps.delete(sweep);
      else if (sweep.due <= now()) { sweep.due = now() + SWEEP_MS; sweep.run(); }
    }
  };
  const asks = (file) => new Error().stack.includes(file);
  let asking = 0, lastAsked = 0;
  const whenQuiet = (run, since = real()) => (asking > 0 || real() - lastAsked < QUIET_MS) && real() - since < LONGEST_WAIT_MS ? after(whenQuiet, 50, run, since) : run();
  swap(t, performance, 'now', now);
  swap(t, globalThis, 'setTimeout', (run, ms, ...rest) => (ms >= 1_000 && asks('dacs/payment-progress.mjs')
    ? after(whenQuiet, PAUSE_MS, () => { move(ms); run(...rest); }) : after(run, ms, ...rest)));
  swap(t, globalThis, 'setInterval', (run, ms, ...rest) => {
    const handle = every(run, ms, ...rest);
    if (ms === SWEEP_MS) sweeps.add({ run, handle, due: now() + ms });
    return handle;
  });
  const busyWhile = async (work) => { asking++; try { return await work(); } finally { asking--; lastAsked = real(); } };
  return { now, busyWhile, moved: () => elapsed, clearTimer(id) { clearTimeout(timers.get(id)?.handle); timers.delete(id); },
    setTimer(run, ms) {
      const id = Symbol('timer');
      // The seller start also sets a two-second timer. That one bounds a request and keeps its real time.
      const waits = POLLS_MS.has(ms) && asks('testnet-buy/steps.mjs');
      timers.set(id, waits ? { run, at: Infinity, handle: after(whenQuiet, PAUSE_MS, () => { if (timers.delete(id)) { move(ms); run(); } }) }
        : { run, at: now() + ms, handle: after(() => { timers.delete(id); run(); }, ms) });
      return id;
    } };
}

/** The world with the node's route-check answers counted, and one of them replaced by `answer` the first time `due(side, world, atGate)` holds;
 * `atGate` is true for the check the wallet makes right before it signs or sends. */
async function worldWith(t, { due, answer }) {
  Error.stackTraceLimit = 60;
  const own = await ownPaidNetwork(t), { network } = own, hit = { count: 0, before: 0, after: 0, by: '' }, sellerAnswers = [];
  const blockTimes = [T0 / 1000];
  let world, buyerAsks = false, running = false;
  const install = (node) => {
    network.install(node);
    const { fetch } = node;
    node.fetch = async (url, init) => {
      const side = buyerAsks ? 'buyer' : 'seller', call = init?.body && JSON.parse(init.body).params[0];
      if (running && call?.message === 'getNetworkInfo') {
        const stack = new Error().stack.split('\n'), at = stack.findIndex((line) => line.includes('operatorRoute.js'));
        if (at >= 0) {
          if (hit.count > 0) hit.after++;
          else if (due?.(side, world, stack[at + 1].includes('checkSignedRoute'))) {
            hit.count++;
            hit.by = stack.slice(at, at + 5).map((line) => line.match(/([\w-]+\.m?js:\d+)/)?.[1]).filter(Boolean).join(' < ');
            return answer();
          } else hit.before++;
        }
      }
      const response = await (world?.clock ? world.clock.busyWhile(() => fetch(url, init)) : fetch(url, init));
      if (call?.message === 'getTransactionStatus' || call?.message === 'getTxByHash') return unknownThrough(response, call.message, HEAD + network.blocksLater);
      const later = call?.message === 'getBlockByNumber' ? call.data.blockNumber - HEAD : 0;
      if (later <= 0 || blockTimes.length === 1) return response;
      // A block that came while the programs waited has the time it came.
      const body = await response.json();
      if (body.response?.content) body.response.content.timestamp = blockTimes[Math.min(later, blockTimes.length - 1)];
      return Response.json(body, { status: response.status });
    };
  };
  world = await own.run(() => createPaidWorld(t, { seams: {}, network: { ...network, install } }));
  const forward = world.options.fetchImpl, clock = fastClock(t, (ms) => {
    for (let count = Math.ceil(ms / BLOCK_MS); count > 0; count--) { network.blocksLater++; blockTimes.push(Math.floor((T0 + clock.moved()) / 1000)); }
  });
  Object.defineProperty(world.wall, 'offsetMs', { get: () => clock.moved() });
  swap(t, Date, 'now', () => T0 + clock.moved());
  world.manual.answer = () => true;
  world.options.fetchImpl = globalThis.__dacsTestnetBuyFetchImpl = async (url, init) => {
    const toSeller = new URL(url).origin === world.config.publicOrigin;
    buyerAsks = !toSeller;
    let pending;
    try { pending = forward(url, init); } finally { buyerAsks = false; }
    const response = await pending;
    // After the failed answer every answer of the seller counts, before it only the refusals.
    if (toSeller && (response.status >= 400 || hit.count > 0)) {
      const text = await response.clone().text(), words = [...text.matchAll(/"(?:error|cause|code|status|reason|evidencePublication)":"([^"]{1,240})"/g)].map(([, word]) => word);
      sellerAnswers.push(`run ${world.run} ${[response.status, ...new Set(words)].join(' ')}`);
    }
    return response;
  };
  Object.assign(world, { own, hit, sellerAnswers, clock, begin: () => { running = true; } });
  return world;
}

async function startSeller(world) {
  const encryptionKey = await readSellerSessionKey({ dataDirectory: world.dataDirectory, filePath: world.config.delegatedSessions.encryptionKeyPath });
  try { return await world.start({ delegatedSessions: { encryptionKey } }); } finally { encryptionKey.fill(0); }
}

/** Runs `testnet-buy.mjs buy` once more over the same directories, with a person who approves every question. */
async function buy(world, run) {
  const { options } = world, { stateDir, rpcUrl, keystorePath, buyerAddress, transportAuthority, directoryOrigin, feeCeilingOs, sellerEnrollmentFile, selection } = options;
  const result = join(world.root, `result-${run}.json`), policy = join(world.root, 'policy.json'), terminal = createScriptedTerminal(), { input, output } = terminal;
  await writeFile(policy, JSON.stringify(options.purchasePolicy), { mode: 0o600 });
  const write = output.write, words = [];
  let questions = 0;
  output.write = (chunk) => {
    const asked = /\nSHA-256 ([0-9a-f]{64})\nType APPROVE/.exec(chunk);
    if (asked) { questions++; queueMicrotask(() => terminal.send(`APPROVE ${asked[1]}`)); } else words.push(String(chunk));
    return write(chunk);
  };
  input.isTTY = output.isTTY = true;
  input.setRawMode = (on) => { if (on) queueMicrotask(() => terminal.send(options.passphrase)); };
  const spawnImpl = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
    // The world starts the first seller. A command that ended before it started its seller leaves that one waiting for the next command.
    const starting = (world.sellerStopped ? startSeller(world) : Promise.resolve(world.started)).then((started) => {
      // The world's transport holds this object, so a seller started again is reached through it.
      Object.assign(world.started, started);
      child.stdout.write(`listening: ${started.host.url}\npublic origin: ${world.config.publicOrigin}\n`);
      return started;
    });
    starting.catch((error) => { words.push(`seller start failed: ${error.code ?? error.message}\n`); child.stdout.end(); child.emit('exit', 1, null); });
    child.kill = () => { world.sellerStopped = true; starting.then((started) => started.close()).then(() => child.emit('exit', 0, null), () => child.emit('exit', 1, null)); return true; };
    return child;
  };
  const values = { 'state-dir': stateDir, rpc: rpcUrl, 'transport-authority': transportAuthority, keystore: keystorePath, 'buyer-address': buyerAddress,
    'seller-enrollment-file': sellerEnrollmentFile, 'purchase-policy': policy, result, 'seller-data-dir': world.dataDirectory, 'directory-origin': directoryOrigin,
    'listing-id': selection.listingId, 'listing-version': String(selection.version), 'seller-claim': selection.seller, 'fee-ceiling-os': feeCeilingOs };
  const exit = await runTestnetBuy({ argv: ['buy', ...Object.entries(values).flatMap(([name, value]) => [`--${name}`, value])],
    io: { stdin: input, stdout: output, stderr: { write: (text) => words.push(text) }, now: Date.now }, clock: world.clock, fetchImpl: options.fetchImpl, spawnImpl });
  const record = JSON.parse(await readFile(result, 'utf8'));
  return { exit, questions, steps: record.steps, stop: record.stop, words: words.join('').replace('Keystore passphrase: ', '').split('\n').filter(Boolean).join(' / ') };
}

function savedStatus(stateDir) {
  const path = join(stateDir, 'purchases.sqlite');
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare("SELECT status FROM operations WHERE kind = 'purchase'").get()?.status ?? null; } finally { db.close(); }
}

/** What the order cost and brought so far. Signatures and sends count this order's transactions, not the seller's Listing. */
function counts(world) {
  const sent = world.node.broadcasts.map(kindOf).filter((kind) => kind !== 'Listing'), status = savedStatus(world.options.stateDir);
  const rows = world.own.run(() => world.ledger()).rows, released = rows.filter(({ outcome }) => outcome === 'released').length;
  return { payments: sent.filter((kind) => kind === 'native').length, deliveries: sent.filter((kind) => kind === 'Deliverable').length,
    signatures: world.signedTransactions.map(kindOf).filter((kind) => kind !== 'Listing'), sends: sent, released, status,
    approvals: rows.filter(({ signAuthorized }) => signAuthorized).map(({ artifactKind, outcome, reason, retained }) => `${artifactKind} ${outcome ?? 'open'} ${reason ?? '-'} retained=${retained}`),
    freed: released + Number(['cancelled', 'superseded'].includes(status)) };
}

const isSent = (world, kind) => world.node.broadcasts.some((tx) => kindOf(tx) === kind);
const isSigned = (world, kind) => world.signedTransactions.some((tx) => kindOf(tx) === kind);
const MOMENTS = {
  'delivery signed and kept, right before its send': (world, atGate) => atGate && world.node.confirms.some((tx) => kindOf(tx) === 'Deliverable') && !isSent(world, 'Deliverable'),
  'delivery signed, not yet kept': (world) => isSigned(world, 'Deliverable') && !isSent(world, 'Deliverable'),
  'after payment, before delivery': (world) => isSent(world, 'native') && !isSigned(world, 'Deliverable'),
  'before the order': (world) => !isSent(world, 'Agreement'),
};
let stopped = null;

async function runCase(t, { name, side, moment, kind }) {
  const healthy = side === null;
  const world = await worldWith(t, healthy ? { due: null } : { answer: kind === 'FAILS' ? cut : busy, due: (asking, now, atGate) => asking === side && MOMENTS[moment](now, atGate) });
  const runs = [], delivered = [];
  world.begin();
  await world.own.run(async () => {
    for (let run = 1; run <= (healthy ? 1 : 1 + RERUNS); run++) {
      world.run = run;
      runs.push(await buy(world, run));
      delivered.push(runs.at(-1).exit === 0);
      if (runs.at(-1).exit === 0) break;
    }
  });
  const seen = counts(world), { hit } = world;
  const row = { case: name, side: side ?? '-', moment: moment ?? '-', answer: kind ?? 'healthy', goes_on_by_itself: delivered[0] ? 'yes' : 'no',
    after_same_command: delivered[0] ? 'not needed' : delivered[1] ? 'yes' : delivered[2] ? 'only after the second time' : 'no', payments: seen.payments, deliveries: seen.deliveries,
    signatures: countOf(seen.signatures), sends: countOf(seen.sends), freed: seen.freed, questions_buyer: runs.map(({ questions }) => questions).join('+'),
    questions_seller: world.manual.asked.length, failed_route_answers: hit.count, route_checks_before: hit.before, route_checks_after: hit.after, asked_by: hit.by || '-',
    seller_answers: countOf(world.sellerAnswers), screen_words: runs.map(({ words, stop }, index) => `run ${index + 1}: ${words || `(nothing) stop ${stop?.code ?? stop?.reason}`}`).join(' | ') };
  if (OUT) {
    const file = join(OUT, 'CASES.tsv');
    if (!existsSync(file)) appendFileSync(file, `${COLUMNS.join('\t')}\n`);
    appendFileSync(file, `${COLUMNS.map((column) => String(row[column]).replace(/\s+/g, ' ')).join('\t')}\n`);
  }
  for (const [index, { steps, stop }] of runs.entries()) t.diagnostic(`run ${index + 1}: last steps ${JSON.stringify(steps.slice(-3))} stop ${JSON.stringify(stop)}`);
  t.diagnostic(`saved purchase ${seen.status}, seller approvals: ${seen.approvals.join('; ')}`);
  return { row, hit, seen, good: delivered.includes(true) && seen.payments === 1 && seen.deliveries === 1 };
}

test('control: without a failed answer the command buys once and delivers once', async (t) => {
  const { row, good } = await runCase(t, { name: '0', side: null });
  assert.equal(good, true, JSON.stringify(row));
});

const CASES = [
  ['9', 'seller', 'delivery signed and kept, right before its send', 'FAILS'],
  ['1', 'seller', 'after payment, before delivery', 'FAILS'],
  ['2', 'seller', 'after payment, before delivery', 'BUSY'],
  ['3', 'buyer', 'after payment, before delivery', 'FAILS'],
  ['4', 'buyer', 'after payment, before delivery', 'BUSY'],
  ['5', 'seller', 'before the order', 'FAILS'],
  ['6', 'seller', 'before the order', 'BUSY'],
  ['7', 'buyer', 'before the order', 'FAILS'],
  ['8', 'buyer', 'before the order', 'BUSY'],
  ['extra', 'seller', 'delivery signed, not yet kept', 'FAILS'],
];
for (const [name, side, moment, kind] of CASES) {
  test(`case ${name}: one route check of the ${side} ${kind === 'FAILS' ? 'fails' : 'meets a busy node'} ${moment}, and the order still pays once and delivers once`, { timeout: CASE_LIMIT_MS }, async (t) => {
    if (stopped) return t.skip(`case ${stopped} was not good`);
    const { row, hit, seen, good } = await runCase(t, { name, side, moment, kind });
    assert.equal(hit.count, 1, `the failed answer was the route check's: ${JSON.stringify(row)}`);
    // A paid order that is not delivered, a second payment or a freed purchase ends the run. An order that ended unpaid only fails its case.
    if (!good && (seen.payments > 0 || seen.freed > seen.released)) stopped = name;
    assert.equal(good, true, JSON.stringify(row));
  });
}
