// Test-only node that shows another transaction of the wallet at the account number of a retained write, in the form a real node
// returns it: signed, with its true hash. It answers a world of native-create-boundary.mjs, and serves the blocks that show whether the
// retained write itself can still run. No network, chain or funds.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { nativePaymentContent, nodeTransactionAnswer, signedCreateContent, signedTransaction } from '../../../../test/helpers/node-transaction-answer.mjs';
import { JOB_IDS, NOW } from './native-create-world.mjs';
import { releaseNetworkInfo } from './network-info.mjs';

// BLOCK, which lists the other transaction, is high enough for an activation window of 50 blocks to end below it. A write signed at
// REFERENCE can run up to LAST_RUN, and is proven over at PROVEN.
export const NUMBER = 1, REFERENCE = 50, BLOCK = 57, LAST_RUN = REFERENCE + 11, PROVEN = LAST_RUN + 16, LATE_BLOCK = PROVEN + 2;
export const STRANGER = `0x${'5'.repeat(64)}`;
export const envelope = (result, response, extra) => ({ result, response, require_reply: false, extra });
export const unknown = () => envelope(200, { state: 'unknown' }, '');
export const notFound = (checkedThroughBlock) => envelope(404, null, { reason: 'not_found', checkedThroughBlock });
export const blockHash = number => number.toString(16).padStart(64, '0');
export const block = (number, hashes, hashAt = blockHash) => ({ number, status: 'confirmed', hash: hashAt(number),
  content: { previousHash: hashAt(number - 1), ordered_transactions: hashes } });

/** What a signature over a transaction hash puts before it once the node's signature domain is active for `chainId`. */
export const domainPrefix = (chainId) => `demos-tx:v1:${chainId}:`;

/** `content` with its members in the order the node returns them. */
export function servedOrder(content) {
  const order = Object.keys(nodeTransactionAnswer({ content }).content).filter((member) => Object.hasOwn(content, member));
  return Object.fromEntries(order.map((member) => [member, content[member]]));
}

/**
 * Lets the node of the world `c` show another transaction at NUMBER. `content` is what that transaction signed, by default a native
 * payment of the wallet, and may be changed or replaced at any time: `signed()` gives it with its true hash and the wallet's
 * signature over `prefix` and that hash, `hash` is that hash, and the block lists it. `body` replaces members of the `getTxByHash`
 * answer, and `serve(answer)` may change or replace the whole answer. When `content.from` is another key, the wallet's signature is
 * the answer's `ed25519_signature`. `head` is the last confirmed block, two after BLOCK at first, `status`, `block`, `number`, `ownStatus` and
 * `ownBody` are the node's other replies, `network` its `getNetworkInfo` envelope, `late` the block LATE_BLOCK and `identity` another
 * answer to the chain identity read. `asked(name)` runs before each answer, and `requests` lists the names asked. With `named` the
 * account history answers as a real node's does: it lists the other transaction once the account number has reached NUMBER. Without it
 * the history cannot be read. `history` replaces that answer.
 */
export function usedNumber(c, { named = false } = {}) {
  const { address, signHex } = c.world.wallet, requests = [];
  const node = { address, requests, named, prefix: '', number: NUMBER, head: BLOCK + 2, status: { state: 'included', blockNumber: BLOCK }, block: null, late: null, identity: null, asked: () => {},
    content: nativePaymentContent({ from: address, to: STRANGER, amount: '1', nonce: NUMBER, timestamp: NOW }), body: {}, serve: (answer) => answer,
    ownStatus: undefined, ownBody: null, network: envelope(200, releaseNetworkInfo(), null),
    signed: () => signedTransaction(node.content, signHex, node.prefix),
    get hash() { return node.signed().hash; } };
  const body = () => {
    const signed = node.signed(), otherKey = node.content.from !== address;
    return node.serve({ ...nodeTransactionAnswer(signed, { blockNumber: BLOCK }), ...(otherKey ? { signature: { type: 'falcon', data: `0x${'7'.repeat(64)}` }, ed25519_signature: signed.signature.data } : {}), ...node.body });
  };
  const own = (hash) => hash !== node.hash;
  const listed = (number) => (number > node.head ? null : number === BLOCK ? node.block ?? block(BLOCK, [node.hash]) : (number === LATE_BLOCK && node.late) || block(number, []));
  const answers = {
    getTransactionStatus: ({ hash }) => (own(hash) ? ['status own', node.ownStatus ?? envelope(404, { state: 'unknown', checkedThroughBlock: node.head }, { reason: 'not_found' })] : ['status other', envelope(200, node.status, '')]),
    getTxByHash: ({ hash }) => (own(hash) ? ['body own', node.ownBody ?? notFound(node.head)] : ['body other', envelope(200, body(), null)]),
    getTransactionHistory: () => ['history', node.history ?? (named ? envelope(200, node.number >= NUMBER ? [body()] : [], null) : envelope(503, null, null))],
    getAddressNonce: () => ['number', envelope(200, node.number, null)],
    getLastBlockNumber: () => ['head', envelope(200, node.head, null)],
    getNetworkInfo: () => ['network', node.network],
    getBlockByNumber: ({ blockNumber }) => (blockNumber === 0 ? ['identity', node.identity ?? undefined] : [`block ${blockNumber}`, envelope(200, listed(blockNumber), null)]),
  };
  c.answer = (message, call) => {
    if (!Object.hasOwn(answers, message)) return undefined;
    const [name] = answers[message](call.data);
    if (requests.at(-1) !== name || name !== 'identity') requests.push(name);
    node.asked(name);
    return structuredClone(answers[message](call.data)[1]);
  };
  return node;
}

/** A seller's own CREATE signed at REFERENCE and NUMBER, which the node took. */
export async function sentCreate(c) {
  const made = await c.world.makeCreate(JOB_IDS[0], NUMBER);
  const tx = { ...made, ...signedTransaction(signedCreateContent(made.content, { referenceBlock: REFERENCE }), c.world.wallet.signHex) };
  const lease = await c.world.lease();
  await c.world.broadcast(lease, await c.world.confirm(tx), tx.hash);
  await c.world.release(lease);
  return tx;
}
/** Keeps the signed payment `tx` as sent once: both its rows, and the wallet's whole history of confirming and sending it. */
export async function keepSentPayment(c, tx) {
  await c.world.retain(tx, 'broadcast-accepted', { tries: null });
  const bytes = Buffer.from(JSON.stringify(tx)), record = { lane: c.world.laneKey, artifactHash: createHash('sha256').update(bytes).digest('hex'), operationId: 'TEST-lease', pinVersion: c.bound.binding.profile.pinVersion };
  for (const [passId, state] of [['p1', 'signed'], ['p1', 'confirm-started'], ['p1', 'confirm-acknowledged'], ['p2', 'signed'], ['p2', 'dispatch-started'], ['p2', 'dispatch-acknowledged']]) {
    await c.history.append({ ...record, passId, state, ...(state === 'signed' ? { bytes: bytes.toString('base64') } : {}),
      ...(state === 'confirm-acknowledged' ? { confirmation: { result: 200, response: { data: { valid: true, transaction: tx } } } } : {}) });
  }
}

/** The readback of `tx` that names `consumedByHash` as the transaction that used its number. */
export const prove = (c, tx, consumedByHash) => c.world.capability.binding({ phase: 'readback', address: c.world.wallet.address, hash: tx.hash, consumedByHash });
/** The transfer's own row and the wallet's lane row. */
export const rowsOf = async (c, tx) => [await c.journal.get(`devnet/native-transfer/${tx.hash}`), await c.journal.get(c.world.laneKey)];
/** What the readback of `tx` answers once its own blocks have shown that it can never run. */
export const released = (tx) => ({ disposition: 'failed', hash: tx.hash, nonce: NUMBER, noResend: true, resolved: true, neverExecuted: true });
/** What both rows of a finished write keep of that proof. */
export const OVER = Object.freeze({ blockNumber: LAST_RUN, nonceFence: NUMBER - 1 });
/** `tx` stays held beside the transaction `consumedByHash`: its readback is pending and both rows are as they were. */
export async function assertHeld(c, tx, consumedByHash, message) {
  const before = await rowsOf(c, tx);
  assert.equal((await prove(c, tx, consumedByHash)).disposition, 'pending', message);
  assert.deepEqual(await rowsOf(c, tx), before, `${message}: the rows are unchanged`);
}
/**
 * `tx` stays held beside the transaction `node` shows, and while its own blocks are not all confirmed. At PROVEN it is over, in the answer
 * and in both rows. Neither the other transaction nor the account number is read; beside a `named` node the last proof asks the number once,
 * and the other transaction once when the number is used.
 */
export async function assertReleased(c, tx, node, message) {
  await assertHeld(c, tx, node.hash, message);
  for (const head of [LAST_RUN, PROVEN - 1]) {
    node.head = head;
    assert.equal((await prove(c, tx, node.hash)).disposition, 'pending', `${message}: block ${head}`);
  }
  node.head = PROVEN;
  assert.deepEqual(await prove(c, tx, node.hash), released(tx), message);
  for (const row of await rowsOf(c, tx)) assert.deepEqual([row.stage, row.failure, row.signedTransaction.hash], ['failed', OVER, tx.hash], message);
  const asked = !node.named ? [] : node.number >= NUMBER ? ['number', 'status other', 'body other'] : ['number'];
  assert.deepEqual(node.requests.filter((name) => ['status other', 'body other', 'number'].includes(name)), asked, message);
}
