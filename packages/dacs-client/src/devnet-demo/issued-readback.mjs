import { isDeepStrictEqual } from 'node:util';
import { windowVersion } from '@kynesyslabs/dacs/substrate';
import { canonicalize, contentHash, decodeDemosCommittedInclusion, decodeDemosUnknownTransactionStatus, observePayDemTransferCore, sha256Hex } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { signedBySender } from '../dacs/unpaid-closing.mjs';
import { journalDomains } from '../wallet/journal-identity.mjs';
import { isRecord, nodeProjectedNonce, nonceFromNode } from '../dacs/chain.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../dacs/demos-sr2-adapter.mjs';
import { cancelledPaymentsKey, decodeSignedTransaction, isClaimRow, nativeTransferTerms, nativeWalletLaneKey, retainedCancellations, retainedTransferClaims, transferClaimsKey } from '../wallet/devnet-native-transport.mjs';
import { cancelledAtNumber } from '../wallet/cancelled-at-number.mjs';
import { endedWrite, provedFailure, unprovenCreate } from '../wallet/create-end.mjs';
import { lastRunBlock } from '../wallet/reference-block-window.mjs';
import { closedEnd, provenEnd, interruptedClose, referenceBlockOf } from '../wallet/native-dispatch-history.mjs';
import { nativePayloadDigest } from '../wallet/payload-helpers.mjs';
import { paymentArtifacts } from './payment-dispatch-proof.mjs';
import { createEffectHistory } from '../wallet/effect-history.mjs';
import { paymentKeyState, paymentLane } from '../wallet/payment-key-end.mjs';
import { paymentJournalCall, paymentJournalLock, paymentJournalReader } from '../dacs/payment-close-journal.mjs';
import { includedInBlock, usedAccountNumber } from '../wallet/storage-write-fate.mjs';
import { activeRig, committedRigInclusion } from '../util/network-selection.mjs';
import { provenUsedNumberContent } from '../wallet/used-number-proof.mjs';
import { signedTransfersEnded } from './ended-payment-history.mjs';
import { agreeingKeyRows, createDispatch, matchesApproval, readableCall } from './issued-create-history.mjs';
import { confirmedOtherReport } from './rejected-payment-report.mjs';
import { earlierPayment, isTransaction, paysHandoff, readIssuedRows, readTransferRows, samePins } from './payment-attribution.mjs';
import { verifyIssuedAgreement } from '../dacs/demos-sr2-wallet-bridge.mjs';
import { isWalletLaneKey, walletLane, walletLaneKey } from '../wallet/wallet-lane.mjs';
import { createJournals } from '../wallet/journal-identity.mjs';
import { normalizeDemosAddress } from '../dacs/read-only-address.mjs';
import { purchaseShowsPayment, usedOnRecord } from '../dacs/payment-history.mjs';
export { purchaseShowsPayment };

const INTENT_PREFIX = 'devnet/native-transfer/', PAYMENT_KEY_PREFIX = 'devnet/payment-key/';
const TRANSFER_HASH = /^[0-9a-f]{64}$/;
// The whole dispatch history of a signed transaction this process kept to itself: signed, and at most marked as held.
const KEPT_HISTORIES = ['signed', 'signed,signed-held'];
/** The proof of a payment that its host must close before it can be cancelled (paymentToClose). */
export const CLOSE_REQUIRED = 'close-required';

// A used number does not retire another hash. For a failed inclusion the node
// can record a consumed nonce and a null closing block. Reuse requires the window.
async function earlierEnd(source, row, nonce) {
  const { signedTransaction: tx, failure, closing } = row, c = tx.content;
  if (!windowVersion(closing?.build) || !failure || failure.supersededByHash !== undefined || failure.withheld || failure.unsent
    || c.nonce < 1 || c.nonce > nonce || (c.nonce === nonce && failure.usedByFailure === true) || row.nonce !== c.nonce
    || row.receipt || sha256Hex(JSON.stringify(c)) !== tx.hash) return false;
  if (c.type === 'storageProgram') return endedWrite(source, tx);
  if (c.type !== 'native' || !provenEnd(row, tx, source.pins, c.nonce)) return false;
  if (failure.usedByFailure === true) return provedFailure(row);
  if (Object.hasOwn(failure, 'usedByFailure') ? !provedFailure(row) : failure.blockHash !== undefined) return false;
  if (Object.hasOwn(row, 'storageWriteReferenceBlock')
    && (!Number.isSafeInteger(row.storageWriteReferenceBlock) || row.storageWriteReferenceBlock < 0)) return false;
  const last = lastRunBlock(c.reference_block, row.storageWriteReferenceBlock);
  return last !== null && closing.block.number >= last;
}

// The wallet and transport can keep several copies of a CREATE. Each required
// record must independently name the same signed bytes and inclusion.
async function issuedOrder(sourceCapability, issuance, forPayment) {
  const { walletConfig, operation, claim, signedLane, closedKey, unclaimed, recheckWallet, now } = issuance;
  const { id: operationId, terms, state: { protocol: p } } = operation;
  const { wallet } = terms.buyer, { jobId } = terms.protocol, { pins } = sourceCapability;
  const { signedProjection: signed, anchorReceipt, hash: agreementHash } = p.agreement;
  const { hash, content } = signed, { nonce } = claim;
  if (!TRANSFER_HASH.test(hash) || content.type !== 'storageProgram' || content.from !== wallet || content.nonce !== nonce
    || content.to !== claim.nativeAddress || content.data[1].data.jobId !== jobId || sha256Hex(JSON.stringify(content)) !== hash) return null;
  const lane = walletLane({ ...pins, address: wallet }), walletKey = walletLaneKey(lane);
  const nativeKey = nativeWalletLaneKey(pins, wallet), intentKey = INTENT_PREFIX + hash;
  const planKey = 'sr2/adapter/' + claim.planId;
  const pendingKey = unclaimed && paymentLane(sourceCapability, unclaimed.coordinates.payload.content).key;
  const fail = uncertainty(operation);
  const snapshots = new Map(), receipts = [anchorReceipt];
  const bound = binding => samePins(binding, pins) && binding.bindingId === sourceCapability.transportBinding.bindingId
    && binding.endpoint === pins.endpoint && binding.transportAuthority === pins.transportAuthority;
  if (p.walletAnchorReceipt) receipts.push(p.walletAnchorReceipt);
  const relay = () => readRelayLane({ sourceCapability, signedLane, operation, fail });
  relay();
  const prefix = lane.slice(0, -1) + ',', calls = new Set(), ended = new Map();
  let history = false, held = false, sent = false, intents, keyJournal;
  for (const journal of new Set([sourceCapability.journal, walletConfig.journal])) {
    const rows = structuredClone(await journal.entries()), entries = new Map(rows);
    if (entries.size !== rows.length) return null;
    const agreeing = agreeingKeyRows(journal, rows);
    if (journal === sourceCapability.journal) [intents, keyJournal] = [entries, agreeing];
    snapshots.set(agreeing, rows);
    const required = [];
    if (journal === walletConfig.journal) required.push(planKey, walletKey);
    if (journal === sourceCapability.journal) {
      required.push(nativeKey, intentKey);
      if (closedKey) required.push(closedKey.key);
    }
    for (const key of required) if (!entries.get(key) || !isDeepStrictEqual(await journal.get(key), entries.get(key))) return null;
    if (journal !== sourceCapability.journal && createJournals(sourceCapability.journal, journal).stores.length === 1) {
      // Both handles must agree, but the transport already counted this file's rows.
      if (!isDeepStrictEqual(entries, intents)) return null;
      continue;
    }
    for (const [key, row] of rows) {
      if (key.startsWith(prefix) || key.startsWith(walletLaneKey(prefix))
        || (isWalletLaneKey(key) && ['request-taken', 'key-called', 'key-closed'].includes(row?.stage))) {
        if (!isDeepStrictEqual(row, await journal.get(key)) || !readableCall(key, row, pins, signed, claim, intents, calls)) return null;
        continue;
      }
      if (key.startsWith(PAYMENT_KEY_PREFIX)) {
        // A pre-guard call has only its key. Before handoff this purchase cannot have called it.
        if (!row?.operationId) {
          if (key === pendingKey || key === closedKey?.key || !TRANSFER_HASH.test(key.slice(PAYMENT_KEY_PREFIX.length))
            || !isDeepStrictEqual(row, { stage: 'key-called' })) return null;
          continue;
        }
        if (key === pendingKey) {
          if (journal !== sourceCapability.journal || row.stage !== 'prepared'
            || paymentKeyState(row, operation, unclaimed.coordinates.payload) !== 'uncalled') return null;
        } else if (row.operationId === operationId || row.createHash === hash || key === closedKey?.key) {
          if (key !== closedKey?.key || !isDeepStrictEqual(row, closedKey.row)) return null;
        }
        continue;
      }
      if (key === 'devnet/transfer-claims/' + lane && !isDeepStrictEqual(row,
        { transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims: [] })) return null;
      if (key.startsWith('sr2/adapter/')) {
        if (key === planKey) {
          if (row.planId !== claim.planId || row.stage !== 'verified' || row.transactionHash !== hash || row.hash !== agreementHash
            || row.writer !== p.walletAnchor.writer || row.logicalAddress !== claim.logicalAddress
            || !isDeepStrictEqual(row.authorizedTransaction, signed)) return null;
        } else if (row?.logicalAddress === claim.logicalAddress || row?.nativeAddress === claim.nativeAddress || row?.transactionHash === hash) return null;
        continue;
      }
      const tx = row?.signedTransaction, c = tx?.content;
      if (![walletKey, nativeKey, intentKey].includes(key)) {
        // Signed CREATE retirement clears only the wallet lane. Its call and intent still need their own checks.
        if (isWalletLaneKey(key) && row === null) {
          const address = normalizeDemosAddress(JSON.parse(key.slice(key.indexOf('[')))[2]);
          if (address === normalizeDemosAddress(wallet) || key !== walletLaneKey(walletLane({ ...pins, address }))
            || await journal.get(key) !== null) return null;
          continue;
        }
        if (key.startsWith('devnet/native-') || isWalletLaneKey(key) || tx) {
          if (!c?.from || !Number.isSafeInteger(c.nonce) || tx.hash !== row.hash || row.hash === hash || c.data?.[1]?.data?.jobId === jobId) return null;
          if (c.from === wallet && row.stage === 'failed') {
            if (key !== INTENT_PREFIX + row.hash || !isDeepStrictEqual(row, intents.get(key))
              || !isDeepStrictEqual(row, await journal.get(key)) || !await earlierEnd(sourceCapability, row, nonce)) return null;
            ended.set(row.hash, tx);
          } else if (c.from === wallet && (c.nonce >= nonce || row.stage !== 'observed')) return null;
        }
        continue;
      }
      if (row.hash !== hash || row.nonce !== nonce || !isDeepStrictEqual(tx, signed)) return null;
      if (key === walletKey) {
        if ((row.networkBinding && !bound(row.networkBinding)) || row.lane !== lane || row.stage !== 'broadcast-accepted' || row.observation !== 'native-read-visible'
          || !matchesApproval(row.approved, claim.requestHash, content)) return null;
        if (!isDeepStrictEqual(row.anchorReceipt, anchorReceipt)) receipts.push(row.anchorReceipt);
      } else {
        const r = row.receipt;
        // An inclusion beside a finished proof that these bytes never ran leaves two proofs that disagree.
        if (row.stage !== 'observed' || closedEnd({ ...row, stage: 'failed' }) !== null || !bound(row.networkBinding) || r.hash !== hash || r.nonce !== nonce
          || r.payer !== wallet || r.payee !== content.to || r.amount !== content.amount || r.network !== pins.network
          || r.chainIdentity !== pins.chainIdentity || r.blockHash !== anchorReceipt.blockRef.id
          || r.blockNumber !== Number(anchorReceipt.blockRef.height)) return null;
      }
    }
    const { records, signed: copies } = await readTransferHistory({ sourceCapability: { pins, journal: { entries: () => rows } },
      coordinates: { from: wallet }, fail });
    const hashes = new Set(copies.map(({ record }) => record.artifactHash));
    if (records.some(r => !hashes.has(r.artifactHash) || (r.kind === 'native' && r.operationId === operationId))) return null;
    const dispatch = createDispatch(records, signed, copies.find(({ transaction }) => transaction.hash === hash)?.record.artifactHash);
    if (!dispatch) return null;
    held ||= dispatch.held;
    sent ||= dispatch.sent;
    for (const { record, transaction } of copies) {
      const c = transaction.content;
      if (c.from !== wallet || !Number.isSafeInteger(c.nonce) || sha256Hex(Buffer.from(record.bytes, 'base64')) !== record.artifactHash) return null;
      if (ended.has(transaction.hash)) {
        if (record.pinVersion !== pins.pinVersion || !isDeepStrictEqual(transaction, ended.get(transaction.hash))
          || record.kind !== (c.type === 'native' ? 'native' : 'create')) return null;
        continue;
      }
      if (c.nonce < nonce && c.data?.[1]?.data?.jobId !== jobId) {
        const prior = intents.get(INTENT_PREFIX + transaction.hash);
        if (prior?.stage !== 'observed' || !isDeepStrictEqual(prior.signedTransaction, transaction)) return null;
        continue;
      }
      if (record.kind === 'native' || record.pinVersion !== pins.pinVersion || !isDeepStrictEqual(transaction, signed)) return null;
      history = true;
    }
  }
  // Records that only kept these bytes back cannot belong to an included CREATE.
  if (!history || (held && !sent) || !await verifyIssuedAgreement(walletConfig, p.walletAnchor, claim, signed, receipts, now)) return null;
  // A retried guarded refusal has already supplied its exact closed row.
  // Check that same key and the wallet again, without reopening Pay.
  const payment = unclaimed ?? (recheckWallet && closedKey?.payment);
  let decision;
  // The guard can stop after armPayment. Its exact row must agree with the
  // scan, and the wallet still has to prove nothing was signed below.
  if (unclaimed) await keyJournal.get(pendingKey);
  if (payment) {
    const payerNonce = nonceFromNode(await sourceNode(sourceCapability)('getAddressNonce', { address: wallet }));
    decision = await decideWalletRelease({ sourceCapability, signedLane, operation, payerNonce, keyJournal, ...payment });
    if (decision.proof !== 'nothing-signed') return null;
  }
  // Keep node reads outside the payer lane. Before handoff there is no
  // transfer to check, so confirm the complete wallet snapshot and relay.
  const confirm = async () => {
    if (recheckWallet && payment) {
      const current = await decideWalletRelease({ sourceCapability, signedLane, operation, earlier: decision, keyJournal, ...payment });
      if (current.proof !== 'nothing-signed') return false;
    }
    for (const [journal, rows] of snapshots) if (!isDeepStrictEqual(rows, await journal.entries())) return false;
    relay();
    return true;
  };
  if (!(recheckWallet ? await paymentJournalLock(sourceCapability.journal, nativeKey, confirm) : await confirm())) return null;
  if (!forPayment) return { agreementCreate: { status: 'on-chain', txHash: hash, nonce },
    payment: { status: closedKey || unclaimed ? 'proven-unsent' : 'never-issued' } };
  return { status: 'readback-only', noResend: true, records: [{ status: 'finalized', observation: 'native-read-visible',
    hash, operationId, purchaseId: operationId, wallet, jobId, nonce, agreementHash }] };
}

// Inspect only original signed CREATEs already retained by this source.
// Adapter reads authenticate the projection, transaction and inclusion block.
// No binding/readback lane is used: those lanes persist their observations.
export async function readIssuedArtifacts({sourceCapability,writer,jobId,unknownOnly=false,forPayment=false,issuance}) {
  if (forPayment || issuance) return issuance ? issuedOrder(sourceCapability, issuance, forPayment) : null;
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
const uncertainty = (operation) => (message, cause, details) => new OperationError('payment_recovery_uncertain', `the wallet's payment cannot be recovered from the journal: ${message}; this step wrote and sent nothing, and the payment may have been sent: do not pay again`,
  { operationId: operation.id, ...details }, cause === undefined ? undefined : { cause });

// Only a positive key closure can use this local check. A dispatch without its signed bytes is uncertain too.
export async function noPaymentCopy(sourceCapability, coordinates) {
  const fail = uncertainty({ id: coordinates.operationId });
  const { rows, laneMatches, intents } = await readTransferRows({ sourceCapability, coordinates, fail });
  const own = nativeTransferTerms(coordinates.payload.content);
  const uncertain = transaction => {
    if (!isTransaction(transaction)) return true;
    const { content } = transaction, terms = nativeTransferTerms(content);
    if (!terms) return content.type !== 'storageProgram';
    const from = nativeTransferTerms({ type: 'native', from: content.from }).payer;
    return (terms.payer === null || terms.payer === own.payer || from === own.payer)
      && (terms.nonce === null || terms.nonce === own.nonce);
  };
  if (laneMatches || intents.length || rows.some(([key, row]) => key.startsWith('devnet/native-') && uncertain(row?.signedTransaction))) return false;
  const { records, signed } = await readTransferHistory({ sourceCapability, coordinates, fail });
  const copies = new Set(signed.map(({ record }) => record.artifactHash));
  return records.every(record => copies.has(record.artifactHash))
    && !signed.some(({ transaction }) => uncertain(transaction) || paysHandoff(transaction.content, coordinates));
}

function validSignedTransfer(transaction, row, coordinates, domains, fail) {
  const { content, signature } = transaction;
  if (content.nonce !== coordinates.expectedNonce || sha256Hex(JSON.stringify(content)) !== row.hash
    || signature?.type !== 'ed25519' || !signedBySender(row, coordinates.from, signature.data, undefined, domains)) {
    throw fail('the saved payment signature is unreadable');
  }
}

function checkBindings(laneRow, intents, fail) {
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
async function readIssuedByHash(sourceCapability, coordinates, expectedHash, fail) {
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
  if (!isDeepStrictEqual(records.map(r => r.state), ['signed', 'confirm-started', 'confirm-acknowledged'])
      || records.some(r => r.pinVersion !== pins.pinVersion || r.kind !== 'native' || r.paidWrite !== true)
      || (reportedTxHash && reportedTxHash !== hash) || sha256Hex(JSON.stringify(content)) !== hash
      || tx.signature?.type !== 'ed25519' || !tx.signature.data || content.type !== 'native' || content.data?.[1]?.nativeOperation !== 'send'
      || !paysHandoff(content, coords) || await nativePayloadDigest(content) !== await nativePayloadDigest(payload.content)) return null;
  const reply = records[2].confirmation, reference = referenceBlockOf(reply);
  if (reference === null || reply.result !== 200 || reply.response.data.valid !== true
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

/**
 * findIssuedNativeTransfer({ sourceCapability, signedLane, operation, coordinates, events, expectedHash }) reads whether the
 * wallet issued the transfer a payment handoff saved. Resolves `{ status: 'issued', hash, signedTransaction, journalStage }` with
 * the stored intent row's own bytes, also for a send that was withheld at its last check. An exact hash lookup also reads signed
 * history and answers only for that hash. A lookup by number returns `{ status: 'none' }` when no row
 * names that transfer and `decideWalletRelease` proves that its signed bytes never left. Rejects
 * OperationError(payment_recovery_uncertain), with the real cause, for an unreadable journal, no unique match among issued hashes, a
 * malformed or other-pin row, a lane row with no intent row or that disagrees with it, and every doubt of that decision.
 */
// Only the reported payment's end reader can request one source readback before the strict comparison.
// the reported payment's end reader can resume a closing save.
export async function findIssuedNativeTransfer({ sourceCapability, signedLane, operation, coordinates, events, resumeClosing, expectedHash, recoverWithheld }) {
  const fail = uncertainty(operation), { pins } = sourceCapability;
  const checkSigned = operation.terms?.protocol?.partyCheck === 'two-sided';
  if (checkSigned && expectedHash !== undefined) {
    try { return await readIssuedByHash(sourceCapability, coordinates, expectedHash, fail); }
    catch (cause) {
      if (cause instanceof OperationError && cause.code === 'payment_recovery_uncertain') throw cause;
      throw fail('the saved transfer could not be read', cause);
    }
  }
  // A read of an already reported hash for its end cannot select a payment for settlement.
  const snapshot = coordinates.reportedTxHash && events === undefined
    ? await readTransferRows({ sourceCapability, coordinates, fail })
    : await (await readIssuedRows(sourceCapability, operation, coordinates, events)).forHandoff(recoverWithheld);
  const { laneRow, intents, laneMatches, match } = snapshot;
  if (checkSigned) checkBindings(laneRow, intents, fail);
  function checkSignature(hash) {
    if (!checkSigned) return;
    const intent = intents.find(([, row]) => row.hash === hash)?.[1];
    if (!intent) throw fail('the intent row is missing');
    if (intent.nonce !== coordinates.expectedNonce) throw fail('the saved payment binding is unreadable');
    validSignedTransfer(intent.signedTransaction, intent, coordinates, new Map(journalDomains.get(sourceCapability.journal)), fail);
  }
  if (match) {
    checkSignature(match.issued.hash);
    return match.issued;
  }
  if ([...intents.map(([, value]) => value), ...(laneMatches ? [laneRow] : [])].some((value) => !samePins(value.networkBinding, pins))) {
    throw fail('a row of this transfer was issued under another network or pin version; it is read back only');
  }
  const isProvenCopy = ([key, value]) => Boolean(coordinates.reportedTxHash) && value.hash !== coordinates.reportedTxHash
    && key === INTENT_PREFIX + value.hash && provenEnd(value, value.signedTransaction, pins, coordinates.expectedNonce);
  const live = intents.length > 1 && intents.some(([, value]) => value.hash === coordinates.reportedTxHash)
    ? intents.filter((entry) => !isProvenCopy(entry)) : intents;
  if (live.length > 1) throw fail('more than one issued transfer names this nonce');
  if (live.length === 0) {
    if (laneMatches) throw fail('the payer lane names this transfer with no intent row');
    if (recoverWithheld && !coordinates.reportedTxHash) {
      const signedTransaction = await confirmedOnly(sourceCapability, operation, coordinates, undefined, snapshot);
      if (signedTransaction) {
        if (checkSigned) validSignedTransfer(signedTransaction, { hash: signedTransaction.hash, networkBinding: pins }, coordinates, new Map(journalDomains.get(sourceCapability.journal)), fail);
        return { status: 'issued', hash: signedTransaction.hash, signedTransaction, journalStage: 'confirm-acknowledged' };
      }
    }
    await decideWalletRelease({ sourceCapability, signedLane, operation, coordinates, events });
    return { status: 'none' };
  }
  const [key, intent] = live[0], { hash } = intent;
  if (!TRANSFER_HASH.test(hash ?? '') || intent.signedTransaction.hash !== hash || key !== INTENT_PREFIX + hash) throw fail('the intent row is malformed');
  checkSignature(hash);
  const agrees = row => ['nonce', 'networkBinding', 'closing', 'failure'].every(key => isDeepStrictEqual(laneRow[key], row[key]))
    && JSON.stringify(laneRow.signedTransaction) === JSON.stringify(row.signedTransaction);
  if (laneRow?.hash === hash) {
    if (!agrees(intent)) {
      if (!resumeClosing || hash !== coordinates.reportedTxHash || !interruptedClose(laneRow, intent, pins, coordinates.expectedNonce))
        throw fail('the lane and intent rows of this transfer differ');
      await resumeClosing({ laneRow, intent });
      return findIssuedNativeTransfer({ sourceCapability, signedLane, operation, coordinates, events });
    }
  } else if (laneRow && !(laneRow.nonce > coordinates.expectedNonce)) {
    const laneEnded = intents.some((entry) => isProvenCopy(entry) && entry[1].hash === laneRow.hash
      && provenEnd(laneRow, laneRow.signedTransaction, pins, coordinates.expectedNonce)
      && agrees(entry[1]));
    if (!laneEnded && intent.closing && (hash === coordinates.reportedTxHash || (recoverWithheld && !coordinates.reportedTxHash))
      && await confirmedOnly(sourceCapability, operation, coordinates, intent, snapshot))
      return { status: 'issued', hash, signedTransaction: intent.signedTransaction, journalStage: 'confirm-acknowledged' };
    if (!laneEnded) throw fail('the payer lane names another transfer at or below this nonce');
  }
  return { status: 'issued', hash, signedTransaction: intent.signedTransaction, journalStage: intent.stage };
}

/**
 * endedKeptPayments({ sourceCapability, operation, coordinates, other }) reads back every signed payment that the source's journal keeps for
 * a handoff, and resolves their hashes once the source proves of each that it can never run. Resolves null while it keeps none, so
 * that no hash is known, or while one is not proven. `other`, the transaction that holds the handoff's account number, is not one of
 * them and proves nothing about them. Rejects OperationError(payment_recovery_uncertain) for a journal that cannot be read whole.
 */
export async function endedKeptPayments({ sourceCapability, operation, coordinates, other }) {
  const fail = uncertainty(operation), reader = paymentJournalReader(sourceCapability);
  const { laneRow, intents, laneMatches } = await readTransferRows({ sourceCapability: reader, coordinates, fail });
  const { signed } = await readTransferHistory({ sourceCapability: reader, coordinates, fail });
  const rows = [...intents.map(([, value]) => value), ...(laneMatches ? [laneRow] : [])];
  const copies = signed.filter(({ transaction }) => paysHandoff(transaction.content, coordinates));
  const hashes = new Set([...rows.map(({ hash }) => hash), ...copies.map(({ transaction }) => transaction.hash)]);
  hashes.delete(other);
  for (const hash of hashes) {
    if (!TRANSFER_HASH.test(hash ?? '')) throw fail('a kept payment names no hash');
    let end;
    try { end = await sourceCapability.binding({ phase: 'readback', address: coordinates.from, hash }); }
    catch (error) {
      // A dispatch copy can precede its intent. Only this hash's positive proof can end it.
      if (['not_issued', 'upstream_unavailable', 'network_binding_unavailable'].includes(error?.code)) return null;
      throw error;
    }
    if (end?.hash !== hash || end.disposition !== 'failed' || end.resolved !== true || end.neverExecuted !== true) return null;
  }
  return hashes.size > 0 ? [...hashes] : null;
}

// Local evidence for a refused handoff only. The caller must separately prove
// refusal and a different confirmed write at this nonce before ending anything.
// Never use the absence of a kept hash as a successful endedKeptPayments read.
export async function refusedPaymentProof({ sourceCapability, signedLane, operation, coordinates, events, onUnsigned }) {
  const terms = operation?.terms;
  if (terms?.protocol?.partyCheck !== 'two-sided' || operation.kind !== 'purchase'
    || !operation.id || coordinates?.operationId !== operation.id || coordinates.kind !== 'dem-transfer'
    || !['payment_handoff', 'payment_uncertain'].includes(operation.status)
    || contentHash(terms) !== operation.termsHash || !isRecord(operation.state?.protocol)) return null;

  const { network, from, nonceFence, expectedNonce, payload, payloadHash } = coordinates;
  const { pins, transportBinding } = sourceCapability;
  const transfer = nativeTransferTerms(payload?.content);
  if (!transfer?.payer || !transfer.to || !transfer.amountOs || transfer.payer !== from || payload.content.from !== from
    || from !== terms.buyer?.wallet || transfer.to !== coordinates.target || transfer.to !== terms.seller?.payee
    || transfer.amountOs !== coordinates.amountOs || transfer.amountOs !== terms.price?.amountOs
    || !Number.isSafeInteger(nonceFence) || nonceFence < 0 || !Number.isSafeInteger(expectedNonce)
    || expectedNonce !== nonceFence + 1 || payload.content.nonce !== expectedNonce
    || payloadHash !== sha256Hex(canonicalize(payload)) || network !== pins.network || network !== terms.network
    || terms.domain?.chainIdentity !== pins.chainIdentity || canonicalize(terms.protocol.transportBinding) !== canonicalize(transportBinding)) return null;
  if (!Array.isArray(events) || !events.every((event, index) => event?.seq === index + 1 && isRecord(event.data))) return null;
  const [handoff, ...more] = events.filter(event => event.type === 'payment_handoff');
  if (!handoff || more.length || handoff.data.payloadHash !== payloadHash || handoff.data.nonceFence !== nonceFence
    || handoff.data.expectedNonce !== expectedNonce || purchaseShowsPayment(coordinates, events)
    || events.some(({ data }) => data.usedNonce > nonceFence)) return null;

  const fail = uncertainty(operation);
  // A relay can sign outside this journal, even if its reader currently says unsigned.
  if (typeof sourceCapability.rpc !== 'function' || signedLane !== undefined) throw fail('the source does not send this payment alone');
  // Take both locks in the sender's order. The final synchronous cancellation must run before either unlocks.
  const { journal } = sourceCapability, { lane, key } = paymentLane(sourceCapability, payload.content);
  return paymentJournalLock(journal, lane, () => paymentJournalLock(journal, key, async () => {
    await checkRefusedRows({ sourceCapability, operation, coordinates, transfer, key, fail });
    if (onUnsigned?.() === false) return null;
    return { proof: 'nothing-signed' };
  }));
}

async function checkRefusedRows({ sourceCapability, operation, coordinates, transfer, key, fail }) {
  const { pins, journal } = sourceCapability, { from, payload } = coordinates;
  await assertUnclaimed({ sourceCapability, coordinates, fail });
  const { rows, intents, laneMatches } = await readTransferRows({ sourceCapability: paymentJournalReader(sourceCapability), coordinates, fail });
  if (intents.length || laneMatches) throw fail('a journal row names this transfer');
  // Expiry ends the lease, but cannot prove that the key went unused.
  const claimKey = transferClaimsKey(pins, from);
  let claims;
  try { claims = retainedTransferClaims(rows.find(([key]) => key === claimKey)?.[1]); }
  catch (cause) { throw fail('the transfer claims are unreadable', cause); }
  const digest = await nativePayloadDigest(payload.content);
  if (claims.some(c => c.payloadDigest === digest || (c.nonce === transfer.nonce && c.to === transfer.to
    && c.amountOs === transfer.amountOs))) throw fail('the source retained a claim on this transfer');
  const unreadable = content => {
    const payer = nativeTransferTerms({ type: 'native', from: content?.from }).payer;
    if (!payer || nodeProjectedNonce(content.nonce) === null) return true;
    if (content.type === 'storageProgram') return content.data?.[0] !== 'storageProgram';
    const terms = nativeTransferTerms(content);
    return terms?.payer !== payer || !terms.to || !terms.amountOs || content.data[1].nativeOperation !== 'send';
  };
  const lane = nativeWalletLaneKey(pins, from);
  if (rows.some(([key, row]) => (key === lane || key.startsWith(INTENT_PREFIX))
    && unreadable(row.signedTransaction.content))) throw fail('a retained write is unreadable');
  const snapshot = { pins, journal: { entries: () => rows } };
  const { records, signed } = await readTransferHistory({ sourceCapability: snapshot, coordinates, fail });
  const copies = new Set(signed.map(({ record }) => record.artifactHash));
  if (records.some(record => !copies.has(record.artifactHash))) throw fail('a dispatch has no signed record');
  if (signed.some(({ record, transaction }) => sha256Hex(Buffer.from(record.bytes, 'base64')) !== record.artifactHash
    || unreadable(transaction.content) || paysHandoff(transaction.content, coordinates))) throw fail('a signed record may carry this transfer');
  await assertKeyUncalled({ sourceCapability, operation, coordinates, rows, fail });
  await assertUnclaimed({ sourceCapability, coordinates, fail });
  if (!isDeepStrictEqual(await journal.get(key), rows.find(([name]) => name === key)?.[1])) throw fail('the payment key changed');
}

/**
 * decideWalletRelease({ sourceCapability, signedLane, operation, coordinates, events, payerNonce, earlier }) decides whether the
 * signed bytes of a native payment handed to the buyer's wallet provably never left this process, which alone may free that
 * wallet, and says by which proof. The recheck, the wallet's report and a cancel, before its locks and again under the payer's
 * lane lock, all ask it. Resolves `{ proof: 'nothing-signed' }` when nothing in the source's journal signed or claimed the
 * payment and its own key row shows no open key call, or `{ proof: 'signed-never-released', hash }` when exactly one signed
 * transaction carries it, that transaction's whole history is `signed`, or `signed` and `signed-held`, and the node has neither
 * used the payer nonce nor seen the hash. Rejects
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
export async function decideWalletRelease({ sourceCapability, signedLane, operation, coordinates, events, payerNonce, earlier, closing, keyJournal }) {
  const fail = uncertainty(operation), { from, nonceFence, expectedNonce } = coordinates;
  const reported = purchaseShowsPayment(coordinates, events);
  if (reported && !closing?.report) throw fail('the purchase\'s own records show a sign of a payment');
  // The caller keeps a used number it could not decide about as `usedNonce`: an older answer of the node, or none, decides nothing after it.
  if (!(payerNonce > nonceFence) && usedOnRecord(coordinates, events)) throw fail('the payer nonce was read as used before');
  const judgeNonce = () => { if (payerNonce !== undefined) assertNonceUnused(payerNonce, nonceFence, fail); };
  if (!closing) judgeNonce();
  const begun = readRelayLane({ sourceCapability, signedLane, operation, fail, closing }) === 'signed';
  if (reported && !begun) throw fail('the payment needs a confirmed relay close');
  if (closing) judgeNonce();
  if (earlier && begun !== (earlier.proof === CLOSE_REQUIRED)) throw fail('the relay reader changed its answer between the two passes');
  const toClose = begun ? paymentToClose({ sourceCapability, operation, coordinates, events, ...closing }) : null;
  await assertUnclaimed({ sourceCapability, coordinates, fail });
  // An issuance read passes the journal that also checks its payment key rows (agreeingKeyRows).
  const journal = keyJournal ?? sourceCapability.journal, reader = paymentJournalReader({ pins: sourceCapability.pins, journal });
  const { rows, intents, laneMatches } = await readTransferRows({ sourceCapability: reader, coordinates, fail });
  if (intents.length || laneMatches) throw fail('a journal row names this transfer');
  if (payerNonce !== undefined && payerWriteUnread(rows, from, expectedNonce)) throw fail('another write of this payer is not read back yet');
  const { records, signed: transactions } = await readTransferHistory({ sourceCapability: reader, coordinates, fail });
  if (reported && !await confirmedOtherReport(closing.report, rows, sourceCapability.pins, coordinates, records, transactions)) throw fail('the reported transfer needs confirmation');
  const signed = transactions.filter(({ transaction }) => paysHandoff(transaction.content, coordinates));
  if (toClose && signed.length) throw fail('a signed record carries this transfer');
  if (signed.length === 0) {
    await assertKeyUncalled({ sourceCapability, journal, operation, coordinates, rows, earlier, fail });
    return toClose ?? { proof: 'nothing-signed' };
  }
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
export function paymentToClose({ sourceCapability, operation, coordinates, events, approval, original, report }) {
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
  need(report || !purchaseShowsPayment(coordinates, events), 'the payment history needs confirmation');
  return { proof: CLOSE_REQUIRED, status, ...(report && { report }), identity: { operationId, accountId, payer, network, chainIdentity, payloadHash, nonceFence } };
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
  try { nonce = nonceFromNode(await node('getAddressNonce', { address: coordinates.from })); } catch (cause) { throw fail('the payer nonce could not be read', cause, { nodeUnread: true }); }
  assertNonceUnused(nonce, coordinates.nonceFence, fail);
  try { status = await node('getTransactionStatus', { hash }); } catch (cause) { throw fail('the transaction status could not be read', cause, { nodeUnread: true }); }
  // Only exactly {state:'unknown'} is the node's absent answer.
  if (status?.state !== 'unknown' || Object.keys(status).length !== 1) throw fail('the node does not answer that it never saw the signed transaction');
}

// A called key can have signed bytes that no record names, so the payment's own key row decides. The second pass runs under the payer's
// lane lock and reads the row under its key lock, in the order a send takes both.
async function assertKeyUncalled({ sourceCapability, journal, operation, coordinates, rows, earlier, fail }) {
  const { payload } = coordinates, key = paymentLane(sourceCapability, payload.content)?.key;
  if (!key) throw fail('the saved payment names no readable transfer');
  let row = rows.find(([name]) => name === key)?.[1];
  if (earlier) {
    try { row = await paymentJournalLock(journal, key, () => paymentJournalCall(() => journal.get(key))); }
    catch (cause) { throw fail('the payment key record could not be read', cause); }
  }
  const state = paymentKeyState(row, operation, payload);
  if (state === 'called') throw fail('the payment key was called and nothing proves that its signature can never run', undefined, { keyCalled: true });
  if (state !== 'uncalled') throw fail('the payment key record does not show whether the key was called');
}

// Refuses while the source, in any process on its journal, holds a claim on the transfer.
async function assertUnclaimed({ sourceCapability, coordinates, fail }) {
  let claimed;
  try { claimed = await sourceCapability.nativeTransferClaimed(coordinates.from, coordinates.payload); } catch (cause) { throw fail('the claim read failed', cause); }
  if (claimed !== null) throw fail('the source holds a claim on this transfer', undefined, { claimed });
}

/**
 * Whether `hash` names a proven transaction on this source that used `coordinates.expectedNonce` of `coordinates.from`
 * and is not a payment of `coordinates` (same recipient and amount by its signed content). Any missing, unreadable,
 * unconfirmed, unproven or possibly matching transaction answers false.
 */
export async function isNonPayingConsumer(sourceCapability, coordinates, hash, { original, why } = {}) {
  const { from, expectedNonce, reportedTxHash, target, amountOs } = coordinates ?? {};
  if (typeof hash !== 'string' || !TRANSFER_HASH.test(hash) || hash === reportedTxHash) return false;
  const { pins, journal } = sourceCapability;
  try {
    const laneKey = nativeWalletLaneKey(pins, from);
    const [heldIntent, laneRow, otherIntent] = await Promise.all([
      journal.get(INTENT_PREFIX + reportedTxHash),
      journal.get(laneKey),
      journal.get(INTENT_PREFIX + hash),
    ]);
    const held = heldIntent?.signedTransaction ?? (laneRow?.hash === reportedTxHash ? laneRow.signedTransaction : undefined);
    if (!isTransaction(held) || held.hash !== reportedTxHash || held.content.nonce !== expectedNonce) return false;
    if (original && (!isDeepStrictEqual(heldIntent, original) || original.hash !== reportedTxHash
      || original.nonce !== expectedNonce || !samePins(original.networkBinding, pins)
      || original.failure?.supersededByHash !== hash || (laneRow?.hash === reportedTxHash
        && (!samePins(laneRow.networkBinding, pins) || !isDeepStrictEqual(laneRow.signedTransaction, held))))) return false;
    const node = sourceNode(sourceCapability);
    const status = await node('getTransactionStatus', { hash });
    const committed = decodeDemosCommittedInclusion(status);
    if (committed?.state !== 'committed' || (activeRig() && !committedRigInclusion(status, committed.blockNumber))) return false;
    const tx = await node('getTxByHash', { hash });
    if (tx?.hash !== hash || tx.status !== 'confirmed' || tx.blockNumber !== committed.blockNumber) return false;
    const block = await node('getBlockByNumber', { blockNumber: committed.blockNumber });
    if (!includedInBlock(block, hash, committed.blockNumber) || includedInBlock(block, reportedTxHash, committed.blockNumber)) return false;
    const used = await provenUsedNumberContent({
      transaction: tx, hash, blockNumber: block.number, held, address: from, pins,
      // Both readers require the original payment's own proof before cancellation.
      historical: Boolean(original && status.resultCommittedInBlock === block.number + 1), why,
      rows: [otherIntent, laneRow?.hash === hash ? laneRow : undefined],
      readNetworkInfo: () => node('getNetworkInfo', {}),
    });
    if (!used || (activeRig() && !usedAccountNumber({ hash, status, body: { ...tx, content: used }, address: from, nonce: expectedNonce, pins }))) return false;
    const paid = nativeTransferTerms(used);
    const payer = paid ? paid.payer : used.from;
    if (payer !== from || nodeProjectedNonce(used.nonce) !== expectedNonce) return false;
    return !(paid && (!paid.to || !paid.amountOs || !target || !amountOs || (paid.to === target && paid.amountOs === amountOs)));
  } catch { return false; }
}

// Read the exact failure first. Readback can update the intent that names the consumer.
export async function readFailedPaymentEnd(source, address, coords, why, { keepUsed } = {}) {
  const { reportedTxHash: hash, nonceFence: failedNonceFence } = coords;
  const result = await source.binding({ phase: 'readback', address, hash, failedNonceFence, ...(keepUsed && { keepUsed }) });
  if (result?.disposition !== 'failed' || result.hash !== hash || result.resolved !== true) return null;
  if (result.usedByFailure !== true && result.neverExecuted !== true) return null;
  const consumer = result.consumedByHash;
  if (consumer === undefined) return result;
  let original;
  try { original = await source.journal.get(INTENT_PREFIX + hash); } catch { return null; }
  if (!original || !await isNonPayingConsumer(source, coords, consumer, { original, why })) return null;
  return { ...result, provenConsumer: consumer };
}

// Called by cancelNativeTransfer under the payer's lane lock after readback proves the reported transfer ended.
// A named transaction is checked before the lock. The journal must still name it when we decide.
export async function unissuedAfterPaymentEnd(sourceCapability, operation, coordinates, { usedByFailure, neverExecuted, consumedByHash, provenConsumer, single }) {
  const { from, expectedNonce, reportedTxHash } = coordinates;
  if (from !== operation.terms.buyer.wallet || (usedByFailure !== true && neverExecuted !== true)) return false;
  const fail = uncertainty(operation), { pins } = sourceCapability;
  try {
    const { rows, intents, laneRow } = await readTransferRows({ sourceCapability, coordinates, fail });
    if (single && laneRow && !earlierPayment(rows, laneRow, coordinates, pins, reportedTxHash, operation)) return false;
    if (payerWriteUnread(rows, from, expectedNonce, single && laneRow)) return false;
    const own = intents.find(([key]) => key === INTENT_PREFIX + reportedTxHash)?.[1];
    if (consumedByHash !== undefined && (typeof consumedByHash !== 'string' || !TRANSFER_HASH.test(consumedByHash)
        || consumedByHash === reportedTxHash || provenConsumer !== consumedByHash)) return false;
    const matches = row => row?.stage === 'failed' && row.hash === reportedTxHash && row.nonce === expectedNonce
      && row.signedTransaction.hash === reportedTxHash && samePins(row.networkBinding, pins)
      && row.failure?.supersededByHash === consumedByHash
      && (consumedByHash !== undefined || provenEnd(row, row.signedTransaction, pins, expectedNonce));
    if (!matches(own) || (laneRow?.hash === reportedTxHash
        && (!matches(laneRow) || canonicalize(laneRow.signedTransaction) !== canonicalize(own.signedTransaction)))) return false;
    for (const [key, row] of intents) {
      if (row !== own && (key !== INTENT_PREFIX + row.hash || !provenEnd(row, row.signedTransaction, pins, expectedNonce))) return false;
    }
    const history = await readTransferHistory({ sourceCapability, coordinates, fail });
    if (signedTransfersEnded(history, rows, pins, coordinates)) return true;
    if (consumedByHash !== undefined || !provedFailure(own) || !own.failure.usedByFailure) return false;
    // A readback of a retained end can return only neverExecuted. The saved failure must still agree with its bytes and lane.
    if (usedByFailure !== true && (usedByFailure !== undefined || sha256Hex(JSON.stringify(own.signedTransaction.content)) !== reportedTxHash
        || (laneRow?.hash === reportedTxHash && !isDeepStrictEqual(laneRow.failure, own.failure)))) return false;
    const cancellations = retainedCancellations(new Map(rows).get(cancelledPaymentsKey(pins, from))), cancelled = new Set();
    for (const { record, transaction } of history.signed) {
      if (await cancelledAtNumber({ records: history.records, record, transaction, pins, payment: own.signedTransaction,
        termsOf: nativeTransferTerms, cancellations, operationId: operation.id })) cancelled.add(record);
    }
    const signed = history.signed.filter(({ record }) => !cancelled.has(record));
    return signedTransfersEnded({ records: history.records, signed }, rows, pins, coordinates);
  } catch { return false; }
}

// Has the source read back every other native transfer that the payer signed at the payment's number, so that each gets a proof of its own end.
// Only the payment's readback calls it, with no lock held: a cancellation reads just the rows. Answers whether each of them has its own proof.
// One that cannot be read back has not ended, and an unreadable history rejects.
export async function readBackOtherSigned(sourceCapability, operation, coordinates) {
  const { from: address, expectedNonce, reportedTxHash } = coordinates, { journal, pins } = sourceCapability;
  const { signed } = await readTransferHistory({ sourceCapability, coordinates, fail: uncertainty(operation) });
  let ended = true;
  for (const [hash, transaction] of new Map(signed.map((entry) => [entry.transaction.hash, entry.transaction]))) {
    const { type, from, nonce } = transaction.content;
    if (hash === reportedTxHash || type !== 'native' || from !== address || nodeProjectedNonce(nonce) !== expectedNonce) continue;
    const proven = async () => provenEnd(await journal.get(INTENT_PREFIX + hash), transaction, pins, expectedNonce);
    if (await proven()) continue;
    const result = await sourceCapability.binding({ phase: 'readback', address, hash }).catch(() => null);
    // When the earlier payment is included, keep reading the broadcast by its own hash. Neither proves the other's end.
    if (result?.disposition === 'included' && result.receipt?.hash === hash && paysHandoff(transaction.content, coordinates)) {
      await sourceCapability.binding({ phase: 'readback', address, hash: reportedTxHash });
    }
    ended = await proven() && ended;
  }
  return ended;
}

// The payer lane's dispatch `records` in commit order, and each `signed` record with its decoded transaction.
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
  return { records, signed };
}
