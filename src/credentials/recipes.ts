const HEX_32 = /^[0-9a-f]{64}$/;

/** Said wherever a checked credential is shown in detail: the publishing phase (GOV-2) and who signed (GOV-1). */
export function recipePhaseSentence(signedBy: string | null): string {
  if (signedBy === null) {
    return "The rules for this check come with this program (in-code, phase PA-1). They weren't read from the public registry, and nobody has signed them yet.";
  }
  if (typeof signedBy !== "string" || !HEX_32.test(signedBy)) {
    throw new TypeError("signedBy must be 64 lower-case hex digits or null");
  }
  return `The rules for this check come with this program (in-code, phase PA-1), signed by ${signedBy}. They weren't read from the public registry.`;
}
