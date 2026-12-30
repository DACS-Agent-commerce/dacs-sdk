// Resolves a write whose signed bytes were kept without a finished transport row before the operator is asked for another CREATE.
// Reads the write back through the transport's own release proof and refuses with the write and approximate proof end while open.
import { isDeepStrictEqual } from 'node:util';
import { sha256Hex } from '@kynesyslabs/dacs';
import { activeRig } from '@kynesyslabs/dacs/rig';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS, rpcEnvelope } from '@kynesyslabs/dacs/substrate';
import { classifyDispatchHistory, nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { boundedResolutionValue, resolveWithDeadline } from '../util/bounded-resolution.mjs';

const HASH = /^[0-9a-f]{64}$/;
const OPERATION_FIELDS = ['operationId', 'lane', 'kind', 'paidWrite', 'debitOs', 'approvalRef', 'needsApproval', 'k1Rev', 'pinVersion'];
const HEAD_LIMITS = Object.freeze({ maxBytes: 4096, timeoutMs: 10_000 });
const withheldRow = (row) => row?.stage === 'failed' && row.failure?.withheld === true;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value !== '';
const operationMetadata = (record) => Object.fromEntries(OPERATION_FIELDS.filter((field) => record[field] !== undefined).map((field) => [field, record[field]]));
const sameOperation = (record, first) => record.artifactHash === first.artifactHash && isDeepStrictEqual(operationMetadata(record), operationMetadata(first));
const kindOf = (entry) => entry.tx?.content?.data?.[1]?.metadata?.artifactKind ?? 'write';
const held = (reason) => ({ answer: { status: 'indeterminate', reason, noResend: true } });
export const WALLET_NUMBER_HELD = 'wallet-number-held';

// Keep a saved supersession on readback until the transport records this write's own proof.
const keepsNumber = (row) => withheldRow(row) || (row?.stage === 'failed' && (row.failure?.unsent === true
  || (row.failure?.supersededByHash !== undefined && row.closing !== undefined)));

function parseHistoryRecord(key, value, lane, prefix) {
  const parts = key.slice(prefix.length).split('/');
  const artifactHash = parts[0];
  let passId, state;
  try { [passId, state] = parts.slice(1).map(decodeURIComponent); } catch { return null; }
  if (parts.length !== 3 || !HASH.test(artifactHash) || !isText(passId) || !isText(state)
      || key !== `${prefix}${artifactHash}/${encodeURIComponent(passId)}/${encodeURIComponent(state)}`) return null;
  if (!isPlainObject(value) || value.lane !== lane || value.artifactHash !== artifactHash || value.passId !== passId || value.state !== state) return null;
  return value;
}

// Mirrors keepsUnsentNumber over the already-read transport journal snapshot, preserving signed bytes and confirmation height.
function findKeptUnsentEntries(sourceRows, lane) {
  const byKey = new Map(sourceRows);
  const latest = byKey.get(lane), numbers = new Map();
  if (keepsNumber(latest)) {
    if (!HASH.test(latest.hash ?? '')) return { unreadable: true };
    numbers.set(latest.hash, { nonce: latest.nonce, tx: latest.signedTransaction ?? null, row: latest, confirmedHeight: latest.storageWriteReferenceBlock ?? null });
  }
  const prefix = `eb/${encodeURIComponent(lane)}/`;
  const passes = new Map(), heights = new Map(), byHash = new Map();
  for (const [key, value] of sourceRows) {
    if (!key.startsWith(prefix)) continue;
    const record = parseHistoryRecord(key, value, lane, prefix);
    if (!record || !isText(record.operationId)) return { unreadable: true };
    const passKey = `${record.artifactHash}/${record.passId}`;
    if (record.state !== 'signed') {
      const first = passes.get(passKey);
      if (!first || !sameOperation(record, first)) return { unreadable: true };
      if (record.state === 'confirm-acknowledged') {
        const block = record.confirmation?.response?.data?.reference_block;
        const prior = heights.get(record.artifactHash);
        if (Number.isSafeInteger(block) && block >= 0 && (!Number.isSafeInteger(prior) || block > prior)) heights.set(record.artifactHash, block);
      }
      continue;
    }
    let signed;
    try {
      const raw = Buffer.from(record.bytes, 'base64');
      if (raw.toString('base64') !== record.bytes || sha256Hex(raw) !== record.artifactHash) return { unreadable: true };
      signed = JSON.parse(raw.toString('utf8'));
    } catch { return { unreadable: true }; }
    if (!Number.isSafeInteger(signed?.content?.nonce) || !HASH.test(signed.hash ?? '') || sha256Hex(JSON.stringify(signed.content)) !== signed.hash || typeof signed.content.from !== 'string') return { unreadable: true };
    passes.set(passKey, record);
    byHash.set(signed.hash, record.artifactHash);
    if (numbers.has(signed.hash)) continue;
    const row = byKey.get(`devnet/native-transfer/${signed.hash}`);
    const kept = row?.failure?.supersededByHash !== undefined
      && classifyDispatchHistory(sourceRows.filter(([name, item]) => name.startsWith(prefix) && item?.artifactHash === record.artifactHash)
        .map(([, item]) => item)).status === 'never-transmitted';
    if (!row || keepsNumber(row) || kept) numbers.set(signed.hash, { nonce: signed.content.nonce, tx: signed, row: row ?? null, confirmedHeight: null });
  }
  for (const [hash, entry] of numbers) {
    const height = heights.get(byHash.get(hash));
    if (Number.isSafeInteger(height) && (!Number.isSafeInteger(entry.confirmedHeight) || height > entry.confirmedHeight)) entry.confirmedHeight = height;
  }
  return { entries: [...numbers] };
}

async function readHead(anchor) {
  try {
    const reply = boundedResolutionValue(await resolveWithDeadline((budget) => anchor.readRpc('/', {
      method: 'nodeCall', params: [{ message: 'getLastBlockNumber', data: {} }],
    }, budget), HEAD_LIMITS), { ...HEAD_LIMITS, maxValues: 64, maxDepth: 8, maxListEntries: 16 });
    const head = reply?.response;
    return rpcEnvelope(reply, 200, activeRig() ? (extra) => extra === null || extra === '' : null)
      && Number.isSafeInteger(head) && head >= 0 ? head : null;
  } catch { return null; }
}

/**
 * Approximate block height at which an unsent write's non-execution proof completes: `{ closing, until }` when a closing
 * block is already saved, `{ last, until }` from the signed and confirmed reference blocks, or `null` when unreadable.
 */
export function unsentUntilBlock({ tx = null, row = null, confirmedHeight = null } = {}) {
  const reference = tx?.content?.reference_block, closing = row?.closing?.block?.number;
  if (!Number.isSafeInteger(reference) || reference < 0) return null;
  const last = Math.max(reference, Number.isSafeInteger(confirmedHeight) ? confirmedHeight : 0) + EXECUTION_WINDOW_BLOCKS;
  const margin = EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  if (Number.isSafeInteger(closing) && closing >= last) return { closing, until: closing + margin };
  return { last, until: last + margin };
}

function holdMessage(hash, entry, row, head, proof) {
  const kind = kindOf(entry), number = entry.nonce;
  if (proof && proof.disposition !== 'pending') {
    return `the unsent ${kind} ${hash} holds account number ${number} and has not been proven unrun (${proof.disposition}); no approval was asked`;
  }
  const headText = head === null ? 'current block unknown' : `current block ${head}`;
  const bound = unsentUntilBlock({ tx: entry.tx, row, confirmedHeight: entry.confirmedHeight });
  if (bound?.closing !== undefined) {
    return `the signed ${kind} ${hash} holds account number ${number} until proof completes after block ${bound.until} (${headText}); no approval was asked`;
  }
  if (bound) {
    return `the unsent ${kind} ${hash} holds account number ${number} until about block ${bound.until} (proof opens at block ${bound.last}, ${headText}); no approval was asked`;
  }
  return `the unsent ${kind} ${hash} holds account number ${number} until chain proof of non-execution completes on a node with a bounded execution window (${headText}); no approval was asked`;
}

/**
 * Checks kept unsent writes before asking the operator for a new CREATE, reads each retained transaction,
 * and returns a held answer naming the holding write and approximate block height while any proof remains open.
 */
export async function reconcileUnsentNumber(anchor, { supersedes } = {}) {
  const state = await anchor.snapshot(), lane = nativeWalletLaneKey(anchor.pins, anchor.owner);
  const found = findKeptUnsentEntries(state.sourceRows, lane);
  if (found.unreadable) return held('an unreadable dispatch record still holds the seller wallet number; the transaction hash is unknown; no approval was asked');
  for (const [hash, entry] of found.entries) {
    // Both nonce checks reprove each saved release. An approval alone covers only the immediate predecessor.
    if (hash === supersedes?.hash || (!supersedes?.approvalHash && Array.isArray(supersedes?.earlier)
        && supersedes.earlier.includes(hash) && state.unused.has(hash))) continue;
    const content = entry.tx?.content;
    if (entry.tx?.hash !== hash || content?.from !== anchor.owner || content.nonce !== entry.nonce
        || !Number.isSafeInteger(content.reference_block) || content.reference_block < 0 || sha256Hex(JSON.stringify(content)) !== hash) {
      return held(`the signed write ${hash} has no verified content and reference block and needs operator review; no approval was asked`);
    }
    let proof = null;
    try { proof = await anchor.observeSource(hash, entry.tx); }
    catch (error) {
      if (error?.code !== 'not_issued') throw error;
    }
    const latestState = await anchor.snapshot();
    // Inclusion spends the number. The next CREATE still checks the current account and the live lane.
    if (proof?.disposition === 'included' && proof.receipt?.hash === hash
        && (proof.hash === undefined || proof.hash === hash) && (proof.nonce === undefined || proof.nonce === entry.nonce)
        && proof.consumedByHash === undefined && proof.neverExecuted !== true) {
      if (await anchor.accountNonce() < entry.nonce) {
        return held(`${WALLET_NUMBER_HELD}: the account nonce has not caught up with included CREATE ${hash}; no approval was asked`);
      }
      continue;
    }
    if (proof?.disposition === 'failed' && proof.resolved === true && proof.noResend === true && proof.hash === hash
        && proof.nonce === entry.nonce && proof.neverExecuted === true && proof.consumedByHash === undefined
        && latestState.unused?.has(hash)) continue;
    const row = latestState.sourceRows.find(([key]) => key === `devnet/native-transfer/${hash}`)?.[1] ?? entry.row;
    return held(`${WALLET_NUMBER_HELD}: ${holdMessage(hash, entry, row, await readHead(anchor), proof)}`);
  }
  return null;
}
