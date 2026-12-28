// Unshipped test helper: rows of the wallet's dispatch history as the client's effect boundary writes them.
import { createHash } from 'node:crypto';
import { signedTransaction as sign } from '../../../../test/helpers/node-transaction-answer.mjs';
import { seller } from './protocol-fixture.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

/** A signed wallet transaction whose hash is the one of its content. */
export function signedTransaction(content, wallet = seller, prefix = '') {
  return sign({ from_ed25519_address: content.from, ...content }, (text) => `0x${wallet.signBytes(Buffer.from(text)).toString('hex')}`, prefix);
}

/** One `[key, record]` row of the artifact `bytes`; a `signed` record keeps the bytes. */
export function historyRow({ lane, operationId, bytes, passId = 'p1', state = 'signed' }) {
  const artifactHash = sha256(bytes);
  return [`eb/${encodeURIComponent(lane)}/${artifactHash}/${passId}/${state}`,
    { lane, artifactHash, passId, state, operationId, ...(state === 'signed' ? { bytes: Buffer.from(bytes).toString('base64') } : {}) }];
}

/** The rows of one pass over `transaction`: its signed record and the start of its confirmation, or `states`. */
export const signedHistory = (transaction, { states = ['signed', 'confirm-started'], ...fields }) =>
  states.map((state) => historyRow({ ...fields, state, bytes: Buffer.from(JSON.stringify(transaction)) }));

/** The rows of one general wallet message as the client's boundary saves them: signed, and released with `states`. */
export const messageHistory = ({ states = ['dispatch-started'], pinVersion, lane = 'wallet-message:38ebf47c-8e04-4ac7-8c39-a3faa01dbff9', bytes = Buffer.from('ab'.repeat(64)) }) =>
  ['signed', ...states].map((state) => { const [key, record] = historyRow({ lane, operationId: lane, bytes, state });
    return [key, { ...record, kind: 'signature', paidWrite: false, pinVersion, ...(/held$/.test(state) ? { cause: 'operator_stopped' } : {}) }]; });
