// Proves from a node's answer which transaction of a wallet used an account number. The answer itself proves nothing: its content
// is not tied to the hash, and its signature is not checked. Neither is trusted here before both are verified.
import { createHash } from 'node:crypto';
import { decodeDemosCommittedInclusion, decodeDemosUnknownTransactionStatus, rebuildDemosSignedTransaction } from '@kynesyslabs/dacs';
import { rpcEnvelope } from '@kynesyslabs/dacs/substrate';
import { referenceBlockWindow } from './reference-block-window.mjs';
import { signatureDomainFromNetworkInfo, verifyTransactionSignature } from '../dacs/transaction-signature-domain.mjs';
import { activeRig, committedRigInclusion, validInclusionHeight } from '../util/network-selection.mjs';
import { includedInBlock, usedAccountNumber, writesSameLogicalAddress } from './storage-write-fate.mjs';
import { sha256Hex } from '../util/ids.mjs';

// The members of a payment-evidence CREATE in the order the wallet signs them; its reference block comes last and is in the answer's `attrs`.
const EVIDENCE_MEMBERS = ['type', 'from', 'to', 'amount', 'data', 'nonce', 'timestamp', 'transaction_fee', 'network', 'chainIdentity', 'from_ed25519_address', 'gcr_edits'];
const EVIDENCE_ORDER = Object.fromEntries(EVIDENCE_MEMBERS.map((member) => [member, undefined]));

// The content the answer `transaction` shows, as it was signed, or undefined when it does not have `hash`. The rebuild tries the answer's own
// member order, so the answer is also given in the order of a payment evidence, with nothing of it changed; the hash alone decides.
export function signedContentOf(hash, transaction, { network, chainIdentity }) {
  const pins = { network, chainIdentity };
  const rebuild = (answer) => rebuildDemosSignedTransaction({ hash, transaction: answer, ...pins })?.content;
  return rebuild(transaction) ?? rebuild({ ...transaction, content: { ...EVIDENCE_ORDER, ...pins, ...transaction?.content } });
}

// The signature domain the node names, or null when its answer does not say. A failed read is the caller's.
async function namedDomain(readNetworkInfo) {
  const info = await readNetworkInfo();
  try { return signatureDomainFromNetworkInfo(info); } catch { return null; }
}

// The wallet's own ed25519 signature in the answer. A transaction signed by another key carries it beside that key's signature.
function walletSignature({ signature, ed25519_signature: beside }, content, address) {
  if (content.from === address) return signature?.type === 'ed25519' ? signature.data : undefined;
  return typeof signature?.type === 'string' && signature.type !== 'ed25519' ? beside : undefined;
}

/**
 * The signed content of the transaction `hash` of the wallet `address`, or null when the node's `getTxByHash` answer
 * `transaction` does not prove it. The content is rebuilt from the answer and has exactly that hash. It counts when
 * - the wallet's journal keeps it: `rows` are the rows the journal has for `hash` (absent ones are left out), each under the
 *   network and chain identity of `pins`, with the wallet's valid signature for this block; or
 * - the wallet signed both transactions in the form required by the block that includes `hash`. Before activation or while the
 *   signature domain is inactive, both signatures cover the bare hash. From the activation height on, both cover the hash
 *   with the same chain id. A signature over the hash alone in a block of the
 *   activation window (`inSignatureDomainPoolGrace`) cannot be decided from here and proves nothing.
 * A kept row whose bytes do not have the hash, or that names another network or chain identity or none, proves nothing and
 * refuses the answer, however the transaction is signed. A transaction whose `from` is another
 * signing key always needs the wallet's signature. `held` is the signed held write, `{ hash, signature }`. `blockNumber` is the
 * height of the block that includes `hash`; the content counts only while the caller also finds `hash` in that confirmed block.
 * `readNetworkInfo` reads the node's `getNetworkInfo`; it is called at most once, after the node named that block and its
 * errors propagate. Whether the transaction used an account number is for the caller
 * to read from the content.
 */
export async function provenUsedNumberContent({ transaction, hash, blockNumber, held, address, pins: { network, chainIdentity }, rows, readNetworkInfo }) {
  const content = signedContentOf(hash, transaction, { network, chainIdentity });
  const kept = rows.filter(Boolean);
  if (content === undefined || kept.some((row) => sha256Hex(JSON.stringify(row.signedTransaction?.content ?? null)) !== hash)) return null;
  const sameBinding = ({ networkBinding }) => networkBinding?.network === network && networkBinding.chainIdentity === chainIdentity;
  if (!kept.every(sameBinding)) return null;
  if (content.from === address && kept.length > 0) {
    const domain = await namedDomain(readNetworkInfo);
    return kept.every(({ signedTransaction: tx }) => tx.hash === hash && tx.signature?.type === 'ed25519'
      && verifyTransactionSignature({ address, hash, signature: tx.signature.data, domain, blockNumber })) ? content : null;
  }
  const signature = walletSignature(transaction, content, address);
  if (signature === undefined || !Number.isSafeInteger(blockNumber) || blockNumber < 0) return null;
  const domain = await namedDomain(readNetworkInfo);
  const verifies = (txHash, data) => verifyTransactionSignature({ address, hash: txHash, signature: data, domain, blockNumber });
  return verifies(held.hash, held.signature?.data) && verifies(hash, signature) ? content : null;
}

const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const digest = (...parts) => createHash('sha256').update(Buffer.concat(parts)).digest();
const bit = (key, depth) => (key[depth >> 3] >> (7 - (depth & 7))) & 1;

// The absence branch of the node's storage proof. A leaf must be a different key
// sharing the entire path. An empty terminal contributes the empty subtree.
function emptyAtRoot(entry, address, root) {
  if (!hex(root) || entry?.storageAddress !== address || entry.record !== null) return false;
  const { siblings, terminal } = entry;
  if (!Array.isArray(siblings) || siblings.length > 256 || !siblings.every(hex)) return false;
  const key = digest(Buffer.from(address));
  let value = Buffer.alloc(32);
  if (terminal?.kind === 'leaf' && hex(terminal.key) && hex(terminal.valueHash)) {
    const other = Buffer.from(terminal.key, 'hex');
    if (key.equals(other) || siblings.some((_, depth) => bit(key, depth) !== bit(other, depth))) return false;
    value = digest(Buffer.of(2), other, Buffer.from(terminal.valueHash, 'hex'));
  } else if (terminal?.kind !== 'empty') return false;
  for (let depth = siblings.length - 1; depth >= 0; depth--) {
    const sibling = Buffer.from(siblings[depth], 'hex');
    value = bit(key, depth) ? digest(Buffer.of(1), sibling, value) : digest(Buffer.of(1), value, sibling);
  }
  return value.toString('hex') === root;
}

// The confirmed child commits the state as of its parent. A name lookup or HTTP 404 has no such height.
async function emptyThrough(read, address, through) {
  const proof = await read('getStorageProof', { storageAddresses: [address] });
  const number = proof?.asOfBlock;
  if (!Number.isSafeInteger(number) || number < through || !Number.isSafeInteger(number + 1)
    || !Array.isArray(proof.proofs) || proof.proofs.length !== 1) return false;
  const anchor = await read('getBlockByNumber', { blockNumber: number + 1 });
  const parent = await read('getBlockByNumber', { blockNumber: number });
  return parent?.number === number && parent.content?.number === parent.number && parent.status === 'confirmed' && hex(parent.hash)
    && anchor?.number === number + 1 && anchor.status === 'confirmed' && hex(anchor.hash)
    && anchor.content?.number === anchor.number && anchor.content.previousHash === parent.hash
    && proof.anchorParent?.number === number && proof.anchorParent.hash === parent.hash
    && proof.anchor?.number === anchor.number && proof.anchor.hash === anchor.hash
    && emptyAtRoot(proof.proofs[0], address, anchor.content.native_tables_hashes?.native_storage_programs);
}

// An issued handoff has no final hash. In both cases the other transaction must spend
// this exact number and name neither the CREATE destination nor the logical address.
export async function proveOtherTransaction(source, reads, original, originalHash) {
  const { from: address, nonce, to, data } = original, { pins } = source;
  const read = async (message, data) => {
    const answer = await reads.call(message, data);
    if (message === 'getTransactionStatus' && decodeDemosUnknownTransactionStatus(answer) !== null) return { state: 'unknown' };
    if (!rpcEnvelope(answer, 200, extra => extra === null || extra === '')) throw new Error('Invalid reply to ' + message);
    return answer.response;
  };
  const info = await read('getNetworkInfo', {});
  if (referenceBlockWindow(info).rule === 'unknown') return null;
  const found = await source.chainReader().findTransferAtNonce(address, nonce);
  if (found?.status !== 'found' || !hex(found.hash) || found.hash === originalHash) return null;
  const { hash } = found, status = await read('getTransactionStatus', { hash });
  if (decodeDemosCommittedInclusion(status)?.state !== 'committed' || !validInclusionHeight(status.blockNumber)
    || status.resultCommittedInBlock !== status.blockNumber + 1 || (activeRig() && !committedRigInclusion(status, status.blockNumber))) return null;
  const { blockNumber } = status, body = await read('getTxByHash', { hash });
  const kept = await source.journal.get('devnet/native-transfer/' + hash);
  const content = signedContentOf(hash, body, pins);
  if (!content) return null;
  const fromKept = kept && content.from === address && kept.hash === hash && kept.signedTransaction?.hash === hash
    && kept.networkBinding?.network === pins.network && kept.networkBinding?.chainIdentity === pins.chainIdentity
    && JSON.stringify(kept.signedTransaction.content) === JSON.stringify(content);
  if (!fromKept && !verifyTransactionSignature({ address, hash, signature: walletSignature(body, content, address),
    domain: signatureDomainFromNetworkInfo(info), blockNumber })) return null;
  if ((kept && !fromKept) || !usedAccountNumber({ hash, status, body: { ...body, content }, address, nonce, pins })
    || writesSameLogicalAddress(content, data[1]) || content.to === to) return null;
  if (!includedInBlock(await read('getBlockByNumber', { blockNumber }), hash, blockNumber)
    || !await emptyThrough(read, to, blockNumber)) return null;
  return { numberUsedBy: hash, sameLogicalAddress: false };
}
