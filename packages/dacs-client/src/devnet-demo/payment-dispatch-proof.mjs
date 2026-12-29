// Read the effect records from the same journal snapshot as the payment intents.
import { isDeepStrictEqual } from 'node:util';
import { sha256Hex } from '@kynesyslabs/dacs';
import { decodeSignedTransaction } from '../wallet/devnet-native-transport.mjs';
import { createEffectHistory, nativeWalletLaneKey, operationMetadata } from '../wallet/effect-history.mjs';
import { classifyDispatchHistory, closedEnd, completePaymentPasses, highestConfirmation, provenEnd, referenceBlockOf, stoppedAtItsRows, withheldRow } from '../wallet/native-dispatch-history.mjs';
import { lastRunBlock } from '../wallet/reference-block-window.mjs';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } from '../wallet/storage-write-fate.mjs';

function withheld(row) {
  if (row.closing === undefined) return withheldRow(row);
  // A finished closing records the proven block and nonce fence in place of the temporary marker.
  const block = row.closing?.block;
  return closedEnd(row) !== null && row.closing?.stage === undefined
    && Number.isSafeInteger(block?.number) && block.number >= 0 && typeof block.hash === 'string' && /^[a-f0-9]{64}$/.test(block.hash)
    && isDeepStrictEqual(row.failure, { blockNumber: block.number, nonceFence: row.nonce - 1 });
}

// Each operation and transaction hash must name just one artifact on this lane.
// Read every signed pass before using its records as evidence for a payment.
export function laneArtifacts(records, address) {
  const artifacts = new Map(), operations = new Map(), hashes = new Map();
  for (const record of records) {
    const { artifactHash, operationId, passId, state, bytes } = record;
    if (typeof operationId !== 'string' || !operationId) return null;
    if (operations.has(operationId) && operations.get(operationId) !== artifactHash) return null;
    operations.set(operationId, artifactHash);
    if (!artifacts.has(artifactHash)) artifacts.set(artifactHash, { records: [], passes: new Map() });
    const artifact = artifacts.get(artifactHash);
    if (state === 'signed') {
      const tx = decodeSignedTransaction(bytes);
      const text = JSON.stringify(tx);
      if (Buffer.from(text).toString('base64') !== bytes || sha256Hex(text) !== artifactHash
        || tx?.content?.from !== address || !Number.isSafeInteger(tx.content.nonce) || typeof tx.hash !== 'string' || !/^[a-f0-9]{64}$/.test(tx.hash)) return null;
      if (hashes.has(tx.hash) && hashes.get(tx.hash) !== artifactHash) return null;
      hashes.set(tx.hash, artifactHash);
      if (artifact.passes.has(passId)) return null;
      artifact.passes.set(passId, operationMetadata(record));
    } else if (!isDeepStrictEqual(artifact.passes.get(passId), operationMetadata(record))) return null;
    artifact.records.push(record);
  }
  return artifacts;
}

async function paymentArtifacts(rows, pins, address) {
  const lane = nativeWalletLaneKey(pins, address);
  const history = createEffectHistory({ journal: { entries: () => rows } });
  return laneArtifacts(await history.readLane({ lane }), address);
}

// finishUnsent saved the intent but stopped before updating the lane. A later
// attempt can leave an older withheld intent next to a new started lane.
export async function interruptedWithhold({ rows, intents, laneRow, laneMatches }, pins, address) {
  if (!laneMatches || intents.length !== 1 || laneRow.stage !== 'broadcast-started'
    || laneRow.failure !== undefined || laneRow.closing !== undefined) return null;
  const intent = intents[0][1];
  if (!isDeepStrictEqual(intent, { ...laneRow, stage: 'failed', failure: { withheld: true } })
    || JSON.stringify(intent.signedTransaction) !== JSON.stringify(laneRow.signedTransaction)
    || sha256Hex(JSON.stringify(intent.signedTransaction.content)) !== intent.hash) return null;
  const artifacts = await paymentArtifacts(rows, pins, address);
  const records = artifacts?.get(sha256Hex(JSON.stringify(intent.signedTransaction)))?.records;
  if (records?.at(-1)?.state !== 'dispatch-withheld' || records.filter(record => record.state === 'dispatch-started').length !== 1
    || !pins.pinVersion
    || records.some(record => record.pinVersion !== pins.pinVersion) || !stoppedAtItsRows(records)) return null;
  return { laneRow, intent };
}

// A saved window proof counts, whatever the last dispatch record is, only if the live proof
// could have closed this hash at that block. A later pass may name a lower height.
function coversWindow(row, laneRow, records, confirmed) {
  for (const { state, confirmation } of records) {
    if (state === 'confirm-acknowledged' && (!confirmed(confirmation) || referenceBlockOf(confirmation) === null)) return false;
  }
  const highest = highestConfirmation(records);
  const saved = row.storageWriteReferenceBlock;
  if (highest === null || saved !== laneRow.storageWriteReferenceBlock || (saved !== undefined && saved !== highest)) return false;
  const last = lastRunBlock(row.signedTransaction.content.reference_block, highest);
  const closing = row.closing.block.number;
  return last !== null && closing >= last
    && Number.isSafeInteger(closing + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS);
}

export async function withheldPayments({ rows, intents, laneRow }, pins, address) {
  const proofs = new Map();
  const broadcastEnded = row => row.hash === laneRow?.hash && ['broadcast-started', 'broadcast-answered'].includes(row.closing?.stage)
    && provenEnd(row, row.signedTransaction, pins, row.nonce) && provenEnd(laneRow, row.signedTransaction, pins, row.nonce);
  if (!intents.some(([, row]) => withheld(row) || broadcastEnded(row))) return proofs;
  const artifacts = await paymentArtifacts(rows, pins, address);
  if (!artifacts) return proofs;
  for (const [, row] of intents) {
    const ended = broadcastEnded(row);
    if (!ended && (!withheld(row) || (laneRow?.hash === row.hash && !withheld(laneRow)))) continue;
    const text = JSON.stringify(row.signedTransaction);
    const records = artifacts.get(sha256Hex(text))?.records;
    if (!records || !pins.pinVersion || records.some(record => record.pinVersion !== pins.pinVersion)) continue;
    // A broadcast needs both its own completed proof and its signed confirmation history.
    if (ended) {
      const confirmed = reply => reply?.result === 200 && reply.response?.data?.valid === true
        && JSON.stringify(reply.response.data.transaction) === text;
      if (!coversWindow(row, laneRow, records, confirmed)
        || !completePaymentPasses(records, confirmed, row.closing.stage)) continue;
    } else if (!stoppedAtItsRows(records) || classifyDispatchHistory(records).status !== 'never-transmitted') continue;
    const bytes = Buffer.from(text).toString('base64');
    if (records.every(record => record.state !== 'signed' || record.bytes === bytes)) proofs.set(row.hash, records);
  }
  return proofs;
}
