import { AsyncLocalStorage } from 'node:async_hooks';
import { canonicalize, decodeDemosUnknownTransactionStatus, sha256Hex } from '@kynesyslabs/dacs';
import { canReclose, closingForks, closingVersion, rpcEnvelope, savedWindowBuild } from '@kynesyslabs/dacs/substrate';
import { OperationError } from '../client-errors.mjs';
import { destinationOnly, endedCall, provedCreateEnd } from './create-end.mjs';
import { createJournals, registeredJournal } from './journal-identity.mjs';
import { referenceBlockWindow } from './reference-block-window.mjs';
import { EXECUTION_WINDOW_BLOCKS, FATE_UNPROVEN, proveNeverExecuted } from './storage-write-fate.mjs';
import { validInclusionHeight } from '../util/network-selection.mjs';
import { keyCallLane, walletLane, walletLaneKey } from './wallet-lane.mjs';

// The CREATE addresses a wallet session has called its key for, and those it closed before that. This record holds no key and signs
// nothing, so a module that only closes an address does not load the paid-write approval. Internal.

// Per permit and per view's `authorizePaidWrite`: `{called, closed}`, the two address sets of the session that made it.
const keyCalls = new WeakMap();

/** Ties `holder`, a permit or a view's `authorizePaidWrite`, to its session's `calls`. Only `paid-approval.mjs` calls it. */
export function recordKeyCalls(holder, calls) {
  keyCalls.set(holder, calls);
}

/**
 * closeKeyCall(holder, address) closes the key for the CREATE at `address` in the session that made `holder`, a permit or a view's
 * `authorizePaidWrite`: no permit of that session, used or not, signs it afterwards. Returns false and closes nothing for any other
 * holder, and when the key was already called for that address.
 */
export function closeKeyCall(holder, address) {
  const calls = keyCalls.get(holder);
  if (!calls || calls.called.has(address)) return false;
  calls.closed.add(address);
  return true;
}

// A request that still belongs to the caller, before its one key call.
export function uncalledRequest(row, requestHash, nonce) {
  return row?.stage === 'request-taken' && row.requestHash === requestHash && row.nonce === nonce
    && typeof row.requestId === 'string' && row.requestId.length > 0 && Object.keys(row).length === 4;
}

export const closedCreate = (row, requestHash = row?.requestHash) => row?.stage === 'key-closed' && hashOf(requestHash)
  && row.requestHash === requestHash && (Object.keys(row).length === 2 || (row.reason === 'key-never-called' && Object.keys(row).length === 3));

const namesLane = (key, lane) => key === lane || key === walletLaneKey(lane);
// Direct and scoped calls can be in separate journals. The transport must prove
// inclusion or a permanent end for this call on the same chain.
export async function createNonceRefusal(store, intents, pins, { from, nonce, to }, ownRow) {
  const { network, chainIdentity } = pins;
  const prefix = walletLane({ network, chainIdentity, address: from }).slice(0, -1) + ',';
  const scoped = walletLaneKey(prefix);
  const ownLane = keyCallLane({ network, chainIdentity, address: from, nativeAddress: to });
  let found = false;
  const rows = registeredJournal(store)?.walletEntries(prefix, scoped) ?? await store.entries();
  for (const [key, row] of rows) {
    if (!(key.startsWith(prefix) || key.startsWith(scoped))) continue;
    if (to && namesLane(key, ownLane)) {
      if (!ownRow || row?.requestId !== ownRow.requestId) return { code: 'paid_approval_used' };
      found = true;
    }
    if (height(row?.nonce) && row.nonce > 0 && row.nonce !== nonce) continue;
    if (closedCreate(row)) continue;
    if (row?.stage === 'request-taken' && row.requestId && hashOf(row.requestHash) && row.nonce === nonce && Object.keys(row).length === 4) continue;
    if (row?.stage !== 'key-called' || !hashOf(row.hash)) return { code: 'create_number_held' };
    const unnumbered = destinationOnly(row);
    if (!unnumbered && row.nonce !== nonce) return { code: 'create_number_held' };
    if (provedCreateEnd(row)) continue;
    const intent = await intents.get(`devnet/native-transfer/${row.hash}`);
    // A call saved without its number holds every number of the wallet until its own transaction has ended.
    if (endedCall(unnumbered ? { ...row, nonce: intent?.nonce } : row, intent, pins)) continue;
    if (unnumbered) return { code: 'create_number_held' };
    const receipt = intent?.receipt;
    if (intent?.stage !== 'observed' || intent.hash !== row.hash || intent.nonce !== nonce
      || !validInclusionHeight(receipt?.blockNumber) || receipt.hash !== row.hash || receipt.nonce !== nonce
      || receipt.payer !== from || receipt.network !== network || receipt.chainIdentity !== chainIdentity) return { code: 'create_number_held', key, row };
    const observedLane = keyCallLane({ network, chainIdentity, address: from, nativeAddress: receipt.payee });
    if (!namesLane(key, observedLane)) return { code: 'create_number_held', key, row };
  }
  if (ownRow && !found) return { code: 'paid_approval_used' };
}

// Both views serialize changes to the same account number under this key.
export const nonceLock = ({ network, chainIdentity }, { from, nonce }) => JSON.stringify([network, chainIdentity, from, nonce]);

const height = n => Number.isSafeInteger(n) && n >= 0;
const hashOf = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const confirmed = block => height(block?.number) && hashOf(block.hash);
export const MISSING_CLOSING_BUILD = 'The saved closing record has no node build. The record is kept and nothing is sent';
const hold = (reason, cause) => {
  throw new OperationError('agreement_handoff_issued', reason + ' Check the original request and repeat retirement only when the evidence is available.', undefined, { cause });
};

function fixedContent(row, request, pins) {
  if (typeof row.contentJson !== 'string') hold('The saved call lacks the exact signing content, including its reference block.');
  const content = JSON.parse(row.contentJson);
  if (!height(content?.reference_block) || content.reference_block !== row.referenceBlock) hold('The saved reference block is missing or inconsistent.');
  if (row.stage !== 'key-called' || typeof row.requestId !== 'string' || !row.requestId || !hashOf(row.requestHash) || row.requestHash !== request.requestHash
    || (request.requestId !== undefined && (row.requestId !== request.requestId || row.hash !== request.hash))
    || sha256Hex(row.contentJson) !== row.hash || JSON.stringify(content) !== row.contentJson
    || (request.type === 'native' ? content.type !== 'native'
      : content.type !== 'storageProgram' || content.network !== pins.network || content.chainIdentity !== pins.chainIdentity)
    || content.from !== request.from || content.to !== request.to || content.nonce !== request.nonce || row.nonce !== request.nonce
    || !height(content.nonce) || content.nonce === 0 || !request.matches(content)) {
    hold('The stored request does not bind this signer to the exact content, account number and reference block.');
  }
  return content;
}

export function sourceReads(source) {
  const { network, chainIdentity } = source.pins;
  const connection = async () => {
    const bound = await source.observeBinding();
    if (!bound?.connectionId || bound.network !== network || bound.chainIdentity !== chainIdentity) hold('The node connection is unverified.');
    return bound.connectionId;
  };
  const call = async (message, data) => {
    const answer = await source.readRpc('/', { method: 'nodeCall', params: [{ message, data }] });
    // The proof itself reads what the node says when it does not know a transaction.
    if (message === 'getTransactionStatus' && decodeDemosUnknownTransactionStatus(answer) !== null) return answer;
    if (message !== 'getTxByHash' && !rpcEnvelope(answer, 200, extra => extra === null || extra === '')) hold('The node did not answer ' + message + '.');
    if (message === 'getNetworkInfo' && referenceBlockWindow(answer.response).rule === 'unknown') hold('The node version or its reference block rule is unknown.');
    return answer;
  };
  return { connection, call, endpoint: source.pins.endpoint, checkRoute: source.checkRoute };
}

// The first call durably stops the writer, then records a confirmed closing block, at the earliest the last one that can run the bytes of the
// saved hash. Only a later call can prove that they never ran. The mark and proof stay with the request, even after retirement.
// A CREATE holds its number lock throughout. A payment (`type: 'native'`) shares its locks with a send, which takes the connection first, so
// only its saves take the lock of its key row, and each compares the row again.
export async function retireKeyCall(journal, source, key, request, signedCopy) {
  const { pins } = source, payment = request.type === 'native';
  const locked = work => (payment ? work() : journal.withWalletLock(nonceLock(pins, request), work));
  const saving = work => (payment ? journal.withWalletLock(key, work) : work());
  return locked(async () => {
    let row;
    try {
      row = await journal.get(key);
      if (!row || (!payment && typeof source.rpc !== 'function' && (!request.checkDelivery || !source.journal))) hold('No wallet record binds the signer to a fixed block and account number.');
      const content = fixedContent(row, request, pins);
      const checkDelivery = confirmed => {
        if (request.checkDelivery && request.checkDelivery(row, confirmed) !== true) hold('The host must confirm delivery only to this wallet for the exact request.');
      };
      checkDelivery(false);
      if (await signedCopy(row.hash)) hold('The wallet holds signed bytes for this request, so use transaction readback.');
      if (provedCreateEnd(row)) { checkDelivery(true); return row.closing.proof; }
      const save = closing => saving(async () => {
        if (canonicalize(await journal.get(key) ?? null) !== canonicalize(row)) hold('The saved call changed during retirement.');
        if (closing.proof) checkDelivery(true);
        row = { ...row, closing };
        await source.checkRoute();
        await journal.put(key, row);
        if (canonicalize(await journal.get(key)) !== canonicalize(row)) hold('The closing record could not be verified.');
      });
      await source.checkRoute();
      if (!Object.hasOwn(row, 'closing')) await save({});
      const reads = sourceReads(source);
      if (!row.closing || typeof row.closing !== 'object') hold('The closing record is unreadable.');
      const last = content.reference_block + EXECUTION_WINDOW_BLOCKS;
      const saved = Object.hasOwn(row.closing, 'block');
      if (saved && row.closing.block && row.closing.build === undefined) hold(MISSING_CLOSING_BUILD + '.');
      if (saved && (!confirmed(row.closing.block) || !savedWindowBuild(row.closing.build))) hold('The saved closing block or build is unavailable.');
      const connection = await reads.connection();
      const version = async () => closingVersion((await reads.call('getNetworkInfo', {})).response);
      const { response: info } = await reads.call('getNetworkInfo', {}), current = closingVersion(info), forks = closingForks(info, content.reference_block);
      if (!forks || row.closing.proof) hold('The node or the saved proof does not name both fork facts.');
      if (!saved || row.closing.block.number < last || canReclose(row.closing.build, current)) {
        const { response: number } = await reads.call('getLastBlockNumber', {});
        if (!height(number)) hold('The closing height is unavailable.');
        const build = current;
        if (saved && (number < row.closing.block.number || (build !== row.closing.build && !canReclose(row.closing.build, build)))) hold('The closing build changed.');
        const { response: block } = await reads.call('getBlockByNumber', { blockNumber: number });
        if (await version() !== build) hold('The node build changed during the closing read.');
        if (!confirmed(block) || block.number !== number || block.status !== 'confirmed' || await reads.connection() !== connection) hold('The closing block is unconfirmed or the connection changed.');
        if (number < last) hold(`The signed request ${row.hash} can be closed once block ${last} is confirmed; the chain is at ${number}.`);
        await save({ build, block: { number, hash: block.hash } });
        hold('The closing block is saved.');
      }
      const { block: closingBlock, build } = row.closing;
      const call = async (message, data) => {
        const answer = await reads.call(message, data);
        if (message === 'getNetworkInfo' && closingVersion(answer.response) !== build) hold('The closing build changed.');
        return answer;
      };
      if (await reads.connection() !== connection) hold('The node connection changed before the proof.');
      const proof = await proveNeverExecuted({ buyerPayment: payment, hash: row.hash, nonce: row.nonce, signedReference: content.reference_block, closingBlock,
        address: content.from, pins, reads: { ...reads, call, failedMatches: () => false }, signal: new AbortController().signal });
      if (proof?.sameLogicalAddress !== false || proof.numberUsedBy !== null) hold(`The chain does not show that the signed request ${row.hash} can never run.`);
      if (await reads.connection() !== connection) hold('The node connection changed during the proof.');
      if (await signedCopy(row.hash)) hold('The journal now holds signed bytes for the request.');
      await save({ build, block: closingBlock, proof, forks });
      return proof;
    } catch (error) {
      if (error instanceof OperationError && error.code === 'agreement_handoff_issued') throw error;
      hold(error?.code === FATE_UNPROVEN && error.cause?.message ? `The signed request ${row.hash} stays held: ${error.cause.message}.` : 'A required journal or node read failed.', error);
    }
  });
}

// A direct or paid CREATE carries the exact row it wrote through the provider and transport. A second
// process has no such handle, so every path also reads both durable views for a closing mark.
const currentRequest = new AsyncLocalStorage();
export const duringPaidRequest = (record, work) => currentRequest.run(record, work);
export function noteSigningReadFailure() {
  const record = currentRequest.getStore();
  if (record && !record.direct) record.readFailed = true;
}
export const signingReadFailed = () => currentRequest.getStore()?.readFailed === true;

// A direct Agreement owns its request row. Other writes with a separate anchor check both histories.
export function directKeyCall(content, check) {
  if (content?.type !== 'storageProgram') return;
  const { rowStore, transportStore, pins, callKey } = currentRequest.getStore() ?? {};
  if (callKey) return start => { check(); return callKey(content, start); };
  if (!pins || createJournals(rowStore, transportStore).stores.length === 1) return;
  return start => withOpenCreate(transportStore, pins, { content }, async () => {
    for (const store of [rowStore, transportStore]) {
      const refusal = await createNonceRefusal(store, transportStore, pins, content);
      if (refusal) throw new OperationError(refusal.code, 'An earlier CREATE holds this wallet number. Check its status before approving another write.');
    }
    return start();
  });
}

export function withOpenCreate(journal, pins, tx, work) {
  const content = tx?.content;
  if (content?.type !== 'storageProgram') return work();
  const { rowStore = journal, transportStore = journal, savedCall: expected } = currentRequest.getStore() ?? {};
  const { stores, withLock } = createJournals(rowStore, transportStore);
  const lane = keyCallLane({ ...pins, address: content.from, nativeAddress: content.to });
  const check = async store => {
    const rows = [await store.get(lane), await store.get(walletLaneKey(lane))].filter(Boolean);
    if (rows.some(row => Object.hasOwn(row, 'closing') || row.stage === 'key-closed')
      || (store === rowStore && expected && (rows.length !== 1 || canonicalize(rows[0]) !== canonicalize(expected)
        || expected.contentJson !== JSON.stringify(content) || tx.hash !== expected.hash))) {
      throw new OperationError('paid_approval_used', 'This CREATE is closed or its key record changed. Check its status before approving a different request.');
    }
  };
  return withLock(nonceLock(pins, content), async () => {
    for (const store of stores) await check(store);
    return work();
  });
}
