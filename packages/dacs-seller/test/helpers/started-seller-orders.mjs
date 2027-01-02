// Unshipped test helper: paid orders at a seller that runs as `dacs-seller start` runs it, over the purchase world
// (cli-start-purchase-world.mjs), with a node a test can put its own answers in front of. The node confirms more blocks before each
// payment request, pages the wallet's history and lists a write it recorded as failed in that record's block. The test file
// registers installFactoryStandIns() before this module loads.
import assert from 'node:assert/strict';
import { nodeTransactionAnswer } from '../../../../test/helpers/node-transaction-answer.mjs';

const { jsonResponse, ok } = await import('./seller-node-wallet-world.mjs');
const { buyerDriver, purchaseWorld } = await import('./cli-start-purchase-world.mjs');
const { brief } = await import('./claim-moments.mjs');
const { deliverableAddress, paymentEvidenceAddress } = await import('../../src/dacs/purchase-protocol.mjs');
const { networkInfo, recordedReads } = await import('../../../dacs-client/test/helpers/tp1-node-fixture.mjs');

const RAIL = 'demos-native:DEM', PAYMENT_PHASE = 2;
// More blocks than a signed write's 11-block execution window and 5-block margin.
const BLOCKS_BETWEEN_REQUESTS = 20;
const field = (fill, bytes) => ({ type: 'ed25519', data: `0x${fill.repeat(bytes * 2)}` });

/** The attributes of a node's record of a write whose signed reference block had expired. */
export const TOO_OLD = Object.freeze({ code: 'TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE', message: 'Reference block expired. Expected: 898 - 899 got 1', reference_block: 1 });
/** The JSON-RPC call of a node request, or undefined for a read of a storage program. */
export const callOf = (row) => row.body?.params?.[0];
/** The transaction a node request carries at `stage`, 'confirmTx' or 'broadcastTx', or null. */
export function transactionIn(row, stage) {
  const call = callOf(row);
  if (call?.extra !== stage) return null;
  return stage === 'confirmTx' ? call.data : call.data.response.data.transaction;
}
/** The logical address a storage CREATE writes, or undefined. */
export const addressOf = (transaction) => transaction?.content?.data?.[1]?.metadata?.logicalAddress;
/** The node's refusal of the confirmation of `transaction`: it names no transaction, as a busy node's does. */
export const refusedConfirmation = (transaction) => jsonResponse(ok({ data: { valid: false, reference_block: transaction.content.reference_block + BLOCKS_BETWEEN_REQUESTS, message: 'TEST-refused', gas_operation: null, transaction: null },
  signature: field('5', 64), rpc_public_key: field('6', 32) }));
/** Asserts that `answer`, to a payment request, delivered the order: `delivery-ready` is the last answer of a seller that publishes no delivery evidence, the default. */
export const assertDelivered = (answer, label) => assert.deepEqual([answer.status, answer.body?.status, answer.body?.delivery?.status, answer.body?.delivery?.reason], [200, 'payment-evidenced', 'delivery-ready', undefined], `${label}: ${brief(answer)}`);
export { brief };

// The node of `world` as a chain that goes on: `chain.head` is its last block, and `chain.first` answers a request before anything else.
function advancingChain(world) {
  const { node } = world, failed = new Map(), chain = { head: 1, first: () => undefined };
  const failedIn = (blockNumber) => [...failed].filter(([, block]) => block === blockNumber).map(([hash]) => hash);
  // A block above the scripted ones, in the recorded shape: it lists the writes the node included there and those it recorded there as
  // failed, or has the time and transactions of `own`.
  const block = (number, own = {}) => {
    const { response } = JSON.parse(recordedReads.reads.find((read) => read.message === 'getBlockByNumber').rawAnswer);
    const included = [...node.applied.values()].filter((transaction) => node.blockOf(transaction) === number).map(({ hash }) => hash);
    return { ...response, number, hash: node.blockHash(number), content: { ...response.content, ordered_transactions: [...included, ...failedIn(number)], ...own, previousHash: node.blockHash(number - 1) } };
  };
  // The world answers the buyer's Agreements and transfers in blocks of their own, before `node.reply`. They belong to this chain: they get
  // its hashes, every recorded column and the envelope of a node's reply.
  const { fetch } = node;
  node.fetch = async (url, init) => {
    const answer = await fetch(url, init), call = JSON.parse(init?.body ?? 'null')?.params?.[0];
    if (call?.message !== 'getBlockByNumber' || call.data.blockNumber <= PAYMENT_PHASE) return answer;
    const { response } = await answer.clone().json();
    return response === null || 'proposer' in response ? answer : jsonResponse(ok(block(call.data.blockNumber, response.content)));
  };
  const previous = node.reply;
  node.reply = async (row) => {
    const answer = await chain.first(row), call = callOf(row);
    if (answer) {
      const body = call?.message === 'getTxByHash' ? (await answer.clone().json()).response : null;
      if (body?.status === 'failed') failed.set(body.hash, body.blockNumber);
      return answer;
    }
    // A node of the build with the execution window also names the fork that never applies a listed hash again.
    if (call?.message === 'getNetworkInfo' && node.version === '1.0.0-rc.35') return jsonResponse(networkInfo(node, { nonceEnforcement: { activated: true, activationHeight: 0 } }));
    if (call?.message === 'getLastBlockNumber') return jsonResponse(ok(chain.head));
    if (call?.message === 'getBlockByNumber' && (failedIn(call.data.blockNumber).length > 0 || (call.data.blockNumber > PAYMENT_PHASE && call.data.blockNumber <= chain.head))) return jsonResponse(ok(block(call.data.blockNumber)));
    // A write the node did not find, searched through its head.
    if (call?.message === 'getTransactionStatus' && !node.applied.has(call.data.hash)) return jsonResponse({ result: 404, response: { state: 'unknown', checkedThroughBlock: chain.head }, require_reply: false, extra: { reason: 'not_found' } });
    if (call?.message === 'getTxByHash' && !node.applied.has(call.data.hash)) return jsonResponse({ result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock: chain.head } });
    if (call?.message === 'getTransactionHistory' && call.data.type === 'all') {
      const { address, start, limit } = call.data, rows = [...node.applied.values()].filter(({ content }) => content.from === address).reverse();
      return jsonResponse(ok(rows.slice(start, start + limit).map((transaction) => nodeTransactionAnswer(transaction, { blockNumber: node.blockOf(transaction) }))));
    }
    return previous?.(row);
  };
  return chain;
}

/**
 * Starts a seller with an empty order book. `deployment` (asked-line-deployment.mjs `windowDeployment(t)`), when given, is the endpoint
 * and evidence reader of a node that reports 1.0.0-rc.35 with the referenceBlockRoom10 fork before the seller's first start. Resolves:
 * - `committed()`: a new order with its Agreement committed, ready to be paid; resolves its job id;
 * - `pay(order, blocks)`: the buyer's payment request for the order, over its one transfer, after the chain confirmed more blocks (20 by default); resolves the
 *   host's `{ status, body }`;
 * - `restart()`: closes the seller and starts it again over the same data directory and chain;
 * - `later(ms)`: moves the clock; the buyer reads the seller's discovery again and goes on with its orders;
 * - `answerFirst(reply)`: `reply(row)` sees each node request before the scripted node and may answer it;
 * - `addresses(order)`: `{ paymentRecord }`, the logical address of the order's payment record;
 * - `broadcasts(address)`: the writes for that address the seller sent to the node;
 * - `dataDirectory` for journal reads, `payments` counts buyer transfers and `asks` counts requests to the operator;
 * - `executed(order)`: `{ paymentRecords, deliverables }`, how many writes of each kind the chain executed for the order.
 */
export async function startedSeller(t, { deployment = null, onSigned } = {}) {
  const world = await purchaseWorld(t, { deployment, onSigned }), chain = advancingChain(world), transfers = new Map();
  if (deployment) Object.assign(world.node, { version: '1.0.0-rc.35', room10: true });
  const executedAt = (address) => [...world.node.applied.values()].filter((transaction) => addressOf(transaction) === address).length;
  let payments = 0;
  let seller = await world.start();
  // The buyer reads the commitment back through the seller that runs now. A receipt reader names its chain.
  const { chainIdentity } = seller.walletSession.readCommitmentReceipt;
  const jobs = [], buyerNow = () => buyerDriver(world, { host: seller.host, binding: seller.binding, walletSession: {
    readCommitmentReceipt: Object.assign((...args) => seller.walletSession.readCommitmentReceipt(...args), { chainIdentity }),
    artifactAnchor: { readRetained: (query) => seller.walletSession.artifactAnchor.readRetained(query) },
  } });
  let buyer = await buyerNow();
  return {
    async committed() {
      const job = await buyer.agree(buyer.newJobId()), { jobId } = job, answer = await buyer.commit(jobId);
      assert.equal(answer.body?.status, 'committed', `the order is committed: ${brief(answer)}`);
      jobs.push(job);
      return jobId;
    },
    dataDirectory: world.dataDirectory,
    get payments() { return payments; },
    get asks() { return world.manual.asked.length; },
    async pay(order, blocks = BLOCKS_BETWEEN_REQUESTS) {
      chain.head += blocks;
      const include = world.transfers.include;
      world.transfers.include = (transfer) => {
        payments++;
        const hash = include(transfer);
        transfers.set(order, hash);
        return hash;
      };
      try { return await buyer.pay(order, { txHash: transfers.get(order) ?? null }); } finally { world.transfers.include = include; }
    },
    async restart() {
      await seller.close();
      seller = await world.start();
      buyer.moveTo(seller.host);
    },
    async later(ms) {
      world.wall.offsetMs += ms;
      buyer = await buyerNow();
      for (const job of jobs) buyer.adopt(job);
    },
    answerFirst: (reply) => { chain.first = reply; },
    addresses: (order) => ({ paymentRecord: paymentEvidenceAddress(order, RAIL, PAYMENT_PHASE) }),
    executed: (order) => ({ paymentRecords: executedAt(paymentEvidenceAddress(order, RAIL, PAYMENT_PHASE)), deliverables: executedAt(deliverableAddress(order)) }),
    broadcasts: (address) => world.node.broadcasts.filter((transaction) => addressOf(transaction) === address),
  };
}
