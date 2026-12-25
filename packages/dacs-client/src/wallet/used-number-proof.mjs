// Proves from a node's answer which transaction of a wallet used an account number. The answer itself proves nothing: its content
// is not tied to the hash, and its signature is not checked. Neither is trusted here before both are verified.
import { rebuildDemosSignedTransaction } from '@kynesyslabs/dacs';
import { BARE_HASH_DOMAIN, signatureDomainFromNetworkInfo, verifyTransactionSignature } from '../dacs/transaction-signature-domain.mjs';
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

// Whether the held write is authentic in the one form it was signed in: over its hash alone, or for the chain id the node names.
const heldAuthentic = (held, address, domain) => [BARE_HASH_DOMAIN, domain].some((form) =>
  verifyTransactionSignature({ address, hash: held.hash, signature: held.signature?.data, domain: form }));

// The wallet's own ed25519 signature in the answer. A transaction signed by another key carries it beside that key's signature.
function walletSignature({ signature, ed25519_signature: beside }, content, address) {
  if (content.from === address) return signature?.type === 'ed25519' ? signature.data : undefined;
  return typeof signature?.type === 'string' && signature.type !== 'ed25519' ? beside : undefined;
}

/**
 * The signed content of the transaction `hash` of the wallet `address`, or null when the node's `getTxByHash` answer
 * `transaction` does not prove it. The content is rebuilt from the answer and has exactly that hash. It counts when
 * - the wallet's journal keeps it: `rows` are the rows the journal has for `hash` (absent ones are left out), each under the
 *   network and chain identity of `pins`, which are the held write's; or
 * - the wallet signed it in the form of its own block `blockNumber`, and the held write is authentic in the form it was signed in. Below
 *   the activation height of the node's signature domain, and while that domain is not active, the form is the hash alone; from
 *   the activation height on it is the domain form with the node's chain id. A signature over the hash alone in a block of the
 *   activation window (`inSignatureDomainPoolGrace`) cannot be decided from here and proves nothing.
 * A kept row whose bytes do not have the hash, or that names another network or chain identity or none, proves nothing and
 * refuses the answer, however the transaction is signed. A transaction whose `from` is another
 * signing key always needs the wallet's signature. `held` is the signed held write, `{ hash, signature }`. `blockNumber` is the
 * height of the block that includes `hash`; the content counts only while the caller also finds `hash` in that confirmed block.
 * `readNetworkInfo` reads the node's `getNetworkInfo`; it is called at most once, after the node named that block and only for a
 * transaction the journal does not keep, and its errors propagate. Whether the transaction used an account number is for the caller
 * to read from the content.
 */
export async function provenUsedNumberContent({ transaction, hash, blockNumber, held, address, pins: { network, chainIdentity }, rows, readNetworkInfo }) {
  const content = signedContentOf(hash, transaction, { network, chainIdentity });
  const kept = rows.filter(Boolean);
  if (content === undefined || kept.some((row) => sha256Hex(JSON.stringify(row.signedTransaction?.content ?? null)) !== hash)) return null;
  const sameBinding = ({ networkBinding }) => networkBinding?.network === network && networkBinding.chainIdentity === chainIdentity;
  if (!kept.every(sameBinding)) return null;
  if (content.from === address && kept.length > 0) return content;
  const signature = walletSignature(transaction, content, address);
  if (signature === undefined || !Number.isSafeInteger(blockNumber) || blockNumber < 0) return null;
  const domain = await namedDomain(readNetworkInfo);
  return heldAuthentic(held, address, domain) && verifyTransactionSignature({ address, hash, signature, domain, blockNumber }) ? content : null;
}
