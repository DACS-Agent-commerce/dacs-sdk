// A scripted Demos node for the native payment world. It stands in for the network: it keeps the transfers and signed CREATEs the test hands
// it and answers every read from those records. It never reports a transaction that nobody handed it. A rebroadcast names a transaction by
// hash and the node applies its own kept copy, so it does not see the bytes a wallet broadcasts.
import * as core from '@kynesyslabs/dacs';
import { DEMOS_SR2_FIXTURE_CHAIN_IDENTITY, createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../../src/dacs/demos-sr2-adapter.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../../src/dacs/wallet-transactions.mjs';
import { nativePaymentContent, signedTransaction } from '../../../../test/helpers/node-transaction-answer.mjs';
import { INACTIVE_FORK_NETWORK_INFO } from './network-info.mjs';

const BLOCK_SPACING_S = 2;
const STORAGE_FEE_BYTES = 10_240;
const RPC_URL = 'http://127.0.0.1:9/';
const clone = (value) => structuredClone(value);
const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'x-dacs-simulation': 'fixture' } });

/**
 * One scripted node. `now` is the world's wall clock; blocks are stamped at least two seconds apart and never before it. `onApply(entry, bytes)`
 * is told of each signed transaction that reaches the node, with the exact bytes when it came through `receive`. With `stampedAt(kind, now)`
 * each block is stamped with that time instead, in whole seconds; `kind` is the CREATE's artifact kind, or `native` for a transfer.
 * Returns `fetchImpl` (the node's RPC), `reader` (the SR-2 adapter over it), `pay` (a buyer transfer), `create` (a CREATE the seller's wallet
 * signs; the node does not know it until it is sent), `receive` (the exact bytes a wallet broadcasts: applied once per nonce), `apply` (a
 * signed transaction that reaches the node), the reads the wallet journal needs: `accountNonce`, `transactionState`, `blockHeight`, and
 * `retain()` / `restore(state)`, which carry the node's records to a node in another process.
 * A transaction is in its own block at once, and its result is committed. From `everyBlock(ms)` on the node makes a block every `ms` of
 * real time instead, empty or not: a transaction that reaches it is pending until the next one, and its result is committed by the block
 * after that. `everyBlock` returns the function that stops the blocks; `included(hash)` resolves once a transaction that reached the node
 * is in a block and `committed(hash)` once its result is committed.
 */
export function scriptedDemosNode(now, { buyer, onApply = () => {}, stampedAt = null, chainIdentity = DEMOS_SR2_FIXTURE_CHAIN_IDENTITY, createReaderOptions = null } = {}) {
  const chain = chainIdentity;
  const blocks = [{ number: 0, status: 'confirmed', hash: chain, content: { timestamp: 0, ordered_transactions: [] }, validation_data: { simulated: true, chainIdentity: chain } }];
  const transactions = new Map(), programs = new Map(), nonces = new Map(), accountNonces = new Map(), applied = [];
  let clock = Math.ceil(now() / 1000);
  // The transactions that wait for the next timed block, or null while each one gets its own block at once.
  let waiting = null, periodic = false;
  // The transactions of the last block, whose results the next one commits.
  const uncommitted = [];
  const makeBlock = (entries) => {
    const number = blocks.length, hashes = entries.map(({ transaction }) => transaction.hash);
    blocks.push({ number, status: 'confirmed', hash: core.sha256Hex(`TEST-block:${number}:${hashes.join()}`), content: { timestamp: clock, ordered_transactions: hashes },
      validation_data: { simulated: true, chainIdentity: chain } });
    for (const { settle } of uncommitted.splice(0)) settle();
    uncommitted.push(...entries);
    for (const { transaction, executed: ran, enter } of entries) {
      const executed = { ...clone(transaction), status: 'confirmed', blockNumber: number };
      for (const edit of executed.content.gcr_edits ?? []) if (edit.txhash === '') edit.txhash = transaction.hash;
      transactions.set(transaction.hash, executed);
      ran();
      enter();
    }
  };
  // Gives a transaction its block; `executed` runs once it is in it.
  const include = (transaction, executed) => {
    const entry = { transaction, executed };
    entry.entered = new Promise((resolve) => { entry.enter = resolve; });
    entry.settled = new Promise((resolve) => { entry.settle = resolve; });
    if (waiting !== null) { waiting.push(entry); return; }
    clock = stampedAt === null ? Math.max(clock + BLOCK_SPACING_S, Math.ceil(now() / 1000))
      : Math.floor(stampedAt(transaction.content.data[1].metadata?.artifactKind ?? transaction.content.type, now()) / 1000);
    makeBlock([entry]);
  };
  const waitingFor = (hash) => waiting?.find(({ transaction }) => transaction.hash === hash) ?? null;
  // Hold accepted transactions until the test supplies their block. The send itself does not wait.
  const nextBlock = () => {
    if (waiting !== null) throw new Error('TEST a block is already scheduled');
    waiting = [];
    return () => {
      const entries = waiting;
      waiting = null;
      clock = Math.max(clock + BLOCK_SPACING_S, Math.ceil(now() / 1000));
      makeBlock(entries);
    };
  };
  const everyBlock = (ms) => {
    waiting = [];
    const timer = setInterval(() => { clock = Math.floor(now() / 1000); makeBlock(waiting.splice(0)); }, ms);
    timer.unref();
    periodic = true;
    return () => { periodic = false; clearInterval(timer); };
  };
  const included = async (hash) => { await waitingFor(hash)?.entered; };
  const committed = async (hash) => {
    if (waiting !== null) await (waitingFor(hash) ?? uncommitted.find(({ transaction }) => transaction.hash === hash))?.settled;
  };
  // `script.transferRead(hash, record, message)` answers a read of a transaction in place of the node's record (null reads as not found; a throw
  // as an unreachable node), and is told which read it answers (`getTransactionStatus` or `getTxByHash`); `script.programRead(record)` does the
  // same for a storage program; `script.onRead({ message, hash })` is told of each transaction read before it is answered;
  // `counts.transactionReads` counts transaction reads. A record whose status is `failed` reads as a failed transaction.
  const script = { transferRead: null, programRead: null, onRead: null }, counts = { transactionReads: 0 };
  const transactionRecord = (message, hash) => {
    counts.transactionReads++;
    script.onRead?.({ message, hash });
    const record = transactions.get(hash) ?? null;
    return script.transferRead ? script.transferRead(hash, record && clone(record), message) : clone(record);
  };
  const nodeCall = (message, data) => {
    switch (message) {
      case 'getBlockByNumber': return clone(blocks[data.blockNumber] ?? null);
      case 'getAddressNonce': return accountNonces.get(data.address) ?? 0;
      case 'getNetworkInfo': return clone(script.networkInfo ?? INACTIVE_FORK_NETWORK_INFO);
      case 'getTransactionStatus': {
        const hash = String(data.hash).toLowerCase(), found = transactionRecord(message, hash);
        if (!found) return waitingFor(hash) ? { state: 'pending', checkedThroughBlock: blocks.length - 1 } : { state: 'unknown' };
        if (found.status === 'failed') return { state: 'failed', blockNumber: found.blockNumber };
        // The next block commits an included transaction's result. A node of single blocks reports that block with the inclusion.
        const height = periodic ? blocks.length - 1 : found.blockNumber + 1, committed = height > found.blockNumber;
        return { state: 'included', blockNumber: found.blockNumber, checkedThroughBlock: height, resultCommittedInBlock: committed ? found.blockNumber + 1 : null };
      }
      case 'getTxByHash': return transactionRecord(message, String(data.hash).toLowerCase());
      case 'searchStoragePrograms': return [...programs.values()].filter((program) => program.programName === data.query).map(({ storageAddress, programName }) => ({ storageAddress, programName }));
      default: return undefined;
    }
  };
  const fetchImpl = async (url, init = {}) => {
    const { pathname } = new URL(url);
    const program = /^\/storage-program\/(stor-[0-9a-f]{40})$/.exec(pathname);
    if ((init.method ?? 'GET') === 'GET' && program) {
      const stored = programs.get(program[1]) ?? null;
      let served;
      try { served = script.programRead ? script.programRead(stored && clone(stored)) : stored && clone(stored); } catch (error) { return answer(503, { error: error.message }); }
      return served ? answer(200, served) : answer(404, { success: false });
    }
    if (init.method === 'POST' && pathname === '/') {
      const call = JSON.parse(init.body).params[0];
      let response;
      try { response = nodeCall(call.message, call.data ?? {}); } catch (error) { return answer(503, { error: error.message }); }
      return answer(200, response === undefined ? { result: 400, response: 'unknown method' }
        : { result: 200, response, ...(call.message === 'getTransactionStatus' ? { require_reply: false, extra: null } : {}) });
    }
    return answer(404, { error: 'not found' });
  };
  // A signed CREATE reaches the node: it is included, its program is created and its writer's account nonce moves up.
  const apply = (signed, bytes = null) => {
    const [, operation] = signed.content.data, owner = signed.content.from_ed25519_address ?? signed.content.from;
    include(signed, () => {
      accountNonces.set(owner, signed.content.nonce);
      if (operation?.operation === 'CREATE_STORAGE_PROGRAM') {
        programs.set(operation.storageAddress, { success: true, storageAddress: operation.storageAddress, owner, programName: operation.programName, data: clone(operation.data),
          metadata: clone(operation.metadata), createdByTx: signed.hash, interactionTxs: [signed.hash] });
      }
      const entry = { logicalAddress: operation?.metadata?.logicalAddress, artifactKind: operation?.metadata?.artifactKind, hash: signed.hash };
      applied.push(entry);
      onApply(entry, bytes);
    });
  };
  // A wallet's broadcast: the node holds the transaction only from the bytes it is sent, and a nonce it already passed is not applied again.
  const receive = (text) => {
    const signed = JSON.parse(text), owner = signed.content.from_ed25519_address ?? signed.content.from;
    if (signed.content.nonce <= (accountNonces.get(owner) ?? 0) || waitingFor(signed.hash)) return false;
    apply(signed, text);
    return true;
  };
  const pay = ({ from, to, amountOs, timestamp = now(), sign = () => 'TEST-buyer-transfer', onSigned }) => {
    const nonce = (nonces.get(from) ?? 0) + 1;
    nonces.set(from, nonce);
    if (buyer.address !== from) throw new Error('the transfer requires the test buyer');
    const content = nativePaymentContent({ from, to, amount: amountOs, nonce, timestamp: now() });
    const transfer = signedTransaction(content, buyer.signWallet);
    include(transfer, () => { accountNonces.set(from, nonce); });
    return transfer.hash;
  };
  // What demosdk signs for a storage CREATE: the node's fee and the execution edits written before the hash exists. With `source`
  // (`{ network, chainIdentity, transportBinding }`) the CREATE names that network and chain and binds that source, as the shipped
  // artifact anchor binds its CREATEs.
  const create = (writer, { logicalAddress, artifact, artifactKind, deliveryBinding }, source = null) => {
    const owner = writer.address, programName = core.logicalToStorageProgramName(logicalAddress), nonce = Math.max(nonces.get(owner) ?? 0, accountNonces.get(owner) ?? 0) + 1;
    nonces.set(owner, nonce);
    const storageAddress = deriveStorageAddress(owner, programName, nonce, '');
    const { content } = buildStorageProgramCreatePayload({ from: owner, storageAddress, programName, logicalAddress, signedListing: clone(artifact), nonce, timestamp: now() });
    const metadata = { logicalAddress, contentHash: core.contentHash(artifact), envelopeHash: core.sha256Hex(core.canonicalize(artifact)), artifactKind,
      ...(deliveryBinding === undefined ? {} : { deliveryBinding: clone(deliveryBinding) }),
      ...(source === null ? {} : { networkBinding: clone(source.transportBinding) }) };
    if (source !== null) Object.assign(content, { network: source.network, chainIdentity: source.chainIdentity });
    content.data[1].metadata = metadata;
    content.from_ed25519_address = owner;
    content.transaction_fee = { network_fee: 2, rpc_fee: 3, additional_fee: 0, rpc_address: null };
    const storageFee = Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(content.data[1].data)) / STORAGE_FEE_BYTES));
    content.gcr_edits = [{ type: 'balance', operation: 'remove', isRollback: false, account: owner, txhash: '', amount: storageFee },
      { type: 'storageProgram', target: storageAddress, isRollback: false, txhash: '', context: { operation: 'CREATE_STORAGE_PROGRAM', sender: owner, data: { variables: clone(content.data[1]), metadata: clone(metadata) } } },
      { type: 'balance', account: owner, operation: 'remove', amount: 1, txhash: '', isRollback: false }, { type: 'nonce', operation: 'add', account: owner, amount: 1, txhash: '', isRollback: false }];
    const hash = core.sha256Hex(JSON.stringify(content));
    return { hash, content, signature: { type: 'ed25519', data: writer.signWallet(hash) } };
  };
  const records = { blocks, transactions, programs, nonces, accountNonces };
  const retain = () => ({ ...Object.fromEntries(Object.entries(records).map(([name, value]) => [name, [...value]])), applied: [...applied], clock });
  const restore = (state) => {
    blocks.splice(0, blocks.length, ...state.blocks);
    for (const name of ['transactions', 'programs', 'nonces', 'accountNonces']) for (const [key, entry] of state[name]) records[name].set(key, entry);
    applied.push(...state.applied);
    clock = state.clock;
  };
  const reader = createReaderOptions === null
    ? createDemosSr2Adapter({ rpcUrl: RPC_URL, journal: createInMemoryDemosSr2Journal(), fetchImpl, now })
    : createDemosSr2Adapter({ ...createReaderOptions({ fetchImpl, now, chainIdentity: chain }), journal: createInMemoryDemosSr2Journal(), fetchImpl, now });
  return { get periodicBlocks() { return periodic; },
    fetchImpl, reader, pay, create, receive, apply, nextBlock, everyBlock, included, committed, retain, restore, applied, rpcUrl: RPC_URL, script, counts,
    inclusion: (hash) => { const { blockNumber } = transactions.get(hash); return { blockNumber, includedAt: blocks[blockNumber].content.timestamp * 1000 }; },
    accountNonce: (owner) => accountNonces.get(owner) ?? 0,
    transactionState: (hash) => (transactions.has(String(hash).toLowerCase()) ? 'applied' : waitingFor(String(hash).toLowerCase()) ? 'pending' : 'absent'),
    blockHeight: () => blocks.length - 1, latestBlockMs: () => blocks.at(-1).content.timestamp * 1000, hasTransaction: (hash) => transactions.has(hash) };
}
