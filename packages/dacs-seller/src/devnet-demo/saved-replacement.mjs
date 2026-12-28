// Retries of a commitment replacement keep its saved record. At the saved account number they keep the write's time too.
// If a wallet request remains possible, the whole write must match at that number. Otherwise the builder may change other fields.
// A later account number gets a new write and time for the same record.
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';

const refuse = (code, message) => { throw Object.assign(new Error(`${message}; this call signed nothing`), { code }); };
const count = (value) => Number.isSafeInteger(value) && value >= 0;

// Whether the row holds the whole content: the record its hashes name, and the write of that record with its number and its time.
function holdsContent({ input, inputHash, transaction }, valid) {
  try {
    const { nonce, timestamp, data } = transaction.content;
    return sha256Hex(canonicalize(input)) === inputHash && contentHash(input.artifact) === input.receiptContentHash && valid(input.artifact)
      && canonicalize(data[1].data) === canonicalize(input.artifact) && count(nonce) && count(timestamp);
  } catch { return false; }
}

/**
 * The saved input of the unsigned replacement row `retained`, to publish in place of `input`, or null when `input` differs from it in
 * more than the fields the seller stamps again (`restampedOnly(saved, input)`). Throws `indeterminate` for a row that does not hold the
 * whole content, whose record `valid(artifact)` must accept: what the wallet was asked for is then not known.
 */
export function savedReplacementInput(retained, input, { restampedOnly, valid }) {
  if (!holdsContent(retained, valid)) refuse('indeterminate', 'the content saved for this replacement is not known, so the wallet may have signed another one');
  return restampedOnly(retained.input, input) ? structuredClone(retained.input) : null;
}

/** The time of the write to build for the replacement row `retained` at account number `nonce`: the saved one at the saved number, `now` at
 * a later one. Throws `indeterminate` at an earlier one, whose write would take the place of the saved content. */
export function savedWriteTime({ transaction: { content } }, nonce, now) {
  if (nonce < content.nonce) refuse('indeterminate', `the next account number ${nonce} is before ${content.nonce}, the one saved for this replacement`);
  return nonce === content.nonce ? content.timestamp : now;
}

/** Throws `conflict` when `transaction`, built for the replacement row `retained` at the saved account number, is not the saved write. */
export function assertSavedWrite({ transaction: saved }, transaction) {
  if (transaction.content.nonce === saved.content.nonce && canonicalize(transaction) !== canonicalize(saved)) {
    refuse('conflict', `the write saved for this replacement and the one built for it differ at account number ${saved.content.nonce}`);
  }
}

const normalizedAmount = (value) => (value === 0 || value === '0' ? '0' : value ?? null);
/** Why the replacement with the recorded signed CREATE `signed` is not signed again; `saved` is its row's write, when one was saved. */
export function signedReplacementReason(signed, saved) {
  const written = ({ content }) => canonicalize([
    content?.type ?? null, content?.from ?? null, content?.from_ed25519_address ?? null, content?.to ?? null,
    normalizedAmount(content?.amount), content?.network ?? null, content?.chainIdentity ?? null,
    content?.nonce ?? null, content?.timestamp ?? null, content?.data ?? null,
  ]);
  return saved && written(signed) !== written(saved)
    ? `the replacement ${signed.hash} was signed and differs from the content saved for it; the signed one counts, nothing else is signed, a person must decide`
    : `the replacement ${signed.hash} was signed and no record says that it was sent; it is not signed again, a person must decide`;
}

/** The answer to a request whose record hashes to `requestHash` when `input` was published for it: a `present` of another record than the
 * request's is not given as an answer to the request, a read gives it. */
export function savedReplacementAnswer(answer, input, requestHash) {
  if (answer.status !== 'present' || input.receiptContentHash === requestHash) return answer;
  return { status: 'indeterminate', reason: `the replacement was published with its saved content, stamped ${new Date(input.artifact.createdAt).toISOString()}, and not with this request's; read it back`, noResend: true };
}
