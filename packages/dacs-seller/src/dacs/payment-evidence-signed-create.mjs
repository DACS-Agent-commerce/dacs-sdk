import { canonicalize, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { activeRig } from '@kynesyslabs/dacs/rig';
import { addressForClaim } from './demos-claims.mjs';
import { WRITE_FEE_CEILING_OS } from './effect-boundary.mjs';
import { verifyTransactionSignature } from './transaction-signature.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from './wallet-transactions.mjs';

// Bounds on what signCreate answers before it is kept.
export const MAX_SIGNED_TRANSACTION_BYTES = 1024 * 1024;
export const TX_HASH = /^[0-9a-f]{64}$/;
// demosdk encodes Ed25519 signatures as 0x followed by lower-case hex.
const SIGNATURE = /^0x[0-9a-f]{128}$/;
// The members the signer may leave on a storage CREATE: the SDK's own, and the source binding the SR-2 readback asks for.
const CONTENT_MEMBERS = new Set(['type', 'from', 'from_ed25519_address', 'to', 'amount', 'data', 'nonce', 'timestamp', 'transaction_fee', 'gcr_edits', 'reference_block', 'network', 'chainIdentity']);
const OPERATION_MEMBERS = new Set(['operation', 'storageAddress', 'programName', 'encoding', 'data', 'metadata', 'acl', 'salt', 'storageLocation']);
const METADATA_MEMBERS = new Set(['logicalAddress', 'artifactKind', 'contentHash', 'envelopeHash', 'networkBinding', 'deliveryBinding']);
// Zero as the SDK signs it: a number before the node's denomination fork, the string "0" after it.
const ZERO_AMOUNTS = [0, '0'];
// demosdk signs amounts as DEM numbers before the fork and as canonical OS strings (10^9 OS per DEM) after it.
const OS_PER_DEM = 1_000_000_000n;
const OS_AMOUNT = /^(0|[1-9][0-9]*)$/;
// The ceiling as this journal's refusals name it, in DEM.
export const FEE_CEILING = `the ${WRITE_FEE_CEILING_OS / OS_PER_DEM} DEM ceiling per write`;
// Its storage CREATE burns 1 DEM of gas and 1 DEM of storage fee per started 10240 bytes of the program's JSON.
const GAS_DEM = 1;
const STORAGE_FEE_CHUNK_BYTES = 10_240;

export const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export const nonceOf = (value, least) => (Number.isSafeInteger(value) && value >= least ? value : null);
// The signed content of a kept CREATE's JSON, or undefined when it has none.
const signedContent = (signedTransaction) => { try { return JSON.parse(signedTransaction)?.content; } catch { return undefined; } };

// The fee a CREATE debits its signer, in OS: the network, rpc and additional fee, as whole-DEM numbers before the
// node's denomination fork (amount 0) and canonical OS strings after it (amount "0"). Null when a field has any
// other form, which cannot be summed exactly.
function writeFeeOs(content) {
  const fee = content?.transaction_fee, postFork = content?.amount === '0';
  if (!object(fee)) return null;
  let total = 0n;
  for (const value of [fee.network_fee, fee.rpc_fee, fee.additional_fee]) {
    if (postFork ? typeof value !== 'string' || !OS_AMOUNT.test(value) : !Number.isSafeInteger(value) || value < 0) return null;
    total += postFork ? BigInt(value) : BigInt(value) * OS_PER_DEM;
  }
  return total;
}

// The storage fee in DEM a CREATE of this operation burns: 1 DEM per started chunk of its program's JSON.
const storageFeeDem = (op) => Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(op.data), 'utf8') / STORAGE_FEE_CHUNK_BYTES));

// The whole debit of a signed CREATE, in OS: its fees plus the storage fee and gas burns. Null when the fee cannot be
// summed exactly or the content has no operation. The one sum both ceiling checks compare.
function wholeDebitOs(content) {
  const feeOs = writeFeeOs(content), op = content?.data?.[1];
  if (feeOs === null || !object(op) || op.data === undefined) return null;
  return feeOs + BigInt(storageFeeDem(op) + GAS_DEM) * OS_PER_DEM;
}

// The whole debit of a kept row when it is above the ceiling (the row is held), else null.
export function heldDebitOs(row) {
  const debitOs = wholeDebitOs(signedContent(row.signed_transaction));
  return debitOs !== null && debitOs > WRITE_FEE_CEILING_OS ? debitOs : null;
}

// Why signCreate's answer is not the signed CREATE it names, or null. The fate
// of a kept CREATE is read by its hash and nonce, so both must be the bytes'.
// The bytes must also be what the node executes and the SR-2 readback
// (demos-sr2-adapter.mjs authenticate) reads back as this evidence: kept
// otherwise, they could never land, and they would stay held until the chain
// proves them over.
// Why the node fee and execution edits are not exactly those demosdk 4.0.35 sign writes for this CREATE, or null: the
// node's (or the SDK's own) network and rpc fee with no additional fee or rpc address, and the edits GCRGeneration makes,
// which the node regenerates and compares: storage fee burn, storage program, gas burn, nonce increment by 1. The whole
// debit (fee plus the storage and gas burns) is compared only with the per-write ceiling: a fee that cannot be summed
// exactly, or a debit above it, is refused.
function feeAndEditsProblem(content, from, op, ceilingCleared) {
  const zero = content.amount, postFork = zero === '0', fee = content.transaction_fee;
  const amount = (value) => (postFork ? typeof value === 'string' && OS_AMOUNT.test(value) : typeof value === 'number' && Number.isFinite(value) && value >= 0);
  if (!object(fee) || Object.keys(fee).join() !== 'network_fee,rpc_fee,additional_fee,rpc_address' || !amount(fee.network_fee) || !amount(fee.rpc_fee)
      || fee.additional_fee !== zero || fee.rpc_address !== null) return 'does not carry the node fee as the SDK signs it';
  const debitOs = wholeDebitOs(content);
  if (debitOs === null) return 'carries a fee that cannot be summed exactly';
  const dem = (value) => (postFork ? String(BigInt(value) * OS_PER_DEM) : value);
  const storageFee = storageFeeDem(op);
  if (debitOs > WRITE_FEE_CEILING_OS && !ceilingCleared) return `carries a debit of ${debitOs} OS (fee, storage fee and gas), above ${FEE_CEILING}`;
  const edits = [{ type: 'balance', operation: 'remove', isRollback: false, account: from, txhash: '', amount: dem(storageFee) },
    { type: 'storageProgram', target: op.storageAddress, isRollback: false, txhash: '', context: { operation: 'CREATE_STORAGE_PROGRAM', sender: from, data: { variables: op, metadata: op.metadata } } },
    { type: 'balance', account: from, operation: 'remove', amount: dem(GAS_DEM), txhash: '', isRollback: false },
    { type: 'nonce', operation: 'add', account: from, amount: 1, txhash: '', isRollback: false }];
  return JSON.stringify(content.gcr_edits) === JSON.stringify(edits) ? null : 'does not carry the execution edits the SDK signs, so the node cannot execute it';
}
// True when the CREATE's delivery binding is not exactly the input's: a Deliverable names its fulfilment, evidence names none.
// A signed binding with no canonical form is not the input's either.
function bindingProblem(metadata, input) {
  if (!('deliveryBinding' in metadata)) return input.deliveryBinding !== undefined;
  try { return input.deliveryBinding === undefined || canonicalize(metadata.deliveryBinding) !== canonicalize(input.deliveryBinding); } catch { return true; }
}

// With a null `signatureDomain` the signature itself is not checked: a CREATE that
// will not be sent again (applied, or superseded) was signed under the domain of its
// own time, which the node's present answer no longer tells.
// `ceilingCleared` lifts only the per-write ceiling, for a kept row an operator cleared (clearHeldWrite).
export function signedCreateProblem(answer, input, signatureDomain, ceilingCleared = false) {
  let signed;
  try { signed = JSON.parse(answer.signedTransaction); } catch { return 'is not JSON'; }
  const content = signed?.content, op = content?.data?.[1];
  if (!object(signed) || !object(content) || !Array.isArray(content.data) || !object(op) || !object(op.metadata)) return 'is not a signed Demos transaction { hash, content, signature }';
  // Only members the signature covers: node 61b8e75 refuses a truthy top-level `status`.
  if (Object.keys(signed).sort().join() !== 'content,hash,signature' || !object(signed.signature)
      || Object.keys(signed.signature).sort().join() !== 'data,type') return 'is not exactly the signed projection { hash, content, signature: { type, data } }';
  if (signed.hash !== answer.txHash || sha256Hex(JSON.stringify(content)) !== answer.txHash) return 'does not hash to its txHash';
  if (content.nonce !== answer.nonce) return 'carries another nonce';
  let from;
  try { from = addressForClaim(input.writer); } catch { return 'names no writer address'; }
  const programName = logicalToStorageProgramName(input.logicalAddress), metadata = op.metadata;
  if (content.type !== 'storageProgram' || content.data.length !== 2 || content.data[0] !== 'storageProgram' || op.operation !== 'CREATE_STORAGE_PROGRAM'
      || op.programName !== programName || op.salt !== '' || op.encoding !== 'json' || canonicalize(op.data) !== canonicalize(input.artifact)
      || metadata.logicalAddress !== input.logicalAddress || typeof input.artifactKind !== 'string' || metadata.artifactKind !== input.artifactKind
      || metadata.contentHash !== input.receiptContentHash || metadata.envelopeHash !== sha256Hex(canonicalize(input.artifact))
      || bindingProblem(metadata, input)) return `is not this ${input.artifactKind === 'Deliverable' ? 'Deliverable' : 'evidence'}'s storage CREATE`;
  if (content.from !== from || content.from_ed25519_address !== from || signed.signature.type !== 'ed25519' || typeof signed.signature.data !== 'string'
      || !SIGNATURE.test(signed.signature.data) || (signatureDomain !== null && !verifyTransactionSignature({ address: from, hash: answer.txHash, signature: signed.signature.data, domain: signatureDomain }))) return 'is not signed by the writer';
  const storageAddress = deriveStorageAddress(from, programName, answer.nonce, '');
  if (content.to !== storageAddress || op.storageAddress !== storageAddress) return `is not at the storage address its writer, name and nonce derive (${storageAddress})`;
  if (Object.hasOwn(content, 'reference_block') && (!Number.isSafeInteger(content.reference_block) || content.reference_block < 0)) return 'has an invalid reference block';
  if (nonceOf(content.timestamp, 0) === null) return 'has no valid timestamp';
  // The pre-signing builder bounds the artifact and checks the signed members.
  buildStorageProgramCreatePayload({ from, storageAddress, programName, logicalAddress: input.logicalAddress,
    signedListing: input.artifact, nonce: answer.nonce, timestamp: content.timestamp });
  // Around the node fee and the execution edits the signer adds (demosdk sign): the zero-value public on-chain CREATE.
  if (activeRig() && (content.chainIdentity !== activeRig().chain.genesisHash || !Number.isSafeInteger(content.reference_block) || content.reference_block < 0)) return 'does not bind a rig reference block';
  if (!Object.keys(content).every((key) => CONTENT_MEMBERS.has(key)) || !Object.keys(op).every((key) => OPERATION_MEMBERS.has(key))
      || !Object.keys(metadata).every((key) => METADATA_MEMBERS.has(key))) return 'carries a member a storage CREATE does not';
  if (!ZERO_AMOUNTS.includes(content.amount) || !object(op.acl) || Object.keys(op.acl).join() !== 'mode' || op.acl.mode !== 'public' || op.storageLocation !== 'onchain') return 'is not the public zero-value on-chain CREATE';
  return feeAndEditsProblem(content, from, op, ceilingCleared);
}
