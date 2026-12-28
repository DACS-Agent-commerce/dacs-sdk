import { sha256Hex } from '@kynesyslabs/dacs';
import { isDeepStrictEqual } from 'node:util';
import { operationMetadata } from './effect-history.mjs';
import { nativePayloadDigest } from './payload-helpers.mjs';

// After a confirmed failure used the number, a signature kept before send
// can be accounted for by its own cancellation on this payer's lane.
// Check the same bytes and payment again when saving the next cancellation.
export async function cancelledAtNumber({ records, record, transaction, pins, payment, termsOf, cancellations, operationId }) {
  const { content, hash } = transaction, other = termsOf(content), own = termsOf(payment.content);
  const complete = value => value?.payer && value.to && value.amountOs && Number.isSafeInteger(value.nonce);
  if (!complete(own) || !complete(other) || other.nonce !== own.nonce || own.payer !== payment.content.from
      || other.payer !== own.payer || content.from !== own.payer || content.data[1].nativeOperation !== 'send'
      || (other.to === own.to && other.amountOs === own.amountOs) || hash === payment.hash
      || record.pinVersion !== pins.pinVersion || !record.operationId || !record.passId) return false;
  const text = JSON.stringify(transaction);
  if (record.bytes !== Buffer.from(text).toString('base64') || record.artifactHash !== sha256Hex(text)
      || hash !== sha256Hex(JSON.stringify(content))) return false;
  const pass = records.filter(r => r.artifactHash === record.artifactHash || r.operationId === record.operationId);
  if (pass[0] !== record || pass.length > 2 || (pass.length === 2 && (pass[1].state !== 'signed-held'
      || pass[1].passId !== record.passId || !isDeepStrictEqual(operationMetadata(pass[1]), operationMetadata(record))))) return false;
  const digest = await nativePayloadDigest(content);
  const matches = cancellations.filter(row => row.payloadDigest === digest);
  if (matches.length !== 1) return false;
  const [prior] = matches;
  return prior.operationId === record.operationId && prior.operationId !== operationId
    && prior.nonce === other.nonce && prior.to === other.to && prior.amountOs === other.amountOs
    && cancellations.every(row => row === prior || row.operationId !== prior.operationId);
}
