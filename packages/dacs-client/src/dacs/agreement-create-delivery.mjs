import { BUYER_RECORD, BUYER_RECORD_KIND } from '../wallet/buyer-record-create.mjs';
import { canonicalize } from '@kynesyslabs/dacs';
import { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE } from '../wallet/devnet-native-transport.mjs';
import { OperationError } from '../client-errors.mjs';
import { RESPONSE_BYTE_LIMIT } from '../util/http.mjs';
import { sha256Hex } from '../util/ids.mjs';
import { SDK_GAS_OS, signedFeeOs, signedGasAndFeesOs, storageFeeOs } from '../wallet/signed-write-fees.mjs';
import { signedContentOf } from '../wallet/used-number-proof.mjs';
import { signedCreateMatchesPlan } from './sr2-create-comparison.mjs';
import { lookupFailure } from './sr2-program-lookup.mjs';
import { provePreparedEnd } from './prepared-create-end.mjs';

const REPLY_MAX_BYTES = 1048576;
const READ_TIMEOUT_MS = 10_000;
// Ten storage writes of the largest signed CREATE fit in one reply.
const HISTORY_PAGE_ROWS = 10, HISTORY_MAX_PAGES = 20, HISTORY_TIMEOUT_MS = 30_000;
const HASH = /^[0-9a-f]{64}$/;
const OWNER = /^0x[0-9a-f]{64}$/;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function readOptions(signal) {
  return {
    signal: signal === undefined ? AbortSignal.timeout(READ_TIMEOUT_MS) : AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]),
    maxBytes: REPLY_MAX_BYTES,
  };
}

async function boundedRead(source, path, body, signal) {
  const options = readOptions(signal);
  try {
    options.signal.throwIfAborted();
    return await source.readRpc(path, body, options);
  } catch (error) {
    if (error?.code === RESPONSE_BYTE_LIMIT) lookupFailure('source-read-over-limit', 'SR-2 observation exceeds its byte limit', error);
    if (options.signal.aborted) lookupFailure('source-read-timeout', 'SR-2 observation passed its deadline', error);
    throw error;
  }
}

// The one place that builds the call a wallet is given, so a release compares the host's record with exactly what was sent.
export const sendRequest = (network, input, kind, handoff) => ({ method: 'sendTransaction', params: [{ kind, profile: DEVNET_AGREEMENT_PROFILE, network, owner: input.writer,
  artifactKind: input.artifactKind ?? input.artifact.artifactType, jobId: input.artifact.jobId, logicalAddress: input.logicalAddress,
  contentHash: handoff.contentHash, envelopeHash: handoff.envelopeHash, transaction: handoff.unsignedTransaction }] });

/** Returns the hash a host saves with a create request: `params[0]` of the `sendTransaction` call, not the whole call, which throws TypeError. */
export function agreementRequestHash(createRequest) {
  if (!object(createRequest) || Object.hasOwn(createRequest, 'method') || Object.hasOwn(createRequest, 'params')) {
    throw new TypeError('agreementRequestHash needs the create request, params[0] of the sendTransaction call');
  }
  return sha256Hex(canonicalize(createRequest));
}
// That hash for the CREATE an issued Agreement `plan` was handed over with.
export const planRequestHash = (network, plan) => agreementRequestHash(sendRequest(network, plan,
  plan.artifactKind === BUYER_RECORD ? BUYER_RECORD_KIND : DEVNET_AGREEMENT_KIND,
  { contentHash: plan.hash, envelopeHash: plan.envelopeHash, unsignedTransaction: plan.payload }).params[0]);

// The handoff fills these two fields immediately before the claim. Rebuild only
// the request for comparison. The retained plan stays prepared until inclusion.
export function preparedRequest(plan, claim, pins, hash) {
  if (!claim || !/^stor-[0-9a-f]{40}$/.test(plan.nativeAddress) || plan.artifactKind !== 'Agreement' || plan.planId !== claim.planId || plan.nonce !== claim.nonce
    || plan.nativeAddress !== claim.nativeAddress || plan.logicalAddress !== claim.logicalAddress || plan.hash !== claim.agreementHash
    || 'authorizationProfile' in plan || 'authorizedTransaction' in plan) return null;
  const copy = structuredClone(plan);
  copy.payload.content.network = pins.network;
  copy.payload.content.chainIdentity = pins.chainIdentity;
  return hash(copy) === claim.requestHash ? copy : null;
}

async function checkPreparedDelivery(plan, claim, pins, hash, keyCallRow, signedInJournal) {
  const request = preparedRequest(plan, claim, pins, hash);
  if (!request) throw new OperationError('agreement_anchor_unproven', 'the claim does not identify this prepared Agreement request');
  const row = await keyCallRow.read(request);
  if (!['none', 'closed', 'never-called'].includes(row) || await signedInJournal(request)) {
    throw new OperationError('agreement_signed_record_present', 'the wallet cannot exclude a signature for the prepared Agreement');
  }
  if (Object.hasOwn(plan, 'closing') && plan.closing?.requestHash !== claim.requestHash) {
    throw new OperationError('agreement_delivery_unproven', 'The saved closing block is unreadable or belongs to another request.');
  }
  return row === 'never-called' ? request : null;
}

// The retirement of a plan whose request the host holds. `walletRecord` runs under the wallet lane lock and checks a plan still prepared against
// its claim first; from then on `recordWith` names that claim's request and the host states that can still free it. Once the host has
// retired the request, only the session's proof of exclusive delivery and an uncalled key can release it.
export function preparedRetirement(claim, { source, requestHash, keyCallRow, signedInJournal, laneRecord }) {
  let hash, retired, uncalled, prepared;
  const check = (plan) => checkPreparedDelivery(plan, claim, source.pins, requestHash, keyCallRow, signedInJournal);
  return {
    async walletRecord(address, plan) {
      if (plan.stage === 'prepared' && (claim !== undefined || Object.hasOwn(plan, 'closing'))) {
        uncalled = await check(plan);
        prepared = plan;
        hash = claim.requestHash;
        retired = Object.hasOwn(plan, 'closing');
      }
      return laneRecord(address);
    },
    uncalled: () => uncalled,
    proveEnd: (plan, persist) => provePreparedEnd(plan, { requestHash: hash, persist, recheck: () => check(plan) }),
    recordWith: (recordNotIssued) => (plan, refused, confirmed, called, checked) => recordNotIssued(hash ?? (plan && requestHash(plan)), refused, confirmed, called,
      hash !== undefined && (retired || confirmed ? ['retired'] : ['issued', 'retired']), plan ?? prepared, checked),
  };
}

// Finds the CREATE of a program whose answer names none in the owner's storage history: newest first, up to the page that
// holds it, at most HISTORY_PAGE_ROWS * HISTORY_MAX_PAGES rows. The hash is only a pointer, so older rows need no read.
// Foreign senders are skipped before target checks. A malformed or pending row, an overlong page, two candidates, a
// non-200 status or the end of the bound returns null. A failed, late or oversized read throws (a page over 1 MiB throws
// `source-read-over-limit`, and a deadline or caller abort throws `source-read-timeout`).
async function candidateHashFromHistory(source, plan, callerSignal) {
  if (!OWNER.test(plan.owner)) return null;
  const deadline = AbortSignal.timeout(HISTORY_TIMEOUT_MS), signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
  const candidates = new Set();
  for (let page = 0; page < HISTORY_MAX_PAGES; page += 1) {
    const reply = await boundedRead(source, '/', {
      method: 'nodeCall',
      params: [{ message: 'getTransactionHistory', data: { address: plan.owner, type: 'storageProgram', start: page * HISTORY_PAGE_ROWS, limit: HISTORY_PAGE_ROWS } }],
    }, signal);
    const rows = reply?.response;
    if (reply?.result !== 200 || !Array.isArray(rows) || rows.length > HISTORY_PAGE_ROWS) return null;
    for (const row of rows) {
      if (!object(row) || typeof row.hash !== 'string' || !HASH.test(row.hash)) return null;
      if (row.status === 'failed') continue;
      const { content } = row;
      if (row.status !== 'confirmed' || !object(content) || content.type !== 'storageProgram') return null;
      if (content.from !== plan.owner) continue;
      const op = Array.isArray(content.data) ? content.data[1] : undefined;
      if (content.to !== plan.nativeAddress && op?.storageAddress !== plan.nativeAddress) continue;
      if (content.to !== plan.nativeAddress || op?.storageAddress !== plan.nativeAddress || typeof op.operation !== 'string') return null;
      if (op.operation === 'CREATE_STORAGE_PROGRAM') candidates.add(row.hash);
    }
    if (candidates.size) return candidates.size === 1 ? [...candidates][0] : null;
    if (rows.length < HISTORY_PAGE_ROWS) return null;
  }
  return null;
}

// The host can hold the signed bytes outside this wallet's dispatch history.
// Treat a transaction named by the program, or found in the owner's storage
// history when the program omits provenance, as a candidate only. The
// reader authenticates the exact bytes, signature, executed contents and inclusion.
export async function preparedProjection(source, plan, signal) {
  const native = await boundedRead(source, `/storage-program/${plan.nativeAddress}`, undefined, signal);
  if (native?.success !== true || native.storageAddress !== plan.nativeAddress) return null;
  const hasProvenance = Object.hasOwn(native, 'createdByTx') || Object.hasOwn(native, 'interactionTxs');
  const hash = hasProvenance ? native.createdByTx : await candidateHashFromHistory(source, plan, signal);
  if (typeof hash !== 'string' || !HASH.test(hash)) return null;
  const reply = await boundedRead(source, '/', { method: 'nodeCall', params: [{ message: 'getTxByHash', data: { hash } }] }, signal);
  const tx = reply?.response;
  if (reply?.result !== 200 || tx?.hash !== hash || !object(tx.content) || !object(tx.signature)) return null;
  const content = sha256Hex(JSON.stringify(tx.content)) === hash ? tx.content : signedContentOf(hash, tx, source.pins);
  return content === undefined ? null : { hash, content, signature: tx.signature };
}

// The storage fee, the program, gas and one nonce must match the CREATE exactly.
export function signedCreateEditsMatch(edits, account, target, create) {
  const edit = (type, members) => ({ type, isRollback: false, txhash: '', ...members });
  const expected = [edit('balance', { operation: 'remove', account, amount: String(storageFeeOs(create.data)) }),
    edit('storageProgram', { target, context: { operation: 'CREATE_STORAGE_PROGRAM', sender: account, data: { variables: create, metadata: create.metadata } } }),
    edit('balance', { operation: 'remove', account, amount: String(SDK_GAS_OS) }), edit('nonce', { operation: 'add', account, amount: 1 })];
  return canonicalize(edits.map((item) => (item?.type === 'balance' ? { ...item, amount: signedFeeOs(item.amount) } : item))) === canonicalize(expected);
}

// For a claimed write the edits must match the plan and the fees must also fit its limit.
export function signedCreateChargeMatches({ gcr_edits: edits, transaction_fee: fee }, { owner: account, nativeAddress: target, payload }, feeCeilingOs) {
  const fees = signedGasAndFeesOs(fee);
  return signedCreateEditsMatch(edits, account, target, payload.content.data[1])
    && typeof feeCeilingOs === 'string' && fees !== null && fees <= BigInt(feeCeilingOs);
}

// The CREATE a host had signed outside this wallet's dispatch history, for a request still prepared or a plan verified here already, or null.
export async function hostSignedCreate(source, plan, feeCeilingOs, signal) {
  const signed = plan.stage === 'prepared' ? await preparedProjection(source, plan, signal) : plan.stage === 'verified' ? plan.authorizedTransaction : null;
  return object(signed) && object(signed.content) && object(signed.signature) && (plan.stage !== 'verified' || signed.hash === plan.transactionHash)
    && signedCreateMatchesPlan(signed.content, plan) && signedCreateChargeMatches(signed.content, plan, feeCeilingOs) ? signed : null;
}

// Only the in-memory verifier receives this view. The journal never records a
// handoff on the strength of the claim or the candidate transaction.
export function verificationPlan(plan) {
  return plan.stage === 'prepared' ? { ...plan, stage: 'handoff-issued', authorizationProfile: 'embedded-storage-anchor-create' } : plan;
}
