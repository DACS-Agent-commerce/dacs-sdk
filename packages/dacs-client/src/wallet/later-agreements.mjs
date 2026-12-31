// A records table assigns seq on first insertion and never renumbers an
// update. Capture its ordered keys *after* reading back the closed key row.
// A plan first stored before the cut cannot move past it by changing stage.
import { isDeepStrictEqual as same } from 'node:util';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { knownNode, savedNodeVersion } from '@kynesyslabs/dacs/substrate';
import { planRequestHash } from '../dacs/agreement-create-delivery.mjs';
import { signedCreateMatchesPlan } from '../dacs/sr2-create-comparison.mjs';
import { deriveStorageAddress } from '../dacs/wallet-transactions.mjs';
import { holdsLane } from '../dacs/sr2-plan.mjs';
import { provedCreateEnd } from './create-end.mjs';
import { earlierEnds, terminalPlan } from './earlier-agreements.mjs';
import { uncalledRequest } from './key-calls.mjs';
import { keyCallLane, walletLaneKey } from './wallet-lane.mjs';

const digest = value => sha256Hex(canonicalize(value));
const text = value => typeof value === 'string' && value.length > 0;
const adapter = 'sr2/adapter/';

export function closedPrefix(rows, plan, id) {
  return { count: rows.length, digest: digest([plan.agreementClaim, id, rows.map(([key]) => key)]) };
}

function distinctPlan(key, next, plan) {
  const { payload, logicalAddress, nativeAddress, nonce, programName, owner, writer, scope } = next;
  const c = payload?.content, op = c?.data?.[1];
  return key === adapter + next.planId && next.planId === digest([scope, writer, logicalAddress])
    && next.agreementClaim !== plan.agreementClaim && writer === plan.writer && scope === plan.scope
    && next.artifactKind === 'Agreement' && next.handoffMark === 1
    && text(logicalAddress) && logicalAddress !== plan.logicalAddress && nativeAddress !== plan.nativeAddress
    && text(programName) && nativeAddress === deriveStorageAddress(owner, programName, nonce)
    && c?.from === owner && c.to === nativeAddress && c.nonce === nonce && c.type === 'storageProgram'
    && payload.signature === null && payload.hash === '' && op?.operation === 'CREATE_STORAGE_PROGRAM'
    && op.metadata?.logicalAddress === logicalAddress && op.storageAddress === nativeAddress && op.programName === programName
    && same(op.data, next.artifact) && next.hash === contentHash(next.artifact) && next.envelopeHash === digest(next.artifact);
}

function laterCall(row, next, pins) {
  const requestHash = planRequestHash(pins.network, next);
  if (row?.stage !== 'key-called') return uncalledRequest(row, requestHash, next.nonce);
  const { contentJson, hash, referenceBlock, ...taken } = row;
  if ('closing' in row) {
    if (!terminalPlan(next) || !provedCreateEnd(row)) return false;
    delete taken.closing;
  }
  if (!uncalledRequest({ ...taken, stage: 'request-taken' }, requestHash, next.nonce)
    || !text(contentJson) || hash !== sha256Hex(contentJson)) return false;
  const content = JSON.parse(contentJson);
  return contentJson === JSON.stringify(content) && Number.isSafeInteger(referenceBlock) && referenceBlock >= 0
    && referenceBlock === content.reference_block && signedCreateMatchesPlan(content, next);
}

// The first plan's claim covers its source binding. Never learn the pin
// version from the intent whose release is being checked.
function signedPins(plan, next, pins) {
  const binding = p => p.payload.content.data[1].metadata.networkBinding;
  const pinVersion = binding(plan)?.pinVersion;
  if (!text(pinVersion) || ![plan, next].every(p => binding(p)?.network === pins.network
    && binding(p).chainIdentity === pins.chainIdentity && binding(p).pinVersion === pinVersion)) return null;
  return { ...pins, pinVersion };
}

function namesOrder(value, plan, q, id) {
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([field, item]) => item === plan.nativeAddress || item === q.logicalAddress
    || item === q.requestHash || item === q.originalRequestHash || item === id
    || (field === 'operationId' && item === q.operationId) || namesOrder(item, plan, q, id));
}

// Use the wallet gate against this one locked snapshot. The Map is both
// journals so even the closed-call lookup sees exactly the rows checked here.
async function released(next, row, byKey, plan, q, pins, id) {
  if (namesOrder(next, plan, q, id) || namesOrder(row, plan, q, id)) return false;
  const { stage, retirement } = next;
  if (stage === 'denied-unsigned') {
    if (!retirement || typeof retirement !== 'object') return false;
    if ('takenRequestId' in retirement && (!text(retirement.takenRequestId)
      || retirement.reason !== 'purchase-ended-key-never-called')) return false;
  } else {
    if (row?.stage !== 'key-called' || ('authorizedTransaction' in next && !next.authorizedTransaction)) return false;
    const hash = stage === 'failed' ? next.transactionHash : retirement?.proof?.hash;
    if (stage === 'failed' || retirement?.reason === 'signed-create-ended') {
      const intent = byKey.get('devnet/native-transfer/' + hash);
      pins = signedPins(plan, next, pins);
      if (!pins || !text(hash) || row.hash !== hash || !intent || namesOrder(intent, plan, q, id)) return false;
      if (stage === 'failed' && intent.failure?.usedByFailure === true) {
        // The writer checked both forks at inclusion. A closed key call would
        // contradict that decision by proving the number unused.
        const rules = knownNode(savedNodeVersion(intent.closing?.build));
        if (!rules?.failedNumber || !rules.listedHash || 'closing' in row) return false;
      }
    }
  }
  return !await holdsLane(next, plan.writer, byKey, { pins, journal: byKey });
}

// Authorize exceptions only for an entire distinct CREATE. Its plan must
// have started after closure, or its proven end must predate the take.
export async function laterAgreements(rows, plan, q, pins, records, signed, id) {
  const allowed = new Set(), transactions = new Map();
  const result = { allowed, transactions, namesOrder: value => namesOrder(value, plan, q, id) };
  const cut = plan.retirement?.closedPrefix;
  const count = cut ? cut.count : rows.length;
  if (!Number.isSafeInteger(count) || count < 2 || count > rows.length
    || (cut && !same(cut, closedPrefix(rows.slice(0, count), plan, id)))) return null;
  const byKey = new Map(rows), index = new Map(rows.map(([key], i) => [key, i]));
  const ownKey = walletLaneKey(keyCallLane({ ...pins, nativeAddress: plan.nativeAddress }));
  if (index.size !== rows.length || !(index.get(ownKey) < count) || !(index.get(adapter + plan.planId) < count)) return null;
  const order = new Map(rows.map(([, value], i) => [value, i]));
  const calls = new Map();
  let before;
  for (const [key, next] of rows) {
    if (next === plan || !key.startsWith(adapter) || next?.owner !== q.wallet || next.nonce !== q.nonce) continue;
    const early = index.get(key) < count, ended = terminalPlan(next);
    if (early) {
      if (!ended) return null;
      before ??= earlierEnds(byKey, index, pins, plan, q, id, ownKey);
      if (before === null || index.get(key) >= before) return null;
    }
    if (!distinctPlan(key, next, plan) || next.operationId === q.operationId) return null;
    const callKey = keyCallLane({ ...pins, nativeAddress: next.nativeAddress }), scoped = walletLaneKey(callKey);
    if (byKey.has(callKey) || (byKey.has(scoped) && (index.get(scoped) <= index.get(key)
      || (early && index.get(scoped) >= before)))) return null;
    const row = byKey.get(scoped), c = next.payload.content;
    if (ended && !await released(next, row, byKey, plan, q, pins, id)) return null;
    const failed = next.stage === 'failed', expired = next.stage === 'never-included';
    const authorized = ['authorization-issued', 'verified'].includes(next.stage) || failed;
    if ((!expired && authorized !== ('authorizedTransaction' in next))
      || (next.stage === 'verified' || failed) !== ('transactionHash' in next)) return null;
    if (next.stage === 'prepared') {
      if (byKey.has(scoped) || 'authorizationProfile' in next || 'retirement' in next
        || ('network' in c && c.network !== pins.network) || ('chainIdentity' in c && c.chainIdentity !== pins.chainIdentity)) return null;
    } else if (next.stage !== 'denied-unsigned') {
      if (next.authorizationProfile !== 'embedded-storage-anchor-create' || c.network !== pins.network
        || c.chainIdentity !== pins.chainIdentity || planRequestHash(pins.network, next) === q.requestHash) return null;
      if (!authorized && !expired && next.stage !== 'handoff-issued') return null;
      if (byKey.has(scoped)) {
        if (!laterCall(row, next, pins) || row.requestId === id) return null;
        allowed.add(row);
        if (row.stage === 'key-called' && !(expired && next.retirement?.reason === 'key-call-ended')) {
          calls.set(row.hash, { row, next, early });
        }
      }
      if (authorized && row?.stage !== 'key-called') return null;
    }
    allowed.add(next);
  }
  for (const [record, tx] of signed) {
    const call = calls.get(tx?.hash);
    if (!call) continue;
    const bytes = Buffer.from(JSON.stringify(tx));
    const { row, next, early } = call;
    const intent = 'devnet/native-transfer/' + tx.hash;
    if (terminalPlan(next) && (record.pinVersion !== signedPins(plan, next, pins)?.pinVersion
      || namesOrder(record, plan, q, id) || namesOrder(tx, plan, q, id)
      || (early && (!(order.get(record) < before) || !(index.get(intent) < before))))) return null;
    if (record.kind !== 'create' || sha256Hex(bytes) !== record.artifactHash
      || (index.has(intent) && index.get(intent) <= order.get(row))
      || bytes.toString('base64') !== record.bytes || JSON.stringify(tx.content) !== row.contentJson
      || tx.signature?.type !== 'ed25519' || !/^(0x)?[0-9a-f]{128}$/.test(tx.signature.data)
      || records.some(other => other.artifactHash === record.artifactHash
        ? other.operationId !== record.operationId || !(order.get(other) > order.get(row))
        : other.operationId === record.operationId && !(order.get(other) > order.get(next)))
      || (next.authorizedTransaction && !same(next.authorizedTransaction, tx))
      || (next.stage === 'verified' && next.transactionHash !== tx.hash)) return null;
    allowed.add(record);
    transactions.set(tx.hash, { tx, next, operationId: record.operationId, row });
  }
  for (const { next, row } of calls.values()) {
    if ((next.authorizedTransaction || terminalPlan(next)) && !transactions.has(row.hash)) return null;
  }
  return result;
}

// A shared wallet slot can predate both orders. Its current bytes must be
// exactly the copy in the later purchase's append-only signed history.
export function laterWalletCopy(key, row, { transactions, namesOrder }, raw, lane) {
  // The signed retirement vacates its own scoped anchor by storing null.
  if (row === null && key === walletLaneKey(raw)) {
    return [...transactions.values()].some(({ next }) => next.stage === 'never-included'
      && next.retirement?.reason === 'signed-create-ended');
  }
  const match = transactions.get(row?.hash);
  if (!match || !same(row.signedTransaction, match.tx)) return false;
  if (![raw, walletLaneKey(raw), lane, 'devnet/native-transfer/' + row.hash].includes(key)) return false;
  const { next } = match;
  if (terminalPlan(next) && namesOrder(row)) return false;
  return (!('nonce' in row) || row.nonce === next.nonce)
    && (!('operationId' in row) || row.operationId === match.operationId)
    && (!('requestId' in row) || row.requestId === match.row.requestId)
    && (!('requestHash' in row) || row.requestHash === match.row.requestHash)
    && (!('approved' in row)
    || (row.approved?.logicalAddress === next.logicalAddress && same(row.approved.transaction?.content, next.payload.content)));
}
