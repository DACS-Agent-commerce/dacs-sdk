import { canonicalize } from "@kynesyslabs/dacs/canonical";
import { TP1_PROFILE_REVISION } from "@kynesyslabs/dacs/wire";

/** Whether `value` is in form NFC. The two-sided build also refuses text that has no canonical form. */
export function isNfc(value: string): boolean {
  if (TP1_PROFILE_REVISION === "TP-1") return value.normalize("NFC") === value;
  // Lone surrogates separate runs just like the replacement character.
  const text = value.replace(/\p{Cs}/gu, "\ufffd");
  try {
    return canonicalize(text) === JSON.stringify(text);
  } catch {
    return false;
  }
}
