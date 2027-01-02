// Unshipped test helper: a seller's payment evidence from the paid order to the record on the chain. The real evidence journal and pass
// run over the client's real adapter and signer reservations and a scripted chain (dacs-client's evidence-write-chain.mjs). `ask` stands
// for the agent's part of one buyer request: it reads the record back, asks the journal while no record is there, and keeps its answer.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { evidenceAdapter, evidenceChain, evidenceOf, memoryJournal } = await import('../../../dacs-client/test/helpers/evidence-write-chain.mjs');
const { recordingApproval } = await import('../../../dacs-client/test/helpers/payment-evidence-approval-double.mjs');
const { createPaymentEvidenceWalletJournal } = await import('../../src/dacs/payment-evidence-wallet-journal.mjs');
const { createPaymentEvidencePass } = await import('../../src/dacs/payment-evidence-pass.mjs');

const { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } = await import('@kynesyslabs/dacs/substrate');

/** The first block at which a write signed at block `reference` is eligible to close (11 blocks past signing). */
export const closeAt = (reference) => reference + EXECUTION_WINDOW_BLOCKS;
/** The first block at which a write closed at block `closingBlock` is proven over: 11-block window and 5-block margin. */
export const overAt = (closingBlock) => closingBlock + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
export const FIRST_BLOCK = 100;
const READ_TIMEOUT_MS = 5_000;

export function assertReplacementReads(calls, hashes) {
  const ask = calls.findIndex(c => c.message === 'approval');
  assert.ok(ask >= 0);
  for (const phase of [calls.slice(0, ask), calls.slice(ask + 1)]) for (const hash of hashes) {
    for (const message of ['getTransactionStatus', 'getTxByHash']) {
      assert.ok(phase.some(c => c.message === message && c.data.hash === hash), `${message} for ${hash}`);
    }
  }
  assert.equal(calls.slice(ask).filter(c => c.message === 'getTransactionHistory').length, 0);
}

/** The evidence journal over `wallet`'s adapter through the payment-evidence pass; `operations` collects the passes it ran. */
export function openEvidenceJournal({ directory, wallet, operations = [], readTimeoutMs = READ_TIMEOUT_MS }) {
  const pass = createPaymentEvidencePass({ adapter: wallet.adapter, runCreate: async (operation, work) => { operations.push(operation); return work(); } });
  return createPaymentEvidenceWalletJournal({ path: join(directory, 'evidence.sqlite'), ...pass, readNetworkInfo: () => wallet.readNetworkInfo(), readTimeoutMs });
}

// The scripted chain never applies a hash again that already stands in a block; its network answer names the fork for that rule too.
function chainOfSeller() {
  const chain = evidenceChain({ reviewed: true, head: FIRST_BLOCK }), { handle } = chain;
  chain.handle = async (body) => {
    const answer = await handle(body);
    if (body.params[0].message === 'getNetworkInfo' && answer?.response?.forks) answer.response.forks.nonceEnforcement ??= { activated: true, activationHeight: 0 };
    return answer;
  };
  return chain;
}

/**
 * The seller of one test. `chain` is the scripted chain and `approval` the operator's ledger, both of which outlive a stop.
 * `ask(label)` is one buyer request of the order `label` and resolves the code of its refusal or the journal's status. `order(label)`
 * holds what the agent keeps: `answer`, `error` and `deliveries`, the records a delivery rested on. `stopAt(point)` stops the process at
 * that point of the next request: `{ put, when }` is a save of the signer reservation, counted from 0, `when` 'before' or 'after' it,
 * and 'confirmation', 'send' or 'answer' stop it before its confirmation, after its send, or before the agent keeps the answer.
 * `stopped` tells whether it was. `restart()` starts the seller again over the same files, as its production start does. `counts()` is
 * what all processes did. `readTimeoutMs` is the journal's time for one read, and `ask(label, { recheck })` passes the journal the agent's
 * last check before a send.
 */
export async function evidenceSeller(t, { readTimeoutMs } = {}) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'evidence-replacement-')));
  const stored = memoryJournal(), chain = chainOfSeller(), approval = recordingApproval(), orders = new Map(), operations = [], wallets = [];
  writeFileSync(join(directory, 'reservations'), '', { mode: 0o600 });
  let journal, stop = null, stopped = false, puts = 0;
  const die = () => { stopped = true; throw new Error('TEST-the process stopped'); };
  const alive = () => { if (stopped) die(); };
  const reservations = { ...stored, path: join(directory, 'reservations'), inspectLocks: () => [], releaseAbandonedLock: () => {},
    get: async (name) => { alive(); return stored.get(name); },
    async put(name, value) {
      alive();
      const here = stop?.put === puts++;
      if (here && stop.when === 'before') die();
      await stored.put(name, value);
      if (here) die();
    } };
  const handle = async (body) => {
    alive();
    const step = body.params[0].extra;
    if (step === 'confirmTx' && stop === 'confirmation') die();
    const answer = await chain.handle(body);
    if (step === 'broadcastTx' && stop === 'send') die();
    return answer;
  };
  const fetchImpl = async (url, init = {}) => (init.method === 'POST' ? Response.json(await handle(JSON.parse(init.body))) : chain.fetchImpl(url, init));
  async function start() {
    const wallet = evidenceAdapter({ chain, journal: reservations, approval, handle, fetchImpl });
    await wallet.reservations.recover({ stateOwnership: { directory, held: async () => true } });
    wallets.push(wallet);
    journal = openEvidenceJournal({ directory, wallet, operations, readTimeoutMs });
  }
  const order = (label) => {
    if (!orders.has(label)) orders.set(label, { answer: null, error: null, deliveries: new Set() });
    return orders.get(label);
  };
  // The agent's readback: it delivers once the chain executed the very bytes the journal names, and asks only while no record is there.
  async function readBack(label) {
    const { logicalAddress } = evidenceOf(label), records = chain.programs(logicalAddress), named = await journal.readSignedProjection({ logicalAddress });
    if (named !== null && records.includes(named.hash)) order(label).deliveries.add(named.hash);
    return records.length > 0;
  }
  const seller = { directory, chain, approval, operations, order, get wallet() { return wallets.at(-1); }, get journal() { return journal; }, get stopped() { return stopped; },
    stopAt(point) { stop = point; puts = 0; },
    async restart() { journal.close(); stop = null; stopped = false; await start(); },
    async ask(label = 'a', { recheck } = {}) {
      const kept = order(label);
      if (await readBack(label)) return 'recorded';
      try {
        const attempt = { outcome: kept.answer ? 'sent' : 'not-sent', answer: kept.answer };
        const answer = await journal.ensureEvidence({ ...evidenceOf(label), expectedJournalId: journal.journalId, authorize: () => true, recheck, attempt });
        if (stop === 'answer') die();
        Object.assign(kept, { answer, error: null });
      } catch (error) {
        kept.error = error;
        return error.code;
      }
      await readBack(label);
      return kept.answer.status;
    },
    records: (label = 'a') => chain.programs(evidenceOf(label).logicalAddress),
    counts: (label = 'a') => ({ signatures: wallets.reduce((sum, { signatures }) => sum + signatures, 0), sends: chain.broadcasts.length, records: seller.records(label).length, deliveries: order(label).deliveries.size }) };
  t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
  await start();
  return seller;
}

/**
 * Puts the seller `s` on a virtual clock (timers and `performance.now()`), `now` in milliseconds. While `run(work)` runs, its node answers
 * one read at a time, each `readMs` after the one before; at any other time it answers at once and the clock stands still. `reads(count)`
 * is that many reads of the agent itself.
 */
export function slowNode(t, { chain }, readMs) {
  const { handle, fetchImpl } = chain, TICK_MS = 100, TURNS_PER_TICK = 6, LONGEST_RUN_MS = 3_600_000;
  let slow = false, line = Promise.resolve();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => node.now);
  const read = () => {
    if (!slow) return undefined;
    line = line.then(() => new Promise((resolve) => { setTimeout(resolve, node.readMs); }));
    return line;
  };
  chain.handle = async (body) => { await read(); return handle(body); };
  chain.fetchImpl = async (url, init) => { await read(); return fetchImpl(url, init); };
  const node = { now: 0, readMs,
    async reads(count) { for (let at = 0; at < count; at += 1) await read(); },
    async run(work) {
      const from = node.now;
      let ended = false;
      slow = true;
      const result = work().finally(() => { ended = true; });
      result.catch(() => {});
      for (;;) {
        for (let turn = 0; turn < TURNS_PER_TICK; turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
        if (ended) break;
        if (node.now - from > LONGEST_RUN_MS) throw new Error('TEST-the work does not end');
        node.now += TICK_MS;
        t.mock.timers.tick(TICK_MS);
      }
      slow = false;
      return result;
    } };
  return node;
}
