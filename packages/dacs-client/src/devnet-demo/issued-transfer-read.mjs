// Reads one issued transfer back from the node and from the saved rows, without any effect.
import { isDeepStrictEqual } from 'node:util';
import { canonicalize, decodeDemosUnknownTransactionStatus, observePayDemTransferCore, sha256Hex } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { signedBySender } from '../dacs/unpaid-closing.mjs';
import { journalDomains } from '../wallet/journal-identity.mjs';
import { decodeSignedTransaction, isClaimRow, nativeWalletLaneKey } from '../wallet/devnet-native-transport.mjs';
import { provedFailure, unprovenCreate } from '../wallet/create-end.mjs';
import { closedEnd, confirmedBeforeRows, unansweredConfirmation, unansweredClose, referenceBlockOf } from '../wallet/native-dispatch-history.mjs';
import { lastRunBlock } from '../wallet/reference-block-window.mjs';
import { nativePayloadDigest } from '../wallet/payload-helpers.mjs';
import { paymentArtifacts } from './payment-dispatch-proof.mjs';
import { createEffectHistory } from '../wallet/effect-history.mjs';
import { earlierPayment, isTransaction, paysHandoff, readTransferRows, samePins } from './payment-attribution.mjs';
import { walletLane } from '../wallet/wallet-lane.mjs';

export const INTENT_PREFIX = 'devnet/native-transfer/', PAYMENT_KEY_PREFIX = 'devnet/payment-key/';
export const TRANSFER_HASH = /^[0-9a-f]{64}$/;

// One node call over the source's fenced read RPC, which binds the network and limits the reply's size and time.
export const sourceNode=(sourceCapability)=>async(message,data)=>{
  const answer=await sourceCapability.readRpc('/',{method:'nodeCall',params:[{message,data}]});
  if(message==='getTransactionStatus' && decodeDemosUnknownTransactionStatus(answer)!==null)return {state:'unknown'};
  if(answer?.result!==200)throw new Error('issued payment observation is unavailable');
  return answer.response;
};

// An issued payment can be retained on its wallet lane before the intent is written.
async function hasNativePayment({ journal, pins }, hash) {
  const intent = await journal?.get?.(INTENT_PREFIX + hash);
  if (intent) return intent.signedTransaction?.content?.type === 'native';
  if (!pins || !journal?.entries) return false;
  return (await journal.entries()).some(([key, row]) => row?.hash === hash && row.signedTransaction?.content?.type === 'native'
    && samePins(row.networkBinding, pins) && key === nativeWalletLaneKey(pins, row.signedTransaction.content.from));
}

// An issued payment uses the source's passive reader. No observation here runs the persisting binding readback.
export async function observeTransferReadOnly({sourceCapability,hash,signal}) {
  if (sourceCapability.chainReader && await hasNativePayment(sourceCapability, hash)) {
    const reader = sourceCapability.chainReader();
    if (reader.observePassiveTransfer) {
      const observation = { ...await reader.observePassiveTransfer(hash, { signal }) };
      delete observation.sourceDisposition;
      return observation;
    }
  }
  const node=sourceNode(sourceCapability);
  return observePayDemTransferCore(hash,{
    getTransactionStatus:async(value)=>{
      const answer=await sourceCapability.readRpc('/',{method:'nodeCall',params:[{message:'getTransactionStatus',data:{hash:value}}]});
      if(decodeDemosUnknownTransactionStatus(answer)!==null)return {state:'unknown'};
      if(answer?.result!==200 || answer.response?.state==='unknown')throw new Error('issued payment observation is unavailable');
      return answer.response;
    },
    getNetworkInfo:()=>node('getNetworkInfo',{}),
    getTxByHash:(value)=>node('getTxByHash',{hash:value}),
    getBlockByNumber:(blockNumber)=>node('getBlockByNumber',{blockNumber})});
}

// The refusal of every reader below. `details` names what a caller acts on: `claimed`, a live claim, or `usedNonce`, a used payer nonce.
export const uncertainty = (operation) => (message, cause, details) => new OperationError('payment_recovery_uncertain', `the wallet's payment cannot be recovered from the journal: ${message}; this step wrote and sent nothing, and the payment may have been sent: do not pay again`,
  { operationId: operation.id, ...details }, cause === undefined ? undefined : { cause });

export function validSignedTransfer(transaction, row, coordinates, domains, fail) {
  const { content, signature } = transaction;
  if (content.nonce !== coordinates.expectedNonce || sha256Hex(JSON.stringify(content)) !== row.hash
    || signature?.type !== 'ed25519' || !signedBySender(row, coordinates.from, signature.data, undefined, domains)) {
    throw fail('the saved payment signature is unreadable');
  }
}

export function checkBindings(laneRow, intents, fail) {
  const stored = new Map();
  if (laneRow) stored.set(laneRow.hash, laneRow);
  for (const [, row] of intents) {
    const prior = stored.get(row.hash);
    if (prior && (!Object.is(row.signatureChainId, prior.signatureChainId)
      || Object.hasOwn(row, 'signatureChainId') !== Object.hasOwn(prior, 'signatureChainId'))) throw fail('the saved payment bindings disagree');
    stored.set(row.hash, row);
  }
}

// Absence here concerns only the requested hash. It cannot prove the wallet safe to release.
export async function readIssuedByHash(sourceCapability, coordinates, expectedHash, fail) {
  if (typeof expectedHash !== 'string' || !TRANSFER_HASH.test(expectedHash)) throw fail('the asked transaction hash is malformed');
  const { pins, journal } = sourceCapability;
  const { rows, laneRow, intents } = await readTransferRows({ sourceCapability, coordinates, fail });
  checkBindings(laneRow, intents, fail);
  const matches = transaction => {
    if (typeof transaction.hash !== 'string' || !TRANSFER_HASH.test(transaction.hash)) throw fail('a signed transaction has no readable hash');
    return transaction.hash === expectedHash;
  };
  const copies = rows.filter(([key, row]) => key.startsWith(INTENT_PREFIX)
    && (key === INTENT_PREFIX + expectedHash || row.hash === expectedHash || matches(row.signedTransaction)));
  const lane = laneRow && (laneRow.hash === expectedHash || matches(laneRow.signedTransaction)) ? laneRow : null;
  const stored = [...copies.map(([, row]) => row), ...(lane ? [lane] : [])];
  if (copies.some(([key]) => key !== INTENT_PREFIX + expectedHash)) throw fail('the intent row is malformed');
  // Decode the dispatch history from the very same journal snapshot.
  const snapshot = { pins, journal: { entries: () => rows } };
  const { signed } = await readTransferHistory({ sourceCapability: snapshot, coordinates, fail });
  const history = signed.filter(({ transaction }) => matches(transaction));
  if (!stored.length && !history.length) return { status: 'none' };
  const domains = new Map(journalDomains.get(journal));
  for (const row of stored) {
    if (row.hash !== expectedHash || row.signedTransaction.hash !== expectedHash || row.nonce !== coordinates.expectedNonce
      || !samePins(row.networkBinding, pins)) throw fail('a row of this transfer differs or uses another pin');
    validSignedTransfer(row.signedTransaction, row, coordinates, domains, fail);
  }
  const binding = stored[0] ?? { hash: expectedHash, networkBinding: pins };
  for (const { record, transaction } of history) {
    if (record.pinVersion !== pins.pinVersion || sha256Hex(JSON.stringify(transaction)) !== record.artifactHash) {
      throw fail('a signed record of this transfer is unreadable or uses another pin');
    }
    validSignedTransfer(transaction, binding, coordinates, domains, fail);
  }
  const signedTransaction = stored[0]?.signedTransaction ?? history[0].transaction;
  const canonical = canonicalize(signedTransaction);
  if (stored.some(row => canonicalize(row.signedTransaction) !== canonical || canonicalize(row.networkBinding) !== canonicalize(binding.networkBinding))
    || history.some(({ record, transaction }) => record.artifactHash !== history[0].record.artifactHash || canonicalize(transaction) !== canonical)) {
    throw fail('records for this transfer disagree');
  }
  if (!paysHandoff(signedTransaction.content, coordinates)) throw fail('the saved transfer does not pay this purchase');
  return { status: 'issued', hash: expectedHash, signedTransaction, journalStage: copies[0]?.[1].stage ?? lane?.stage ?? history[0].record.state };
}

// A confirmation can identify the payment to look up, never its outcome. An older
// copy of the wallet from before a broadcast would show this same history.
export async function confirmedOnly(source, operation, coords, intent, snapshot, proof) {
  const { from, expectedNonce, reportedTxHash, payload } = coords, { pins } = source;
  const fail = uncertainty(operation);
  const { rows, laneRow, intents } = snapshot ?? await readTransferRows({ sourceCapability: source, coordinates: coords, fail });
  if (intents.length !== (intent ? 1 : 0) || !pins.pinVersion
      || !operation.state.protocol.nativePaymentLaneIssued
      || canonicalize(operation.terms.protocol.transportBinding) !== canonicalize(source.transportBinding)) return null;
  let artifacts;
  try { artifacts = await paymentArtifacts(rows, pins, from); } catch (cause) { throw fail('the dispatch history could not be read', cause); }
  if (!artifacts) return null;
  const matches = [...artifacts.values()].filter(({ transaction }) => transaction.content.nonce === expectedNonce);
  if (matches.length !== 1) return null;
  const [{ records, transaction: tx }] = matches, { hash, content } = tx;
  if (laneRow !== undefined && !earlierPayment(rows, laneRow, coords, pins, hash, operation)) return null;
  if (payerWriteUnread(rows, from, expectedNonce, laneRow)) return null;
  const unanswered = unansweredConfirmation(records);
  if (!(unanswered || confirmedBeforeRows(records))
      || records.some(r => r.pinVersion !== pins.pinVersion || r.kind !== 'native' || r.paidWrite !== true)
      || (reportedTxHash && reportedTxHash !== hash) || sha256Hex(JSON.stringify(content)) !== hash
      || tx.signature?.type !== 'ed25519' || !tx.signature.data || content.type !== 'native' || content.data?.[1]?.nativeOperation !== 'send'
      || !paysHandoff(content, coords) || await nativePayloadDigest(content) !== await nativePayloadDigest(payload.content)) return null;
  const reply = records[2]?.confirmation, reference = unanswered ? content.reference_block : referenceBlockOf(reply);
  if (unanswered ? lastRunBlock(reference) === null || (intent && !unansweredClose(intent.closing, lastRunBlock(reference)))
    : reference === null || reply.result !== 200 || reply.response.data.valid !== true
      || JSON.stringify(reply.response.data.transaction) !== JSON.stringify(tx)) return null;
  if (intent && (intents[0][0] !== INTENT_PREFIX + hash || !isDeepStrictEqual(intents[0][1], intent)
      || intent.hash !== hash || intent.nonce !== expectedNonce || !samePins(intent.networkBinding, pins)
      || JSON.stringify(intent.signedTransaction) !== JSON.stringify(tx) || intent.storageWriteReferenceBlock !== reference
      || intent.closing?.stage !== undefined)) return null;
  const key = 'devnet/transfer-claims/' + walletLane({ ...pins, address: from });
  const claims = rows.find(([id]) => id === key)?.[1];
  if (proof) Object.assign(proof, { claims: claims ?? null, records });
  const digest = await nativePayloadDigest(payload.content), { operationId } = records[0];
  if (rows.some(([id, row]) => id !== key && id.startsWith('devnet/transfer-claims/')
      && row?.claims?.some(c => c.leaseId === operationId || c.payloadDigest === digest))) return null;
  if (claims !== undefined && !isDeepStrictEqual(claims, { transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims: [] })) {
    const claim = claims?.claims?.[0];
    // Plain buyer passes use the lease id as their effect operation. The approved payload binds it to the purchase.
    const own = isClaimRow(claim) && claim.confirmTxAt && claim.confirmTxAt < claim.expiresAt
      && isDeepStrictEqual(claims, { transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims: [claim] })
      && (operationId === claim.leaseId || operationId === operation.id) && coords.operationId === operation.id
      && pins.network === coords.network && pins.chainIdentity === operation.terms.domain.chainIdentity
      && claim.nonce === expectedNonce && claim.to === coords.target && claim.amountOs === coords.amountOs && claim.payloadDigest === digest
      && await source.nativeTransferClaimed(from, payload) === null;
    // Unrelated or live claims permit inclusion lookup only, never a node read in the locked recheck.
    if (!own && (reportedTxHash || (await observeTransferReadOnly({ sourceCapability: source, hash })).status !== 'included')) return null;
  } else await assertUnclaimed({ sourceCapability: source, coordinates: coords, fail });
  return tx;
}

// An observed payment at this number can accompany a failed payment with its own saved end.
// Other reservations still wait for all writes at or above their number.
export function payerWriteUnread(rows, payer, expectedNonce, earlier) {
  const ended = rows.find(([key, row]) => key === INTENT_PREFIX + row?.hash && row?.signedTransaction?.content?.from === payer
    && row.signedTransaction.content.type === 'native' && row.signedTransaction.hash === row.hash && row.nonce === expectedNonce
    && row.networkBinding && provedFailure(row) && closedEnd(row))?.[1];
  return rows.some(([key, row]) => {
    const content = row?.signedTransaction?.content;
    if (!key.startsWith('devnet/native-') || content?.from !== payer) return false;
    if (earlier && (row === earlier || key === INTENT_PREFIX + earlier.hash)) return false;
    if (row.stage === 'failed') return unprovenCreate(row);
    if (row.stage !== 'observed') return true;
    return !(Number(content.nonce) < expectedNonce || (ended && content.type === 'native' && content.nonce === expectedNonce
      && row.hash !== ended.hash && row.signedTransaction.hash === row.hash && samePins(row.networkBinding, ended.networkBinding)));
  });
}

// Refuses while the source, in any process on its journal, holds a claim on the transfer.
export async function assertUnclaimed({ sourceCapability, coordinates, fail }) {
  let claimed;
  try { claimed = await sourceCapability.nativeTransferClaimed(coordinates.from, coordinates.payload); } catch (cause) { throw fail('the claim read failed', cause); }
  if (claimed !== null) throw fail('the source holds a claim on this transfer', undefined, { claimed });
}

// The payer lane's dispatch `records` in commit order, and each `signed` record with its decoded transaction.
export async function readTransferHistory({ sourceCapability, coordinates, fail }) {
  const lane = nativeWalletLaneKey(sourceCapability.pins, coordinates.from);
  let records;
  try { records = await createEffectHistory({ journal: sourceCapability.journal }).readLane({ lane }); } catch (cause) { throw fail('the dispatch history could not be read', cause); }
  const signed = records.filter((record) => record.state === 'signed').map((record) => {
    let transaction;
    try { transaction = decodeSignedTransaction(record.bytes); } catch (cause) { throw fail('a signed record on the payer lane is not a transaction', cause); }
    if (!isTransaction(transaction)) throw fail('a signed record on the payer lane is not a transaction');
    return { record, transaction };
  });
  return { records, signed };
}
