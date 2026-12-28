import { isDeepStrictEqual } from 'node:util';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { assertNewText } from '../util/combining.mjs';
import { isSavedText } from '../util/saved-text.mjs';

// The writer's signature has been checked. Over-limit readback text still
// has to match that CREATE. Canonical comparison bounds work on retained runs.
function checkSignedField(value, signed) {
  try { assertNewText(value); } catch (error) {
    if (error.code !== 'canonical.combining_mark_limit' || signed === undefined) throw error;
    if (!isDeepStrictEqual(value, signed) && canonicalize(value) !== canonicalize(signed)) throw error;
  }
}

// An Agreement also needs a copy held by the order or the wallet. A signed
// delivery can be the buyer's first copy of the goods.
export function checkStorageText(native, op, signed, savedAgreement, planned) {
  const agreement = op?.metadata?.artifactKind === 'Agreement' || signed?.metadata?.artifactKind === 'Agreement';
  for (const record of [native, op]) {
    checkSignedField(record?.metadata, signed?.metadata);
    if (!agreement) {
      checkSignedField(record?.data, signed?.data);
      continue;
    }
    try { assertNewText(record?.data); } catch (error) {
      if (!isSavedText(record?.data, savedAgreement) && !isSavedText(record?.data, planned)) throw error;
    }
  }
}
