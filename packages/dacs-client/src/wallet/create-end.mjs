import { savedWindowBuild } from '@kynesyslabs/dacs/substrate';
import { sha256Hex } from '@kynesyslabs/dacs';
import { lastRunBlock } from './reference-block-window.mjs';

const height = n => Number.isSafeInteger(n) && n >= 0;
const hashOf = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

// A legacy call holds its destination, also when its reference block was not saved. A damaged numbered call still holds its number.
export function destinationOnly(row) {
  return row?.stage === 'key-called' && hashOf(row.hash) && !Object.hasOwn(row, 'nonce')
    && !Object.hasOwn(row, 'contentJson') && row.requestId && hashOf(row.requestHash)
    && (!Object.hasOwn(row, 'referenceBlock') || height(row.referenceBlock));
}

const confirmed = block => height(block?.number) && hashOf(block.hash);

// An end is final once it was proven and saved with both fork facts. Without them it was never proven completely, so it holds.
export const savedForks = closing => height(closing?.forks?.l2psSettlement) && typeof closing.forks.referenceBlockRoom10 === 'boolean';

export const provedFailure = ({ failure, nonce }) => height(nonce) && nonce > 0
  && height(failure?.blockNumber) && hashOf(failure.blockHash)
  && failure.nonceFence === nonce - 1 && typeof failure.usedByFailure === 'boolean';

const agreement = signed => signed?.content?.data?.[1]?.metadata?.artifactKind === 'Agreement';

function matchesStorageWrite(row, pins, signed) {
  if (row?.stage !== 'failed' || row.receipt || !pins || !hashOf(signed?.hash)) return false;
  const { content, hash } = signed, { nonce } = row;
  return row.hash === hash && height(nonce) && nonce > 0 && content?.nonce === nonce && content.type === 'storageProgram'
    && content.network === pins.network && content.chainIdentity === pins.chainIdentity
    && ['network', 'chainIdentity', 'pinVersion'].every(key => row.networkBinding?.[key] === pins[key])
    && sha256Hex(JSON.stringify(content)) === hash && JSON.stringify(row.signedTransaction) === JSON.stringify(signed);
}

export function fullWindow(row, signed) {
  if (Object.hasOwn(row, 'storageWriteReferenceBlock') && !height(row.storageWriteReferenceBlock)) return false;
  const last = lastRunBlock(signed.content.reference_block, row.storageWriteReferenceBlock);
  return height(last) && savedWindowBuild(row.closing?.build) && savedForks(row.closing) && confirmed(row.closing?.block) && row.closing.block.number >= last;
}

// Key retirement proves only the call whose exact content it retained. A signed
// write needs its own intent, including the closing block for an unused number.
export function provedCreateEnd(row, pins, signed = row?.signedTransaction) {
  const { block, proof } = row?.closing ?? {};
  if (!savedForks(row?.closing)) return false;
  if (pins === undefined && row?.stage === 'key-called') {
    const last = lastRunBlock(row.referenceBlock);
    if (!hashOf(row.requestHash) || typeof row.requestId !== 'string' || !row.requestId
      || !height(last) || !savedWindowBuild(row.closing?.build) || !confirmed(block) || block.number < last || !height(row.nonce) || !row.nonce
      || typeof row.contentJson !== 'string' || sha256Hex(row.contentJson) !== row.hash
      || proof?.sameLogicalAddress !== false || proof.numberUsedBy !== null) return false;
    try {
      const content = JSON.parse(row.contentJson);
      return content.reference_block === row.referenceBlock && content.nonce === row.nonce;
    } catch { return false; }
  }
  if (!agreement(signed) || !matchesStorageWrite(row, pins, signed) || !provedFailure(row)) return false;
  if (row.failure.usedByFailure === true) return block === null || (savedWindowBuild(row.closing?.build) && confirmed(block));
  return fullWindow(row, signed);
}

// A lane can have moved on. Match the bytes against the transport's durable
// intent, never just a stage, a hash in another lane or a missing journal row.
export async function endedWrite(source, signed, record) {
  if (!agreement(signed) || signed.content.type !== 'storageProgram' || !hashOf(signed.hash)) return false;
  if (record && (record.pinVersion !== source.pins.pinVersion
    || sha256Hex(Buffer.from(record.bytes, 'base64')) !== record.artifactHash)) return false;
  const intent = await source.journal.get('devnet/native-transfer/' + signed.hash);
  return provedCreateEnd(intent, source.pins, signed) || retired(intent, source.pins, signed);
}

// A key call can also be backed by the transport's retirement of signed
// bytes that never ran. That proof names the closing block.
export function endedCall(call, intent, pins) {
  if (!intent || intent.hash !== call.hash || intent.nonce !== call.nonce || intent.networkBinding?.network !== pins.network
    || intent.networkBinding.chainIdentity !== pins.chainIdentity || intent.stage !== 'failed') return false;
  if (!provedCreateEnd(intent, pins) && !retired(intent, pins)) return false;
  const { content } = intent.signedTransaction;
  return (!Object.hasOwn(call, 'contentJson') || call.contentJson === JSON.stringify(content))
    && (!Object.hasOwn(call, 'referenceBlock') || call.referenceBlock === content.reference_block);
}

const closedRow = ({ failure, closing }) => closing && height(failure?.blockNumber) && failure.usedByFailure === undefined && failure.blockHash === undefined;
const retired = (row, pins, signed = row?.signedTransaction) => matchesStorageWrite(row, pins, signed)
  && Boolean(closedRow(row)) && row.failure.supersededByHash === undefined && fullWindow(row, signed)
  && row.closing.block.number === row.failure.blockNumber && row.failure.nonceFence === row.nonce - 1;

// A failed Agreement still holds its native lane without a decision. A
// withheld broadcast and retirement before execution have their own proofs.
export function unprovenCreate(row, pins = row?.networkBinding, signed = row?.signedTransaction) {
  return row?.stage === 'failed' && agreement(signed)
    && row.failure?.withheld !== true && row.failure?.unsent !== true && !retired(row, pins, signed) && !provedCreateEnd(row, pins, signed);
}
