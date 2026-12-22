import { canonicalize, observePayDemTransferCore } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { isRecord, nonceFromNode } from '../dacs/chain.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../dacs/demos-sr2-adapter.mjs';
import { decodeSignedTransaction, nativeWalletLaneKey } from '../wallet/devnet-native-transport.mjs';
import { createEffectHistory } from '../wallet/effect-history.mjs';
import { classifyDispatchHistory, withheldBroadcast } from '../wallet/native-dispatch-history.mjs';

const INTENT_PREFIX = 'devnet/native-transfer/';
const TRANSFER_HASH = /^[0-9a-f]{64}$/;

// Inspect only original signed CREATEs already retained by this source.
// Adapter reads authenticate the projection, transaction and inclusion block.
// No binding/readback lane is used: those lanes persist their observations.
export async function readIssuedArtifacts({sourceCapability,writer,jobId,unknownOnly=false}) {
  const address=`0x${writer.slice('did:demos:agent:'.length)}`;
  const rows=(await sourceCapability.journal.entries()).map(([,value])=>value).filter(value=>
    value?.signedTransaction?.content?.from===address && value.signedTransaction.content.type==='storageProgram'
    && value.signedTransaction.content.data?.[1]?.data?.jobId===jobId && (!unknownOnly || value.stage!=='observed'));
  const projections=new Map(rows.map(value=>[value.hash,value.signedTransaction]));
  if(!projections.size)return null;
  const reader=createDemosSr2Adapter({rpcUrl:sourceCapability.pins.endpoint,sourceCapability,journal:createInMemoryDemosSr2Journal()});
  const records=[];
  for(const [hash,projection] of projections){
    const metadata=projection.content.data[1].metadata;
    try{
      const record=await reader.read(metadata.logicalAddress,{expectedWriter:writer,expectedArtifactKind:metadata.artifactKind,signedProjection:projection});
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

// The SDK observation over the source's fenced read RPC only. Unlike the
// source chainReader, it never runs the persisting binding readback of a
// retained native intent, whoever's transfer the hash names.
export async function observeTransferReadOnly({sourceCapability,hash}) {
  const node=sourceNode(sourceCapability);
  return observePayDemTransferCore(hash,{
    getTransactionStatus:(value)=>node('getTransactionStatus',{hash:value}),
    getTxByHash:(value)=>node('getTxByHash',{hash:value}),
    getBlockByNumber:(blockNumber)=>node('getBlockByNumber',{blockNumber})});
}

// Whether a native transfer's content pays a payment handoff's saved tuple: payer, nonce, payee and amount.
const paysHandoff = (content, { from, expectedNonce, target, amountOs }) => content?.type === 'native'
  && content.from === from && content.nonce === expectedNonce && content.to === target && content.amount === amountOs;
// A transaction is a non-array object with a non-array object `content`; anything else (`{}`, `null`, a string, an array) names no transfer.
const isTransaction = (value) => isRecord(value) && isRecord(value.content);
const samePins = (binding, pins) => binding?.network === pins.network && binding.chainIdentity === pins.chainIdentity && binding.pinVersion === pins.pinVersion;

/**
 * findIssuedNativeTransfer({ sourceCapability, operation, coordinates }) reads, from the source's durable journal and writing
 * nothing, whether the wallet issued the transfer a payment handoff saved: payer `coordinates.from`, nonce `expectedNonce`,
 * payee `target` and amount `amountOs`. Resolves `{ status: 'issued', hash, signedTransaction, journalStage }` with the stored
 * intent row's own bytes, or `{ status: 'none' }` when no row, claim or signed dispatch record names that transfer, or when
 * every record shows it was withheld before its send and the node has not used its nonce and does not know its hash
 * (`neverSent`; only such a row makes network reads). Rejects OperationError(payment_recovery_uncertain), with the real cause, for an unreadable
 * journal or history, more than one issued hash, a malformed or other-pin row, a lane row with no intent row or that
 * disagrees with it, any claim on the transfer or a failed claim read, and signed bytes of the transfer with no intent row.
 * For a withheld row, an unreadable history keeps it issued, and a claim or an unreadable payer nonce or status rejects.
 */
export async function findIssuedNativeTransfer({ sourceCapability, operation, coordinates }) {
  const fail = (message, cause) => new OperationError('payment_recovery_uncertain', `the wallet's payment cannot be recovered from the journal: ${message}; nothing was written or sent`,
    { operationId: operation.id }, cause === undefined ? undefined : { cause });
  const { pins } = sourceCapability, laneKey = nativeWalletLaneKey(pins, coordinates.from);
  let rows;
  try { rows = await sourceCapability.journal.entries(); } catch (cause) { throw fail('the journal could not be read', cause); }
  const intentRows = rows.filter(([key]) => key.startsWith(INTENT_PREFIX));
  if (intentRows.some(([, value]) => !isTransaction(value?.signedTransaction))) throw fail('an intent row holds no transaction');
  const intents = intentRows.filter(([, value]) => paysHandoff(value.signedTransaction.content, coordinates));
  const laneRow = rows.find(([key]) => key === laneKey)?.[1];
  if (laneRow !== undefined && !isTransaction(laneRow?.signedTransaction)) throw fail('the payer lane row holds no transaction');
  const laneMatches = paysHandoff(laneRow?.signedTransaction?.content, coordinates);
  if ([...intents.map(([, value]) => value), ...(laneMatches ? [laneRow] : [])].some((value) => !samePins(value.networkBinding, pins))) {
    throw fail('a row of this transfer was issued under another network or pin version; it is read back only');
  }
  if (intents.length > 1) throw fail('more than one issued transfer names this nonce');
  if (intents.length === 0) {
    if (laneMatches) throw fail('the payer lane names this transfer with no intent row');
    await assertNothingIssued({ sourceCapability, coordinates, laneKey, fail });
    return { status: 'none' };
  }
  const [key, intent] = intents[0], { hash } = intent;
  if (!TRANSFER_HASH.test(hash ?? '') || intent.signedTransaction.hash !== hash || key !== INTENT_PREFIX + hash) throw fail('the intent row is malformed');
  if (laneRow?.hash === hash) {
    const same = (member) => canonicalize(laneRow[member]) === canonicalize(intent[member]);
    if (!same('signedTransaction') || !same('nonce') || !same('networkBinding')) throw fail('the lane and intent rows of this transfer differ');
  } else if (laneRow && !(laneRow.nonce > coordinates.expectedNonce)) throw fail('the payer lane names another transfer at or below this nonce');
  if (withheldBroadcast(intent) && await neverSent({ sourceCapability, operation, coordinates, laneKey, laneRow, intent, fail })) return { status: 'none' };
  return { status: 'issued', hash, signedTransaction: intent.signedTransaction, journalStage: intent.stage };
}

// Whether every record agrees that this withheld transfer was never sent: the purchase is handed off or uncertain with no
// reported hash, the lane row is the same row, neither holds a receipt, the dispatch history shows only withheld dispatches
// of these bytes, and the node has not used the nonce and does not know the hash. A record that disagrees answers false, so
// the transfer stays issued and its purchase cannot be cancelled. A claim, or a nonce or status that cannot be read, rejects
// and changes nothing, so the next recheck decides; an unreadable history answers false. The claim is read before the node
// and again after it, so a send that starts during the node reads rejects too. One that starts later is decided by the
// cancel, which reads the claim and the nonce again under the payer's lane lock.
async function neverSent({ sourceCapability, operation, coordinates, laneKey, laneRow, intent, fail }) {
  if (!['payment_handoff', 'payment_uncertain'].includes(operation.status) || coordinates.reportedTxHash) return false;
  if (!laneRow || canonicalize(laneRow) !== canonicalize(intent) || Object.hasOwn(intent, 'receipt')) return false;
  if (!await onlyWithheldDispatches({ sourceCapability, coordinates, laneKey, intent, fail })) return false;
  await assertUnclaimed({ sourceCapability, coordinates, fail });
  const node = sourceNode(sourceCapability);
  let nonce, status;
  try { nonce = nonceFromNode(await node('getAddressNonce', { address: coordinates.from })); } catch (cause) { throw fail('the payer nonce could not be read', cause); }
  if (nonce >= coordinates.expectedNonce) return false;
  try { status = await node('getTransactionStatus', { hash: intent.hash }); } catch (cause) { throw fail('the transaction status could not be read', cause); }
  if (typeof status?.state !== 'string') throw fail('the transaction status is malformed');
  // Only exactly {state:'unknown'} is the node's absent answer.
  if (status.state !== 'unknown' || Object.keys(status).length !== 1) return false;
  await assertUnclaimed({ sourceCapability, coordinates, fail });
  return true;
}

// Whether the payer lane's dispatch history signs this transfer only as the intent row's own transaction, and records at
// least one withheld dispatch of it and nothing that may have sent it.
async function onlyWithheldDispatches({ sourceCapability, coordinates, laneKey, intent, fail }) {
  let history;
  try { history = await readTransferHistory({ sourceCapability, coordinates, laneKey, fail }); } catch { return false; }
  const own = JSON.stringify(intent.signedTransaction), artifacts = new Set(history.signed.map(({ record }) => record.artifactHash));
  if (artifacts.size !== 1 || history.signed.some(({ transaction }) => JSON.stringify(transaction) !== own)) return false;
  const records = history.records.filter((record) => artifacts.has(record.artifactHash));
  return records.some((record) => record.state === 'dispatch-withheld') && classifyDispatchHistory(records).status === 'never-transmitted';
}

// With no row naming the transfer: no claim on it, and no signed record of it in the payer lane's dispatch history.
async function assertNothingIssued({ sourceCapability, coordinates, laneKey, fail }) {
  await assertUnclaimed({ sourceCapability, coordinates, fail });
  const { records, signed } = await readTransferHistory({ sourceCapability, coordinates, laneKey, fail });
  // Signed bytes of this transfer exist: this lookup cannot show they were never handed on, whatever the history says.
  if (signed.length) {
    throw fail('signed bytes of this transfer exist with no intent row', classifyDispatchHistory(records.filter((record) => record.artifactHash === signed[0].record.artifactHash)));
  }
}

// Refuses while the source, in any process on its journal, holds a claim on the transfer.
async function assertUnclaimed({ sourceCapability, coordinates, fail }) {
  let claimed;
  try { claimed = await sourceCapability.nativeTransferClaimed(coordinates.from, coordinates.payload); } catch (cause) { throw fail('the claim read failed', cause); }
  if (claimed !== null) throw fail('the source holds a claim on this transfer');
}

// The payer lane's dispatch `records` in commit order, and the `signed` ones that carry this transfer, each as `{ record, transaction }`.
async function readTransferHistory({ sourceCapability, coordinates, laneKey, fail }) {
  let records;
  try { records = await createEffectHistory({ journal: sourceCapability.journal }).readLane({ lane: laneKey }); } catch (cause) { throw fail('the dispatch history could not be read', cause); }
  const signed = records.filter((record) => record.state === 'signed').map((record) => {
    let transaction;
    try { transaction = decodeSignedTransaction(record.bytes); } catch (cause) { throw fail('a signed record on the payer lane is not a transaction', cause); }
    if (!isTransaction(transaction)) throw fail('a signed record on the payer lane is not a transaction');
    return { record, transaction };
  });
  return { records, signed: signed.filter(({ transaction }) => paysHandoff(transaction.content, coordinates)) };
}
