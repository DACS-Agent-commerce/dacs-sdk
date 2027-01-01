// Display helpers for a refusal returned by another party. The received text is
// never interpolated into errors; only plain ASCII word codes within the bound
// are preserved.

// Lower-case ASCII words joined by single underscores, with the one prefix that carries a digit.
const PLAIN_CODE = /^(?:tp1_)?[a-z]+(?:_[a-z]+)*$/;
// The longest code in use. Fifty-one characters from this 27-character alphabet hold fewer than 256 bits.
const MAX_CODE_LENGTH = 51;

/** The refusal code `code` when it is plain words of at most 51 characters, or else `seller_refusal_invalid`. */
export function peerCode(code: unknown): string {
  return typeof code === "string" && code.length <= MAX_CODE_LENGTH && PLAIN_CODE.test(code) ? code : "seller_refusal_invalid";
}

/** The one sentence an error shows for a seller's refusal; `code` is checked through `peerCode`. */
export const peerRefusalText = (code: string): string => `the seller refused this request: ${peerCode(code)}`;
