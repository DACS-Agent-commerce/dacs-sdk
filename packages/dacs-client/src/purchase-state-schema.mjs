import { DIRECTED_VET_MARK, DIRECTED_VET_TABLE } from './dacs/buyer-directed-vet.mjs';
import { AGE_SETTING_TABLE } from './host/age-setting-store.mjs';
import { OWN_LIST_TABLE } from './host/own-list-store.mjs';

// Required buyer-state DDL. Apply to a new database before constructing stores.
// Hosts own migrations and must retain every constraint when extending it.
// operations.job_id holds a protocol purchase's job id (NULL for purchases
// without one); its unique index reserves the id, so it must be kept.
// operations.withdrawn_at is NULL while the buyer's approval of the purchase stands;
// the approval reader answers approval_withdrawn for any other value. A table
// created without the column does not gain it here, and the buyer factories refuse it.
// A write_coordinates row is saved before the transaction payload is handed to a wallet: the
// wallet signs and broadcasts, so the hash is not known yet. expected_nonce is part of that row
// because only one transaction can ever consume it for from_address.
// write_coordinates_verified_tx makes only a verified reported_tx_hash unique: anyone can report
// a hash, so an unverified claim must not block another account, while one chain transaction
// settles at most one operation.
// wallet_nonce_consumptions is insert-only: each row records that a confirmed transaction the
// wallet itself signed used its nonce, so no later read or change of the reported hash removes it.
export const PURCHASE_STATE_SCHEMA = `CREATE TABLE IF NOT EXISTS accounts (
     id TEXT PRIMARY KEY,
     auth_issuer TEXT NOT NULL,
     auth_subject TEXT NOT NULL,
     display_name TEXT,
     created_at TEXT NOT NULL,
     UNIQUE (auth_issuer, auth_subject)
   );
CREATE TABLE IF NOT EXISTS challenges (
     id TEXT PRIMARY KEY,
     nonce TEXT NOT NULL UNIQUE,
     purpose TEXT NOT NULL,
     account_id TEXT,
     binding TEXT NOT NULL,
     message TEXT NOT NULL,
     issued_at TEXT NOT NULL,
     expires_at TEXT NOT NULL,
     consumed_at TEXT,
     consumed_by TEXT
   );
CREATE TABLE IF NOT EXISTS operations (
     id TEXT PRIMARY KEY,
     account_id TEXT NOT NULL REFERENCES accounts(id),
     kind TEXT NOT NULL,
     idempotency_key TEXT NOT NULL,
     request_hash TEXT NOT NULL,
     status TEXT NOT NULL,
     subject_id TEXT,
     terms TEXT NOT NULL,
     terms_hash TEXT NOT NULL,
     state TEXT NOT NULL DEFAULT '{}',
     handoff_token_hash TEXT NOT NULL UNIQUE,
     handoff_expires_at TEXT,
     expires_at TEXT NOT NULL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     job_id TEXT,
     withdrawn_at TEXT,
     UNIQUE (account_id, kind, idempotency_key)
   );
CREATE UNIQUE INDEX IF NOT EXISTS operations_job_id_unique ON operations(job_id);
CREATE INDEX IF NOT EXISTS operations_by_subject ON operations(account_id, kind, subject_id);
CREATE INDEX IF NOT EXISTS operations_by_account ON operations(account_id, created_at);
CREATE TABLE IF NOT EXISTS operation_events (
     operation_id TEXT NOT NULL REFERENCES operations(id),
     seq INTEGER NOT NULL,
     at TEXT NOT NULL,
     type TEXT NOT NULL,
     data TEXT NOT NULL,
     PRIMARY KEY (operation_id, seq)
   );
CREATE TABLE IF NOT EXISTS approvals (
     id TEXT PRIMARY KEY,
     operation_id TEXT NOT NULL UNIQUE REFERENCES operations(id),
     challenge_id TEXT NOT NULL UNIQUE REFERENCES challenges(id),
     signer_address TEXT NOT NULL,
     terms_hash TEXT NOT NULL,
     signature TEXT NOT NULL,
     approved_at TEXT NOT NULL
   );
CREATE TABLE IF NOT EXISTS write_coordinates (
     operation_id TEXT PRIMARY KEY REFERENCES operations(id),
     kind TEXT NOT NULL,
     network TEXT NOT NULL,
     from_address TEXT NOT NULL,
     nonce_fence INTEGER NOT NULL,
     expected_nonce INTEGER NOT NULL,
     target TEXT NOT NULL,
     amount_os TEXT,
     payload TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     saved_at TEXT NOT NULL,
     handoffs INTEGER NOT NULL DEFAULT 1,
     reported_tx_hash TEXT,
     reported_at TEXT,
     observation TEXT,
     verified_at TEXT
   );
CREATE INDEX IF NOT EXISTS write_coordinates_by_sender ON write_coordinates(from_address, expected_nonce);
CREATE UNIQUE INDEX IF NOT EXISTS write_coordinates_verified_tx ON write_coordinates(reported_tx_hash) WHERE verified_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS wallet_nonce_consumptions (
     from_address TEXT NOT NULL,
     network TEXT NOT NULL,
     nonce INTEGER NOT NULL,
     tx_hash TEXT NOT NULL,
     operation_id TEXT NOT NULL REFERENCES operations(id),
     recorded_at TEXT NOT NULL,
     PRIMARY KEY (from_address, network, nonce, tx_hash, operation_id)
   );`;

// A two-sided buyer's DDL for a new database: the schema above with one more column of `operations` and the tables of its checks.
// An ordinary purchase never applies it. On an existing database it adds the tables; the host adds the column itself.
export const TWO_SIDED_PURCHASE_SCHEMA = PURCHASE_STATE_SCHEMA.replace('withdrawn_at TEXT,\n', `withdrawn_at TEXT,
     ${DIRECTED_VET_MARK},\n`) + `
${DIRECTED_VET_TABLE}
CREATE TABLE IF NOT EXISTS identity_challenges (
  nonce TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES operations(id),
  position INTEGER NOT NULL CHECK (position >= 1),
  request TEXT NOT NULL,
  digest TEXT NOT NULL UNIQUE,
  challenge TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('issued', 'attempted', 'accepted', 'failed')),
  owner TEXT,
  why TEXT CHECK (why IN ('wrong-sender', 'late', 'unsupported-kind', 'control-failed', 'check-lost', 'job-stopped')),
  answer_hash TEXT,
  answer TEXT,
  issued_at TEXT NOT NULL,
  answered_at TEXT,
  finished_at TEXT,
  UNIQUE (operation_id, position),
  UNIQUE (operation_id, request),
  CHECK ((owner IS NOT NULL) = (state = 'attempted')),
  CHECK ((why IS NOT NULL) = (state = 'failed')),
  CHECK ((answer IS NOT NULL) = (state = 'accepted'))
);
CREATE UNIQUE INDEX IF NOT EXISTS identity_challenges_one_answer ON identity_challenges (operation_id) WHERE state IN ('attempted', 'accepted');
CREATE TABLE IF NOT EXISTS identity_refusals (
  place INTEGER PRIMARY KEY,
  source TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS identity_refusals_source ON identity_refusals (source, at);
CREATE TABLE IF NOT EXISTS credential_reads (
  job_id TEXT PRIMARY KEY,
  bundle_hash TEXT NOT NULL,
  requirement_hash TEXT NOT NULL,
  read_at INTEGER NOT NULL,
  answer TEXT NOT NULL CHECK (length(CAST(answer AS BLOB)) <= 65536)
);
CREATE TABLE IF NOT EXISTS credential_passes (
  checked_by TEXT NOT NULL,
  claim TEXT NOT NULL,
  method TEXT NOT NULL,
  valid_until INTEGER NOT NULL,
  pass TEXT NOT NULL CHECK (length(CAST(pass AS BLOB)) <= 16384),
  PRIMARY KEY (checked_by, claim, method)
);
CREATE TABLE IF NOT EXISTS checked_blocks (
  genesis_hash TEXT PRIMARY KEY,
  height INTEGER NOT NULL,
  hash TEXT NOT NULL,
  checked_at INTEGER NOT NULL
);
${OWN_LIST_TABLE};
${AGE_SETTING_TABLE};`;
