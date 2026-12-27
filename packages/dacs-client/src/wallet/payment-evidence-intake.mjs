import { canonicalize, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { settleOnAbort } from '../util/http.mjs';

const NODE_ADDRESS_PREFIX = 'did:demos:agent:';
export const SHA256_HEX = /^[0-9a-f]{64}$/;
const INPUT_FIELDS = ['logicalAddress', 'artifact', 'writer', 'artifactKind', 'jobId', 'receiptContentHash'];

export const refuse = (code, cause) => new OperationError(code, code, undefined, cause === undefined ? undefined : { cause });
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isText = value => typeof value === 'string' && value.length > 0;
export const isWholeDem = value => Number.isSafeInteger(value) && value >= 0;
export const isHeight = value => Number.isSafeInteger(value) && value >= 0;
export const sameJson = (left, right) => JSON.stringify(left) === JSON.stringify(right);

// Orders callers in this process. A waiter that aborts leaves its slot to the call ahead of it, so nobody runs beside a stalled call.
export function createQueue() {
  let tail = Promise.resolve();
  return async function inQueue(signal, work) {
    const ahead = tail;
    let release;
    tail = new Promise(resolve => { release = resolve; });
    try { await settleOnAbort(ahead, signal); } catch (error) { ahead.then(release); throw error; }
    try { return await work(); } finally { release(); }
  };
}

// The exact input with its storage program name and digest, or signer_input_invalid. Members the evidence CREATE does not carry are refused.
export function checkedInput(input, signer) {
  if (!isObject(input) || Object.keys(input).some(name => !INPUT_FIELDS.includes(name))) throw refuse('signer_input_invalid');
  const fields = Object.fromEntries(INPUT_FIELDS.map(name => [name, input[name]]));
  const valid = [fields.logicalAddress, fields.artifactKind, fields.jobId].every(isText) && isObject(fields.artifact)
    && fields.writer === `${NODE_ADDRESS_PREFIX}${signer.slice(2)}` && SHA256_HEX.test(fields.receiptContentHash);
  if (!valid) throw refuse('signer_input_invalid');
  try { return { ...fields, programName: logicalToStorageProgramName(fields.logicalAddress), inputDigest: sha256Hex(canonicalize(fields)) }; }
  catch (cause) { throw refuse('signer_input_invalid', cause); }
}
