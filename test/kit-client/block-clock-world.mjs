import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mock } from 'node:test';
import { installPaidWorldSeams } from './paid-world-seams.mjs';

// One paid purchase with the kit's real buyer, seller, wallet and stores against the fixture chain, where the chain, the buyer and the
// seller each have a clock of their own. Every transaction gets a block of its own, stamped in whole seconds of the chain's time.
const seams = await installPaidWorldSeams({ mock });
const { T0, jsonResponse, ok } = await import('../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs');
const { createPaidWorld, assertPaidResult } = await import('./paid-world.mjs');

const POLL_MS = 2_000, MAX_POLLS = 45, INNER = 'x-block-clock-inner';
const BLOCK_READS = new Set(['getTransactionStatus', 'getTxByHash', 'getBlockByNumber']);
const kindOf = ({ content }) => (content.type === 'storageProgram' ? content.data[1].metadata?.artifactKind : undefined) ?? content.type;

/**
 * One purchase. `early(kind)` is how many ms before it was sent the block of a transaction of that kind is stamped, and `wait(kind)` how many
 * ms pass for everyone until that block is shown. `clocks({ count, polls })` gives how many ms the buyer's and the seller's clock are ahead
 * of the chain's at that moment: `count(kind)` is the number of transactions sent so far, `polls` the buyer's delivery polls so far.
 * `startMs` is how long before the purchase the Listing was published, by the chain's time.
 * `observeBlock` can update a block answer before it leaves the simulated node.
 */
export async function buyByBlocks(t, { early = () => 0, wait = () => 0, clocks = () => ({}), startMs = 0, maxPolls = MAX_POLLS, observeBlock } = {}) {
  const world = await createPaidWorld(t, { seams }), prior = world.node.intercept, forward = world.options.fetchImpl;
  const count = (kind) => world.node.broadcasts.filter((tx) => kindOf(tx) === kind).length;
  // Both sides read the world's one clock; what it shows depends on which side reads it. The buyer runs inside `buyerSide`.
  const buyerSide = new AsyncLocalStorage();
  let chainMs = world.wall.offsetMs + startMs;
  const chainNow = () => T0 + chainMs;
  Object.defineProperty(world.wall, 'offsetMs', { get: () => chainMs + (clocks({ count, polls: world.active.length })[buyerSide.getStore() ?? 'seller'] ?? 0) });
  const blocks = new Map(), stamps = new Map(), kinds = new Map(), answers = [];
  const watched = async (url, init) => {
    const response = await forward(url, init);
    if (new URL(url).pathname.endsWith('/sessions/commands')) {
      const route = JSON.parse(Buffer.from(init.body).toString()).body.route.split('/').pop();
      const answer = JSON.parse(await response.clone().text()), { status, error, delivery } = answer.result?.answer ?? answer;
      answers.push([route, response.status, error ?? delivery?.status ?? status, delivery?.reason].filter((part) => part !== undefined).join(' '));
    }
    return response;
  };
  world.options.fetchImpl = watched;
  globalThis.__dacsTestnetBuyFetchImpl = watched;
  world.node.intercept = async (row) => {
    if (row.headers[INNER]) return prior(row);
    const { message, data, extra } = row.body?.params?.[0] ?? {};
    if (extra === 'broadcastTx') {
      const tx = data.response.data.transaction, first = !blocks.has(tx.hash);
      if (first) {
        blocks.set(tx.hash, blocks.size + 2);
        kinds.set(blocks.get(tx.hash), kindOf(tx));
        stamps.set(blocks.get(tx.hash), Math.floor((chainNow() - early(kindOf(tx))) / 1000));
      }
      const response = await prior(row);
      if (first) chainMs += wait(kindOf(tx));
      return response;
    }
    if (message === 'getLastBlockNumber') return jsonResponse(ok(blocks.size + 1));
    if (!BLOCK_READS.has(message) || !(blocks.has(data?.hash) || stamps.has(data?.blockNumber))) return prior(row);
    // The world's own answer to this read, with only the block's number or stamp put in.
    const response = await world.node.fetch(row.url, { method: 'POST', body: JSON.stringify(row.body), headers: { ...row.headers, [INNER]: '1' } });
    world.node.calls.splice(world.node.calls.findIndex((call) => call.headers[INNER]), 1);
    const answer = await response.json();
    if (message === 'getBlockByNumber') {
      answer.response.content.timestamp = stamps.get(data.blockNumber);
      observeBlock?.(answer.response, kinds.get(data.blockNumber), count);
    }
    else if (answer.response?.blockNumber !== undefined) answer.response.blockNumber = blocks.get(data.hash);
    return jsonResponse(answer);
  };
  // Time passes between two polls, as it does outside a test.
  const { setTimer } = world.clock;
  world.clock.setTimer = (fn, ms) => {
    if (ms === POLL_MS && world.prepared.length > 0) chainMs += ms;
    if (world.active.length >= maxPolls) world.options.latch.stop('refused');
    return setTimer(fn, ms);
  };
  const { record } = await buyerSide.run('buyer', () => world.run());
  t.diagnostic(`polls ${world.active.length}; sent ${world.node.broadcasts.map(kindOf).join(', ')}`);
  for (const answer of answers.filter((text, index) => text !== answers[index - 1]).slice(-10)) t.diagnostic(answer);
  return { world, record, count, answers, stage: world.active.at(-1)?.operation?.state?.protocol?.stage };
}

/** One signed and sent payment, one payment evidence and one Deliverable, and the buyer holds its verified delivery. */
export function assertDeliveredOnce({ world, record, count, stage, answers }) {
  assert.equal(world.nativeSignatures.length, 1, `the buyer signs one payment; last answer ${answers.at(-1)}`);
  assert.equal(record.success, true, `paid, but no Deliverable after ${world.active.length} polls; stage ${stage}; last answer ${answers.at(-1)}`);
  assert.deepEqual({ payments: count('native'), paymentEvidence: count('SettlementEvidence'), deliverables: count('Deliverable') }, { payments: 1, paymentEvidence: 1, deliverables: 1 });
  assertPaidResult(world, record);
}
