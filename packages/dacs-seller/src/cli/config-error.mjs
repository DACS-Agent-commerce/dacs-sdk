// The seller.json refusal class, in a module that imports nothing, so the command line can recognise it without loading the
// config parser and what it imports.

export const PROFILE_FILE_HINT = 'This installation is damaged. Reinstall the same version of the package and keep the data folder. Orders that are already paid go on after that.';

/**
 * A refused seller.json or Listing: `code` says why, `field` is the key path at
 * fault ('$' for the whole document), `cause` keeps the underlying error and
 * `canonical` (origins only) gives the spelling that would have been accepted.
 */
export class SellerConfigError extends TypeError {
  static bandReason(code, field) {
    if (field !== 'listing.band' && !field.startsWith('listing.band.')) return undefined;
    if (code === 'talk-too-long') return 'This price talk could take longer than a purchase may last. Use fewer turns, a shorter time per turn or a longer delivery time.';
    if (code === 'seller_config_invalid') return 'Give either priceDem or one complete band.';
    return undefined;
  }

  constructor(code, field, cause, canonical) {
    super(`${code}{${field}}`, cause === undefined ? undefined : { cause });
    if (code === 'seller_config_invalid' && field === 'listing.deadlineSecAfterCommit') {
      this.hint = 'Set listing.deadlineSecAfterCommit to at least 61 seconds. The seller needs more than 60 seconds left to sign a commitment.';
      this.message += ' ' + this.hint;
    }
    this.name = 'SellerConfigError';
    this.code = code;
    this.field = field;
    if (canonical !== undefined) this.canonical = canonical;
  }
}
