// The rules a release policy, and the archives packed under it, must meet. The release checks and the strict release set
// verifier share these checks; each one reads only its arguments.
import { isDeepStrictEqual } from "node:util";
import semver from "semver";

// The five release packages and their directories, in publish order.
const RELEASE_PACKAGES = [
  ["@kynesyslabs/dacs", "."],
  ["@kynesyslabs/dacs-node", "packages/dacs-node"],
  ["@kynesyslabs/dacs-client", "packages/dacs-client"],
  ["@kynesyslabs/dacs-seller", "packages/dacs-seller"],
  ["create-dacs-agent", "packages/create-dacs-agent"],
];
// The subpaths whose import may fail on Node 20 only because node:sqlite is absent there. A policy can narrow this table
// but never widen it, so a new exception is a reviewed code change.
const NODE20_IMPORT_REJECTIONS = { "@kynesyslabs/dacs-client": ["./wallet/durable-journal"] };
const POLICY_KEYS = ["plannedVersion", "engines", "packages", "seller", "sellerOrigin"];
const MAX_SELLER_FIELD_LENGTH = 256;
const REQUIRED_DEFINITION_KEYS = ["name", "directory", "requiredExports", "allow"];
const DEFINITION_KEYS = [...REQUIRED_DEFINITION_KEYS, "exactExports", "node20ImportRejections", "packedContent", "preparationManifestSha256"];
const MAX_EXPORT_KEYS = 64;
const MAX_EXPORT_KEY_LENGTH = 128;
const MAX_PATH_ENTRIES = 256;
const MAX_PATH_LENGTH = 200;

/** True for a non-null object that is not an array. */
export const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The matcher for one allow-list or packed-content glob. Only `*` (within one segment) and a whole `**` segment followed by
 * `/` (any number of directories) are special; every other character is literal.
 */
export function pathPattern(glob) {
  return new RegExp("^" + glob.split(/(\*\*\/|\*)/).map(part =>
    part === "**/" ? "(?:.*/)?" : part === "*" ? "[^/]*" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("") + "$");
}

// Each check below returns its defect as text, or "" when the value is acceptable.
function exportKeyDefect(key) {
  if (key.length > MAX_EXPORT_KEY_LENGTH) return `is longer than ${MAX_EXPORT_KEY_LENGTH} characters`;
  if (key === ".") return "";
  const segments = key.slice(2).split("/");
  return !key.startsWith("./") || /[*\\]/.test(key) || segments.some(segment => ["", ".", ".."].includes(segment)) ? "is not a ./ subpath" : "";
}

function globDefect(glob) {
  if (glob.length === 0 || glob.length > MAX_PATH_LENGTH) return `must be 1 to ${MAX_PATH_LENGTH} characters`;
  if (glob.startsWith("/") || /[\\\0]/.test(glob) || glob.split("/").includes("..")) return "is not a relative path";
  if (glob.split("/").some(segment => segment.includes("**") && segment !== "**") || /\*\*(?!\/)/.test(glob)) {
    return "uses ** other than as a whole segment followed by /";
  }
  return "";
}

const literalPathDefect = path => (path.includes("*") ? "must name one file, without *" : globDefect(path));

function listDefects(what, list, max, itemDefect) {
  if (!Array.isArray(list) || list.length === 0 || list.length > max) return [`${what} must be a non-empty array of at most ${max} entries`];
  if (new Set(list).size !== list.length) return [`${what} has a duplicate entry`];
  return list.flatMap(item => {
    const defect = typeof item === "string" ? itemDefect(item) : "is not a string";
    return defect ? [`${what} entry ${JSON.stringify(item)} ${defect}`] : [];
  });
}

function packedContentDefects(label, content) {
  const keys = isRecord(content) ? Object.keys(content) : [];
  if (keys.length === 0 || keys.some(key => key !== "required" && key !== "forbidden")) {
    return [`${label}: packedContent must hold required, forbidden or both, and nothing else`];
  }
  return [
    ...(Object.hasOwn(content, "required") ? listDefects(`${label}: packedContent.required`, content.required, MAX_PATH_ENTRIES, literalPathDefect) : []),
    ...(Object.hasOwn(content, "forbidden") ? listDefects(`${label}: packedContent.forbidden`, content.forbidden, MAX_PATH_ENTRIES, globDefect) : []),
  ];
}

function definitionDefects(definition, [name, directory], index) {
  if (!isRecord(definition)) return [`packages[${index}] must be an object`];
  const label = typeof definition.name === "string" ? definition.name : `packages[${index}]`;
  const defects = Object.keys(definition).flatMap(key => key.startsWith("preparation") && !DEFINITION_KEYS.includes(key) ?
    [`${label}: preparation field is not allowed: ${key}`] :
    DEFINITION_KEYS.includes(key) ? [] : [`${label}: unknown package key: ${key}`]);
  for (const key of REQUIRED_DEFINITION_KEYS) if (!Object.hasOwn(definition, key)) defects.push(`${label}: missing ${key}`);
  if (definition.name !== name || definition.directory !== directory) defects.push(`packages[${index}] must be ${name} in ${directory}`);
  defects.push(...listDefects(`${label}: requiredExports`, definition.requiredExports, MAX_EXPORT_KEYS, exportKeyDefect));
  defects.push(...listDefects(`${label}: allow`, definition.allow, MAX_PATH_ENTRIES, globDefect));
  if (Object.hasOwn(definition, "exactExports") && typeof definition.exactExports !== "boolean") defects.push(`${label}: exactExports must be a boolean`);
  if (Object.hasOwn(definition, "preparationManifestSha256") &&
      !(typeof definition.preparationManifestSha256 === "string" && /^[0-9a-f]{64}$/.test(definition.preparationManifestSha256))) {
    defects.push(`${label}: preparationManifestSha256 must be a lowercase 64-character hex digest`);
  }
  if (Object.hasOwn(definition, "node20ImportRejections") && !isDeepStrictEqual(definition.node20ImportRejections, NODE20_IMPORT_REJECTIONS[name])) {
    defects.push(`${label}: node20ImportRejections must be ${NODE20_IMPORT_REJECTIONS[name] ? JSON.stringify(NODE20_IMPORT_REJECTIONS[name]) : "absent"}`);
  } else if (Array.isArray(definition.node20ImportRejections) && Array.isArray(definition.requiredExports) &&
      !definition.node20ImportRejections.every(subpath => definition.requiredExports.includes(subpath))) {
    defects.push(`${label}: node20ImportRejections must name required exports`);
  }
  if (Object.hasOwn(definition, "packedContent")) defects.push(...packedContentDefects(label, definition.packedContent));
  return defects;
}

/**
 * Checks a parsed release policy with optional `seller` and `sellerOrigin`.
 * Requires `plannedVersion` (a semver version), `engines` (exactly a `node` semver range) and
 * `packages` (the five release packages in publish order, each with its required exports, allow-list and optional exact
 * export flag, Node 20 import rejections, packed-content rules and an optional preparation manifest digest). Returns nothing;
 * throws one Error with one defect per line, naming every unknown key and every other `preparation` field.
 * Its `field` identifies the first malformed seller field, if any.
 */
export function validatePolicy(policy) {
  if (!isRecord(policy)) throw new Error("policy must be an object");
  const defects = Object.keys(policy).flatMap(key => key.startsWith("preparation") ? [`preparation field is not allowed: ${key}`] :
    POLICY_KEYS.includes(key) ? [] : [`unknown policy key: ${key}`]);
  if (typeof policy.plannedVersion !== "string" || semver.valid(policy.plannedVersion) !== policy.plannedVersion) {
    defects.push("plannedVersion must be a semver version");
  }
  let field;
  if (Object.hasOwn(policy, "seller") && (typeof policy.seller !== "string" || !policy.seller.trim() || policy.seller.length > MAX_SELLER_FIELD_LENGTH)) {
    field = "seller";
    defects.push("seller must be a non-empty seller identifier of at most 256 characters");
  }
  if (Object.hasOwn(policy, "sellerOrigin")) {
    const origin = policy.sellerOrigin;
    const url = typeof origin === "string" && origin.length <= MAX_SELLER_FIELD_LENGTH && URL.canParse(origin) ? new URL(origin) : null;
    if (url?.protocol !== "https:" || url.origin !== origin) {
      field ??= "sellerOrigin";
      defects.push("sellerOrigin must be an HTTPS origin of at most 256 characters");
    }
  }
  const engines = policy.engines;
  if (!isRecord(engines) || Object.keys(engines).join() !== "node" || typeof engines.node !== "string" || engines.node.trim() === "" ||
      semver.validRange(engines.node) === null) defects.push("engines must hold exactly node, a semver range");
  if (!Array.isArray(policy.packages) || policy.packages.length !== RELEASE_PACKAGES.length) {
    defects.push(`packages must list exactly the ${RELEASE_PACKAGES.length} release packages`);
  } else policy.packages.forEach((definition, index) => defects.push(...definitionDefects(definition, RELEASE_PACKAGES[index], index)));
  if (defects.length) {
    const error = new Error(defects.join("\n"));
    if (field) error.field = field;
    throw error;
  }
}

/**
 * When `definition.exactExports` is true, requires the manifest's export keys to be exactly the definition's
 * `requiredExports`; a pattern key is never listed. Returns nothing; throws one Error naming the missing and unlisted keys.
 */
export function validateExactExports(definition, manifest) {
  if (definition.exactExports !== true) return;
  const declared = isRecord(manifest) ? manifest.exports : undefined;
  const exports = isRecord(declared) ? declared : {};
  const keys = Object.keys(exports);
  const missing = definition.requiredExports.filter(key => !keys.includes(key));
  const unlisted = keys.filter(key => key.includes("*") || !definition.requiredExports.includes(key));
  if (missing.length || unlisted.length) throw new Error(`export keys differ from the policy: missing [${missing.join(", ")}], unlisted [${unlisted.join(", ")}]`);
}

/**
 * Checks an archive's members against `definition.packedContent`: each required path must be among `files` and its packed
 * bytes (`readPacked(path)`) must equal its source bytes (`readSource(path)`); no member may match a forbidden glob.
 * Resolves with nothing, without reading, when the definition has no packed-content rules; rejects with one Error holding
 * one defect per line.
 */
export async function validatePackedContent(definition, files, readPacked, readSource) {
  const content = definition.packedContent;
  if (content === undefined) return;
  const defects = [];
  for (const path of content.required ?? []) {
    if (!files.includes(path)) { defects.push(`missing required packed file: ${path}`); continue; }
    try {
      const packed = await readPacked(path), source = await readSource(path);
      if (!packed.equals(source)) defects.push(`packed file differs from source: ${path}`);
    } catch (error) { defects.push(`cannot read ${path}: ${error.message}`); }
  }
  for (const glob of content.forbidden ?? []) {
    const matcher = pathPattern(glob);
    for (const file of files) if (matcher.test(file)) defects.push(`forbidden packed file: ${file}`);
  }
  if (defects.length) throw new Error(defects.join("\n"));
}
