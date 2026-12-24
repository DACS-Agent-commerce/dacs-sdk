// Test-only node that shows another transaction of the wallet at the account number of a retained write, in the form a real node
// returns it: signed, with its true hash. It answers a world of native-create-boundary.mjs. No network, chain or funds.
import assert from 'node:assert/strict';
import { nativePaymentContent, nodeTransactionAnswer, signedTransaction } from '../../../../test/helpers/node-transaction-answer.mjs';
import { NOW } from './native-create-world.mjs';
import { networkInfo } from './network-info.mjs';

// BLOCK is high enough for an activation window of 50 blocks to end below it.
export const NUMBER = 1, BLOCK = 57, LATE_BLOCK = 59;
export const STRANGER = `0x${'5'.repeat(64)}`;
export const envelope = (result, response, extra) => ({ result, response, require_reply: false, extra });
export const unknown = () => envelope(200, { state: 'unknown' }, '');
export const notFound = (checkedThroughBlock) => envelope(404, null, { reason: 'not_found', checkedThroughBlock });
export const block = (number, hashes) => ({ number, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: hashes } });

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
 * the answer's `ed25519_signature`. `status`, `block`, `number`, `ownStatus` and `ownBody` are the node's other replies, `network` its
 * `getNetworkInfo` envelope, `late` the block LATE_BLOCK and `identity` another answer to the chain identity read. `asked(name)`
 * runs before each answer, and `requests` lists the names asked.
 */
export function usedNumber(c) {
  const { address, signHex } = c.world.wallet, requests = [];
  const node = { address, requests, prefix: '', number: NUMBER, status: { state: 'included', blockNumber: BLOCK }, block: null, late: null, identity: null, asked: () => {},
    content: nativePaymentContent({ from: address, to: STRANGER, amount: '1', nonce: NUMBER, timestamp: NOW }), body: {}, serve: (answer) => answer,
    ownStatus: unknown(), ownBody: notFound(BLOCK + 2), network: envelope(200, networkInfo(), null),
    signed: () => signedTransaction(node.content, signHex, node.prefix),
    get hash() { return node.signed().hash; } };
  const body = () => {
    const signed = node.signed(), otherKey = node.content.from !== address;
    return node.serve({ ...nodeTransactionAnswer(signed, { blockNumber: BLOCK }), ...(otherKey ? { signature: { type: 'falcon', data: `0x${'7'.repeat(64)}` }, ed25519_signature: signed.signature.data } : {}), ...node.body });
  };
  const own = (hash) => hash !== node.hash;
  const answers = {
    getTransactionStatus: ({ hash }) => (own(hash) ? ['status own', node.ownStatus] : ['status other', envelope(200, node.status, '')]),
    getTxByHash: ({ hash }) => (own(hash) ? ['body own', node.ownBody] : ['body other', envelope(200, body(), null)]),
    getAddressNonce: () => ['number', envelope(200, node.number, null)],
    getNetworkInfo: () => ['network', node.network],
    getBlockByNumber: ({ blockNumber }) => (blockNumber === BLOCK ? ['block', envelope(200, node.block ?? block(BLOCK, [node.hash]), null)]
      : blockNumber === LATE_BLOCK ? ['late block', envelope(200, node.late, null)] : ['identity', node.identity ?? undefined]),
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

/** The readback of `tx` that names `consumedByHash` as the transaction that used its number. */
export const prove = (c, tx, consumedByHash) => c.world.capability.binding({ phase: 'readback', address: c.world.wallet.address, hash: tx.hash, consumedByHash });
/** The transfer's own row and the wallet's lane row. */
export const rowsOf = async (c, tx) => [await c.journal.get(`devnet/native-transfer/${tx.hash}`), await c.journal.get(c.world.laneKey)];
/** What the readback of `tx` answers once it is finished by the transaction `consumedByHash`. */
export const released = (tx, consumedByHash) => ({ disposition: 'failed', hash: tx.hash, nonce: NUMBER, noResend: true, resolved: true, consumedByHash });
/** What both rows of a finished write keep of the transaction that used its number. */
export const finishedBy = (supersededByHash) => ({ supersededByHash, blockNumber: BLOCK });
/** Proves `tx` finished by `consumedByHash`, in the answer and in both rows. */
export async function assertReleased(c, tx, consumedByHash, message) {
  assert.deepEqual(await prove(c, tx, consumedByHash), released(tx, consumedByHash), message);
  for (const row of await rowsOf(c, tx)) assert.deepEqual([row.stage, row.failure, row.signedTransaction.hash], ['failed', finishedBy(consumedByHash), tx.hash], message);
}
