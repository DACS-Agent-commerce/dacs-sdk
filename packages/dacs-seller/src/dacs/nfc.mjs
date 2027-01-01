import { canonicalize } from '@kynesyslabs/dacs/canonical';

export function isNfc(value) {
  const text = value.replace(/\p{Cs}/gu, '\ufffd');
  try { return canonicalize(text) === JSON.stringify(text); } catch { return false; }
}
