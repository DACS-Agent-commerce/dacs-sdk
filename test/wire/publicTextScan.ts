// The checks the public-text scan applies to a published text: private source coordinates, private source file names and
// internal editorial wording. Forbidden terms are built by concatenation so this file passes its own scan.
export const INTERNAL_NAMES = new RegExp(`\\b(?:${[
  ["Ha", "yk"], ["Day", "break"], ["Co", "dex"], ["As", "tra"], ["Clau", "de worker"],
].map(parts => parts.join("")).join("|")})\\b`, "i");
export const PRIVATE_COORDINATES: ReadonlyArray<readonly [string, RegExp]> = [
  ["a frontend commit citation", /\b[Ff]rontend\b[^\n]{0,80}?\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/],
  ["a frontend repository entry", /"repo"\s*:\s*"frontend"/],
  ["a frontend pull request", /\bfrontend\b\s*(?:PR\s*|pull request\s*)?#\d+/i],
];
const EDITORIAL = /proposed[ ]to[ ]the[ ]Standard/i;

/** The private JavaScript module file names, outside the public wire scripts, that `text` names. */
export const pluginSourceFiles = (text: string): string[] => [...text.matchAll(new RegExp("[\\w./-]*\\." + "mjs\\b", "g"))]
  .map(m => m[0]).filter(name => !name.startsWith("scripts/wire/"));

/**
 * Returns what the scan finds in `text`, one description each: a private coordinate, an internal name or editorial wording,
 * and, with `sourceFiles`, a private source file name. An empty list is a clean text.
 */
export function publicTextFindings(text: string, { sourceFiles = true }: { sourceFiles?: boolean } = {}): string[] {
  const findings = PRIVATE_COORDINATES.filter(([, pattern]) => pattern.test(text)).map(([what]) => what);
  if (INTERNAL_NAMES.test(text)) findings.push("an internal name");
  if (EDITORIAL.test(text)) findings.push("internal editorial wording");
  if (sourceFiles) findings.push(...pluginSourceFiles(text).map(name => `a private source file ${name}`));
  return findings;
}
