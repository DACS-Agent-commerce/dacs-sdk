// Per-account SQLite store for this installation's own list of parties (buyer side).
// Uses only existing @kynesyslabs/dacs entry points until ./ingress/v1 is exported.
import { DACS_STANDARD_PIN } from '@kynesyslabs/dacs';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { parseCanonicalClaimReference, sameCanonicalClaimIdentity } from '@kynesyslabs/dacs/identity';

export const OWN_LIST_TABLE = `CREATE TABLE IF NOT EXISTS own_list (
  account_id TEXT NOT NULL,
  party TEXT NOT NULL,
  pin TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, party)
)`;

// Mirrors PHASE1_POLICY.active from src/ingress/v1/profile/policy.ts.
const MODULE_NAMES = Object.freeze(['CORE', 'DACS-1', 'DACS-2', 'DACS-3', 'DACS-4', 'DACS-5']);
const OWN_PIN = Object.freeze({
  base: DACS_STANDARD_PIN,
  revision: 'PLACEHOLDER-PHASE1-REVISION',
  modules: Object.freeze({
    CORE: '0.3',
    'DACS-1': '0.7',
    'DACS-2': '0.6',
    'DACS-3': '0.5',
    'DACS-4': '0.8',
    'DACS-5': '0.5',
  }),
});
const OWN_PIN_JSON = canonicalize(OWN_PIN);

const PIN_KEYS = Object.freeze(['base', 'modules', 'revision']);
const VERSION = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const HEX40 = /^[0-9a-f]{40}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const ALLOWED_OPTIONS = Object.freeze(['accountId', 'db']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasExactKeys(value, expected) {
  const keys = Object.keys(value).sort();
  return keys.length === expected.length && expected.every((key, index) => keys[index] === key);
}

function canonicalParty(value) {
  if (typeof value !== 'string') return null;
  const parsed = parseCanonicalClaimReference(value);
  return parsed === null ? null : `${parsed.identity.scheme}:${parsed.identity.identifier}`;
}

function isTimestamp(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseVersionPinJson(text) {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed) || !hasExactKeys(parsed, PIN_KEYS)) return undefined;
  if (typeof parsed.base !== 'string' || !HEX40.test(parsed.base)) return undefined;
  if (typeof parsed.revision !== 'string' || !IDENTIFIER.test(parsed.revision)) return undefined;
  if (!isPlainObject(parsed.modules) || Object.keys(parsed.modules).length !== MODULE_NAMES.length) return undefined;
  const modules = {};
  for (const name of MODULE_NAMES) {
    if (!Object.hasOwn(parsed.modules, name)) return undefined;
    const version = parsed.modules[name];
    if (typeof version !== 'string' || !VERSION.test(version)) return undefined;
    modules[name] = version;
  }
  try {
    if (canonicalize(parsed) !== text) return undefined;
  } catch {
    return undefined;
  }
  return Object.freeze({
    base: parsed.base,
    revision: parsed.revision,
    modules: Object.freeze(modules),
  });
}

function prepareStatement(db, sql) {
  const statement = db.prepare(sql);
  statement.setReturnArrays?.(false);
  statement.setReadBigInts?.(false);
  return statement;
}

/**
 * createOwnListStore({ db, accountId }) returns a frozen { read, add, remove } bound to one account.
 * read(accountId) requires the matching accountId and throws TypeError otherwise; it returns undefined
 * when the table is missing, unreadable, locked, or contains a damaged row.
 * add(party, now) always writes this module's own version pin under the canonical parameter-free identity.
 */
export function createOwnListStore(options) {
  if (!isPlainObject(options) || !hasExactKeys(options, ALLOWED_OPTIONS)) {
    throw new TypeError('own_list_options_invalid');
  }
  const { db, accountId } = options;
  if (db === null || typeof db !== 'object' || typeof db.prepare !== 'function') {
    throw new TypeError('own_list_db_invalid');
  }
  if (typeof accountId !== 'string' || accountId.length === 0) {
    throw new TypeError('own_list_account_invalid');
  }

  function read(requestedAccountId) {
    if (arguments.length !== 1 || typeof requestedAccountId !== 'string' || requestedAccountId !== accountId) {
      throw new TypeError('own_list_account_mismatch');
    }
    try {
      const statement = prepareStatement(
        db,
        'SELECT account_id, party, pin, added_at FROM own_list WHERE account_id = ? ORDER BY party',
      );
      const rows = statement.all(accountId);
      if (!Array.isArray(rows)) return undefined;
      const entries = [];
      for (const row of rows) {
        if (!isPlainObject(row)) return undefined;
        if (row.account_id !== accountId) return undefined;
        if (typeof row.party !== 'string' || parseCanonicalClaimReference(row.party) === null) return undefined;
        if (!isTimestamp(row.added_at)) return undefined;
        const pin = parseVersionPinJson(row.pin);
        if (pin === undefined) return undefined;
        entries.push(Object.freeze({ party: row.party, pin, addedAt: row.added_at }));
      }
      return Object.freeze(entries);
    } catch {
      return undefined;
    }
  }

  function add(party, now) {
    if (arguments.length !== 2) throw new TypeError('own_list_add_arguments_invalid');
    const canonical = canonicalParty(party);
    if (canonical === null) throw new TypeError('own_list_party_invalid');
    if (!isTimestamp(now)) throw new TypeError('own_list_time_invalid');
    const statement = prepareStatement(
      db,
      `INSERT INTO own_list (account_id, party, pin, added_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(account_id, party) DO UPDATE SET pin = excluded.pin, added_at = excluded.added_at`,
    );
    statement.run(accountId, canonical, OWN_PIN_JSON, now);
  }

  function remove(party) {
    if (arguments.length !== 1) throw new TypeError('own_list_remove_arguments_invalid');
    const canonical = canonicalParty(party);
    if (canonical === null) throw new TypeError('own_list_party_invalid');
    const select = prepareStatement(db, 'SELECT party FROM own_list WHERE account_id = ?');
    const del = prepareStatement(db, 'DELETE FROM own_list WHERE account_id = ? AND party = ?');
    for (const row of select.all(accountId)) {
      if (isPlainObject(row) && typeof row.party === 'string' &&
          (row.party === canonical || sameCanonicalClaimIdentity(row.party, canonical))) {
        del.run(accountId, row.party);
      }
    }
  }

  return Object.freeze({ read, add, remove });
}
