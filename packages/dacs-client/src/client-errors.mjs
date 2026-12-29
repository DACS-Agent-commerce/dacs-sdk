import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
export class OperationError extends Error {
  constructor(code, message, details, options) { super(message, options); this.name = 'OperationError'; this.code = code; this.details = details; }
}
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
