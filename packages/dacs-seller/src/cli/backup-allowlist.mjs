// Which entries of a seller data directory a backup copies, judged by name alone. The copied stores are the rows of the start's
// source-store inventory, except the resume proof ledger: a row's path, or a name its pattern admits, is copied by the row's kind
// (`plain` byte for byte, `sqlite` through SQLite's online backup, `directory` made and walked) and looked for with the row's
// requirement. A named family of keys, locks, temporaries, side files and the resume proof ledger is excluded. Every other entry
// is unclassified: the backup counts it and copies nothing. Nothing here reads, walks or checks the disk.
import { SUSPENSIONS_ROOT } from '../dacs/effect-history.mjs';
import { SELLER_STATE_LOCK_FILE } from '../devnet-demo/seller-state-lock.mjs';
import { SELLER_APPROVAL_LEDGER_FILE, SELLER_KEY_FILE, SELLER_SESSION_KEY_FILE } from './config.mjs';
import { START_SOURCE_STORE_INVENTORY } from './start-source-stores.mjs';

// The longest file name a filesystem stores (NAME_MAX); a fenced-store id leaves room for its `.json`.
const MAX_FILE_NAME_BYTES = 255;
const MAX_SAFE_ID_LENGTH = MAX_FILE_NAME_BYTES - '.json'.length;
const SHA256_HEX = '[0-9a-f]{64}';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// The Listing writer's five stage file names, without `.json`.
const LISTING_STAGES = Object.freeze(['1-intent', '2-presentation', '3-draft', '4-listing-signature', '5-published']);
const KINDS = Object.freeze(['plain', 'sqlite', 'directory']);
const REQUIREMENTS = Object.freeze(['always', 'after-marker', 'optional']);

const EXCLUDED = Object.freeze({ disposition: 'excluded' });
const UNCLASSIFIED = Object.freeze({ disposition: 'unclassified' });

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The SDK fenced store names a file by encodeURIComponent of its id; any other spelling of the same id is not its file.
const isEncodedUriComponent = (value) => {
  try { return encodeURIComponent(decodeURIComponent(value)) === value; } catch { return false; }
};

// Each placeholder an inventory pattern uses: the characters its name may have, and a check on the whole captured name.
const PLACEHOLDERS = Object.freeze({
  lane: { name: '[A-Za-z0-9][A-Za-z0-9._-]{0,127}', valid: (lane) => lane !== SUSPENSIONS_ROOT[1] },
  '8-digit': { name: '[0-9]{8}' },
  key: { name: SHA256_HEX },
  op: { name: SHA256_HEX },
  n: { name: '0|[1-9][0-9]{0,15}', valid: (index) => Number(index) <= Number.MAX_SAFE_INTEGER },
  listingId: { name: '[A-Za-z0-9._~-]{1,128}', valid: (listingId) => !/^\.+$/.test(listingId) },
  'known-stage': { name: LISTING_STAGES.join('|') },
  'safe-id': { name: `[A-Za-z0-9%!'()*._~-]{1,${MAX_SAFE_ID_LENGTH}}`, valid: isEncodedUriComponent },
});

// One inventory path as an anchored expression: `{a,b}` is one of its choices and each `<name>` a captured placeholder. Throws
// for a placeholder this module does not know, so an inventory change fails at load instead of copying an unchecked name.
function compileStorePath(path) {
  const placeholders = [];
  const literalOrPlaceholder = (text) => text.split(/(<[^>]+>)/).map((part) => {
    const name = /^<([^>]+)>$/.exec(part)?.[1];
    if (name === undefined) return escapeRegExp(part);
    if (!Object.hasOwn(PLACEHOLDERS, name)) throw new TypeError(`the start inventory path ${path} has an unknown placeholder <${name}>`);
    // A lifecycle file belongs only to the job directory with that same key.
    if (name === 'key' && placeholders.includes(PLACEHOLDERS.key)) return '\\' + (placeholders.indexOf(PLACEHOLDERS.key) + 1);
    placeholders.push(PLACEHOLDERS[name]);
    return `(${PLACEHOLDERS[name].name})`;
  }).join('');
  const source = path.split(/(\{[^}]*\})/).map((part) => (part.startsWith('{')
    ? `(?:${part.slice(1, -1).split(',').map(literalOrPlaceholder).join('|')})` : literalOrPlaceholder(part))).join('');
  return { expression: new RegExp(`^${source}$`), placeholders };
}

// The resume proof ledger's directory. Its records only stop the host from accepting one resume proof twice; they are not
// among the stores a backup keeps as recovery evidence, so the backup excludes the directory and everything in it.
const RESUME_PROOF_LEDGER = 'resume-proofs';

// The inventory's rows a backup copies, compiled once; each carries the frozen answer for a path it admits.
const BACKED_UP_ROWS = START_SOURCE_STORE_INVENTORY.filter(({ path }) => !path.startsWith(`${RESUME_PROOF_LEDGER}/`));
const STORE_ROWS = Object.freeze(BACKED_UP_ROWS.map(({ path, kind, requirement }) => {
  if (!KINDS.includes(kind) || !REQUIREMENTS.includes(requirement)) throw new TypeError(`the start inventory row ${path} has an unknown kind or requirement`);
  return Object.freeze({ ...compileStorePath(path), answer: Object.freeze({ disposition: 'copy', kind, requirement }) });
}));

const admits = ({ expression, placeholders }, path) => {
  const found = expression.exec(path);
  return found !== null && placeholders.every(({ valid }, index) => found[index + 1] === undefined || valid === undefined || valid(found[index + 1]));
};

const below = (directory) => `${escapeRegExp(directory)}(?:/.*)?`;

// The entries a backup never copies, each family named.
const BACKUP_NEVER_COPIED = Object.freeze([
  // The seller key and every copy or temporary of it.
  `${escapeRegExp(SELLER_KEY_FILE)}(?:\\..*)?`,
  // The delegated sessions key and every copy or temporary of it.
  `${escapeRegExp(SELLER_SESSION_KEY_FILE)}(?:\\..*)?`,
  // The two inventory records are evidence. Local keys, requests and unfinished writes stay here.
  'seller/negotiation/[^/]*integrity\\.key.*',
  `seller/negotiation/${SHA256_HEX}/(?:secrets\\.json|stop\\.json|decision\\.json|decisions(?:/.*)?|.*\\.(?:tmp|lock))`,
  // The host's state lock, and the process leases beside the data directory and the seller state.
  escapeRegExp(SELLER_STATE_LOCK_FILE), below('holders'), below('seller/holders'),
  // The approval ledger's policy lock, and the files of the approval channel, which belong to one host run.
  below(`${SELLER_APPROVAL_LEDGER_FILE}.policy-lock`), 'approvals/.+',
  // The resume proof ledger, as a directory and with every entry in it.
  below(RESUME_PROOF_LEDGER),
  // The reserved wallet store a start refuses, and the evidence files of the unshipped issuance tool.
  'seller-wallet\\.sqlite', below('evidence'),
  // SQLite's side files, and the seller state's interrupted initialization.
  '.+\\.sqlite-(?:wal|shm|journal)', `seller/seller-state-${UUID}\\.init(?:-journal)?`,
  // A durable file's unpublished temporary `<name>.<pid>.<hex>.tmp`: the state lock's, seller.json's, a record's or a stage's.
  '(?:.+/)?[^/]+\\.[0-9]+\\.[0-9a-f]+\\.tmp',
  // The SDK stores' temporaries and candidates, their lock directories, and the receipt store's lock, reclaim gate and quarantines.
  'seller/sdk-(?:agreements|fulfilment|receipts)/(?:[^/]+/)*(?:tmp-[^/]*|\\.[^/]+\\.[0-9a-f]+\\.tmp|[^/]+\\.candidate)',
  below('seller/sdk-agreements/locks'), below('seller/sdk-fulfilment/locks'),
  // Each is a directory on disk, so it is excluded as a directory and with the owner file inside it.
  below('seller/sdk-receipts/seller-receipts.lock'), below('seller/sdk-receipts/seller-receipts.reclaim'),
  `seller/sdk-receipts/seller-receipts\\.(?:lock|reclaim)\\.${UUID}\\.(?:candidate|stale|released|quarantine)(?:/.*)?`,
  // The wire journal's write probe and temporary, and the same two the restart check writes.
  'wire-journal/(?:probe|tmp)(?:-restart)?-[0-9a-f]{32}',
].map((source) => new RegExp(`^(?:${source})$`)));

// A relative POSIX path of named segments; a directory's path ends in `/`.
const isRelativePath = (path) => typeof path === 'string'
  && path.replace(/\/$/, '').split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');

/**
 * Classifies one data-directory entry by its relative POSIX path (a directory's ends in `/`), without touching the disk.
 * Returns a frozen `{ disposition: 'copy', kind, requirement }` with the kind and requirement of the start-inventory row that
 * admits the path; else `{ disposition: 'excluded' }` for an entry a backup never copies (the key, locks, temporaries, side
 * files, the approval channel's files and the resume proof ledger); else `{ disposition: 'unclassified' }`, which is also the
 * answer for a parent directory of patterned stores and for a path with an empty, `.` or `..` segment. An inventory row wins
 * over an exclusion: the approval channel's directories are rows, the files in them are not. The resume proof ledger's rows
 * are left out, so its exclusion covers its directory too. Throws nothing.
 */
export function classifyDataDirectoryEntry(relativePath) {
  if (!isRelativePath(relativePath)) return UNCLASSIFIED;
  const row = STORE_ROWS.find((candidate) => admits(candidate, relativePath));
  if (row !== undefined) return row.answer;
  return BACKUP_NEVER_COPIED.some((expression) => expression.test(relativePath)) ? EXCLUDED : UNCLASSIFIED;
}
