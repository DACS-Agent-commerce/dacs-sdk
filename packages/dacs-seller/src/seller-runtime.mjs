// The Node versions the seller's write paths (`start`, `listing publish` and the key's signing roles) run on. It imports
// nothing, so a read-only command can report the need without loading SQLite or the key module.

/** True when `version` (a `process.version` string) is in the package's engines range, Node ^22.22.2 || ^24.15.0; false for any other text. */
export function runtimeSupported(version) {
  const [major, minor, patch] = /^v(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number) ?? [];
  return (major === 22 && (minor > 22 || (minor === 22 && patch >= 2))) || (major === 24 && minor >= 15);
}
