// A records table assigns seq on first insertion and never renumbers an
// update. Capture its ordered keys *after* reading back the closed key row.
// A plan first stored before the cut cannot move past it by changing stage.
import { isDeepStrictEqual as same } from 'node:util';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { planRequestHash } from '../dacs/agreement-create-delivery.mjs';
import { signedCreateMatchesPlan } from '../dacs/sr2-create-comparison.mjs';
import { deriveStorageAddress } from '../dacs/wallet-transactions.mjs';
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
  if (!uncalledRequest({ ...taken, stage: 'request-taken' }, requestHash, next.nonce)
    || !text(contentJson) || hash !== sha256Hex(contentJson)) return false;
  const content = JSON.parse(contentJson);
  return contentJson === JSON.stringify(content) && Number.isSafeInteger(referenceBlock) && referenceBlock >= 0
    && referenceBlock === content.reference_block && signedCreateMatchesPlan(content, next);
}

// Authorize exceptions only for an entire distinct CREATE. Neither a later
// key alone nor a later copy of bytes dates the start of another purchase.
export function laterAgreements(rows, plan, q, pins, records, signed) {
  const allowed = new Set(), transactions = new Map();
  const result = { allowed, transactions };
  const cut = plan.retirement?.closedPrefix;
  if (!cut) return result;
  const id = plan.retirement.takenRequestId, { count } = cut;
  if (!Number.isSafeInteger(count) || count < 2 || count > rows.length
    || !same(cut, closedPrefix(rows.slice(0, count), plan, id))) return null;
  const byKey = new Map(rows), index = new Map(rows.map(([key], i) => [key, i]));
  const ownKey = walletLaneKey(keyCallLane({ ...pins, nativeAddress: plan.nativeAddress }));
  if (index.size !== rows.length || !(index.get(ownKey) < count) || !(index.get(adapter + plan.planId) < count)) return null;
  const order = new Map(rows.map(([, value], i) => [value, i]));
  const calls = new Map();
  for (const [key, next] of rows.slice(count)) {
    if (!key.startsWith(adapter) || next?.owner !== q.wallet || next.nonce !== q.nonce) continue;
    if (!distinctPlan(key, next, plan) || next.operationId === q.operationId) return null;
    const callKey = keyCallLane({ ...pins, nativeAddress: next.nativeAddress }), scoped = walletLaneKey(callKey);
    if (byKey.has(callKey) || (byKey.has(scoped) && index.get(scoped) <= index.get(key))) return null;
    const row = byKey.get(scoped), c = next.payload.content;
    const authorized = ['authorization-issued', 'verified'].includes(next.stage);
    if (authorized !== ('authorizedTransaction' in next) || (next.stage === 'verified') !== ('transactionHash' in next)) return null;
    if (next.stage === 'prepared') {
      if (byKey.has(scoped) || 'authorizationProfile' in next || 'retirement' in next
        || ('network' in c && c.network !== pins.network) || ('chainIdentity' in c && c.chainIdentity !== pins.chainIdentity)) return null;
    } else {
      if (next.authorizationProfile !== 'embedded-storage-anchor-create' || c.network !== pins.network
        || c.chainIdentity !== pins.chainIdentity || planRequestHash(pins.network, next) === q.requestHash) return null;
      if (next.stage === 'denied-unsigned') {
        if (next.retirement?.reason !== 'purchase-ended-key-never-called' || !text(next.retirement.takenRequestId)
          || next.retirement.takenRequestId === id || !same(row, { stage: 'key-closed', requestHash: planRequestHash(pins.network, next) })) return null;
      } else {
        if (!authorized && next.stage !== 'handoff-issued') return null;
        if (byKey.has(scoped)) {
          if (!laterCall(row, next, pins) || row.requestId === id) return null;
          allowed.add(row);
          if (row.stage === 'key-called') calls.set(row.hash, { row, next });
        }
        if (authorized && row?.stage !== 'key-called') return null;
      }
    }
    allowed.add(next);
  }
  for (const [record, tx] of signed) {
    const call = calls.get(tx?.hash);
    if (!call) continue;
    const bytes = Buffer.from(JSON.stringify(tx));
    const { row, next } = call;
    const intent = 'devnet/native-transfer/' + tx.hash;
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
    if (next.authorizedTransaction && !transactions.has(row.hash)) return null;
  }
  return result;
}

// A shared wallet slot can predate both orders. Its current bytes must be
// exactly the copy in the later purchase's append-only signed history.
export function laterWalletCopy(key, row, { transactions }, raw, lane) {
  const match = transactions.get(row?.hash);
  if (!match || !same(row.signedTransaction, match.tx)) return false;
  if (![raw, walletLaneKey(raw), lane, 'devnet/native-transfer/' + row.hash].includes(key)) return false;
  const { next } = match;
  return (!('nonce' in row) || row.nonce === next.nonce)
    && (!('operationId' in row) || row.operationId === match.operationId)
    && (!('requestId' in row) || row.requestId === match.row.requestId)
    && (!('requestHash' in row) || row.requestHash === match.row.requestHash)
    && (!('approved' in row)
    || (row.approved?.logicalAddress === next.logicalAddress && same(row.approved.transaction?.content, next.payload.content)));
}
