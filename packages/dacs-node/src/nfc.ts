import { canonicalize } from "@kynesyslabs/dacs/canonical";

export function isNfc(value: string): boolean {
  // Lone surrogates separate runs just like the replacement character.
  const text = value.replace(/\p{Cs}/gu, "\ufffd");
  try {
    return canonicalize(text) === JSON.stringify(text);
  } catch {
    return false;
  }
}
