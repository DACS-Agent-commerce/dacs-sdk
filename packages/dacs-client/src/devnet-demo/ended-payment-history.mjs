import { sha256Hex } from '@kynesyslabs/dacs';
import { nodeProjectedNonce } from '../dacs/chain.mjs';
import { nativeTransferTerms } from '../wallet/devnet-native-transport.mjs';
import { provenEnd } from '../wallet/native-dispatch-history.mjs';

const hashOf = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const mark = /^(?:signed-held|observed|(?:recovery-)?(?:confirm|dispatch)-(?:started|withheld|unknown|acknowledged))$/;

// Under the payer lock, account for every signed native transfer at this number, including passes with no broadcast row.
// Every other native transfer here needs its own retained end.
export function signedTransfersEnded({ records, signed }, rows, pins, { from, expectedNonce, reportedTxHash, payload }) {
  const passes = new Map(), intents = new Map(rows);
  for (const { artifactHash, passId, state, operationId } of records) {
    if (typeof operationId !== 'string' || !operationId) return false;
    const key = `${artifactHash}/${passId}`;
    if (state === 'signed') passes.set(key, operationId);
    else if (!mark.test(state) || passes.get(key) !== operationId) return false;
  }
  return signed.every(({ record, transaction }) => {
    const { content, hash } = transaction, bytes = Buffer.from(record.bytes, 'base64');
    const nonce = nodeProjectedNonce(content.nonce);
    if (bytes.toString('base64') !== record.bytes || sha256Hex(bytes) !== record.artifactHash
        || !hashOf(hash) || nonce === null || typeof content.from !== 'string') return false;
    if (content.type === 'storageProgram' || nonce !== expectedNonce) return true;
    const terms = nativeTransferTerms(content);
    if (!terms?.payer || !terms.to || !terms.amountOs) return false;
    if (terms.payer !== from && content.from !== from) return true;
    if (hash === reportedTxHash) return true;
    const copyRow = intents.get(`devnet/native-transfer/${hash}`);
    if (copyRow?.stage === 'observed') {
      const own = nativeTransferTerms(payload?.content);
      return Boolean(own?.to && own.amountOs && (terms.to !== own.to || terms.amountOs !== own.amountOs)
        && copyRow.hash === hash && copyRow.nonce === expectedNonce && record.pinVersion === pins.pinVersion
        && ['network', 'chainIdentity', 'pinVersion'].every(key => copyRow.networkBinding?.[key] === pins[key])
        && JSON.stringify(copyRow.signedTransaction) === JSON.stringify(transaction));
    }
    return record.pinVersion === pins.pinVersion && provenEnd(copyRow, transaction, pins, expectedNonce);
  });
}
