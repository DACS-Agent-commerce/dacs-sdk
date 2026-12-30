// Proves from a node's answer which transaction of a wallet used an account number. The answer itself proves nothing: its content
// is not tied to the hash, and its signature is not checked. Neither is trusted here before both are verified.
import { rebuildDemosSignedTransaction } from '@kynesyslabs/dacs';
import { BARE_HASH_DOMAIN, hasSignatureDomainActivationHeight, signatureDomainFromNetworkInfo,
  transactionSignatureMessage, verifyTransactionSignature } from '../dacs/transaction-signature-domain.mjs';
import { verifyDemosSignature } from '../signatures.mjs';
import { activeRig } from '../util/network-selection.mjs';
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

// The wallet's retained bytes are not an inclusion claim. Only a readback that
// goes on to prove the original window may authenticate an earlier bare hash.
// Its reference must be inside the signed content, never supplied by a reply.
export function retainedWriteSignature({ address, held, pins, domain, historical, why }) {
  if (!held) return false;
  const { hash, content, signature } = held;
  if (!domain || signature?.type !== 'ed25519' || content?.from !== address
    || (content.network !== undefined && content.network !== pins.network)
    || (content.chainIdentity !== undefined && content.chainIdentity !== pins.chainIdentity)
    || sha256Hex(JSON.stringify(content)) !== hash) return false;
  const rig = activeRig(), reference = content.reference_block;
  if (rig) {
    if (!['network', 'chainIdentity', 'pinVersion'].every(key => pins[key] === rig.record[key])
      || !domain.activated || domain.chainId !== rig.signatureChainId || !hasSignatureDomainActivationHeight(domain)) return false;
    if (reference !== undefined && (!Number.isSafeInteger(reference) || reference < 0 || Object.is(reference, -0))) return false;
    if (reference !== undefined && reference < rig.signatureDomainActivationHeight) {
      if (held.attrs?.reference_block !== undefined && held.attrs.reference_block !== reference) return false;
      // An earlier reference also permits a historical bare signature. The pinned form remains valid.
      if (historical === true && verifyDemosSignature({ address, message: hash, signature: signature.data })) return true;
    }
  }
  if (verifyTransactionSignature({ address, hash, signature: signature.data, domain })) return true;
  if (!rig && domain.activated && why && verifyDemosSignature({ address, message: hash, signature: signature.data })) {
    why.reason = 'the wallet network profile is missing a pinned signature chain id for the change of signature form';
  }
  return false;
}

// Rebuild the consumer and verify its signatures at the caller's confirmed
// inclusion height. Journal copies can supply a missing wallet signature.
// This identifies signed content only. The caller still checks the account
// number, payment terms and the original transaction's independent proof.
export async function provenUsedNumberContent({ transaction, hash, blockNumber, held, address, pins, rows, readNetworkInfo, historical, why }) {
  const content = signedContentOf(hash, transaction, pins);
  const kept = rows.filter(Boolean);
  if (!content || !Number.isSafeInteger(blockNumber) || blockNumber < 0) return null;
  const sameBinding = ({ networkBinding }) => networkBinding?.network === pins.network
    && networkBinding.chainIdentity === pins.chainIdentity && (pins.pinVersion === undefined || networkBinding.pinVersion === pins.pinVersion);
  if (kept.some(row => !sameBinding(row) || (row.hash !== undefined && row.hash !== hash)
    || row.signedTransaction?.hash !== hash || sha256Hex(JSON.stringify(row.signedTransaction.content ?? null)) !== hash)) return null;
  const signature = walletSignature(transaction, content, address);
  const fromJournal = content.from === address && kept.length > 0;
  if (!fromJournal && signature === undefined) return null;
  const domain = await namedDomain(readNetworkInfo);
  const message = transactionSignatureMessage(domain, hash, blockNumber);
  if (message === null) return null;
  const verifies = data => verifyTransactionSignature({ address, hash, signature: data, domain, blockNumber });
  if (fromJournal && !kept.every(({ signedTransaction: tx }) => tx.signature?.type === 'ed25519' && verifies(tx.signature.data))) return null;
  if ((!fromJournal || transaction.signature != null) && !verifies(signature)) return null;
  const form = message === hash ? BARE_HASH_DOMAIN : domain;
  return retainedWriteSignature({ address, held, pins, domain: form, historical, why }) ? content : null;
}
