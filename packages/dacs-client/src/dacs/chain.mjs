// Read-only Demos chain access. No keys, no writes, no broadcasts.
//
// Provenance: the RPC surface follows Community dacs-directory@074f040
// src/catalog/chain.ts (GET {rpc}/storage-program/{stor-…}) and the SDK's
// createPayDemSellerObserver nodeCall protocol (POST {rpc} {method:"nodeCall",
// params:[{message,data}]} -> {result:200,response}). Transfer observation is
// delegated to the SDK's observePayDemTransferCore.
import { createPayDemSellerObserver } from '@kynesyslabs/dacs/seller/pay-dem-observer';
import { selectedDirectoryPolicy } from '@kynesyslabs/dacs/listing/read-only';
import { DEMOS_CCI_RESPONSE_LIMITS, assertDemosCciResponseBounds } from '@kynesyslabs/dacs/identity';
import { fetchBoundedJson, OutboundError } from '../util/http.mjs';
import { observeTransaction } from './transfer-record.mjs';
import { emptyOrNull } from '../util/node-read-envelope.mjs';
import { normalizeDemosAddress } from './read-only-address.mjs';

const LOCATOR = /^stor-[0-9a-f]{40}$/;
const CHAIN_IDENTITY = /^(?:0x)?([0-9a-f]{64})$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const HISTORY_PAGE_SIZE = 100, HISTORY_MAX_PAGES = 25;
const HISTORY_STATUSES = ['confirmed', 'failed'];
const SLOT_UNKNOWN = Object.freeze({ status: 'unknown' });
const TX_HASH = /^[0-9a-f]{64}$/;

// A fixture endpoint advertises itself with this header; evidence read from it
// is labelled simulated and can never be reported as live chain evidence.
export const SIMULATION_HEADER = 'x-dacs-simulation';

/** True for a non-null, non-array object. */
export const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const DEM_DECIMALS = 9;
const OS_PER_DEM = 1_000_000_000n;
// The most digits an exact OS amount read from the node may have (enough for
// 2^256 - 1). Balances are read up to this length.
export const OS_DIGITS_MAX = 78;
// The largest payment this client can verify. A Demos node projects a
// transaction's content.amount as a JSON number (node2: "amount":2400000000000),
// and every RPC answer passes CF-5 admission (util/http.mjs), which refuses a
// number above 2^53 - 1. A larger price could be paid but never verified, so
// listing prices (listing.mjs normalizeDemAmount) stop here.
export const OS_VERIFIABLE_MAX = BigInt(Number.MAX_SAFE_INTEGER);
// A canonical OS integer of at most OS_DIGITS_MAX digits.
export const OS_INTEGER = new RegExp(`^(?:0|[1-9][0-9]{0,${OS_DIGITS_MAX - 1}})$`);
// A canonical DEM decimal whose exact OS amount fits OS_DIGITS_MAX digits.
export const DEM_DECIMAL = new RegExp(`^(0|[1-9][0-9]{0,${OS_DIGITS_MAX - DEM_DECIMALS - 1}})(?:\\.([0-9]{1,${DEM_DECIMALS}}))?$`);

// Node builds differ between a bare number and {nonce}; anything else fails closed.
export function nonceFromNode(response) {
  const value = typeof response === 'number' ? response : response?.nonce;
  if (!Number.isSafeInteger(value) || value < 0) throw new OutboundError('invalid', 'nonce response is malformed');
  return value;
}

// A transaction body's content.nonce as the node projects it: a safe
// non-negative JSON integer, or its canonical decimal text (node2 serves
// "nonce":"198"). No whitespace, sign, fraction, exponent, leading zero or
// unsafe value is coerced; anything else is null (unreadable, not different).
export function nodeProjectedNonce(value) {
  const nonce = typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(nonce) && nonce >= 0 && !Object.is(nonce, -0) ? nonce : null;
}

// An account balance as the node carries it, converted exactly to OS, or null.
// os-string (post denomination fork): integer OS as a canonical decimal string
// (live Node2 2026-10-08: "2481500000000") or a safe non-negative JSON integer.
// dem-number (pre-fork): DEM as a safe non-negative JSON integer or a canonical
// decimal string with at most 9 fractional digits. Nothing is rounded.
export function balanceOsFromNode(value, encoding) {
  if (encoding === 'os-string') {
    if (typeof value === 'string') return OS_INTEGER.test(value) ? BigInt(value) : null;
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (encoding === 'dem-number') {
    if (typeof value === 'string') {
      const match = DEM_DECIMAL.exec(value);
      return match ? BigInt(match[1]) * OS_PER_DEM + BigInt((match[2] ?? '').padEnd(9, '0')) : null;
    }
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) * OS_PER_DEM : null;
  }
  return null;
}

const chainIdentityOf = (value) => (typeof value === 'string' ? CHAIN_IDENTITY.exec(value.trim().toLowerCase())?.[1] ?? null : null);

const demosAddressOrNull = (value) => {
  try { return normalizeDemosAddress(value); } catch { return null; }
};

// One getTransactionHistory row of `wallet`'s history, as the nonce-slot read
// counts it: 'skip' (not evidence about the wallet's nonce), 'unknown' (the
// whole page cannot be trusted) or { nonce, hash } (the wallet's own
// confirmed row). The checks are closed: a row is the wallet's only when every
// one of them holds.
// - The status is confirmed or failed, as demosHistory.ts reads it. A failed
//   row is never proof that its nonce was taken and is skipped before anything
//   else in it is read.
// - The payer is from_ed25519_address when present, else from (a present one
//   that is unreadable is not replaced by from). The row only names a hash to
//   read back, and that read needs the field. A readable other payer is skipped.
//   An unreadable payer may be the wallet, so it is 'unknown' (a known
//   fail-closed trade-off: anyone paying the wallet from such a key keeps
//   that page unknown).
// - An own confirmed row must be signed by the wallet's key: a row signed by
//   another key is 'unknown' as a precaution, since which nonce it charged
//   is not read here. It also needs a block number (a non-negative safe
//   integer, as demosHistory.ts requires), a node hash (bare lowercase hex, as
//   every recorded node row carries it) and a nonce nodeProjectedNonce reads.
function slotRow(tx, wallet) {
  if (!isRecord(tx) || !HISTORY_STATUSES.includes(tx.status)) return 'unknown';
  if (tx.status === 'failed') return 'skip';
  const { content } = tx;
  if (!isRecord(content)) return 'unknown';
  const payer = demosAddressOrNull(content.from_ed25519_address === undefined ? content.from : content.from_ed25519_address);
  if (payer === null) return 'unknown';
  if (payer !== wallet) return 'skip';
  const nonce = nodeProjectedNonce(content.nonce);
  const ownBlock = Number.isSafeInteger(tx.blockNumber) && tx.blockNumber >= 0;
  const ownHash = typeof tx.hash === 'string' && TX_HASH.test(tx.hash);
  if (demosAddressOrNull(content.from) !== wallet || !ownBlock || !ownHash || nonce === null) return 'unknown';
  return { nonce, hash: tx.hash };
}

// The hash of the wallet's own failed row at `nonce`, read by the same checks as a confirmed one, or null. It only names a transaction to
// read back: whether the failure used the number depends on the node's rule for its block.
function failedSlotHash(tx, wallet, nonce) {
  const row = tx?.status === 'failed' ? slotRow({ ...tx, status: 'confirmed' }, wallet) : null;
  return row?.nonce === nonce ? row.hash : null;
}

/**
 * Every row of the history of `address`, read with `node`, or null when an answer cannot be read. Each page starts at the last row already read and must begin with that row, so a list that moves between two reads is not taken as whole; the end is a page that holds only that row
 * (a first page of one row also needs an empty answer after it). At most 2377 rows can be read (100, then 99 new ones on each of 23 pages, then the end page):
 * a wallet with more rows, or with an unreadable sender in any row, keeps such a payment held.
 */
async function wholeHistory(node, address) {
  const rows = [], read = start => node('getTransactionHistory', { address, type: 'all', start, limit: HISTORY_PAGE_SIZE }).catch(() => null);
  for (let page = 0, next; page < 2 || next.length > 1; rows.push(...next.slice(page && 1)), page += 1) {
    next = page < HISTORY_MAX_PAGES ? await read(Math.max(rows.length - 1, 0)) : null;
    if (!Array.isArray(next) || !next.length || next.length > HISTORY_PAGE_SIZE || next.some(tx => !TX_HASH.test(tx?.hash)) || (page && next[0].hash !== rows.at(-1).hash)) return null;
  }
  return new Set(rows.map(tx => tx.hash)).size !== rows.length || (rows.length === 1 && JSON.stringify(await read(1)) !== '[]') ? null : rows;
}

/**
 * Whether the whole history of `address` shows the failed `hash` of `blockNumber` as its one write at `nonce`. An answer or row that cannot be read is false.
 * The history is read twice and must name the same rows in the same order: a list that gains one row and loses another between two pages keeps its length and is seen only by the second read.
 */
export async function onlyWriteAtNonce(node, { address, nonce, hash, blockNumber }) {
  const first = await wholeHistory(node, address), rows = first && await wholeHistory(node, address);
  if (!rows || rows.length !== first.length || rows.some((tx, at) => tx.hash !== first[at].hash)) return false;
  return rows.some(tx => tx?.hash === hash) && rows.every(tx => {
    const { from, from_ed25519_address: key = from, nonce: number } = tx?.content ?? {}, payers = [from, key].map(demosAddressOrNull), own = payers.includes(address), at = nodeProjectedNonce(number);
    return !payers.includes(null) && (tx.hash === hash ? own && at === nonce && (tx.status ?? 'failed') === 'failed' && (tx.blockNumber ?? blockNumber) === blockNumber : !own || (at !== null && at !== nonce));
  });
}

/** The `code` of the refusal to start a purchase while the node asks for an additional fee. */
export const ADDITIONAL_FEE_UNSUPPORTED = 'additional_fee_unsupported';

// The byte limit of a node call answer, and the defaults of the identity and storage-program reads.
const NODE_CALL_MAX_BYTES = 4 * 1024 * 1024;
const STORAGE_PROGRAM_MAX_BYTES = 256 * 1024;

/**
 * The client's read-only Demos chain reader for `rpcUrl`. `identityMaxBytes`
 * narrows the byte limit of each genesis block read of `networkIdentity`
 * (at most NODE_CALL_MAX_BYTES) and `storageMaxBytes` that of each
 * `readStorageProgram` answer (at most STORAGE_PROGRAM_MAX_BYTES); a larger
 * value is capped at the default, never widening it. `timeoutMs` bounds each
 * request.
 */
export function createDemosChainReader({ rpcUrl, network, pinnedIdentity = null, timeoutMs = 10000, identityMaxBytes = NODE_CALL_MAX_BYTES, storageMaxBytes = STORAGE_PROGRAM_MAX_BYTES, fetchImpl = globalThis.fetch }) {
  const identityLimit = Math.min(identityMaxBytes, NODE_CALL_MAX_BYTES);
  const storageLimit = Math.min(storageMaxBytes, STORAGE_PROGRAM_MAX_BYTES);
  const base = rpcUrl.replace(/\/$/, '');
  const origin = new URL(base).origin;
  const loopback = LOOPBACK_HOSTS.has(new URL(base).hostname);
  let simulated = false;

  const assertRigRpcOrigin = () => {
    const rig = selectedDirectoryPolicy();
    if (rig && !rig.rpcOrigins.includes(base)) {
      throw new OutboundError('invalid', 'chain RPC origin not in rig profile');
    }
    return rig;
  };

  const observingFetch = async (input, init) => {
    assertRigRpcOrigin();
    const response = await fetchImpl(input, { ...init, redirect: 'manual', credentials: 'omit' });
    if (response.headers.get(SIMULATION_HEADER)) simulated = true;
    return response;
  };

  function nodePayload(message, data, fetcher = observingFetch, signal, maxBytes = NODE_CALL_MAX_BYTES) {
    assertRigRpcOrigin();
    return fetchBoundedJson(base, {
      fetchImpl: fetcher,
      signal,
      method: 'POST',
      body: { method: 'nodeCall', params: [{ message, data }] },
      timeoutMs,
      maxBytes,
      expectedOrigin: origin,
    });
  }

  async function nodeCall(message, data, { signal } = {}) {
    const payload = await nodePayload(message, data, observingFetch, signal);
    if (!payload || payload.result !== 200 || !Object.hasOwn(payload, 'response')) {
      throw new OutboundError('unavailable', `Demos RPC ${message} returned a non-200 result`);
    }
    // Under a rig profile, reject unexpected extra metadata on account and fee reads.
    if (selectedDirectoryPolicy() && ['getAddressInfo', 'getAddressNonce', 'getNetworkParameters'].includes(message)
        && Object.hasOwn(payload, 'extra') && !emptyOrNull(payload.extra)) {
      throw new OutboundError('invalid', 'Unexpected metadata on a Demos account or fee read');
    }
    return payload.response;
  }

  // One block read with this answer's own simulation marker. A non-200 answer
  // is no block (some nodes answer block zero with an error); a failed
  // request still throws.
  async function blockRead(blockNumber, signal) {
    let marked = false;
    const payload = await nodePayload('getBlockByNumber', { blockNumber }, async (input, init) => {
      const response = await observingFetch(input, init);
      marked = Boolean(response.headers.get(SIMULATION_HEADER));
      return response;
    }, signal, identityLimit);
    signal?.throwIfAborted();
    const answered = isRecord(payload) && payload.result === 200 && Object.hasOwn(payload, 'response');
    return { block: answered && isRecord(payload.response) ? payload.response : null, marked };
  }

  // The configured RPC's chain identity, read as the pinned @kynesyslabs/dacs
  // DemosAdapter.resolveChainIdentity reads it: the genesis block hash (block
  // 0, number 0 or absent), else block 1's content.previousHash when block 1 is
  // confirmed. A loopback RPC whose answer carries the simulation marker is a
  // simulated fixture without a real chain identity and is reported as such.
  // This is one RPC's answer: it exposes a wrong network behind an honest RPC,
  // not a dishonest RPC. Nothing here is carried in a signed transaction.
  async function networkIdentity({ signal } = {}) {
    const zero = await blockRead(0, signal);
    if (loopback && zero.marked) return { mode: 'simulated-fixture', identity: null };
    const genesisNumber = zero.block ? zero.block.number ?? zero.block.id : undefined;
    let identity = zero.block && (genesisNumber === undefined || genesisNumber === 0) ? chainIdentityOf(zero.block.hash) : null;
    if (!identity) {
      const { block } = await blockRead(1, signal);
      if (block?.number === 1 && block.status === 'confirmed' && typeof block.hash === 'string' && block.hash.trim() && isRecord(block.content)) {
        identity = chainIdentityOf(block.content.previousHash);
      }
    }
    if (!identity) throw new OutboundError('invalid', 'the configured Demos RPC reported no genesis chain identity');
    return { mode: 'public-chain-read', identity };
  }

  async function readStorageProgram(locator) {
    assertRigRpcOrigin();
    if (!LOCATOR.test(locator)) throw new OutboundError('invalid', 'storage program locator is malformed');
    let body;
    try {
      body = await fetchBoundedJson(`${base}/storage-program/${locator}`, {
        fetchImpl: observingFetch,
        timeoutMs,
        maxBytes: storageLimit,
        expectedOrigin: origin,
      });
    } catch (error) {
      // CORE §5.1: the node's 404 carries no authenticated absence proof, so
      // a non-observation is indeterminate, never absent.
      if (error.kind === 'not-found') return { status: 'indeterminate', reason: 'the node did not return this storage program; not-found is not proof of absence' };
      throw error;
    }
    if (body?.success !== true || !body.data || typeof body.data !== 'object' || Array.isArray(body.data)) {
      return { status: 'indeterminate', reason: 'the node returned no storage program data' };
    }
    return {
      status: 'found',
      data: body.data,
      owner: typeof body.owner === 'string' ? body.owner.toLowerCase() : null,
      programName: typeof body.programName === 'string' ? body.programName : null,
    };
  }

  // Exact account nonce. Errors propagate (never coerced to 0) so an
  // unavailable node cannot masquerade as "nothing was broadcast".
  async function getAddressNonce(address, { signal } = {}) {
    const response = await nodeCall('getAddressNonce', { address: normalizeDemosAddress(address) }, { signal });
    return nonceFromNode(response);
  }

  async function getTransaction(hash, options) {
    return nodeCall('getTxByHash', { hash }, options);
  }

  // Which of the address's own confirmed transactions took `nonce`, read from
  // the node's history of the address. The answer is a locator,
  // not finality: the caller reads the transaction back by its hash
  // (observeTransfer). Each row is classified by slotRow; `limit` is the page
  // size asked for, a whole number from 1 to HISTORY_PAGE_SIZE (the SDK's
  // DEMOS_HISTORY_MAX_PAGE_SIZE, which cannot be imported here because its
  // module loads demosdk). `pages` is how many pages may be read, a whole
  // number from 1 (the default) to HISTORY_MAX_PAGES. The search ends after the
  // page with an own row at or below the nonce, and at an empty page; a short
  // page is not the end, because a node may cut a page.
  // Returns { status: 'found', hash } for exactly one own row at the nonce on
  // pages whose own rows are newest first by nonce, else { status: 'unknown' }.
  // With `failed: true` it answers { status: 'failed', hash } instead of unknown when
  // the pages it read hold no own confirmed row at the nonce and exactly one own failed one.
  // It never answers free or skipped: the node orders the history by signed
  // timestamp, so a page can drop the slot's row and still hold own rows on
  // both sides of it.
  // Throws OutboundError 'invalid' for a nonce, page size or page count out of
  // range and WalletFormatError for a malformed address (both before any request),
  // OutboundError 'invalid' for a history that is not a list within the page,
  // and whatever nodeCall throws (timeout, refused, oversized, the caller's
  // abort) with its own kind.
  async function findTransferAtNonce(address, nonce, { limit = HISTORY_PAGE_SIZE, pages = 1, signal, observeHash, failed = false } = {}) {
    if (!Number.isSafeInteger(nonce) || nonce < 0) throw new OutboundError('invalid', 'the nonce is not a non-negative safe integer');
    if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_PAGE_SIZE) throw new OutboundError('invalid', `the history page size is not a whole number from 1 to ${HISTORY_PAGE_SIZE}`);
    if (!Number.isInteger(pages) || pages < 1 || pages > HISTORY_MAX_PAGES) throw new OutboundError('invalid', `the history page count is not a whole number from 1 to ${HISTORY_MAX_PAGES}`);
    const wallet = normalizeDemosAddress(address);
    const failures = new Set();
    let found = null, last = Infinity;
    async function* rows() {
      for (let page = 0, start = 0; page < pages && last > nonce; page += 1) {
        const history = await nodeCall('getTransactionHistory', { address: wallet, type: 'all', start, limit }, { signal });
        // A later row can make the lookup inconclusive without undoing a sighting in this page.
        if (observeHash && Array.isArray(history)) for (const tx of history) observeHash(tx?.hash);
        if (!Array.isArray(history) || history.length > limit) throw new OutboundError('invalid', 'transaction history is not a list within the page size');
        if (history.length === 0) return;
        yield* history;
        start += history.length;
      }
    }
    for await (const tx of rows()) {
      const row = slotRow(tx, wallet);
      if (row === 'unknown') return SLOT_UNKNOWN;
      if (row === 'skip') {
        const hash = failed ? failedSlotHash(tx, wallet, nonce) : null;
        if (hash !== null) failures.add(hash);
        continue;
      }
      if (row.nonce > last || (row.nonce === nonce && found !== null)) return SLOT_UNKNOWN;
      last = row.nonce;
      if (row.nonce === nonce) found = row.hash;
    }
    if (found !== null) return { status: 'found', hash: found };
    return failures.size === 1 ? { status: 'failed', hash: [...failures][0] } : SLOT_UNKNOWN;
  }

  // Exact account balance in OS, read as the deployment's
  // DACS_DEM_AMOUNT_ENCODING says the node carries amounts (see
  // balanceOsFromNode). Anything inexact fails closed.
  async function getAddressBalance(address, { encoding = 'os-string' } = {}) {
    const response = await nodeCall('getAddressInfo', { address: normalizeDemosAddress(address) });
    const balance = isRecord(response) ? balanceOsFromNode(response.balance, encoding) : null;
    if (balance === null) throw new OutboundError('invalid', `balance response has no exact non-negative ${encoding} amount`);
    return balance;
  }

  // One native action's buyer cost in OS: the SDK's 1 DEM gas plus the node's
  // networkFee, rpcFee and additionalFee (whole DEM; additionalFee is 0 when
  // the node omits it). Live Node2 (2026-10-08) answers
  // {networkFee:1, rpcFee:1, additionalFee:0, ...}. The buyer wallet pays no
  // additional fee, so a purchase start asks to refuse one. Every other read
  // includes it, so a cancel or readback goes on.
  async function getTransactionFees({ refuseAdditionalFee = false } = {}) {
    const response = await nodeCall('getNetworkParameters', {});
    const whole = (key) => Number.isSafeInteger(response[key]) && response[key] >= 0;
    if (!isRecord(response) || !['networkFee', 'rpcFee'].every(whole) || (Object.hasOwn(response, 'additionalFee') && !whole('additionalFee'))) {
      throw new OutboundError('invalid', 'network fees must be exact non-negative whole DEM amounts');
    }
    const additionalFee = Object.hasOwn(response, 'additionalFee') ? response.additionalFee : 0;
    if (refuseAdditionalFee && additionalFee !== 0) throw new OutboundError('invalid', 'the node asks for an additional fee', { code: ADDITIONAL_FEE_UNSUPPORTED });
    return (1n + BigInt(response.networkFee) + BigInt(response.rpcFee) + BigInt(additionalFee)) * OS_PER_DEM;
  }

  // Unified identity read, aligned with the pinned consumer: the vendored
  // @kynesyslabs/dacs 0.1.0-alpha.0 DemosAdapter.resolveIdentity calls demosdk
  // Identities.getIdentities(demos, "getIdentities", ref), which posts
  // {method:"gcr_routine", params:[{method:"getIdentities", params:[address]}]}
  // and returns the decoded {result, response, ...} envelope; dacs then bounds
  // that whole decoded value with assertDemosCciResponseBounds before
  // projecting it with parseCciRecord. Here: the transport is capped at
  // DEMOS_CCI_RESPONSE_LIMITS.maxEncodedBytes before decoding, a non-200
  // result is unavailable (never "no identities"), and the same decoded-value
  // bound is applied before returning the envelope.
  //
  // With demosdk 4.0.35 the RPC helper uses the wallet connection state,
  // so without a wallet it sends the read UNSIGNED, with the auth headers
  // present but empty: identity "ed25519:", signature "", timestamp "". This
  // reader holds no key and sends exactly that unsigned shape; it signs
  // nothing. (Older 4.0.12 source signed every call.) Whether a given live
  // Demos node answers this unsigned read is NOT verified here.
  const UNSIGNED_SDK_HEADERS = Object.freeze({ identity: 'ed25519:', signature: '', timestamp: '' });
  async function getIdentities(address, { timeoutMs: readTimeoutMs = timeoutMs, signal } = {}) {
    const payload = await fetchBoundedJson(base, {
      fetchImpl: observingFetch,
      signal,
      method: 'POST',
      body: { method: 'gcr_routine', params: [{ method: 'getIdentities', params: [normalizeDemosAddress(address)] }] },
      headers: UNSIGNED_SDK_HEADERS,
      timeoutMs: Math.min(timeoutMs, readTimeoutMs),
      maxBytes: DEMOS_CCI_RESPONSE_LIMITS.maxEncodedBytes,
      expectedOrigin: origin,
    });
    if (!payload || typeof payload !== 'object' || payload.result !== 200 || !Object.hasOwn(payload, 'response')) {
      throw new OutboundError('unavailable', 'Demos RPC gcr_routine getIdentities returned a non-200 result');
    }
    try {
      assertDemosCciResponseBounds(payload);
    } catch (error) {
      throw new OutboundError('invalid', `getIdentities response rejected: ${String(error?.message ?? error).slice(0, 120)}`);
    }
    return payload;
  }

  const transferObserver = (fetcher) => createPayDemSellerObserver({ rpc: base, timeoutMs, maxResponseBytes: NODE_CALL_MAX_BYTES, fetchImpl: fetcher });

  transferObserver(observingFetch); // Validate the RPC and limits when the reader is constructed.

  // Each request keeps its own timeoutMs; there is no whole-observation
  // deadline. A caller's signal is added to every request of a per-call
  // observer; once aborted, the observation rejects with its reason.
  async function observeTransfer(hash, { signal } = {}) {
    return observeTransaction(hash, signal, transferObserver, observingFetch, nodePayload);
  }

  return {
    network,
    observer: '@kynesyslabs/dacs observePayDemTransferCore (single-node consistent view; not a validator-quorum proof)',
    rpcOrigin: origin,
    // Source-pinned expected chain identity (src/config.mjs), or null.
    pinnedIdentity: chainIdentityOf(pinnedIdentity),
    get evidenceMode() {
      return simulated ? 'simulated-fixture' : 'public-chain-read';
    },
    networkIdentity,
    readStorageProgram,
    getAddressNonce,
    getAddressBalance,
    getTransactionFees,
    getTransaction,
    findTransferAtNonce,
    getIdentities,
    observeTransfer,
  };
}
