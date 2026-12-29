// The longest failure code or message from the node that a failed storage
// write's result repeats; a longer one is left out as unknown.
const NODE_FAILURE_TEXT_MAX_LENGTH = 512;
// Characters a repeated failure code or message must not hold: control and
// formatting characters (line breaks, terminal escapes, direction overrides),
// and line and paragraph separators. Text with one is left out.
const NODE_FAILURE_TEXT_UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

// The public failure description for a storage write that the confirmed block lists.
export function storageFailureAnswer(tx, hash, nonce) {
  const attrs=tx.attrs ?? {},text=(value)=>typeof value==='string' && value.length<=NODE_FAILURE_TEXT_MAX_LENGTH && !NODE_FAILURE_TEXT_UNSAFE.test(value) ? value : null;
  const failure={ blockNumber:tx.blockNumber,code:text(attrs.code),message:text(attrs.message),
    referenceBlock:Number.isSafeInteger(attrs.reference_block) && attrs.reference_block>=0 ? attrs.reference_block : null };
  const cause=failure.code===null ? '' : ` (${failure.code}${failure.message===null ? '' : `: ${failure.message}`})`;
  return { disposition:'failed',hash,nonce,noResend:true,resolved:false,failure,
    reason:`the node recorded storage write ${hash} as failed in block ${tx.blockNumber}${cause}; nothing was applied. It is never resent or re-made automatically.` };
}
