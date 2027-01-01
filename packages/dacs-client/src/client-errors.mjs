import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
export class OperationError extends Error {
  constructor(code, message, details, options) { super(message, options); this.name = 'OperationError'; this.code = code; this.details = details; }
}
const safeStartText = v => typeof v === 'string' && v.length > 0 && v.length <= 220 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v);
export const previousPurchase = items => {
  if (!items?.length) return new OperationError('previous_purchase_open', 'An open purchase has to be finished with the previous version first. Nothing was changed.');
  const shown = items.slice(0, 3).map(v => safeStartText(v) ? v : 'unreadable record');
  const lead = items.length === 1 ? (shown[0] === 'unreadable record' ? 'An unreadable purchase record' : `Open purchase ${shown[0]}`)
    : `${items.length} open purchases (${shown.join('; ')}${items.length > 3 ? '; ...' : ''})`;
  return new OperationError('previous_purchase_open', `${lead} must be finished or ended with the previous version first. Nothing was changed.`);
};
export class NotWiredError extends OperationError {
  constructor(seam) { super('client_not_wired', seam + ' is not wired; D11 must supply this integration'); this.name = 'NotWiredError'; this.seam = seam; }
}
export const requestHashOf = request => sha256Hex(canonicalize(request));

// Before transmit no bytes have been written. From the first write on, dispatch is uncertain.
const PHASES_BEFORE_TRANSMIT = new Set(['resolve', 'admit', 'connect', 'tls', 'prepare']);

/** A seller transport failure records the request phase, the failure category and the underlying cause. */
export class SellerHttpsConnectorError extends Error {
  constructor(phase, causeCode, message, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'SellerHttpsConnectorError';
    this.code = causeCode === 'tls' ? 'seller_tls_unusable' : 'seller_https_failed';
    this.causeCode = causeCode;
    this.phase = phase;
    this.dispatched = PHASES_BEFORE_TRANSMIT.has(phase) ? false : 'unknown';
  }
}
