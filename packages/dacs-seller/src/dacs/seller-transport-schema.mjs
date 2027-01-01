import { unstartedReservation } from './unstarted-reservations.mjs';

export const TRANSPORT_TABLES = `CREATE TABLE IF NOT EXISTS peer_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS peer_jobs (job TEXT PRIMARY KEY, context TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS peer_effects (effect TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL, status INTEGER, response TEXT);
    CREATE TABLE IF NOT EXISTS peer_effect_jobs (effect TEXT PRIMARY KEY, job TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS kit_purchase_profiles (job TEXT PRIMARY KEY, profile TEXT NOT NULL, kept_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS kit_slot_retirements (job TEXT PRIMARY KEY, job_retired INTEGER NOT NULL DEFAULT 0, context_retired INTEGER NOT NULL DEFAULT 0, owner TEXT);
    CREATE TABLE IF NOT EXISTS kit_job_owners (job TEXT PRIMARY KEY, buyer TEXT NOT NULL, seller TEXT NOT NULL, pin TEXT NOT NULL, agreement_hash TEXT, closed INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS kit_context_admissions (jobId TEXT PRIMARY KEY, buyer TEXT NOT NULL, admittedAt INTEGER, state TEXT NOT NULL, rev INTEGER NOT NULL, record TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS kit_context_admissions_starts ON kit_context_admissions(admittedAt, buyer);
    CREATE TABLE IF NOT EXISTS kit_job_holds (jobId TEXT PRIMARY KEY, buyer TEXT NOT NULL, seller TEXT NOT NULL,
      listing_pin TEXT NOT NULL, context INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS kit_reservations (key TEXT PRIMARY KEY, buyer TEXT NOT NULL, jobId TEXT NOT NULL REFERENCES kit_job_holds(jobId),
      operationId TEXT NOT NULL, route TEXT NOT NULL, allocationId TEXT, class TEXT NOT NULL, requestHash TEXT NOT NULL,
      at INTEGER NOT NULL, state TEXT NOT NULL, code TEXT, rev INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS kit_reservation_results (key TEXT PRIMARY KEY, result TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS kit_reservations_buyer_at ON kit_reservations(buyer, at);
    CREATE INDEX IF NOT EXISTS kit_reservations_job ON kit_reservations(jobId);
    CREATE TABLE IF NOT EXISTS kit_payment_requests (key TEXT PRIMARY KEY REFERENCES kit_reservations(key), payload TEXT NOT NULL, wireBody TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS kit_payment_transactions (tx TEXT PRIMARY KEY, jobId TEXT NOT NULL, operationId TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS kit_terminal_closures (jobId TEXT PRIMARY KEY, state TEXT NOT NULL, observedAt INTEGER NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('cleanup', 'effect-path', 'session-observer')));
    CREATE INDEX IF NOT EXISTS peer_effect_jobs_job ON peer_effect_jobs(job);`;

// The delegated session keys a host started with `delegatedSessions` keeps (seller-delegated-keys.mjs): one sealed seed per job,
// and the latest retirement report per job. `status` and `code` are not constrained here; that module reads an unknown status as damage.
export const DELEGATED_KEY_TABLES = `CREATE TABLE IF NOT EXISTS seller_delegated_keys (jobId TEXT PRIMARY KEY, buyer TEXT NOT NULL, seller TEXT NOT NULL,
    listingPin TEXT NOT NULL, claim TEXT NOT NULL, ciphertext BLOB NOT NULL, nonce BLOB NOT NULL, version INTEGER NOT NULL CHECK (version = 1),
    generation INTEGER NOT NULL CHECK (generation >= 0), expiresAt INTEGER NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision >= 1));
  CREATE TABLE IF NOT EXISTS seller_delegated_retirement_reports (jobId TEXT PRIMARY KEY, code TEXT NOT NULL, at INTEGER NOT NULL, revision INTEGER NOT NULL);`;

// An accounting row stops counting once its request has expired (a request admitted at `at` is expired by
// `at` plus one transport lifetime). A retired job also returns expired charges proven unstarted.
// The first settled row of each live route remains its effect witness.
export const RETIRABLE_RESERVATION = `at <= ? AND (
  ((state <> 'reserving' OR (${unstartedReservation}))
    AND EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = kit_reservations.jobId AND r.job_retired = 1))
  OR state = 'refused'
  OR (state <> 'reserving' AND EXISTS (SELECT 1 FROM kit_reservations w
    WHERE w.jobId = kit_reservations.jobId AND w.route = kit_reservations.route AND w.state IN ('new', 'recover', 'completed') AND w.key < kit_reservations.key)))`;
