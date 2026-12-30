// The request to go on with a two-sided purchase after a restart: its exact text and the check of that text.
// It names no amount and no payee, and it is never an approval to pay.
import { OperationError } from '../client-errors.mjs';

export const CONTINUE_PURPOSE = 'continue-purchase';
export const CONTINUE_STATEMENT = 'This lets the purchase go on after a restart. It pays nothing. You will be asked separately before anything is paid.';
const LINES = Object.freeze(['origin', 'purpose', 'address', 'connection', 'dacs-job', 'operation', 'seller', 'terms-hash', 'nonce', 'issued-at', 'expires-at']);
const BINDING = Object.freeze(['connection', 'dacs-job', 'operation', 'seller', 'terms-hash']);
const HEX64 = /^[a-f0-9]{64}$/, NONCE = /^[A-Za-z0-9_-]{22}$/;
const oneLine = value => typeof value === 'string' && /^[\x20-\x7e]+$/.test(value);
const keyOf = value => /([a-f0-9]{64})$/i.exec(String(value))?.[1].toLowerCase();

/** The members that the request names: the purchase, its job, seller and terms, and the connection that goes on. */
export function continueBinding(operation, connection) {
  return { connection, 'dacs-job': operation.terms.protocol.jobId, operation: operation.id, seller: operation.terms.seller.claim, 'terms-hash': operation.termsHash };
}

/** The exact text that the wallet signs. `requester` is the first line's name for the origin. Throws challenge_binding_invalid for any other set of members or a value that is not one plain line. */
export function continueRequestText({ requester, origin, address, binding, nonce, issuedAt, expiresAt }) {
  const keys = Object.keys(binding ?? {});
  if (keys.length !== BINDING.length || !BINDING.every(key => Object.hasOwn(binding, key) && oneLine(binding[key]))) {
    throw new OperationError('challenge_binding_invalid', 'the request to go on names exactly the connection, job, purchase, seller and terms');
  }
  const values = { origin, purpose: CONTINUE_PURPOSE, address, ...binding, nonce, 'issued-at': issuedAt, 'expires-at': expiresAt };
  return [`${requester} requests a DACS wallet signature`, '', CONTINUE_STATEMENT, '', ...LINES.map(name => `${name}: ${values[name]}`)].join('\n');
}

const isoTime = value => { const ms = Date.parse(value); return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : NaN; };

/**
 * Checks the exact text before a wallet is asked, whatever label or service message came with it. Every line must be known, in its
 * place, and equal to the saved purchase and to the service's own `origin`. Returns the connection and the end that the text names.
 * @throws {OperationError} continue_request_refused
 */
export function checkContinueText(text, { operation, origin, now }) {
  const refuse = why => { throw new OperationError('continue_request_refused', `This request was not signed: ${why}.`); };
  const raw = typeof text === 'string' ? text.split('\n') : [];
  if (raw.length !== LINES.length + 4 || raw[1] !== '' || raw[2] !== CONTINUE_STATEMENT || raw[3] !== '') refuse('its text is not the form to go on after a restart');
  const line = {};
  for (const [i, name] of LINES.entries()) {
    const value = raw[i + 4].startsWith(`${name}: `) ? raw[i + 4].slice(name.length + 2) : null;
    if (!oneLine(value)) refuse('it has a line that this form does not have');
    line[name] = value;
  }
  let host;
  try { host = new URL(line.origin).host; } catch { refuse('its origin is unreadable'); }
  if (![host, line.origin].some(name => raw[0] === `${name} requests a DACS wallet signature`) || line.origin !== origin) refuse('it was made for another website');
  if (line.purpose !== CONTINUE_PURPOSE) refuse('it was made for another purpose');
  const { buyer, seller } = operation.terms, expected = { address: buyer.wallet, ...continueBinding(operation, line.connection) };
  for (const [name, value] of Object.entries(expected)) if (line[name] !== value) refuse('it does not name this purchase');
  // An opaque digest is the one value that the saved purchase cannot confirm. It must not carry the payee.
  if (!HEX64.test(line.connection) || [seller.payee, seller.claim, buyer.wallet].some(value => keyOf(value) === line.connection)) refuse('its connection is unreadable');
  if (!NONCE.test(line.nonce)) refuse('its one-time value is unreadable');
  const issued = isoTime(line['issued-at']), end = isoTime(line['expires-at']);
  if (!Number.isSafeInteger(now) || !(end > now) || !(end > issued) || !(end <= Date.parse(operation.expiresAt))) refuse('its time is over or unreadable');
  return { connection: line.connection, expiresAt: line['expires-at'] };
}
