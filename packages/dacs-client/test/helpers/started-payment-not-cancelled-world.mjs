// The wallet's side of a purchase world: a second real Agreement transport over the world's journal file, with its own
// journal handle and a scripted TEST node, as the wallet relay runs beside the purchase service. It runs in this process or
// in its own (this file is also that child's entry point), behind one set of members. No network, chain or funds.
// The world needs `pinVersion: BOUND_PIN_VERSION`, so both sides name one pin version. Import this file after installing the
// world's readback stand-ins.
import { BOUND_PIN_VERSION, writingBoundary } from './transport-boundary.mjs'; // first: it installs the purchase-admission hook
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { nativeSendEdits } from '../../../../test/helpers/node-transaction-answer.mjs';
import { nativePayloadDigest } from '../../src/public/portal/embedded-wallet/sdk-provider.mjs';
import { createDevnetAgreementTransport } from '../../src/wallet/devnet-native-transport.mjs';
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';
import { networkInfo } from './network-info.mjs';

export { BOUND_PIN_VERSION };
export const NOW = 1_900_000_000_000;
const FILE = fileURLToPath(import.meta.url);
const MEMBERS = ['lease', 'confirm', 'broadcast', 'release', 'sent', 'arm', 'reached', 'letGo', 'laneAnswer'];
const LANE_PREFIX = 'devnet/native-wallet/';
const FEE = Object.freeze({ network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '0', rpc_address: null });
const START_LIMIT_MS = 30_000, READY = 0;
const sha = (value) => createHash('sha256').update(value).digest('hex');

/**
 * What the next request for the wallet's lane lock on `journal` meets: 'entered' when it gets the lock at once, 'waits' when another
 * holder has it. The journal makes its first try before the request returns, so the answer needs no timing. `before()` runs just
 * before that request, and `member` is the journal call that makes it.
 */
export function laneAnswer(journal, before = () => {}, member = 'withWalletLock') {
  const request = journal[member];
  return new Promise((resolve) => {
    journal[member] = (key, work, ...options) => {
      if (!key.startsWith(LANE_PREFIX)) return request(key, work, ...options);
      journal[member] = request;
      before();
      let entered = false;
      const running = request(key, (owner) => { entered = true; return work(owner); }, ...options);
      resolve(entered ? 'entered' : 'waits');
      return running;
    };
  });
}

/** A TEST node that accepts every confirmation and broadcast and keeps their hashes; `before(message)` runs first and may wait. */
function relayNode({ chainIdentity, nonce, before }) {
  const confirms = [], broadcasts = [];
  const answers = {
    getBlockByNumber: ({ data }) => ({ number: data.blockNumber, status: 'confirmed', hash: data.blockNumber === 0 ? chainIdentity : 'b'.repeat(64), content: {} }),
    getAddressNonce: () => nonce, getLastBlockNumber: () => 1, getNetworkInfo: () => networkInfo(), getTransactionStatus: () => ({ state: 'unknown' }),
    confirmTx: ({ data }) => { confirms.push(data.hash); return { data: { valid: true, gas_operation: null, transaction: data } }; },
    broadcastTx: ({ data }) => { broadcasts.push(data.response.data.transaction.hash); return null; },
  };
  // A taken write as node build b4f11efe2 answers it (src/libs/network/endpointExecution.ts).
  const taken = (hash) => ({ confirmationBlock: 2, lastBlockNumber: 1, published: true, hash, disposition: 'mempool' });
  const fetchImpl = async (_url, init) => {
    const call = JSON.parse(init.body).params[0], message = call.message ?? call.extra;
    await before(message);
    if (!answers[message]) throw new Error(`TEST unexpected relay node call ${message}`);
    const response = answers[message](call);
    return Response.json({ result: 200, response, require_reply: false, extra: message === 'broadcastTx' ? taken(broadcasts.at(-1)) : null });
  };
  return { fetchImpl, sent: () => ({ confirms: [...confirms], broadcasts: [...broadcasts] }) };
}

/**
 * The relay over the journal at `path` for the wallet `address`. `nonce` is what its node reports and `clockMs` how far its
 * clock is from NOW. `arm(point)` holds the next arrival at a node call, at 'claim' (a transfer claim is written) or at 'history'
 * (all rows are read) until `letGo()`; `reached()` resolves on that arrival. `laneAnswer(member)` is what the relay's next request
 * for the wallet's lane through that journal call meets.
 * `lease` takes the two authentications the wallet signs for it, as the wallet's page sends them.
 */
export function createRelay({ path, pins, address, nonce = 1, clockMs = 0 }) {
  let hold = null, tail = Promise.resolve();
  const at = async (point) => { if (hold?.point === point && !hold.taken) { hold.taken = true; hold.enter(); await hold.released; } };
  const durable = openDurableWalletJournal({ path, mode: 'open' });
  const journal = { ...durable, async put(key, value) { if (key.startsWith('devnet/transfer-claims/')) await at('claim'); return durable.put(key, value); },
    async entries() { await at('history'); return durable.entries(); } };
  const context = { network: pins.network, endpoint: pins.endpoint, transportAuthority: pins.transportAuthority, connectionId: 'TEST-relay-connection' };
  const owner = { getContext: () => ({ ...context }), async acquireConnectionFence() {
    const before = tail;
    let release;
    tail = new Promise((resolve) => { release = resolve; });
    await before;
    return { context: { ...context }, release };
  } };
  const node = relayNode({ chainIdentity: pins.chainIdentity, nonce, before: at });
  const transport = createDevnetAgreementTransport({ expected: pins, transportOwner: owner, journal, fetchImpl: node.fetchImpl, now: () => NOW + clockMs, inclusionWaitMs: 0,
    boundary: writingBoundary({ owner, journal }) });
  const rpc = (extra, data, headers) => transport.rpc({ method: 'execute', params: [{ extra, data }] }, headers);
  return {
    async lease(transfer, [bindHeaders, signatureHeaders]) {
      const { binding } = await transport.walletBinding({ phase: 'bind', address }, bindHeaders);
      return transport.walletBinding({ phase: 'signature', address, binding, ...(transfer ? { transfer } : {}) }, signatureHeaders);
    },
    confirm: (tx, headers) => rpc('confirmTx', tx, headers),
    async broadcast(leaseId, hash, confirmation, headers) {
      await transport.walletBinding({ phase: 'broadcast', address, leaseId, hash }, null);
      return rpc('broadcastTx', confirmation, headers);
    },
    release: (leaseId) => transport.walletBinding({ phase: 'release', address, leaseId }, null),
    sent: node.sent,
    arm(point) { hold = { point }; hold.entered = new Promise((resolve) => { hold.enter = resolve; }); hold.released = new Promise((resolve) => { hold.release = resolve; }); },
    reached: () => hold.entered,
    letGo: () => hold.release(),
    laneAnswer: (member) => laneAnswer(journal, undefined, member),
    async close() { hold?.release(); await transport.close(); durable.close(); },
  };
}

/** The same relay in a real process of its own; its members answer over IPC, errors with their code. */
async function forkRelay(options) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = fork(FILE, [JSON.stringify(options)], { env, execArgv: [] }), replies = new Map();
  let calls = READY, ended = null, gone;
  const exited = new Promise((resolve) => { gone = resolve; });
  // Set inside the event itself, so a member called after it is refused at once and none waits for an answer that cannot come.
  const end = (error) => {
    if (ended) return;
    ended = error;
    for (const { refuse } of replies.values()) refuse(error);
    replies.clear();
    child.kill('SIGKILL');
  };
  child.once('exit', () => { end(new Error('TEST the relay process has ended')); gone(); });
  child.on('error', (error) => { end(error); if (child.pid === undefined) gone(); });
  child.on('message', ({ id, value, error }) => {
    const reply = replies.get(id);
    replies.delete(id);
    if (error) reply?.refuse(Object.assign(new Error(error.message), { code: error.code }));
    else reply?.answer(value);
  });
  const answerTo = (id) => new Promise((answer, refuse) => { if (ended) refuse(ended); else replies.set(id, { answer, refuse }); });
  const request = (member) => (...args) => {
    const id = calls += 1, answer = answerTo(id);
    if (!ended) child.send({ id, member, args });
    return answer;
  };
  const limit = setTimeout(() => end(new Error('TEST the relay process did not start in time')), START_LIMIT_MS);
  try { await answerTo(READY); } finally { clearTimeout(limit); }
  return { ...Object.fromEntries(MEMBERS.map((member) => [member, request(member)])), close: async () => { end(new Error('TEST the relay process was closed')); await exited; } };
}

export const openRelay = async (options, { ownProcess = false } = {}) => (ownProcess ? forkRelay(options) : createRelay(options));

/** What `wallet` signs: `sign(payload)` a prepared transaction, `headers()` one RPC authentication, `names(payload)` the transfer a lease names. */
export function walletHand(wallet, { clockMs = 0 } = {}) {
  let stamp = 0;
  return {
    sign(payload) {
      const { to: payee, amount } = payload.content;
      const content = { ...structuredClone(payload.content), from_ed25519_address: wallet.address, transaction_fee: { ...FEE },
        gcr_edits: nativeSendEdits({ payer: wallet.address, payee, amount }) }, hash = sha(JSON.stringify(content));
      return { content, signature: { type: 'ed25519', data: wallet.signHex(hash) }, hash, status: '', blockNumber: null };
    },
    headers() {
      const identity = `ed25519:${wallet.address}`, timestamp = String(NOW + clockMs + (stamp += 1));
      return { identity, timestamp, signature: wallet.signHex(sha(`${identity}:${timestamp}`)) };
    },
    names: async ({ content }) => ({ nonce: content.nonce, to: content.to, amountOs: content.amount, payloadDigest: await nativePayloadDigest(content) }),
  };
}

if (process.argv[1] === FILE) {
  const relay = createRelay(JSON.parse(process.argv[2]));
  process.on('message', ({ id, member, args }) => Promise.resolve().then(() => relay[member](...args))
    .then((value) => process.send({ id, value }), (error) => process.send({ id, error: { code: error.code, message: error.message } })));
  process.send({ id: READY });
}
