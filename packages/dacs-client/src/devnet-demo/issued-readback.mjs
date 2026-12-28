import { canonicalize, decodeDemosUnknownTransactionStatus, observePayDemTransferCore, sha256Hex } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { isRecord, nonceFromNode } from '../dacs/chain.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../dacs/demos-sr2-adapter.mjs';
import { decodeSignedTransaction, nativeTransferTerms, nativeWalletLaneKey } from '../wallet/devnet-native-transport.mjs';
import { createEffectHistory } from '../wallet/effect-history.mjs';
import { isWalletLaneKey } from '../wallet/wallet-lane.mjs';

const INTENT_PREFIX = 'devnet/native-transfer/';
const TRANSFER_HASH = /^[0-9a-f]{64}$/;
// The whole dispatch history of a signed transaction this process kept to itself: signed, and at most marked as held.
const KEPT_HISTORIES = ['signed', 'signed,signed-held'];
/** The proof of a payment that its host must close before it can be cancelled (paymentToClose). */
export const CLOSE_REQUIRED = 'close-required';

// Inspect only original signed CREATEs already retained by this source.
// Adapter reads authenticate the projection, transaction and inclusion block.
// No binding/readback lane is used: those lanes persist their observations.
export async function readIssuedArtifacts({sourceCapability,writer,jobId,unknownOnly=false}) {
  const address=`0x${writer.slice('did:demos:agent:'.length)}`;
  const projections = new Map();
  for (const [key, value] of await sourceCapability.journal.entries()) {
    const content = value?.signedTransaction?.content;
    if (content?.from !== address || content.type !== 'storageProgram' || content.data?.[1]?.data?.jobId !== jobId) continue;
    const { hash, signedTransaction, stage } = value;
    if (unknownOnly && stage === 'observed') continue;
    if (unknownOnly && isWalletLaneKey(key) && stage === 'broadcast-accepted') {
      if (typeof hash === 'string' && TRANSFER_HASH.test(hash) && signedTransaction.hash === hash && sha256Hex(JSON.stringify(content)) === hash
        && value.anchorReceipt?.transactionRef?.value === hash && value.observation === 'native-read-visible') continue;
      // Another row for this hash cannot establish the wallet's observation.
      projections.set(hash, null);
    } else if (projections.get(hash) !== null) projections.set(hash, signedTransaction);
  }
  if(!projections.size)return null;
  const reader=createDemosSr2Adapter({rpcUrl:sourceCapability.pins.endpoint,sourceCapability,journal:createInMemoryDemosSr2Journal()});
  const records=[];
  for(const [hash,projection] of projections){
    if (!projection) {
      records.push({ hash, status: 'indeterminate', reason: 'The wallet CREATE and its observation must agree.' });
      continue;
    }
    // The retained signed CREATE is the saved copy of its own artifact.
    const {metadata,data:savedAgreement}=projection.content.data[1];
    try{
      const record=await reader.read(metadata.logicalAddress,{expectedWriter:writer,expectedArtifactKind:metadata.artifactKind,signedProjection:projection,savedAgreement});
      records.push({hash,status:record.status,record});
    }catch(error){records.push({hash,status:'indeterminate',reason:String(error.message).slice(0,240)});}
  }
  return {status:'readback-only',noResend:true,records};
}

export async function readIssuedWallet({sourceCapability,address,hash,nativeOnly=false}) {
  const rows=(await sourceCapability.journal.entries()).map(([,value])=>value).filter(value=>value?.hash===hash&&value.signedTransaction?.content?.from===address);
  if(!rows.length)return null;
  const projection=rows[0].signedTransaction;
  if(projection.content.type==='storageProgram'){
    if(nativeOnly)return null;
    return readIssuedArtifacts({sourceCapability,writer:`did:demos:agent:${address.slice(2)}`,jobId:projection.content.data[1].data.jobId,unknownOnly:true});
  }
  // A read-only observation is reported separately from the retained unknown
  // outcome. It grants no lane release, payment, resend or state transition.
  return {status:'readback-only',noResend:true,hash,observation:await observeTransferReadOnly({sourceCapability,hash})};
}

// One node call over the source's fenced read RPC, which binds the network and limits the reply's size and time.
const sourceNode=(sourceCapability)=>async(message,data)=>{
  const answer=await sourceCapability.readRpc('/',{method:'nodeCall',params:[{message,data}]});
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
export async function observeTransferReadOnly({sourceCapability,hash}) {
  if (sourceCapability.chainReader && await hasNativePayment(sourceCapability, hash)) {
    const reader = sourceCapability.chainReader();
    if (reader.observePassiveTransfer) {
      const observation = { ...await reader.observePassiveTransfer(hash) };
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

// Whether a native transfer's content pays a payment handoff: the payer, nonce, payee and amount of the payload it prepared, read
// as settlement reads them. A payee or amount that cannot be read counts as the handoff's, so doubt never hides the payment.
const paysHandoff = (content, { payload }) => {
  const own = nativeTransferTerms(payload.content), terms = nativeTransferTerms(content);
  const mayMatch = (member) => own[member] === null || terms[member] === null || terms[member] === own[member];
  return terms !== null && [terms.payer, content.from].includes(own.payer) && terms.nonce === own.nonce && mayMatch('to') && mayMatch('amountOs');
};
// A transaction is a non-array object with a non-array object `content`; anything else (`{}`, `null`, a string, an array) names no transfer.
const isTransaction = (value) => isRecord(value) && isRecord(value.content);
const samePins = (binding, pins) => binding?.network === pins.network && binding.chainIdentity === pins.chainIdentity && binding.pinVersion === pins.pinVersion;

// The refusal of every reader below. `details` names what a caller acts on: `claimed`, a live claim, or `usedNonce`, a used payer nonce.
const uncertainty = (operation) => (message, cause, details) => new OperationError('payment_recovery_uncertain', `the wallet's payment cannot be recovered from the journal: ${message}; this step wrote and sent nothing, and the payment may have been sent: do not pay again`,
  { operationId: operation.id, ...details }, cause === undefined ? undefined : { cause });

// The source's journal `rows`, with the payer's lane row and the intent rows that name this transfer.
async function readTransferRows({ sourceCapability, coordinates, fail }) {
  let rows;
  try { rows = await sourceCapability.journal.entries(); } catch (cause) { throw fail('the journal could not be read', cause); }
  const intentRows = rows.filter(([key]) => key.startsWith(INTENT_PREFIX)), laneKey = nativeWalletLaneKey(sourceCapability.pins, coordinates.from);
  if (intentRows.some(([, value]) => !isTransaction(value?.signedTransaction))) throw fail('an intent row holds no transaction');
  const laneRow = rows.find(([key]) => key === laneKey)?.[1];
  if (laneRow !== undefined && !isTransaction(laneRow?.signedTransaction)) throw fail('the payer lane row holds no transaction');
  return { rows, laneRow, intents: intentRows.filter(([, value]) => paysHandoff(value.signedTransaction.content, coordinates)),
    laneMatches: paysHandoff(laneRow?.signedTransaction.content, coordinates) };
}

/**
 * findIssuedNativeTransfer({ sourceCapability, signedLane, operation, coordinates, events }) reads, writing nothing, whether the
 * wallet issued the transfer a payment handoff saved. Resolves `{ status: 'issued', hash, signedTransaction, journalStage }` with
 * the stored intent row's own bytes, also for a send that was withheld at its last check, or `{ status: 'none' }` when no row
 * names that transfer and `decideWalletRelease` proves that its signed bytes never left. Rejects
 * OperationError(payment_recovery_uncertain), with the real cause, for an unreadable journal, more than one issued hash, a
 * malformed or other-pin row, a lane row with no intent row or that disagrees with it, and every doubt of that decision.
 */
export async function findIssuedNativeTransfer({ sourceCapability, signedLane, operation, coordinates, events }) {
  const fail = uncertainty(operation), { pins } = sourceCapability;
  const { laneRow, intents, laneMatches } = await readTransferRows({ sourceCapability, coordinates, fail });
  if ([...intents.map(([, value]) => value), ...(laneMatches ? [laneRow] : [])].some((value) => !samePins(value.networkBinding, pins))) {
    throw fail('a row of this transfer was issued under another network or pin version; it is read back only');
  }
  if (intents.length > 1) throw fail('more than one issued transfer names this nonce');
  if (intents.length === 0) {
    if (laneMatches) throw fail('the payer lane names this transfer with no intent row');
    await decideWalletRelease({ sourceCapability, signedLane, operation, coordinates, events });
    return { status: 'none' };
  }
  const [key, intent] = intents[0], { hash } = intent;
  if (!TRANSFER_HASH.test(hash ?? '') || intent.signedTransaction.hash !== hash || key !== INTENT_PREFIX + hash) throw fail('the intent row is malformed');
  if (laneRow?.hash === hash) {
    const same = (member) => canonicalize(laneRow[member]) === canonicalize(intent[member]);
    if (!same('signedTransaction') || !same('nonce') || !same('networkBinding')) throw fail('the lane and intent rows of this transfer differ');
  } else if (laneRow && !(laneRow.nonce > coordinates.expectedNonce)) throw fail('the payer lane names another transfer at or below this nonce');
  return { status: 'issued', hash, signedTransaction: intent.signedTransaction, journalStage: intent.stage };
}

/**
 * decideWalletRelease({ sourceCapability, signedLane, operation, coordinates, events, payerNonce, earlier }) decides whether the
 * signed bytes of a native payment handed to the buyer's wallet provably never left this process, which alone may free that
 * wallet, and says by which proof. The recheck, the wallet's report and a cancel, before its locks and again under the payer's
 * lane lock, all ask it. Resolves `{ proof: 'nothing-signed' }` when nothing in the source's journal signed or claimed the
 * payment, or `{ proof: 'signed-never-released', hash }` when exactly one signed transaction carries it, that transaction's whole
 * history is `signed`, or `signed` and `signed-held`, and the node has neither used the payer nonce nor seen the hash. Rejects
 * OperationError(payment_recovery_uncertain), naming the doubt and keeping its cause, for anything else: once a confirmation or
 * a broadcast was started, the node or a relay in between may hold the signed payment and broadcast it later, whatever it
 * answered, so only the chain settles the purchase.
 *
 * `coordinates` and `events` are the purchase's own rows as stored now. A cancel passes `payerNonce`, the nonce its chain
 * answers or null: it must be the one saved at the handoff, and no other write of this payer may still be unread. `earlier` is
 * the decision the cancel took before the lane lock: no node is asked under that lock, because a send takes the connection first
 * and the lock second, and only the earlier proof of the same bytes is accepted.
 *
 * `closing`, `{ approval, original }`, is given only by a cancel whose host can close a payment that its relay began. The reader's
 * answer `signed` then passes too, and when no row here signed, claimed or sent the payment it resolves the
 * `{ proof: 'close-required', status, identity }` of paymentToClose, which frees nothing by itself: the host must close it first.
 * Both passes must get the same answer from the reader, which is asked before the payer nonce is judged.
 */
export async function decideWalletRelease({ sourceCapability, signedLane, operation, coordinates, events, payerNonce, earlier, closing }) {
  const fail = uncertainty(operation), { from, nonceFence, expectedNonce } = coordinates;
  if (purchaseShowsPayment(coordinates, events)) throw fail('the purchase\'s own records show a sign of a payment');
  // The caller keeps a used number it could not decide about as `usedNonce`: an older answer of the node, or none, decides nothing after it.
  if (!(payerNonce > nonceFence) && events.some(({ data }) => data?.usedNonce > nonceFence)) throw fail('the payer nonce was read as used before');
  const judgeNonce = () => { if (payerNonce !== undefined) assertNonceUnused(payerNonce, nonceFence, fail); };
  if (!closing) judgeNonce();
  const begun = readRelayLane({ sourceCapability, signedLane, operation, fail, closing }) === 'signed';
  if (closing) judgeNonce();
  if (earlier && begun !== (earlier.proof === CLOSE_REQUIRED)) throw fail('the relay reader changed its answer between the two passes');
  const toClose = begun ? paymentToClose({ sourceCapability, operation, coordinates, events, ...closing }) : null;
  await assertUnclaimed({ sourceCapability, coordinates, fail });
  const { rows, intents, laneMatches } = await readTransferRows({ sourceCapability, coordinates, fail });
  if (intents.length || laneMatches) throw fail('a journal row names this transfer');
  if (payerNonce !== undefined && payerWriteUnread(rows, from, expectedNonce)) throw fail('another write of this payer is not read back yet');
  const { records, signed } = await readTransferHistory({ sourceCapability, coordinates, fail });
  if (toClose && signed.length) throw fail('a signed record carries this transfer');
  if (signed.length === 0) return toClose ?? { proof: 'nothing-signed' };
  const artifacts = new Set(signed.map(({ record }) => record.artifactHash)), { hash } = signed[0].transaction;
  const own = records.filter((record) => artifacts.has(record.artifactHash));
  if (own.some((record) => record.pinVersion !== sourceCapability.pins.pinVersion)) throw fail('this transfer was signed under another pin version');
  // Two signed transactions, a second pass over the same bytes, a confirmation and a broadcast each leave another list of states.
  if (!KEPT_HISTORIES.includes(own.map((record) => record.state).join())) throw fail('its signed bytes may have left this process');
  if (earlier) {
    if (earlier.hash !== hash) throw fail('this transfer was signed after the decision to cancel');
  } else {
    await assertNodeNeverSaw({ sourceCapability, coordinates, hash, fail });
    // A send that started during the node reads holds a claim now; a later one is seen by the reads under the lane lock.
    await assertUnclaimed({ sourceCapability, coordinates, fail });
  }
  return { proof: 'signed-never-released', hash };
}

/**
 * Names the handed-over payment that a host closes before its cancellation: `{ proof: 'close-required', status, identity }`, whose
 * `identity` holds `operationId`, `accountId`, `payer`, `network`, `chainIdentity`, `payloadHash` and `nonceFence`. Synchronous; it
 * reads only the rows it is given. Throws OperationError(payment_recovery_uncertain) unless they hold the coordinates `original`
 * that the cancel began with, an unbroken history with one handoff of exactly that payment, and the buyer's approval of its terms,
 * all bound to this source's network, chain and transport.
 */
export function paymentToClose({ sourceCapability, operation, coordinates, events, approval, original }) {
  const { id: operationId, accountId, status, terms } = operation, payer = terms.buyer.wallet, { pins, transportBinding } = sourceCapability;
  const { network, payload, payloadHash, nonceFence, expectedNonce } = coordinates, { chainIdentity } = pins;
  const need = (condition, doubt) => { if (!condition) throw uncertainty(operation)(doubt); };
  need(canonicalize(coordinates) === canonicalize(original), 'its saved payment is not the one the cancel began with');
  need(events.every(({ seq, data }, index) => seq === index + 1 && isRecord(data)), 'its history is broken');
  const [handoff, ...more] = events.filter(({ type }) => type === 'payment_handoff');
  need(handoff && more.length === 0 && handoff.data.payloadHash === payloadHash && handoff.data.nonceFence === nonceFence
    && handoff.data.expectedNonce === expectedNonce, 'its handoff event is not of this payment');
  need(approval?.terms_hash === operation.termsHash && approval.signer_address === payer, 'the buyer\'s approval is not of its terms');
  need(payloadHash === sha256Hex(canonicalize(payload)) && payload.content.nonce === expectedNonce && payload.content.from === payer
    && payload.content.to === terms.seller.payee && nativeTransferTerms(payload.content).amountOs === terms.price.amountOs, 'its saved payload is not the payment of its terms');
  need(network === pins.network && terms.network === network && terms.domain?.chainIdentity === chainIdentity
    && canonicalize(terms.protocol.transportBinding) === canonicalize(transportBinding), 'it is bound to another network or source');
  return { proof: CLOSE_REQUIRED, status, identity: { operationId, accountId, payer, network, chainIdentity, payloadHash, nonceFence } };
}

/**
 * Whether the purchase's own rows hold any sign of a payment since its handoff: a hash saved, observed, reported or named, also one
 * detached since, or a payer nonce once seen above the saved one, whatever the node answers later. `events` is its history.
 */
export function purchaseShowsPayment({ reportedTxHash, observation, nonceFence }, events) {
  const sinceHandoff = events.slice(events.findIndex((event) => event.type === 'payment_handoff') + 1);
  return Boolean(reportedTxHash || observation) || sinceHandoff.some(({ data }) => Boolean(data?.txHash) || data?.hashNamed === true || data?.nonce > nonceFence);
}

/**
 * Whether the source's journal `rows` retain a write of `payer` at or after its payment nonce, or an earlier one not read back yet; a
 * failed one is resolved. Every broadcast of the source is retained before it is sent.
 */
export const payerWriteUnread = (rows, payer, expectedNonce) => rows.some(([key, value]) => key.startsWith('devnet/native-') && value?.signedTransaction?.content?.from === payer
  && value.stage !== 'failed' && (value.stage !== 'observed' || !(Number(value.signedTransaction.content.nonce) < expectedNonce)));

// The payer nonce must be exactly the one saved at the handoff: above it the payment's nonce was used, below it the answer is out of date.
function assertNonceUnused(nonce, nonceFence, fail) {
  if (nonce !== nonceFence) throw fail('the payer nonce is not the one saved at the handoff', undefined, nonce > nonceFence ? { usedNonce: nonce } : {});
}

// A source with `rpc` sends its purchases' payments itself, so its own journal shows every send. Any other source leaves the
// sending to a relay it cannot see, and only the host's reader of that relay can say that it never took the signed payment. A
// reader the host gives is always asked, and only the answer `unsigned` itself passes, or `signed` for a cancel that is `closing`.
function readRelayLane({ sourceCapability, signedLane, operation, fail, closing }) {
  if (signedLane === undefined) {
    if (typeof sourceCapability.rpc === 'function') return 'unsigned';
    throw fail('this source does not send its payments and no relay reader answers for the one that does');
  }
  let answer;
  try { answer = signedLane({ operationId: operation.id, kind: 'native' }); } catch (cause) { throw fail('the relay reader failed', cause); }
  if (answer === 'unsigned' || (closing && answer === 'signed')) return answer;
  Promise.resolve(answer).catch(() => {}); // a promise is no answer, and its own rejection must not end this process
  throw fail('the relay reader does not answer that the payment is unsigned');
}

// The node has not used the payment's nonce and has never seen the transaction.
async function assertNodeNeverSaw({ sourceCapability, coordinates, hash, fail }) {
  const node = sourceNode(sourceCapability);
  let nonce, status;
  try { nonce = nonceFromNode(await node('getAddressNonce', { address: coordinates.from })); } catch (cause) { throw fail('the payer nonce could not be read', cause); }
  assertNonceUnused(nonce, coordinates.nonceFence, fail);
  try { status = await node('getTransactionStatus', { hash }); } catch (cause) { throw fail('the transaction status could not be read', cause); }
  // Only exactly {state:'unknown'} is the node's absent answer.
  if (status?.state !== 'unknown' || Object.keys(status).length !== 1) throw fail('the node does not answer that it never saw the signed transaction');
}

// Refuses while the source, in any process on its journal, holds a claim on the transfer.
async function assertUnclaimed({ sourceCapability, coordinates, fail }) {
  let claimed;
  try { claimed = await sourceCapability.nativeTransferClaimed(coordinates.from, coordinates.payload); } catch (cause) { throw fail('the claim read failed', cause); }
  if (claimed !== null) throw fail('the source holds a claim on this transfer', undefined, { claimed });
}

// The payer lane's dispatch `records` in commit order, and the `signed` ones that carry this transfer, each as `{ record, transaction }`.
async function readTransferHistory({ sourceCapability, coordinates, fail }) {
  const lane = nativeWalletLaneKey(sourceCapability.pins, coordinates.from);
  let records;
  try { records = await createEffectHistory({ journal: sourceCapability.journal }).readLane({ lane }); } catch (cause) { throw fail('the dispatch history could not be read', cause); }
  const signed = records.filter((record) => record.state === 'signed').map((record) => {
    let transaction;
    try { transaction = decodeSignedTransaction(record.bytes); } catch (cause) { throw fail('a signed record on the payer lane is not a transaction', cause); }
    if (!isTransaction(transaction)) throw fail('a signed record on the payer lane is not a transaction');
    return { record, transaction };
  });
  return { records, signed: signed.filter(({ transaction }) => paysHandoff(transaction.content, coordinates)) };
}
