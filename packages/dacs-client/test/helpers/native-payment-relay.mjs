import { setPaymentTime } from '../../src/wallet/payment-time.mjs';
// The wallet's sending side for a purchase of retained-native-lane-world.mjs: the real Agreement transport and effect boundary
// over the world's journal, against an in-process node, and the purchase's own payment signed by the world's wallet. The world
// needs `pinVersion: BOUND_PIN_VERSION`, so both sides name one pin version. No network, chain or funds.
import { BOUND_PIN_VERSION, writingBoundary } from './transport-boundary.mjs'; // first: it installs the purchase-admission hook
import { createHash } from 'node:crypto';
import { walletPaymentContent } from './signed-transfer.mjs';
import { networkInfo } from './network-info.mjs';
import { IDENTITY, NOW } from './passive-native-world.mjs';
import { createDevnetAgreementTransport } from '../../src/wallet/devnet-native-transport.mjs';
import { nativePayloadDigest } from '../../src/wallet/payload-helpers.mjs';

// The payment builder loads the admission state after the boundary installs its test hook.

export { BOUND_PIN_VERSION, NOW };
// How long the relay waits for a node that does not answer.
const NODE_DEADLINE_MS = 200;
const HEADER_SETS = 6;
const PINS = { network: 'testnet', chainIdentity: IDENTITY, pinVersion: BOUND_PIN_VERSION, endpoint: 'https://rpc.invalid/', transportAuthority: 'TEST-owner' };
const sha = (value) => createHash('sha256').update(value).digest('hex');
let stamps = 0; // each RPC authentication is accepted once, so every one gets its own timestamp

// The connection fence: one holder at a time, in arrival order.
function relayOwner(connectionId = 'TEST-relay') {
  const context = { network: PINS.network, endpoint: PINS.endpoint, transportAuthority: PINS.transportAuthority, connectionId };
  const waiting = [];
  let held = false;
  const grant = () => { if (!held && waiting.length) { held = true; waiting.shift()(); } };
  return { getContext: async () => ({ ...context }), acquireConnectionFence: () => new Promise((resolve) => {
    waiting.push(() => resolve({ context: { ...context }, release() { held = false; grant(); } }));
    grant();
  }) };
}

// Rejects when the request's own deadline ends it; the timer keeps the process alive until then, as an open connection does.
const neverAnswered = (signal) => new Promise((_resolve, reject) => {
  const open = setInterval(() => {}, NODE_DEADLINE_MS);
  signal.addEventListener('abort', () => { clearInterval(open); reject(signal.reason); }, { once: true });
});

/**
 * Opens the relay over `journal`. `nonce()` is the payer nonce the node answers, `confirm` how it answers confirmTx (`accept`, `refuse`,
 * `silent`, or `lost`: the request reaches the node and its answer does not arrive), `stopped()` the host's stop, and
 * `onWrite(key, value)` runs after each durable write. `timeoutMs` is how long it waits for the node. Returns the `transport` and
 * the hashes the node received, as `confirms` and `broadcasts`.
 */
export function openPaymentRelay(journal, { now = () => NOW, nonce = () => 0, confirm = 'accept', stopped = () => false, onWrite = () => {}, broadcastReply, readNode, connectionId, reopenGrants = null, chainIdentity = IDENTITY, timeoutMs = NODE_DEADLINE_MS } = {}) {
  const pins = { ...PINS, chainIdentity };
  const confirms = [], broadcasts = [], owner = relayOwner(connectionId);
  const reads = { getBlockByNumber: ({ blockNumber }) => (blockNumber === 0 ? { number: 0, status: 'confirmed', hash: chainIdentity, content: {} }
    : { number: blockNumber, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: [] } }),
  getNetworkInfo: () => networkInfo(), getAddressNonce: () => nonce() };
  const fetchImpl = async (_url, { body, signal }) => {
    const call = JSON.parse(body).params[0];
    const answer = (response) => Response.json({ result: 200, response, require_reply: false, extra: null });
    if (call.extra === 'confirmTx') {
      confirms.push(call.data.hash);
      if (confirm === 'silent') return neverAnswered(signal);
      if (confirm === 'lost') throw new Error('TEST-no-reply');
      return answer({ data: { valid: confirm === 'accept', reference_block: call.data.content.reference_block, gas_operation: null, transaction: call.data } });
    }
    if (call.extra === 'broadcastTx') {
      const txHash = call.data.response.data.transaction.hash;
      broadcasts.push(txHash);
      if (broadcastReply) return broadcastReply(txHash);
      return new Response(JSON.stringify({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash: txHash, disposition: 'mempool' } }), { headers: { 'content-type': 'application/json' } });
    }
    if (readNode) {
      const reply = await readNode(call.message, call.data);
      if (reply) return reply;
    }
    return answer(reads[call.message](call.data));
  };
  const view = !onWrite ? journal : { ...journal, put: async (key, value) => { await journal.put(key, value); onWrite(key, value); },
    ...(journal.putPaymentPair && { async putPaymentPair(lane, key, value, expected) {
      await journal.putPaymentPair(lane, key, value, expected);
      onWrite(key, value);
      onWrite(lane, value);
    } }),
    appendUnderLock: async (lane, key, value) => { await journal.appendUnderLock(lane, key, value); onWrite(key, value); } };
  const transport = createDevnetAgreementTransport({ expected: pins, journal: view, fetchImpl, now, timeoutMs, inclusionWaitMs: 0, inclusionPollMs: 1,
    stamps: { next: () => now() + stamps++ }, reopenGrants, boundary: writingBoundary({ owner, journal: view, stopped: async () => stopped() }), transportOwner: owner });
  return { transport, confirms, broadcasts };
}

/** The purchase's prepared payment signed by its wallet: the transaction, the transfer a lease names, and the RPC headers of a few requests. `change` replaces members of the signed content. */
export async function signPayment(w, purchase, { clock = NOW, change = {} } = {}) {
  const { from: address, target, amountOs, expectedNonce, payload } = w.coordinates.get(purchase.operationId);
  const content = { ...walletPaymentContent(payload.content), ...change };
  const hash = sha(JSON.stringify(content)), signed = (message) => w.wallet.signHex(message).slice(2), identity = `ed25519:${address}`;
  const headers = Array.from({ length: HEADER_SETS }, () => { const timestamp = String(clock + stamps++); return { identity, timestamp, signature: signed(sha(`${identity}:${timestamp}`)) }; });
  return { address, hash, headers, tx: { content, signature: { type: 'ed25519', data: w.wallet.signHex(hash) }, hash, status: '', blockNumber: null },
    transfer: { nonce: expectedNonce, to: target, amountOs, payloadDigest: await nativePayloadDigest(payload.content) } };
}

/** Binds and takes the signature lease that names the payment; resolves the lease id. */
export async function leasePayment({ transport }, { address, transfer }, { timed = false } = {}) {
  if (timed) setPaymentTime(transport.journal, address, transfer.payloadDigest, () => 30_000);
  const { binding } = await transport.binding({ phase: 'bind', address });
  return (await transport.binding({ phase: 'signature', address, binding, transfer })).leaseId;
}

/** Gives a lease back, as the wallet does once its attempt ends. */
export const releasePayment = ({ transport }, { address }, leaseId) => transport.binding({ phase: 'release', address, leaseId });

/** Asks the node, through the relay, to confirm the signed payment under the current lease. */
export const confirmPayment = ({ transport }, { tx, headers }) => transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: tx }] }, headers.shift());

/** One whole attempt of the wallet: lease, confirmation, broadcast, and the lease given back at its end. */
export async function sendPayment(relay, request) {
  const leaseId = await leasePayment(relay, request);
  try {
    const confirmation = await confirmPayment(relay, request);
    await relay.transport.binding({ phase: 'broadcast', address: request.address, leaseId, hash: request.hash });
    return await relay.transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmation }] }, request.headers.shift());
  } finally { await releasePayment(relay, request, leaseId); }
}
