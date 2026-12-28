import { checkedContinuation } from '../devnet-demo/job-create-continuation.mjs';
import { readAdmissionCapability, REPLY_LIMIT_CODE } from './session-admission.mjs';
import { isProvenUnsignedAbsence, provenUnsignedAbsence, isDeadRefusedCreate, deadRefusedCreate } from './native-dem-delivery-consumer.mjs';

/**
 * Read one retained artifact from the native anchor capability under the
 * admission read bounds (deadline, reply bytes, value and list counts).
 * `options` are the capability's own read options (`resend`, `authorizeResend`);
 * the bounds' limits and abort signal are added to them. A proven-unsigned
 * absence, and a dead refused CREATE, are recognised on the capability's own
 * reply and stay proven on the bounded copy. Throws a TimeoutError past the deadline, a RangeError coded
 * `REPLY_LIMIT_CODE` for a reply over a limit, or the capability's own error.
 */
const proofReason = (reason) => (typeof reason === 'string' ? reason : typeof reason?.message === 'string' ? reason.message : 'the reader proved nothing was signed');

// A capability reply can belong to only one retained address, including
// when a capability answers another request with the same object.
const addresses = new WeakMap();

export function readRetainedBounded(anchor, query, options = {}) {
  const { logicalAddress, artifactKind, proofOfNoIntent, fresh } = query;
  const passive = options.resend === false && fresh === true && proofOfNoIntent === true && artifactKind === 'FinalityCommitmentRecord';
  let original;
  let unsignedProven = false;
  let deadRefused = false;
  const retained = {
    readRetained: async (input, limits) => {
      if (input.logicalAddress !== logicalAddress || input.artifactKind !== artifactKind) throw new Error('retained query changed');
      const reply = await anchor.readRetained(input, { ...options, ...limits });
      original = reply;
      unsignedProven = isProvenUnsignedAbsence(reply);
      deadRefused = isDeadRefusedCreate(reply);
      if (unsignedProven || deadRefused) {
        if (addresses.has(reply) && addresses.get(reply) !== logicalAddress) throw new Error('retained proof address differs');
        addresses.set(reply, logicalAddress);
      }
      // Both proofs are marked again on the bounded copy below. The whole reply still passes the plain-JSON bounds;
      // only its reason becomes text, so a proof made with no reason, or with an Error, is not lost to the check.
      return unsignedProven || deadRefused ? { ...reply, reason: proofReason(reply.reason) } : reply;
    },
  };
  return readAdmissionCapability(retained, 'readRetained', query).then(reply => {
    const address = passive ? logicalAddress : undefined;
    if (!unsignedProven && !deadRefused) return checkedContinuation(original, reply);
    const proof = unsignedProven ? provenUnsignedAbsence(reply.reason, address) : deadRefusedCreate(reply.reason, address);
    addresses.set(proof, logicalAddress);
    return proof;
  });
}

const failureKind = (failure) => (failure?.name === 'TimeoutError' || failure?.code === 'ETIMEDOUT' ? 'timeout' : failure?.code === REPLY_LIMIT_CODE ? 'reply-limit' : 'reader');

/** Why a read failed, looking through one wrapping error: 'timeout', 'reply-limit' (reply over an admission limit) or 'reader' (the capability's own error). */
export function readFailureCode(failure) {
  return [failure, failure?.cause].map(failureKind).find((kind) => kind !== 'reader') ?? 'reader';
}
