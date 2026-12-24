// Proves from a node's answer which transaction of a wallet used an account number. The answer itself proves nothing: its content
// is not tied to the hash, and its signature is not checked. Neither is trusted here before both are verified.
import { rebuildDemosSignedTransaction } from '@kynesyslabs/dacs';
import { readTransactionSignaturePrefix, signatureDomainPrefix } from '../dacs/transaction-signature-domain.mjs';
import { verifyDemosSignature } from '../signatures.mjs';
import { sha256Hex } from '../util/ids.mjs';

// The one source of the chain id a signature may name. It is only a candidate: it counts when the held write verifies under it.
async function candidateChainId(readNetworkInfo) {
  const chainId = (await readNetworkInfo())?.chainId;
  return Number.isSafeInteger(chainId) && chainId >= 0 ? chainId : null;
}

// What the held write's own signature puts before its hash: '' or the chain id's domain. Null when it verifies in neither form.
async function heldPrefix(held, address, readNetworkInfo) {
  const signedOver = (prefix) => verifyDemosSignature({ address, message: `${prefix}${held.hash}`, signature: held.signature?.data });
  if (signedOver('')) return '';
  const chainId = await candidateChainId(readNetworkInfo);
  if (chainId === null) return null;
  const prefix = signatureDomainPrefix(chainId);
  return signedOver(prefix) ? prefix : null;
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
 *   network and chain identity of `pins`, which are the held write's; or
 * - the wallet signed it in one form: with `blockNumber`, the block that includes it, the form the node's signature domain names
 *   for that block; without it, the form of the held write's own signature: over the hash alone, or with the same chain id.
 * A kept row whose bytes do not have the hash, or that names another network or chain identity or none, proves nothing and
 * refuses the answer, however the transaction is signed. A transaction whose `from` is another
 * signing key always needs the wallet's signature. `held` is the signed held write, `{ hash, signature }`, unused with
 * `blockNumber`. `readNetworkInfo` reads the node's `getNetworkInfo`; it is called at most once, only with `blockNumber` or for a
 * held write not signed over the hash alone, and its errors propagate. Whether the transaction used an account number is for the
 * caller to read from the content.
 */
export async function provenUsedNumberContent({ transaction, hash, held, address, pins: { network, chainIdentity }, rows, blockNumber, readNetworkInfo }) {
  const content = rebuildDemosSignedTransaction({ hash, transaction, network, chainIdentity })?.content;
  const kept = rows.filter(Boolean);
  if (content === undefined || kept.some((row) => sha256Hex(JSON.stringify(row.signedTransaction?.content ?? null)) !== hash)) return null;
  const sameBinding = ({ networkBinding }) => networkBinding?.network === network && networkBinding.chainIdentity === chainIdentity;
  if (!kept.every(sameBinding)) return null;
  if (content.from === address && kept.length > 0) return content;
  const signature = walletSignature(transaction, content, address);
  if (signature === undefined) return null;
  const prefix = blockNumber === undefined ? await heldPrefix(held, address, readNetworkInfo) : await readTransactionSignaturePrefix(readNetworkInfo, blockNumber);
  return prefix !== null && verifyDemosSignature({ address, message: `${prefix}${hash}`, signature }) ? content : null;
}
