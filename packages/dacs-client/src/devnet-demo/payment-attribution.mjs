// Journal rows for the buyer's one saved payment. Only passive reads take part in selecting a transfer.
import { isDeepStrictEqual } from 'node:util';
import { canonicalize, decodeDemosAnchorReceiptProof, sha256Hex } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { isHostStopRefusal } from '../host-stop.mjs';
import { isPurchaseStoreFailure } from '../dacs/purchase-store-failure.mjs';
import { attachSource } from '../dacs/purchase-completion.mjs';
import { isRecord } from '../dacs/chain.mjs';
import { purchaseCommitment, sellerCommitmentWitness } from '../dacs/retained-native-lane-proof.mjs';
import { nativeTransferTerms, nativeWalletLaneKey } from '../wallet/devnet-native-transport.mjs';
import { claimForAddress } from '../signatures.mjs';
import { provenEnd, withheldRow } from '../wallet/native-dispatch-history.mjs';
import { nativePayloadDigest } from '../wallet/payload-helpers.mjs';
import { interruptedWithhold, withheldPayments } from './payment-dispatch-proof.mjs';

const INTENT_PREFIX = 'devnet/native-transfer/';
const hashText = (hash) => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash);

// Whether a native transfer's content pays a payment handoff: the payer, nonce, payee and amount of the payload it prepared, read
// as settlement reads them. A payee or amount that cannot be read counts as the handoff's, so doubt never hides the payment.
export const paysHandoff = (content, { payload }) => {
  const own = nativeTransferTerms(payload.content), terms = nativeTransferTerms(content);
  const mayMatch = (member) => own[member] === null || terms[member] === null || terms[member] === own[member];
  return terms !== null && [terms.payer, content.from].includes(own.payer) && terms.nonce === own.nonce && mayMatch('to') && mayMatch('amountOs');
};
// A transaction is a non-array object with a non-array object `content`; anything else (`{}`, `null`, a string, an array) names no transfer.
export const isTransaction = (value) => isRecord(value) && isRecord(value.content);
export const samePins = (binding, pins) => binding?.network === pins.network && binding.chainIdentity === pins.chainIdentity && binding.pinVersion === pins.pinVersion;

// The source's journal `rows`, with the payer's lane row and the intent rows that name this transfer.
export async function readTransferRows({ sourceCapability, coordinates, fail }) {
  let rows;
  try { rows = await sourceCapability.journal.entries(); } catch (cause) { throw fail('the journal could not be read', cause); }
  const intentRows = rows.filter(([key]) => key.startsWith(INTENT_PREFIX)), laneKey = nativeWalletLaneKey(sourceCapability.pins, coordinates.from);
  if (intentRows.some(([, value]) => !isTransaction(value?.signedTransaction))) throw fail('an intent row holds no transaction');
  const laneRow = rows.find(([key]) => key === laneKey)?.[1];
  if (laneRow !== undefined && !isTransaction(laneRow?.signedTransaction)) throw fail('the payer lane row holds no transaction');
  return { rows, laneRow, intents: intentRows.filter(([, value]) => paysHandoff(value.signedTransaction.content, coordinates)),
    laneMatches: paysHandoff(laneRow?.signedTransaction.content, coordinates) };
}

const address = (value) => typeof value === 'string' ? value.replace(/^0x/, '') : null;
const nonnegative = (value) => Number.isSafeInteger(value) && value >= 0;

function commitmentTime(value) {
  if (typeof value !== 'string') return value;
  const date = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:(?:0\d|1[0-3]):?[0-5]\d|14:?00))$/.exec(value)?.[1];
  if (!date) return null;
  const day = Date.parse(date);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === date ? Date.parse(value) : null;
}

// The handoff witnesses both the payload before the wallet completed it and the seller's commitment.
// The payment time is the block's time, including when the buyer checks it after the Agreement ends.
function paymentTime(source, operation, coords, events) {
  const { terms, state: { protocol } } = operation, { commitment, agreement } = protocol;
  const { network, from, target, amountOs, expectedNonce, nonceFence, payload, payloadHash } = coords;
  const [handoff, ...more] = events.filter(event => event.type === 'payment_handoff');
  const data = handoff?.data, own = nativeTransferTerms(payload.content);
  const start = commitmentTime(commitment.committedAt);
  const end = agreement.artifact.terms.deadline;
  if (!nonnegative(start) || !nonnegative(end) || start > end || end > 8640000000000000 || (agreement.terms?.deadline !== undefined && agreement.terms.deadline !== end)
    || network !== source.pins.network || network !== terms.network || terms.domain.network !== network || terms.domain.chainIdentity !== source.pins.chainIdentity
    || canonicalize(terms.protocol.transportBinding) !== canonicalize(source.transportBinding)
    || from !== terms.buyer.wallet || target !== terms.seller.payee || amountOs !== terms.price.amountOs
    || !nonnegative(payload.content.timestamp) || payload.content.from !== from || own?.payer !== from || own.to !== target || own.amountOs !== amountOs || own.nonce !== expectedNonce
    || !nonnegative(nonceFence) || expectedNonce !== nonceFence + 1 || payloadHash !== sha256Hex(canonicalize(payload))
    || more.length || data?.payloadHash !== payloadHash || data.nonceFence !== nonceFence || data.expectedNonce !== expectedNonce
    || data.commitment !== purchaseCommitment(operation) || data.sellerCommitmentWitness !== sellerCommitmentWitness(commitment)) return null;
  return { start, end };
}

function included(seen, hash, coords) {
  return seen?.status === 'included' && seen.sourceDisposition === 'included' && seen.txHash === hash
    && address(seen.payer) === address(coords.from) && address(seen.payee) === address(coords.target) && seen.amountOs === coords.amountOs
    && nonnegative(seen.blockNumber) && nonnegative(seen.includedAt);
}

const sameBytes = (a, b) => a.nonce === b.nonce && isRecord(a.networkBinding) && isRecord(b.networkBinding)
  && canonicalize(a.networkBinding) === canonicalize(b.networkBinding)
  && isDeepStrictEqual(a.closing, b.closing) && isDeepStrictEqual(a.failure, b.failure)
  && JSON.stringify(a.signedTransaction) === JSON.stringify(b.signedTransaction);

// The verified Agreement CREATE bounds the previous lane. It proves no other write ended.
export function earlierPayment(rows, lane, { from, expectedNonce }, pins, hash, operation) {
  const { signedTransaction: tx, nonce } = lane, c = tx.content, terms = nativeTransferTerms(c);
  const { anchorReceipt: receipt, signedProjection: create, hash: agreementHash } = operation.state.protocol.agreement ?? {};
  let proof;
  try { proof = decodeDemosAnchorReceiptProof(receipt); } catch { return false; }
  const number = create?.content?.nonce, saved = rows.find(([key]) => key === INTENT_PREFIX + tx.hash)?.[1];
  if (!Number.isSafeInteger(nonce) || nonce < 1 || nonce >= expectedNonce || c.nonce !== nonce || c.from !== from
    || (c.from_ed25519_address !== undefined && c.from_ed25519_address !== from)
    || (c.type === 'storageProgram'
      ? !Array.isArray(c.data) || c.data[0] !== 'storageProgram' || c.data[1]?.operation !== 'CREATE_STORAGE_PROGRAM'
      : c.data?.[1]?.nativeOperation !== 'send' || terms?.payer !== from || !terms.to || !terms.amountOs)
    || tx.signature?.type !== 'ed25519' || typeof tx.signature.data !== 'string' || !tx.signature.data
    || !samePins(lane.networkBinding, pins) || lane.hash === hash || lane.hash !== tx.hash || sha256Hex(JSON.stringify(c)) !== tx.hash
    || !isDeepStrictEqual(saved, lane) || JSON.stringify(saved) !== JSON.stringify(lane)) return false;
  return proof.operation === 'create' && proof.chainIdentity === pins.chainIdentity && receipt.writer === claimForAddress(from)
    && receipt.contentHash === agreementHash && Number.isSafeInteger(number) && number < expectedNonce && receipt.nonce === String(number)
    && create.content.from === from && create.hash === receipt.transactionRef.value && sha256Hex(JSON.stringify(create.content)) === create.hash
    && (nonce < number || (nonce === number && tx.hash === create.hash));
}

function relevantLane({ intents, laneMatches, laneRow }, coords) {
  return laneRow && (laneMatches || intents.some(([, row]) => row.hash === laneRow.hash)
    || (intents.length > 0 && !(laneRow.nonce > coords.expectedNonce)));
}

// A payment that the network confirms after an earlier failure. Recording the inclusion clears the failure details, so only the
// signed bytes, number and network are compared. This only identifies the payment being read. It never closes another transfer.
function samePaymentConfirmed(row, pins, coords) {
  return row.nonce === coords.expectedNonce && samePins(row.networkBinding, pins)
    && row.signedTransaction.hash === row.hash && sha256Hex(JSON.stringify(row.signedTransaction.content)) === row.hash;
}

// An ordinary payment confirmed after an earlier failure must still carry that failure's exact proof, as in Phase 0.
function observedAfterFailure(row, pins, coords) {
  const block = row.closing?.block;
  return row.nonce === coords.expectedNonce && samePins(row.networkBinding, pins)
    && nonnegative(block?.number) && hashText(block.hash) && typeof row.failure?.usedByFailure === 'boolean'
    && isDeepStrictEqual(row.failure, {
      blockNumber: block.number, blockHash: block.hash, nonceFence: row.nonce - 1, usedByFailure: row.failure.usedByFailure,
    });
}
const confirmedRow = (operation, ...input) =>
  (operation?.terms?.protocol?.partyCheck === 'two-sided' ? samePaymentConfirmed : observedAfterFailure)(...input);

function checkLane(rows, coords, fail, operation, pins, confirmed = false) {
  if (!relevantLane(rows, coords)) return;
  const { laneRow } = rows;
  const intent = rows.intents.find(([, row]) => row.hash === laneRow.hash)?.[1];
  const reason = 'the wallet lane must agree with its retained transfer';
  try {
    if (intent && sameBytes(intent, laneRow)) return;
    // A later handoff can occupy the lane while a cancelled payment is confirmed. Both intents must still agree.
    const [key, own] = rows.intents[0] ?? [];
    if (!intent && rows.intents.length === 1 && own.closing && own.closing.stage === undefined
      && (!coords.reportedTxHash || own.hash === coords.reportedTxHash) && earlierPayment(rows.rows, laneRow, coords, pins, own.hash, operation)) return;
    if (!intent && !rows.laneMatches && operation?.status === 'cancelled' && rows.intents.length === 1
      && coords.reportedTxHash === own.hash && key === INTENT_PREFIX + own.hash && laneRow.nonce === coords.expectedNonce
      && (provenEnd(own, own.signedTransaction, pins, coords.expectedNonce)
        || (confirmed && confirmedRow(operation, own, pins, coords)))) {
      const other = rows.rows.find(([id]) => id === INTENT_PREFIX + laneRow.hash)?.[1];
      if (other && other.hash === laneRow.hash && other.signedTransaction.hash === other.hash && samePins(other.networkBinding, pins)
        && sha256Hex(JSON.stringify(other.signedTransaction.content)) === other.hash && sameBytes(other, laneRow)) return;
    }
  } catch (cause) { throw fail(reason, cause); }
  throw fail(reason);
}

function retainedIntents(source, coords, rows, fail) {
  const { intents } = rows;
  const candidates = new Map();
  for (const [key, row] of intents) {
    const { hash, signedTransaction: tx } = row, { content } = tx;
    const terms = nativeTransferTerms(content);
    if (!hashText(hash) || key !== INTENT_PREFIX + hash || tx.hash !== hash
      || !samePins(row.networkBinding, source.pins) || row.nonce !== coords.expectedNonce || content.from !== coords.from
      || terms.payer !== coords.from || terms.to !== coords.target || terms.amountOs !== coords.amountOs
      || content.data[1].nativeOperation !== 'send' || !nonnegative(content.timestamp)
      || (candidates.has(hash) && !sameBytes(candidates.get(hash), row))) throw fail('the retained transfers need complete matching records');
    if (intents.length > 1 && sha256Hex(JSON.stringify(content)) !== hash) throw fail('the signed hash needs confirmation');
    candidates.set(hash, row);
  }
  return candidates;
}

// A pointer can identify the transfer to inspect, but cannot resolve a tie. Every copy must agree with
// its key and the source. The passive reader verifies the retained signature, executed body and inclusion block.
async function select(source, operation, coords, events, candidates, withheld, fail) {
  const window = paymentTime(source, operation, coords, events);
  if (!window) throw fail('the saved handoff and payment time must agree');
  const payload = coords.payload.content;
  let match;
  for (const [hash, row] of candidates) {
    const { signedTransaction, stage: journalStage } = row, { content } = signedTransaction;
    const reference = content.reference_block;
    if (!nonnegative(reference) || (payload.reference_block !== undefined && reference !== payload.reference_block)) throw fail('the signed reference block is unconfirmed');
    const seen = await source.chainReader().observePassiveTransfer(hash);
    if (seen?.status === 'not-found' && withheld.has(hash)) continue;
    if (!included(seen, hash, coords) || seen.execution !== 'executed' || seen.nonce !== coords.expectedNonce) throw fail('the executed transfer and its block need confirmation');
    if (seen.includedAt < window.start || seen.includedAt > window.end) continue;
    if (match) throw fail('more than one transfer matches the handoff');
    match = { issued: { status: 'issued', hash, signedTransaction, journalStage }, seen };
  }
  if (!match) throw fail('no complete transfer within the payment time is confirmed');
  if (coords.reportedTxHash && coords.reportedTxHash !== match.issued.hash) throw fail(`the reported hash differs. Check the matching transaction ${match.issued.hash} with verify_deal`);
  return match;
}

// Check the signed bytes, binding and withheld markers after selection and again at settlement.
// Recording inclusion can move a broadcast to observed without changing those facts.
// It also clears the failure details that an older row of the same payment holds. For the payment `confirmed`, the hash
// that the network lists as executed, those details are left out: the signed bytes, number and network must still be the same.
function recordsOf(rows, coords, confirmed = null) {
  const { intents, laneRow } = rows;
  const identity = row => {
    const { hash, signedTransaction, nonce, networkBinding, closing, failure } = row;
    const signed = [hash, signedTransaction, nonce, networkBinding?.network, networkBinding?.chainIdentity, networkBinding?.pinVersion,
      networkBinding?.endpoint];
    return confirmed !== null && hash === confirmed ? signed : [...signed, withheldRow(row), { closing, failure }];
  };
  return JSON.stringify([intents.map(([key, row]) => [key, identity(row), rows.withheld?.get(row.hash)]).sort(([a], [b]) => a.localeCompare(b)),
    relevantLane(rows, coords) ? identity(laneRow) : null]);
}

// The source saves its inclusion receipt on the intent and on the matching lane.
// A lane retained on its own supplies the exact transaction for both records.
function observedPayment(rows, coords, transfer) {
  const { observation, body } = transfer ?? {}, hash = coords.reportedTxHash;
  if (!hash || observation?.status !== 'included' || observation.sourceDisposition !== 'included' || observation.execution !== 'executed'
    || observation.txHash !== hash || observation.nonce !== coords.expectedNonce || body?.hash !== hash
    || body.status !== 'confirmed' || body.blockNumber !== observation.blockNumber || rows.intents.length !== 1) return false;
  const [key, row] = rows.intents[0];
  const saved = value => value?.stage === 'observed' && value.hash === hash && value.signedTransaction.hash === hash
    && value.receipt?.hash === hash && value.receipt.nonce === coords.expectedNonce && value.receipt.blockNumber === observation.blockNumber;
  return key === INTENT_PREFIX + hash && saved(row) && (rows.laneRow?.hash !== hash || saved(rows.laneRow));
}

export async function readIssuedRows(source, operation, coords, events) {
  let hashes = [];
  const fail = (why, cause) => new OperationError('payment_recovery_uncertain',
    `The payment may have been sent and remains on hold because ${why}. Please do not pay again.${hashes.length ? ' Check the wallet history for ' + hashes.join(', ') + '.' : ''}`,
    { operationId: operation.id }, { cause });
  const read = async () => {
    const snapshot = await readTransferRows({ sourceCapability: source, coordinates: coords, fail });
    const seen = snapshot.intents.map(([, row]) => row.hash);
    if (relevantLane(snapshot, coords)) seen.push(snapshot.laneRow.hash);
    hashes = [...new Set([...hashes, ...seen.filter(hashText)])].sort();
    if (snapshot.intents.length > 1) {
      try { snapshot.withheld = await withheldPayments(snapshot, source.pins, coords.from); }
      catch (cause) { throw fail('the dispatch history could not be read', cause); }
    }
    return snapshot;
  };
  const rows = await read();
  // Recovery must validate even one intent before attaching its hash. A reported transfer
  // has its own chain read and needs selection only when several intents fit the terms.
  const snapshotOf = (snapshot, confirmed) => {
    try { return recordsOf(snapshot, coords, confirmed); }
    catch (cause) { throw fail('the retained transactions could not be read', cause); }
  };
  const before = snapshotOf(rows);
  const checkRows = async (transfer) => {
    const current = await read();
    const confirmed = observedPayment(current, coords, transfer);
    if (current.intents.length) checkLane(current, coords, fail, operation, source.pins, confirmed);
    if (before === snapshotOf(current)) return;
    if (confirmed) {
      // The same signed payment, now proven by the network. A lane retained on its own supplies the intent.
      const hash = coords.reportedTxHash, alone = !rows.intents.length && rows.laneMatches && rows.laneRow?.hash === hash;
      const prior = alone ? { ...rows, intents: [[INTENT_PREFIX + hash, rows.laneRow]] } : rows;
      if (operation.terms?.protocol?.partyCheck !== 'two-sided') {
        // An ordinary payment read after an earlier close or failure settles on the next, stable read.
        const row = rows.intents[0]?.[1] ?? (rows.laneMatches ? rows.laneRow : null);
        if (row?.hash === hash && (!rows.intents.length || withheldRow(row))) {
          const observed = { ...row, stage: 'observed' };
          if (snapshotOf({ ...rows, intents: [[INTENT_PREFIX + hash, observed]], laneRow: rows.laneRow?.hash === hash ? observed : rows.laneRow })
            === snapshotOf(current)) return;
        }
      } else if (snapshotOf(prior, hash) === snapshotOf(current, hash)) return;
    }
    // A concurrent cancellation can finish the proof for this same signed payment.
    const prior = rows.intents[0]?.[1], now = current.intents[0]?.[1];
    if (rows.intents.length === 1 && current.intents.length === 1 && coords.reportedTxHash === prior.hash
      && current.intents[0][0] === INTENT_PREFIX + prior.hash && rows.intents[0][0] === current.intents[0][0]
      && !prior.closing && !prior.failure && rows.laneRow?.hash === prior.hash && current.laneRow?.hash === prior.hash
      && (provenEnd(now, prior.signedTransaction, source.pins, coords.expectedNonce) || (confirmed && confirmedRow(operation, now, source.pins, coords)))
      && sameBytes({ ...prior, closing: now.closing, failure: now.failure }, now)) return;
    throw fail('the retained transactions changed during readback');
  };
  const verify = () => verifyIssuedRows(source, operation, coords, events, rows, fail, checkRows);
  // A passive handoff lookup can identify held bytes without changing the
  // wallet. Only recheck can repair them and proceed to attach a hash.
  const forHandoff = async (recoverWithheld) => {
    if (coords.reportedTxHash) return verify();
    try {
      const pair = await interruptedWithhold(rows, source.pins, coords.from);
      if (!pair) return verify();
      const { hash, signedTransaction, stage: journalStage } = pair.intent;
      retainedIntents(source, coords, rows, fail);
      if (await nativePayloadDigest(signedTransaction.content) !== await nativePayloadDigest(coords.payload.content))
        throw fail('the complete saved payload needs confirmation');
      if (!recoverWithheld) return { match: { issued: { status: 'issued', hash, signedTransaction, journalStage } } };

      // The wallet compares both rows under the lane lock. Its reply is not
      // payment evidence. Reload once and apply the ordinary checks.
      await source.binding({ phase: 'readback', address: coords.from, hash, closingPair: pair });
      const current = await read();
      if (current.intents.length !== 1 || current.laneRow?.hash !== hash || current.intents[0][1].hash !== hash
        || JSON.stringify(current.intents[0][1].signedTransaction) !== JSON.stringify(signedTransaction))
        throw fail('the retained transactions changed during readback');
      return verifyIssuedRows(source, operation, coords, events, current, fail, checkRows);
    } catch (cause) {
      if (isHostStopRefusal(cause) || isPurchaseStoreFailure(cause) || cause?.code === 'profile_not_admitted'
        || cause?.code === 'payment_recovery_uncertain') throw cause;
      throw fail('the withheld payment could not be read back', cause);
    }
  };
  const reportedMatch = async (transfer) => {
    if (rows.intents.length > 1) return (await verify()).match;
    if (rows.intents.length === 1) {
      if (events && attachSource(events, coords.reportedTxHash) === 'retained-native-journal') {
        if (rows.intents[0][1].hash !== coords.reportedTxHash) throw fail('the recovered hash needs its original transfer');
        await verify();
      } else checkLane(rows, coords, fail, operation, source.pins, observedPayment(rows, coords, transfer));
    }
    await checkRows(transfer);
    return null;
  };
  return { verify, forHandoff, reportedMatch };
}

async function verifyIssuedRows(source, operation, coords, events, rows, fail, checkRows) {
  if (!rows.intents.length) return rows;
  try {
    const candidates = retainedIntents(source, coords, rows, fail);
    checkLane(rows, coords, fail, operation, source.pins);
    const digest = await nativePayloadDigest(coords.payload.content);
    for (const [hash, row] of candidates) {
      if (await nativePayloadDigest(row.signedTransaction.content) !== digest) candidates.delete(hash);
    }
    if (!candidates.size) throw fail('the complete saved payload needs confirmation');
    if (rows.intents.length === 1) return rows;
    if (!events) throw fail('the original handoff is required');
    const { issued, seen } = await select(source, operation, coords, events, candidates, rows.withheld, fail);
    const check = async (transfer) => {
      await checkRows();
      // The settlement reader records an unavailable body and keeps the payment on hold.
      if (!transfer || transfer.bodyFailed === true) return;
      const { observation, body } = transfer;
      const reference = issued.signedTransaction.content.reference_block;
      if (!included(observation, issued.hash, coords) || observation.blockNumber !== seen.blockNumber || observation.includedAt !== seen.includedAt
        || body?.hash !== issued.hash || body.blockNumber !== seen.blockNumber || body.status !== 'confirmed'
        || (Object.hasOwn(body.content ?? {}, 'reference_block') ? body.content.reference_block : body.attrs?.reference_block) !== reference
        || (body.attrs?.reference_block !== undefined && body.attrs.reference_block !== reference)) {
        throw fail('the confirmed transaction and block must agree');
      }
    };
    await check();
    return { ...rows, match: { issued, check, fail } };
  } catch (cause) {
    if (cause instanceof OperationError && cause.code === 'payment_recovery_uncertain') throw cause;
    throw fail('the payment readback is incomplete', cause);
  }
}
