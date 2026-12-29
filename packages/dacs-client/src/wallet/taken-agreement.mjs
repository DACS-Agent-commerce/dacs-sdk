// A claim lives in the purchase database. Retain its identity with the issued
// plan, without copying the account or the request body into the key-call row.
import { isDeepStrictEqual } from 'node:util';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { createJournals, registeredJournal } from './journal-identity.mjs';
import { laterAgreements, laterWalletCopy } from './later-agreements.mjs';
import { nonceLock, uncalledRequest } from './key-calls.mjs';
import { keyCallLane, walletLane, walletLaneKey } from './wallet-lane.mjs';

const text = value => typeof value === 'string' && value.length > 0;
const hash = value => text(value) && /^[a-f0-9]{64}$/.test(value);
const digest = (plan, journalId, { accountId, operationId, requestHash, originalRequestHash }) =>
  sha256Hex(canonicalize([accountId, operationId, journalId, requestHash, originalRequestHash, plan]));

// Only a local claim whose two histories are the same file can be proved by
// one locked reader. The normal handoff save and readback cover this digest.
export function bindAgreementClaim(plan, identity, journal, source) {
  const local = registeredJournal(journal);
  if (plan.artifactKind !== 'Agreement' || !identity || !local || !registeredJournal(source)
    || createJournals(journal, source).stores.length !== 1 || !text(local.journalId)
    || !text(identity.accountId) || !text(identity.operationId)
    || !hash(identity.requestHash) || !hash(identity.originalRequestHash)) return;
  plan.agreementClaim = digest(plan, local.journalId, identity);
}

const fields = ['accountId', 'operationId', 'walletJournalId', 'network', 'wallet', 'logicalAddress',
  'nonce', 'requestHash', 'originalRequestHash'];

export function takenQuestion(input, operationId, journalId) {
  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype
    || Reflect.ownKeys(input).length !== fields.length) return null;
  const copy = {};
  for (const name of fields) {
    const member = Object.getOwnPropertyDescriptor(input, name);
    if (!member?.enumerable || !Object.hasOwn(member, 'value')) return null;
    copy[name] = member.value;
  }
  return copy.operationId === operationId && copy.walletJournalId === journalId && fields.slice(0, 6).every(k => text(copy[k]))
    && Number.isSafeInteger(copy.nonce) && copy.nonce > 0 && hash(copy.requestHash) && hash(copy.originalRequestHash) ? copy : null;
}

const adapter = 'sr2/adapter/';

// Match the original issuance, including the complete unsigned payload. Only
// the exact own-wallet retirement can stand in for the issued stage later.
function issuedPlan(rows, q, lane, nativeKey) {
  const matches = rows.filter(([key, p]) => key.startsWith(adapter) && p?.logicalAddress === q.logicalAddress);
  if (matches.length !== 1) return null;
  const [key, plan] = matches[0], { agreementClaim, retirement, pendingTakenRequestId, ...issued } = plan;
  const content = plan.payload?.content;
  if (!hash(agreementClaim) || !hash(plan.planId) || key !== adapter + plan.planId
    || plan.artifactKind !== 'Agreement' || plan.handoffMark !== 1 || plan.authorizationProfile !== 'embedded-storage-anchor-create'
    || plan.owner !== q.wallet || plan.nonce !== q.nonce || !text(plan.nativeAddress)
    || content?.from !== q.wallet || content.to !== plan.nativeAddress || content.nonce !== q.nonce
    || content.network !== q.network || !text(content.chainIdentity) || nativeKey(content, q.wallet) !== lane
    || plan.payload.signature !== null || plan.payload.hash !== '' || 'authorizedTransaction' in plan || 'transactionHash' in plan) return null;
  if ('pendingTakenRequestId' in plan && (plan.stage !== 'handoff-issued' || !text(pendingTakenRequestId))) return null;
  if (plan.stage === 'denied-unsigned') {
    const prefix = retirement?.closedPrefix ? { closedPrefix: retirement.closedPrefix } : {};
    if (!text(retirement?.takenRequestId) || !isDeepStrictEqual(retirement,
      { reason: 'purchase-ended-key-never-called', takenRequestId: retirement.takenRequestId, ...prefix })) return null;
    issued.stage = 'handoff-issued';
  } else if (plan.stage !== 'handoff-issued' || 'retirement' in plan) return null;
  return digest(issued, q.walletJournalId, q) === agreementClaim ? plan : null;
}

// No end is inferred from another transaction using the number. Unknown
// bytes, a matching destination or logical address, or a competing nonce hold.
function separate(tx, plan) {
  const c = tx?.content;
  return text(c?.to) && c.to !== plan.nativeAddress && c.data?.[1]?.metadata?.logicalAddress !== plan.logicalAddress
    && Number.isSafeInteger(c.nonce) && c.nonce > 0 && c.nonce !== plan.nonce;
}

function signedHistory(records, operationId) {
  const signed = new Map(), artifacts = new Set();
  for (const record of records) {
    if (record.operationId === operationId) return null;
    if (record.state !== 'signed') continue;
    let tx;
    try {
      const bytes = Buffer.from(record.bytes, 'base64');
      if (bytes.toString('base64') !== record.bytes) return null;
      tx = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch { return null; }
    signed.set(record, tx);
    artifacts.add(record.artifactHash);
  }
  return records.every(record => artifacts.has(record.artifactHash)) ? signed : null;
}

async function onlyLocalCall(rows, plan, q, lane, records) {
  const { network, chainIdentity } = plan.payload.content;
  const pins = { network, chainIdentity, address: plan.owner };
  const raw = walletLane(pins), prefix = raw.slice(0, -1) + ',';
  const direct = keyCallLane({ ...pins, nativeAddress: plan.nativeAddress }), scoped = walletLaneKey(direct);
  const calls = rows.filter(([key]) => key === scoped);
  if (calls.length !== 1) return false;
  const taken = calls[0][1];
  if (plan.stage === 'handoff-issued' && !(plan.pendingTakenRequestId && taken?.stage === 'key-closed')) {
    if (!uncalledRequest(taken, q.requestHash, q.nonce) || (plan.pendingTakenRequestId && taken.requestId !== plan.pendingTakenRequestId)) return false;
  } else if (!isDeepStrictEqual(taken, { stage: 'key-closed', requestHash: q.requestHash })) return false;

  const id = taken.requestId ?? plan.pendingTakenRequestId ?? plan.retirement.takenRequestId;
  const signed = signedHistory(records, q.operationId);
  if (!signed) return false;
  let later;
  try { later = await laterAgreements(rows, plan, q, pins, records, signed, id); }
  catch { return false; }
  if (!later) return false;
  for (const [record, tx] of signed) {
    if (!separate(tx, plan) && !later.allowed.has(record)) return false;
  }
  for (const [key, row] of rows) {
    if (key === scoped || row === plan) continue;
    if (key === direct || row?.requestHash === q.requestHash || row?.requestId === id) return false;
    if (later.allowed.has(row)) {
      if ('signedTransaction' in row) return false;
      continue;
    }
    if (key.startsWith(prefix) || key.startsWith(walletLaneKey(prefix))) {
      if (row?.stage === 'key-closed' && hash(row.requestHash) && Object.keys(row).length === 2) continue;
      if (!Number.isSafeInteger(row?.nonce) || row.nonce < 1 || row.nonce === q.nonce) return false;
    } else if (key.startsWith(adapter)) {
      if (!row || !text(row.owner) || row.nativeAddress === plan.nativeAddress
        || (row.owner === q.wallet && (!Number.isSafeInteger(row.nonce) || row.nonce === q.nonce))) return false;
    } else if (row?.signedTransaction || key === raw || key === walletLaneKey(raw) || key === lane || key.startsWith('devnet/native-transfer/')) {
      if (row?.approved?.logicalAddress === q.logicalAddress
        || (!separate(row?.signedTransaction, plan) && !laterWalletCopy(key, row, later, raw, lane))) return false;
    }
  }
  return true;
}

export async function takenAgreement({ q, lane, nativeKey, readEntries, readLane, underNumber }) {
  const first = issuedPlan(await readEntries(), q, lane, nativeKey);
  if (!first) return null;
  const content = first.payload.content;
  return underNumber(nonceLock(content, content), async () => {
    const rows = await readEntries();
    const plan = issuedPlan(rows, q, lane, nativeKey);
    if (!plan || !isDeepStrictEqual(first, plan) || !await onlyLocalCall(rows, plan, q, lane, await readLane(rows))) return null;
    return { ...q, stage: 'request-taken', keyMarked: false };
  });
}
