import { isDeepStrictEqual } from 'node:util';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { assertNewText } from './combining.mjs';

// Received JSON may use another spelling of the saved text. The SDK's
// canonicalizer uses bounded NFC for long runs and preserves member names.
export function isSavedText(value, saved) {
  if (saved === undefined || saved === null || value === undefined) return false;
  if (isDeepStrictEqual(value, saved)) return true;
  try { return canonicalize(value) === canonicalize(saved); }
  catch { return false; }
}

/** Applies the combining-mark limit to `value`, unless it is one of the values in `saved`. Throws canonical.combining_mark_limit. */
export function assertUnsavedText(value, ...saved) {
  try { assertNewText(value); } catch (error) {
    if (!saved.some((known) => isSavedText(value, known))) throw error;
  }
}
