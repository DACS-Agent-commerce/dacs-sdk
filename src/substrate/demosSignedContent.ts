// Rebuilds the content a Demos transaction signed from the form `getTxByHash` returns it in.
//
// The node returns the nonce and timestamp as text, the amount and fees as numbers, the transaction's own hash in each
// `gcr_edits` entry, no `network` or `chainIdentity`, and `reference_block` in `attrs`, beside the content. `attrs` is outside
// the signed bytes, so its value counts only when the content rebuilt with it has the transaction hash and the sender's
// signature over that hash verifies.
import { sha256Hex } from "../canonical/index.js";
import { ed25519Verify, publicKeyFromRaw } from "../crypto/ed25519Verify.js";
import { isRecord } from "../internal/isRecord.js";

/**
 * The member orders transactions are signed in. The hash covers `JSON.stringify(content)`, so the order is part of it.
 * demosdk's `sign` appends `from_ed25519_address`, `gcr_edits` and `reference_block` unless the prepared content has them.
 */
const SIGNED_MEMBER_ORDERS: readonly (readonly string[])[] = [
  // A native transfer, and a storage write prepared by demosdk.
  ["type", "from", "to", "amount", "data", "nonce", "timestamp", "transaction_fee", "from_ed25519_address", "gcr_edits", "reference_block"],
  // A native transfer a buyer's wallet approved: its approval holds the prepared content with sorted members.
  ["amount", "data", "from", "nonce", "timestamp", "to", "transaction_fee", "type", "from_ed25519_address", "gcr_edits", "reference_block"],
  // A storage CREATE prepared with sorted members, by a seller and by a buyer.
  ["amount", "chainIdentity", "data", "from", "from_ed25519_address", "network", "nonce", "timestamp", "to", "transaction_fee", "type", "gcr_edits", "reference_block"],
  ["amount", "chainIdentity", "data", "from", "network", "nonce", "timestamp", "to", "transaction_fee", "type", "from_ed25519_address", "gcr_edits", "reference_block"],
  // A payment-evidence CREATE, prepared with its reference block.
  ["type", "from", "to", "amount", "data", "nonce", "timestamp", "transaction_fee", "network", "chainIdentity", "reference_block", "from_ed25519_address", "gcr_edits"],
  // A native transfer or a storage write prepared by demosdk, and a seller's CREATE, without a reference block.
  ["type", "from", "to", "amount", "data", "nonce", "timestamp", "transaction_fee", "from_ed25519_address", "gcr_edits"],
  ["amount", "chainIdentity", "data", "from", "from_ed25519_address", "network", "nonce", "timestamp", "to", "transaction_fee", "type", "gcr_edits"],
];
const DECIMAL_TEXT = /^(?:0|[1-9][0-9]*)$/;
const ADDRESS = /^0x([0-9a-f]{64})$/i;
const ED25519_SIGNATURE = /^(?:0x)?([0-9a-f]{128})$/i;

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const signedCount = (value: unknown): unknown =>
  typeof value === "string" && DECIMAL_TEXT.test(value) && isCount(Number(value)) ? Number(value) : value;
const signedAmount = (value: unknown): unknown => (isCount(value) ? String(value) : value);

/**
 * The signed form of `content` when it hashes to `hash` in the member order of `like`, in its own or in one of the signed member
 * orders, else null.
 */
function rebuildSignedContent(hash: string, content: Record<string, unknown>, like: Record<string, unknown> = content): Record<string, unknown> | null {
  const { transaction_fee: fee, gcr_edits: edits } = content;
  const signed: Record<string, unknown> = {
    ...content,
    nonce: signedCount(content.nonce),
    timestamp: signedCount(content.timestamp),
    amount: signedAmount(content.amount),
    transaction_fee: isRecord(fee)
      ? { ...fee, network_fee: signedAmount(fee.network_fee), rpc_fee: signedAmount(fee.rpc_fee), additional_fee: signedAmount(fee.additional_fee) }
      : fee,
    gcr_edits: Array.isArray(edits)
      ? edits.map((edit: unknown) => (isRecord(edit) && edit.txhash === hash ? { ...edit, txhash: "" } : edit))
      : edits,
  };
  for (const order of [Object.keys(like), Object.keys(signed), ...SIGNED_MEMBER_ORDERS]) {
    if (order.length !== Object.keys(signed).length || !order.every((member) => Object.hasOwn(signed, member))) continue;
    const ordered = Object.fromEntries(order.map((member) => [member, signed[member]]));
    if (sha256Hex(JSON.stringify(ordered)) === hash) return ordered;
  }
  return null;
}

/** What `rebuildDemosSignedTransaction` reads. */
export interface DemosSignedTransactionInput {
  /** The hash of the transaction to rebuild. */
  hash: string;
  /** The node's `getTxByHash` answer. */
  transaction: unknown;
  /** The network the transaction may have signed, from the caller's own pin. */
  network: string;
  /** The chain identity the transaction may have signed, from the caller's own pin. */
  chainIdentity: string;
}

/**
 * Rebuilds the signed transaction `hash` from a node's `getTxByHash` answer, or returns null when no rebuilt content has
 * that hash. The content is tried with `network` and `chainIdentity` and then as returned, each first without and then with
 * the reference block in the answer's `attrs`; the hash alone decides. The signature is the answer's own and is not
 * verified. Nothing given is changed, and the result shares the answer's nested values.
 */
export function rebuildDemosSignedTransaction({
  hash, transaction, network, chainIdentity,
}: DemosSignedTransactionInput): { hash: string; content: Record<string, unknown>; signature: unknown } | null {
  if (!isRecord(transaction) || !isRecord(transaction.content)) return null;
  const { content, attrs, signature } = transaction;
  const beside = isRecord(attrs) ? attrs.reference_block : undefined;
  const forms = Object.hasOwn(content, "network") || Object.hasOwn(content, "chainIdentity")
    ? [content] : [{ ...content, network, chainIdentity }, content];
  for (const form of forms) {
    const withBlock = Object.hasOwn(form, "reference_block") || !isCount(beside) ? [] : [{ ...form, reference_block: beside }];
    for (const candidate of [form, ...withBlock]) {
      const signed = rebuildSignedContent(hash, candidate);
      if (signed !== null) return { hash, content: signed, signature };
    }
  }
  return null;
}

function signedBy(sender: string, message: string, signature: unknown): boolean {
  if (!isRecord(signature) || signature.type !== "ed25519" || typeof signature.data !== "string") return false;
  const key = ADDRESS.exec(sender)?.[1];
  const bytes = ED25519_SIGNATURE.exec(signature.data)?.[1];
  return key !== undefined && bytes !== undefined &&
    ed25519Verify(Buffer.from(message, "utf8"), Buffer.from(bytes, "hex"), publicKeyFromRaw(Buffer.from(key, "hex")));
}

/**
 * What the signature over the transaction `hash` in block `blockNumber` covers, by the node's `getNetworkInfo` answer: the
 * hash itself, or `demos-tx:v1:<chain id>:<hash>` from the activation height of the signature domain on. Null when the
 * answer does not say.
 */
export function demosSignedMessage(networkInfo: unknown, hash: string, blockNumber: unknown): string | null {
  const domain = isRecord(networkInfo) && isRecord(networkInfo.forks) ? networkInfo.forks.signatureDomain : undefined;
  if (!isRecord(networkInfo) || !isRecord(domain) || typeof domain.activated !== "boolean") return null;
  if (!domain.activated) return hash;
  if (!isCount(networkInfo.chainId) || !isCount(domain.activationHeight) || !isCount(blockNumber)) return null;
  return blockNumber < domain.activationHeight ? hash : `demos-tx:v1:${networkInfo.chainId}:${hash}`;
}

/** What `withSignedReferenceBlock` reads. */
export interface DemosReferenceBlockInput {
  /** The transaction hash the caller expects, never one taken from the answer. */
  hash: string;
  /** The address that must have signed the transaction. */
  sender: string;
  /**
   * The signed content the caller compares with. Its member order is tried first. A caller that holds only its `reference_block`
   * gives an object with that member; nothing is added when it has none.
   */
  signedContent: unknown;
  /** The answer's content in the form the caller compares, with any network binding the answer left out already restored. */
  content: unknown;
  /** The node's `getTxByHash` answer. */
  transaction: unknown;
  /**
   * What the signature over the transaction covers by the node's signature domain, or null when the node does not say.
   * Called only when the rebuilt content has the expected hash.
   */
  signedMessage: () => Promise<string | null> | string | null;
}

/**
 * Returns the content of a node's `getTxByHash` answer for comparison with the content that was signed.
 *
 * When the signed content has a `reference_block`, the answer's content has none and `attrs` holds the same one, the result
 * is a copy with that value, but only if the content rebuilt with it has exactly the expected hash and the answer's
 * signature over that hash is the sender's. Otherwise the content is returned as it is, so it still differs from the signed
 * content. Returns null when the answer's content and its `attrs` hold different reference blocks. Nothing given is
 * changed. Errors of `signedMessage` propagate.
 */
export async function withSignedReferenceBlock({
  hash, sender, signedContent, content, transaction, signedMessage,
}: DemosReferenceBlockInput): Promise<unknown> {
  if (!isRecord(signedContent) || !isCount(signedContent.reference_block) || !isRecord(content) || !isRecord(transaction) || !isRecord(transaction.attrs)) return content;
  const beside = transaction.attrs.reference_block;
  if (Object.hasOwn(content, "reference_block")) {
    return beside === undefined || beside === null || beside === content.reference_block ? content : null;
  }
  if (beside !== signedContent.reference_block) return content;
  const completed = { ...content, reference_block: beside };
  if (rebuildSignedContent(hash, completed, signedContent) === null) return content;
  const message = await signedMessage();
  return message !== null && signedBy(sender, message, transaction.signature) ? completed : content;
}
