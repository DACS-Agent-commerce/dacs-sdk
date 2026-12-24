// Bounded signed-CREATE projection validation and signature-domain verification for
// the seller's native artifact anchor (artifact-anchor.mjs).
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { activeRig } from '@kynesyslabs/dacs/rig';
import {
  BARE_HASH_DOMAIN,
  createSignatureDomainLatch,
  inSignatureDomainPoolGrace,
  sameSignatureDomain,
  savedSignatureDomain,
  signatureDomainFromSavedRecord,
} from '../dacs/signature-domain.mjs';
import { verifyTransactionSignature } from '../dacs/transaction-signature.mjs';
import { MAX_STORAGE_ARTIFACT_BYTES } from '../dacs/wallet-transactions.mjs';
import { boundedResolutionValue, resolveWithDeadline } from '../util/bounded-resolution.mjs';
import { rpcEnvelope } from './storage-write-recovery.mjs';

const HASH = /^[0-9a-f]{64}$/;
const DECIMAL_HEIGHT = /^(?:0|[1-9][0-9]*)$/;
const SIGNED_CREATE_MAX_BYTES = 4 * MAX_STORAGE_ARTIFACT_BYTES;
const SIGNED_PROJECTION_MAX_BYTES = SIGNED_CREATE_MAX_BYTES + 1024;
const NETWORK_INFO_LIMITS = Object.freeze({ maxBytes: 4096, timeoutMs: 10_000 });
const clone = (value) => JSON.parse(canonicalize(value));
const indeterminate = (message, cause) => Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code: 'indeterminate' });

/** Bounded JSON text of a projection's content, or null when malformed or above one CREATE's byte budget. */
export function projectionContentText(content) {
  if (content === null || typeof content !== 'object') return null;
  try { return JSON.stringify(boundedResolutionValue(content, { maxBytes: SIGNED_CREATE_MAX_BYTES, maxValues: 8192, maxDepth: 32, maxListEntries: 4096 })); } catch { return null; }
}

/** True when a signed projection fits within the authentication envelope budget. */
export function projectionWithinBudget(projection) {
  try { boundedResolutionValue(projection, { maxBytes: SIGNED_PROJECTION_MAX_BYTES, maxValues: 8192, maxDepth: 34, maxListEntries: 4096 }); return true; } catch { return false; }
}

/** Representative post-fork finalized CREATE used to check size bounds before persisting an intent. */
export function sdkSignedCandidate(transaction) {
  const content = clone(transaction.content), op = content.data[1], amount = '9007199254740991000000000', from = content.from_ed25519_address;
  content.amount = '0'; content.transaction_fee = { network_fee: amount, rpc_fee: amount, additional_fee: '0', rpc_address: null };
  content.gcr_edits = [{ type: 'balance', operation: 'remove', isRollback: false, account: from, txhash: '', amount },
    { type: 'storageProgram', target: op.storageAddress, isRollback: false, txhash: '', context: { operation: 'CREATE_STORAGE_PROGRAM', sender: from, data: { variables: op, metadata: op.metadata } } },
    { type: 'balance', account: from, operation: 'remove', amount, txhash: '', isRollback: false }, { type: 'nonce', operation: 'add', account: from, amount: 1, txhash: '', isRollback: false }];
  return { ...transaction, content, hash: '0'.repeat(64), signature: { type: 'ed25519', data: '0x' + '0'.repeat(128) } };
}

/** True when `projection` has a bounded shape, a 64-hex hash and bounded JSON content. */
export function projectionShapeAdmitted(projection) {
  return projectionWithinBudget(projection) && HASH.test(projection?.hash ?? '') && projectionContentText(projection.content) !== null;
}

/** Parses `receipt.blockRef.height` into a safe nonnegative integer, or undefined when absent or malformed. */
export function receiptBlockNumber(receipt) {
  const value = receipt?.blockRef?.height;
  return typeof value === 'string' && DECIMAL_HEIGHT.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
}

/**
 * Indexes kept signature domains by transaction hash from source and wallet journal rows.
 * A hash whose kept domain is malformed or disagrees across rows maps to `null` (refused).
 * Rows without a `signatureDomain` field are omitted and default to `BARE_HASH_DOMAIN` on lookup.
 */
export function indexKeptSignatureDomains(sourceRows, walletRows) {
  const domains = new Map();
  const record = (hash, rawSaved) => {
    if (typeof hash !== 'string' || !HASH.test(hash) || rawSaved === undefined) return;
    let parsed;
    try { parsed = signatureDomainFromSavedRecord(rawSaved); } catch { domains.set(hash, null); return; }
    const prior = domains.get(hash);
    if (prior === undefined) domains.set(hash, parsed);
    else if (prior === null || !sameSignatureDomain(prior, parsed)) domains.set(hash, null);
  };
  for (const [, row] of [...sourceRows, ...walletRows]) {
    if (row && typeof row === 'object') {
      record(row.hash, row.signatureDomain);
      record(row.active?.signed?.txHash, row.active?.signed?.signatureDomain);
    }
  }
  return domains;
}

/**
 * Creates the seller artifact anchor's projection checker and node signature-domain reader.
 * When `readsNode` is true (production devnet demo transport or explicit `readNetworkInfo`),
 * every publication and receipt check reads `getNetworkInfo` through the monotonic `domainLatch`.
 */
export function createAnchorProjectionChecker({ owner, sourceCapability, readNetworkInfo: suppliedReader = null, domainLatch = createSignatureDomainLatch(), readsNode = false }) {
  const keptDomains = new Map();

  async function readNetworkInfo() {
    if (suppliedReader !== null) {
      try { return await suppliedReader(); }
      catch (cause) { throw indeterminate(`seller network info read failed: ${cause?.message ?? cause}`, cause); }
    }
    let response;
    try {
      response = boundedResolutionValue(
        await resolveWithDeadline((limits) => sourceCapability.readRpc('/', { method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] }, limits), NETWORK_INFO_LIMITS),
        { ...NETWORK_INFO_LIMITS, maxValues: 64, maxDepth: 8, maxListEntries: 16 },
      );
    } catch (cause) {
      throw indeterminate(`seller network info read failed or exceeded its deadline: ${cause?.message ?? cause}`, cause);
    }
    // As the other reads, a node of a selected profile may answer an empty `extra` member.
    if (!rpcEnvelope(response, 200, activeRig() ? (extra) => extra === null || extra === '' : null) || response.response === null || typeof response.response !== 'object' || Array.isArray(response.response)) {
      throw indeterminate('seller network info is unavailable');
    }
    return response.response;
  }

  async function readCurrentDomain() {
    if (!readsNode) return BARE_HASH_DOMAIN;
    const info = await readNetworkInfo();
    try { return domainLatch.observe(info); }
    catch (cause) { throw indeterminate(`seller signature domain is unreadable: ${cause?.message ?? cause}`, cause); }
  }

  function rememberKeptDomains(indexed) {
    for (const [hash, domain] of indexed) keptDomains.set(hash, domain);
  }

  function rememberSavedDomain(hash, rawSaved) {
    if (typeof hash !== 'string' || !HASH.test(hash)) return;
    if (rawSaved === undefined) return;
    try { keptDomains.set(hash, signatureDomainFromSavedRecord(rawSaved)); }
    catch { keptDomains.set(hash, null); }
  }

  function domainFromRow(row, hash) {
    if (row && Object.hasOwn(row, 'signatureDomain')) {
      try { return signatureDomainFromSavedRecord(row.signatureDomain); }
      catch { return null; }
    }
    const kept = hash ? keptDomains.get(hash) : undefined;
    return kept === undefined ? BARE_HASH_DOMAIN : kept;
  }

  function projectionAuthentic(projection, receipt, { domain, blockNumber } = {}) {
    if (!projectionShapeAdmitted(projection)) return false;
    const text = projectionContentText(projection.content);
    if (text === null || sha256Hex(text) !== projection.hash || projection.signature?.type !== 'ed25519' || receipt.transactionRef.value !== projection.hash) return false;
    let effective = domain;
    if (effective === undefined) {
      const kept = keptDomains.get(projection.hash);
      if (kept === null) return false;
      effective = kept ?? BARE_HASH_DOMAIN;
    }
    if (effective === null) return false;
    return verifyTransactionSignature({ address: owner, hash: projection.hash, signature: projection.signature.data, domain: effective, blockNumber });
  }

  // The own signed CREATE is judged like any other: a signature that does not verify in a block of the activation window is undecided.
  // `onIndeterminate(error)` (optional) is given the error behind an 'indeterminate' answer.
  async function verifyReceiptProjection({ projection, receipt }, { onIndeterminate } = {}) {
    if (!readsNode) return projectionAuthentic(projection, receipt, { domain: BARE_HASH_DOMAIN }) ? 'valid' : 'invalid';
    const undecided = (error) => { onIndeterminate?.(error); return 'indeterminate'; };
    let domain;
    try { domain = await readCurrentDomain(); } catch (error) { return undecided(error); }
    const blockNumber = receiptBlockNumber(receipt);
    if (domain.chainId !== null && blockNumber === undefined) return undecided(indeterminate('the receipt names no block, so the form of its signature cannot be decided from here'));
    if (projectionAuthentic(projection, receipt, { domain, blockNumber })) return 'valid';
    return inSignatureDomainPoolGrace(domain, blockNumber) ? undecided(indeterminate('the signature in a block of the activation window cannot be decided from here')) : 'invalid';
  }

  return Object.freeze({
    readNetworkInfo,
    readCurrentDomain,
    rememberKeptDomains,
    rememberSavedDomain,
    domainFromRow,
    savedDomainOf: savedSignatureDomain,
    sameDomain: sameSignatureDomain,
    projectionAuthentic,
    verifyReceiptProjection,
  });
}
