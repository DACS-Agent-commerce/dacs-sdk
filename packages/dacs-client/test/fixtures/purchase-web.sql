CREATE TABLE IF NOT EXISTS meta (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );
CREATE TABLE IF NOT EXISTS wallets (
     address TEXT PRIMARY KEY,
     account_id TEXT NOT NULL REFERENCES accounts(id),
     scheme TEXT NOT NULL,
     linked_at TEXT NOT NULL,
     link_challenge_id TEXT NOT NULL UNIQUE
   );
CREATE INDEX IF NOT EXISTS wallets_by_account ON wallets(account_id);
CREATE TABLE IF NOT EXISTS agents (
     id TEXT PRIMARY KEY,
     account_id TEXT NOT NULL REFERENCES accounts(id),
     wallet_address TEXT NOT NULL REFERENCES wallets(address),
     listing_id TEXT NOT NULL,
     profile TEXT NOT NULL,
     status TEXT NOT NULL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE (account_id, listing_id),
     UNIQUE (wallet_address, listing_id)
   );
CREATE TABLE IF NOT EXISTS oidc_models (
     model TEXT NOT NULL,
     id TEXT NOT NULL,
     payload TEXT NOT NULL,
     grant_id TEXT,
     user_code TEXT,
     uid TEXT,
     expires_at INTEGER,
     consumed_at INTEGER,
     PRIMARY KEY (model, id)
   );
CREATE INDEX IF NOT EXISTS oidc_by_grant ON oidc_models(grant_id);
CREATE INDEX IF NOT EXISTS oidc_by_uid ON oidc_models(model, uid);
CREATE INDEX IF NOT EXISTS oidc_by_user_code ON oidc_models(model, user_code);
CREATE TABLE IF NOT EXISTS used_link_nonces (
     nonce TEXT PRIMARY KEY,
     account_id TEXT NOT NULL,
     used_at TEXT NOT NULL
   );
CREATE TABLE IF NOT EXISTS secrets (
     name TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
CREATE TABLE IF NOT EXISTS relay_capabilities (
     capability_hash TEXT PRIMARY KEY,
     account_id TEXT NOT NULL,
     operation_id TEXT NOT NULL,
     wallet TEXT NOT NULL,
     phases TEXT NOT NULL,
     expires_at TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
CREATE INDEX IF NOT EXISTS relay_capabilities_by_operation ON relay_capabilities(operation_id);
CREATE TABLE IF NOT EXISTS signed_relay_grants (
    capability_hash TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    wallet TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('pay','create')),
    approved_hash TEXT NOT NULL,
    issuer TEXT NOT NULL CHECK (issuer IN ('handoff','claim')),
    expires_at INTEGER NOT NULL,
    lane_stage TEXT NOT NULL DEFAULT 'unsigned' CHECK (lane_stage IN ('unsigned','signed')),
    first_signed_phase TEXT CHECK (first_signed_phase IN ('bind','signature','confirmTx','broadcastTx')),
    signed_at INTEGER,
    lease_hash TEXT,
    confirmed_hash TEXT,
    confirmed_canonical_hash TEXT,
    given_back_at INTEGER,
    lease_ended_at INTEGER,
    CHECK ((lane_stage = 'signed') = (first_signed_phase IS NOT NULL))
  );
CREATE TABLE IF NOT EXISTS returned_payment_reviews (
    operation_id TEXT PRIMARY KEY REFERENCES operations(id),
    tx_hash TEXT NOT NULL UNIQUE
  );
CREATE TABLE IF NOT EXISTS signed_relay_auth (
    auth_hash TEXT PRIMARY KEY,
    capability_hash TEXT NOT NULL REFERENCES signed_relay_grants(capability_hash),
    request_hash TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('bind','signature','confirmTx','broadcast','broadcastTx')),
    admitted_at INTEGER NOT NULL
  );
CREATE INDEX IF NOT EXISTS signed_relay_by_lane ON signed_relay_grants(operation_id, kind);
CREATE UNIQUE INDEX IF NOT EXISTS signed_relay_one_signed_per_lane
    ON signed_relay_grants(operation_id, kind) WHERE lane_stage = 'signed';
CREATE UNIQUE INDEX IF NOT EXISTS signed_relay_one_signature
    ON signed_relay_auth(capability_hash) WHERE phase = 'signature';
CREATE UNIQUE INDEX IF NOT EXISTS signed_relay_one_broadcast_claim
    ON signed_relay_auth(capability_hash) WHERE phase = 'broadcast';
CREATE INDEX IF NOT EXISTS signed_relay_auth_by_time ON signed_relay_auth(admitted_at);
CREATE TABLE IF NOT EXISTS agreement_create_deliveries (
     delivery_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE,
     account_id TEXT NOT NULL, wallet TEXT NOT NULL, terms_hash TEXT NOT NULL, kind TEXT NOT NULL,
     request_bytes BLOB NOT NULL, request_hash TEXT NOT NULL, fee_ceiling_os TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('issued','claimed')),
     start_record_id TEXT, claim_expires_at TEXT, journal_capability_hash TEXT,
     created_at TEXT NOT NULL, claimed_at TEXT
   );
CREATE TRIGGER IF NOT EXISTS agreement_create_deliveries_no_delete BEFORE DELETE ON agreement_create_deliveries BEGIN SELECT RAISE(ABORT, 'agreement_create_deliveries row cannot be deleted'); END;
CREATE TABLE IF NOT EXISTS agreement_create_events (
     delivery_id TEXT NOT NULL, seq INTEGER NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('pass','browser-stage','result','retirement')),
     body TEXT NOT NULL, created_at TEXT NOT NULL,
     PRIMARY KEY (delivery_id, seq)
   );
CREATE TABLE IF NOT EXISTS stop_suspensions (
     operation_id TEXT PRIMARY KEY,
     observed_at TEXT NOT NULL,
     cause TEXT NOT NULL,
     route TEXT NOT NULL
   );
CREATE TABLE IF NOT EXISTS purchase_wallet_reports (
     operation_id TEXT NOT NULL REFERENCES operations(id),
     seq INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 8),
     report_digest TEXT NOT NULL CHECK (length(report_digest) = 64 AND report_digest NOT GLOB '*[^0-9a-f]*'),
     tx_hash TEXT CHECK (tx_hash IS NULL OR (length(tx_hash) = 64 AND tx_hash NOT GLOB '*[^0-9a-f]*')),
     wallet_error TEXT CHECK (wallet_error IS NULL OR (length(wallet_error) BETWEEN 1 AND 200)),
     wallet_error_code TEXT CHECK (wallet_error_code IS NULL OR (length(wallet_error_code) BETWEEN 1 AND 64)),
     recorded_at TEXT NOT NULL,
     PRIMARY KEY (operation_id, seq),
     UNIQUE (operation_id, report_digest),
     CHECK (tx_hash IS NOT NULL OR wallet_error IS NOT NULL),
     CHECK (wallet_error_code IS NULL OR wallet_error IS NOT NULL)
   );
CREATE TABLE IF NOT EXISTS purchase_session_recovery (
     operation_id TEXT PRIMARY KEY REFERENCES operations(id),
     account_id TEXT NOT NULL, wallet TEXT NOT NULL,
     binding_generation TEXT NOT NULL, startup_binding_digest TEXT NOT NULL,
     delivery_id TEXT NOT NULL, start_id TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('active','recovering','recovered','terminal')),
     revision INTEGER NOT NULL CHECK (revision >= 1),
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL
   );
CREATE TRIGGER IF NOT EXISTS purchase_session_recovery_fixed BEFORE UPDATE ON purchase_session_recovery
     WHEN NEW.operation_id IS NOT OLD.operation_id OR NEW.account_id IS NOT OLD.account_id OR NEW.wallet IS NOT OLD.wallet
       OR NEW.binding_generation IS NOT OLD.binding_generation OR NEW.startup_binding_digest IS NOT OLD.startup_binding_digest
       OR NEW.delivery_id IS NOT OLD.delivery_id OR NEW.revision IS NOT OLD.revision + 1 OR OLD.state = 'terminal'
     BEGIN SELECT RAISE(ABORT, 'purchase_session_recovery row is fixed'); END;
CREATE TRIGGER IF NOT EXISTS withdrawn_before_approval BEFORE INSERT ON approvals WHEN EXISTS (SELECT 1 FROM operations WHERE id = NEW.operation_id AND withdrawn_at IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'dacs_approval_withdrawn'); END;
CREATE TRIGGER IF NOT EXISTS withdrawn_before_handoff BEFORE INSERT ON write_coordinates WHEN EXISTS (SELECT 1 FROM operations WHERE id = NEW.operation_id AND withdrawn_at IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'dacs_approval_withdrawn'); END;
CREATE TRIGGER IF NOT EXISTS withdrawn_before_delivery BEFORE INSERT ON agreement_create_deliveries WHEN EXISTS (SELECT 1 FROM operations WHERE id = NEW.operation_id AND withdrawn_at IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'dacs_approval_withdrawn'); END;
CREATE TRIGGER IF NOT EXISTS withdrawn_before_claim BEFORE UPDATE ON agreement_create_deliveries WHEN OLD.state = 'issued' AND NEW.state = 'claimed' AND EXISTS (SELECT 1 FROM operations WHERE id = NEW.operation_id AND withdrawn_at IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'dacs_approval_withdrawn'); END;
CREATE TRIGGER IF NOT EXISTS closed_payment_capability_insert BEFORE INSERT ON relay_capabilities
     WHEN EXISTS (SELECT 1 FROM signed_relay_grants WHERE kind = 'pay' AND lane_stage = 'signed' AND expires_at = 0 AND (operation_id = NEW.operation_id OR capability_hash = NEW.capability_hash))
     BEGIN SELECT RAISE(ABORT, 'signed_payment_closed'); END;
CREATE TRIGGER IF NOT EXISTS closed_payment_capability_update BEFORE UPDATE ON relay_capabilities
     WHEN EXISTS (SELECT 1 FROM signed_relay_grants WHERE kind = 'pay' AND lane_stage = 'signed' AND expires_at = 0 AND (operation_id = NEW.operation_id OR capability_hash = NEW.capability_hash))
     BEGIN SELECT RAISE(ABORT, 'signed_payment_closed'); END;
CREATE TRIGGER IF NOT EXISTS closed_payment_grant BEFORE INSERT ON signed_relay_grants
     WHEN EXISTS (SELECT 1 FROM signed_relay_grants WHERE kind = 'pay' AND lane_stage = 'signed' AND expires_at = 0 AND operation_id = NEW.operation_id) OR (NEW.kind = 'pay' AND NEW.expires_at = 0)
     BEGIN SELECT RAISE(ABORT, 'signed_payment_closed'); END;
CREATE TRIGGER IF NOT EXISTS closed_handout_grant BEFORE INSERT ON signed_relay_grants
     WHEN NEW.kind = 'pay' AND COALESCE((SELECT MAX(seq) FROM operation_events WHERE operation_id = NEW.operation_id AND type = 'payment_handout_closed'), 0) > COALESCE((SELECT MAX(seq) FROM operation_events WHERE operation_id = NEW.operation_id AND type = 'payment_handout_marked'), 0)
     BEGIN SELECT RAISE(ABORT, 'payment_handout_closed'); END;
CREATE TRIGGER IF NOT EXISTS signed_payment_one_holder_insert BEFORE INSERT ON signed_relay_grants
     WHEN EXISTS (SELECT 1 FROM signed_relay_grants WHERE kind = 'pay' AND lane_stage = 'signed' AND (capability_hash = NEW.capability_hash
       OR (operation_id = NEW.operation_id AND NEW.kind = 'pay' AND NEW.lane_stage = 'signed'
         AND NEW.first_signed_phase IN ('bind','signature','confirmTx','broadcastTx'))))
     BEGIN SELECT RAISE(ABORT, 'signed payment holder: UNIQUE constraint failed'); END;
CREATE TRIGGER IF NOT EXISTS signed_payment_one_holder_update BEFORE UPDATE ON signed_relay_grants
     WHEN EXISTS (SELECT 1 FROM signed_relay_grants WHERE kind = 'pay' AND lane_stage = 'signed' AND capability_hash IS NOT OLD.capability_hash AND (capability_hash = NEW.capability_hash
       OR (operation_id = NEW.operation_id AND NEW.kind = 'pay' AND NEW.lane_stage = 'signed'
         AND NEW.first_signed_phase IN ('bind','signature','confirmTx','broadcastTx'))))
     BEGIN SELECT RAISE(ABORT, 'signed payment holder: UNIQUE constraint failed'); END;
CREATE TRIGGER IF NOT EXISTS signed_payment_kept BEFORE DELETE ON signed_relay_grants
     WHEN OLD.kind = 'pay' AND OLD.lane_stage = 'signed'
     BEGIN SELECT RAISE(ABORT, 'signed payment holder is fixed'); END;
CREATE TRIGGER IF NOT EXISTS signed_payment_fixed BEFORE UPDATE ON signed_relay_grants
     WHEN OLD.kind = 'pay' AND OLD.lane_stage = 'signed' AND (OLD.expires_at = 0
       OR NEW.capability_hash IS NOT OLD.capability_hash OR NEW.operation_id IS NOT OLD.operation_id OR NEW.account_id IS NOT OLD.account_id OR NEW.wallet IS NOT OLD.wallet OR NEW.kind IS NOT OLD.kind OR NEW.approved_hash IS NOT OLD.approved_hash OR NEW.issuer IS NOT OLD.issuer OR NEW.lane_stage IS NOT OLD.lane_stage OR NEW.first_signed_phase IS NOT OLD.first_signed_phase OR NEW.signed_at IS NOT OLD.signed_at
       OR (OLD.lease_hash IS NOT NULL AND NEW.lease_hash IS NOT OLD.lease_hash) OR (OLD.confirmed_hash IS NOT NULL AND NEW.confirmed_hash IS NOT OLD.confirmed_hash) OR (OLD.confirmed_canonical_hash IS NOT NULL AND NEW.confirmed_canonical_hash IS NOT OLD.confirmed_canonical_hash))
     BEGIN SELECT RAISE(ABORT, 'signed payment holder is fixed'); END;
CREATE TRIGGER IF NOT EXISTS signed_payment_close_unleased BEFORE UPDATE ON signed_relay_grants
     WHEN NEW.kind = 'pay' AND NEW.expires_at = 0 AND (OLD.lane_stage IS NOT 'signed' OR NEW.lane_stage IS NOT 'signed'
       OR EXISTS (SELECT 1 FROM returned_payment_reviews WHERE operation_id=OLD.operation_id)
       OR (NEW.lease_hash IS NOT NULL AND (OLD.given_back_at IS NULL OR OLD.lease_ended_at IS NULL)) OR NEW.confirmed_hash IS NOT NULL OR NEW.confirmed_canonical_hash IS NOT NULL)
     BEGIN SELECT RAISE(ABORT, 'signed payment holder cannot close'); END;
CREATE TRIGGER IF NOT EXISTS lease_return_evidence BEFORE UPDATE OF given_back_at ON signed_relay_grants
     WHEN OLD.given_back_at IS NOT NULL OR NEW.given_back_at > 9007199254740991
       OR (OLD.lease_hash IS NOT NULL AND (OLD.lane_stage IS NOT 'signed' OR OLD.first_signed_phase IS NOT 'bind'
         OR length(OLD.lease_hash)<>64 OR OLD.lease_hash GLOB '*[^0-9a-f]*'
         OR NOT EXISTS (SELECT 1 FROM signed_relay_auth WHERE capability_hash=OLD.capability_hash AND phase='signature')
         OR EXISTS (SELECT 1 FROM signed_relay_auth WHERE capability_hash=OLD.capability_hash AND admitted_at>NEW.given_back_at)))
       OR (OLD.kind='create' AND EXISTS (SELECT 1 FROM agreement_create_deliveries d JOIN agreement_create_events e USING (delivery_id)
         WHERE d.operation_id=OLD.operation_id AND (e.kind<>'retirement' OR json_extract(e.body,'$.hash') IS NOT NULL)))
       OR (OLD.kind='pay' AND (EXISTS (SELECT 1 FROM write_coordinates WHERE operation_id=OLD.operation_id
         AND (reported_tx_hash IS NOT NULL OR reported_at IS NOT NULL OR observation IS NOT NULL OR verified_at IS NOT NULL))
         OR EXISTS (SELECT 1 FROM purchase_wallet_reports WHERE operation_id=OLD.operation_id AND tx_hash IS NOT NULL)
         OR EXISTS (SELECT 1 FROM operation_events WHERE operation_id=OLD.operation_id AND type='payment_signed_copy_saved')))
     BEGIN SELECT RAISE(ABORT, 'lease_return_refused'); END;
CREATE TRIGGER IF NOT EXISTS lease_end_once BEFORE UPDATE OF lease_ended_at ON signed_relay_grants
     WHEN OLD.lease_ended_at IS NOT NULL OR NEW.lease_ended_at > 9007199254740991
     BEGIN SELECT RAISE(ABORT, 'lease_return_refused'); END;
CREATE TRIGGER IF NOT EXISTS given_back_grant_order BEFORE UPDATE ON signed_relay_grants
     WHEN COALESCE(OLD.given_back_at, OLD.lease_ended_at, NEW.given_back_at, NEW.lease_ended_at) IS NOT NULL AND (NEW.capability_hash IS NOT OLD.capability_hash OR NEW.operation_id IS NOT OLD.operation_id OR NEW.account_id IS NOT OLD.account_id OR NEW.wallet IS NOT OLD.wallet OR NEW.kind IS NOT OLD.kind OR NEW.approved_hash IS NOT OLD.approved_hash OR NEW.issuer IS NOT OLD.issuer OR NEW.lane_stage IS NOT OLD.lane_stage OR NEW.first_signed_phase IS NOT OLD.first_signed_phase OR NEW.signed_at IS NOT OLD.signed_at OR NEW.lease_hash IS NOT OLD.lease_hash OR NEW.confirmed_hash IS NOT OLD.confirmed_hash OR NEW.confirmed_canonical_hash IS NOT OLD.confirmed_canonical_hash OR NOT COALESCE(
       (OLD.given_back_at IS NULL AND OLD.lease_ended_at IS NULL AND NEW.lease_ended_at IS NULL
         AND typeof(NEW.given_back_at) = 'integer' AND NEW.given_back_at >= COALESCE(OLD.signed_at, 1) AND NEW.expires_at BETWEEN 1 AND min(OLD.expires_at, NEW.given_back_at)
         AND OLD.confirmed_hash IS NULL AND OLD.confirmed_canonical_hash IS NULL
         AND NOT EXISTS (SELECT 1 FROM signed_relay_auth WHERE capability_hash = OLD.capability_hash AND phase NOT IN ('bind','signature')))
       OR (OLD.lease_ended_at IS NULL AND NEW.given_back_at = OLD.given_back_at AND NEW.expires_at = OLD.expires_at
         AND typeof(NEW.lease_ended_at) = 'integer' AND NEW.lease_ended_at >= OLD.given_back_at
         AND length(OLD.lease_hash) = 64 AND OLD.lease_hash NOT GLOB '*[^0-9a-f]*')
       OR (NEW.given_back_at = OLD.given_back_at AND NEW.lease_ended_at IS OLD.lease_ended_at AND NEW.expires_at IN (OLD.expires_at, 0)), 0))
     BEGIN SELECT RAISE(ABORT, 'lease_return_refused'); END;
CREATE TRIGGER IF NOT EXISTS given_back_grant_insert BEFORE INSERT ON signed_relay_grants
     WHEN NEW.given_back_at IS NOT NULL OR NEW.lease_ended_at IS NOT NULL OR EXISTS (SELECT 1 FROM signed_relay_grants WHERE given_back_at IS NOT NULL AND (capability_hash = NEW.capability_hash OR (operation_id = NEW.operation_id AND kind = NEW.kind)))
     BEGIN SELECT RAISE(ABORT, 'lease_given_back'); END;
CREATE TRIGGER IF NOT EXISTS given_back_grant_update BEFORE UPDATE ON signed_relay_grants
     WHEN EXISTS (SELECT 1 FROM signed_relay_grants WHERE capability_hash IS NOT OLD.capability_hash AND given_back_at IS NOT NULL AND (capability_hash = NEW.capability_hash OR (operation_id = NEW.operation_id AND kind = NEW.kind)))
     BEGIN SELECT RAISE(ABORT, 'lease_given_back'); END;
CREATE TRIGGER IF NOT EXISTS given_back_grant_kept BEFORE DELETE ON signed_relay_grants WHEN OLD.given_back_at IS NOT NULL
     BEGIN SELECT RAISE(ABORT, 'lease_given_back'); END;
CREATE TRIGGER IF NOT EXISTS given_back_admission BEFORE INSERT ON signed_relay_auth
     WHEN EXISTS (SELECT 1 FROM signed_relay_grants WHERE capability_hash = NEW.capability_hash AND given_back_at IS NOT NULL)
     BEGIN SELECT RAISE(ABORT, 'lease_given_back'); END;
CREATE TRIGGER IF NOT EXISTS native_payment_cancel_proven BEFORE UPDATE ON operations
     WHEN NEW.status = 'cancelled' AND OLD.status IS NOT 'cancelled'
       AND ((OLD.status IN ('payment_handoff','payment_uncertain') AND json_extract(OLD.terms, '$.protocol.profile') IS 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1')
         OR EXISTS (SELECT 1 FROM signed_relay_grants WHERE kind = 'pay' AND lane_stage = 'signed' AND operation_id = OLD.id))
       AND NOT COALESCE((EXISTS (SELECT 1 FROM write_coordinates c WHERE c.operation_id = OLD.id AND c.kind = 'dem-transfer'
         AND lower(c.from_address) = lower(json_extract(OLD.terms, '$.buyer.wallet'))
         AND lower(c.target) = lower(json_extract(OLD.terms, '$.seller.payee'))
         AND c.amount_os = json_extract(OLD.terms, '$.price.amountOs') AND c.reported_tx_hash IS NULL AND c.observation IS NULL AND c.verified_at IS NULL AND NOT EXISTS (SELECT 1 FROM signed_relay_grants WHERE operation_id = OLD.id AND kind = 'pay')
         AND COALESCE((SELECT MIN(seq) FROM operation_events WHERE operation_id = OLD.id AND type = 'payment_handout_marked'), 0) BETWEEN 1 AND COALESCE((SELECT MIN(seq) FROM operation_events WHERE operation_id = OLD.id AND type = 'payment_handoff'), 0)
         AND COALESCE((SELECT MIN(seq) FROM operation_events WHERE operation_id = OLD.id AND type = 'payment_handoff'), 0) = COALESCE((SELECT MAX(seq) FROM operation_events WHERE operation_id = OLD.id AND type = 'payment_handoff'), 0)
         AND COALESCE((SELECT MAX(seq) FROM operation_events WHERE operation_id = OLD.id AND type = 'payment_handout_ungranted'), 0) = 0 AND COALESCE((SELECT MAX(seq) FROM operation_events WHERE operation_id = OLD.id AND type = 'payment_handout_closed'), 0) > COALESCE((SELECT MAX(seq) FROM operation_events WHERE operation_id = OLD.id AND type = 'payment_handout_marked'), 0))
       OR EXISTS (SELECT 1 FROM write_coordinates c JOIN signed_relay_grants g ON g.operation_id = c.operation_id
       WHERE c.operation_id = OLD.id AND c.kind = 'dem-transfer'
         AND lower(c.from_address) = lower(json_extract(OLD.terms, '$.buyer.wallet'))
         AND lower(c.target) = lower(json_extract(OLD.terms, '$.seller.payee'))
         AND c.amount_os = json_extract(OLD.terms, '$.price.amountOs') AND g.kind = 'pay' AND g.account_id = OLD.account_id
         AND g.approved_hash = c.payload_hash AND lower(g.wallet) = lower(c.from_address)
         AND ((c.reported_tx_hash IS NULL AND c.observation IS NULL AND c.verified_at IS NULL AND ((g.lease_hash IS NULL AND g.confirmed_hash IS NULL AND g.confirmed_canonical_hash IS NULL) OR (g.lane_stage = 'signed' AND g.lease_hash IS NOT NULL AND g.confirmed_hash IS NULL AND g.confirmed_canonical_hash IS NULL AND g.given_back_at <= g.lease_ended_at))
             AND (NOT EXISTS (SELECT 1 FROM signed_relay_grants WHERE kind = 'pay' AND lane_stage = 'signed' AND operation_id = OLD.id)
               OR (g.lane_stage = 'signed' AND g.expires_at = 0 AND (SELECT type FROM operation_events WHERE operation_id = OLD.id ORDER BY seq DESC LIMIT 1) = 'payment_close_checked'
                 AND NOT EXISTS (SELECT 1 FROM relay_capabilities WHERE capability_hash = g.capability_hash))))
           OR (json_extract(c.observation, '$.txHash') = c.reported_tx_hash AND json_extract(c.observation, '$.txStatus') = 'failed'
             AND c.verified_at IS NULL AND g.lane_stage = 'signed' AND g.confirmed_hash = c.reported_tx_hash
             AND (SELECT type FROM operation_events WHERE operation_id = OLD.id ORDER BY seq DESC LIMIT 1) = 'payment_failure_checked')))), 0)
     BEGIN SELECT RAISE(ABORT, 'native_payment_cancel_unproven'); END;
CREATE TRIGGER IF NOT EXISTS native_payment_record BEFORE UPDATE ON operations
      WHEN NEW.status = 'cancelled' AND OLD.status IS NOT 'cancelled'
        AND ((OLD.status IN ('payment_handoff','payment_uncertain') AND json_extract(OLD.terms, '$.protocol.profile') IS 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1')
          OR EXISTS (SELECT 1 FROM signed_relay_grants WHERE kind = 'pay' AND lane_stage = 'signed' AND operation_id = OLD.id))
        AND (NOT EXISTS (SELECT 1 FROM operation_events WHERE operation_id=OLD.id
               GROUP BY operation_id HAVING min(seq)=1 AND max(seq)=count(*) AND sum(type='payment_handoff')=1)
          OR EXISTS (SELECT 1 FROM returned_payment_reviews WHERE operation_id=OLD.id)
          OR (SELECT count(*) FROM signed_relay_grants WHERE operation_id=OLD.id AND kind='pay') > 1
          OR (NOT EXISTS (SELECT 1 FROM signed_relay_grants WHERE kind='pay' AND operation_id=OLD.id AND lease_hash IS NOT NULL AND lease_ended_at IS NULL) AND (
            EXISTS (SELECT 1 FROM operation_events WHERE operation_id=OLD.id AND type='payment_signed_copy_saved')
            OR EXISTS (SELECT 1 FROM purchase_wallet_reports WHERE operation_id=OLD.id AND
              (tx_hash IS NOT NULL OR NOT EXISTS (SELECT 1 FROM signed_relay_grants WHERE operation_id=OLD.id AND kind='pay')))))
          OR EXISTS (SELECT 1 FROM signed_relay_grants g WHERE g.operation_id=OLD.id AND g.kind='pay'
            AND NOT COALESCE((g.issuer='handoff' AND (typeof(g.capability_hash)='text' AND length(g.capability_hash)=64 AND g.capability_hash NOT GLOB '*[^0-9a-f]*') AND (
  (g.lane_stage='unsigned' AND g.expires_at>0 AND g.signed_at IS NULL AND NOT EXISTS (SELECT 1 FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash))
  OR (g.lane_stage='signed' AND g.first_signed_phase='bind' AND typeof(g.signed_at)='integer'
    AND g.signed_at BETWEEN 1 AND round(unixepoch('subsec') * 1000)
    AND (SELECT count(*) FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash) <= 16
    AND NOT EXISTS (SELECT 1 FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash AND (NOT (typeof(a.auth_hash)='text' AND length(a.auth_hash)=64 AND a.auth_hash NOT GLOB '*[^0-9a-f]*') OR NOT (typeof(a.request_hash)='text' AND length(a.request_hash)=64 AND a.request_hash NOT GLOB '*[^0-9a-f]*')
      OR typeof(a.admitted_at)<>'integer' OR a.admitted_at NOT BETWEEN g.signed_at AND round(unixepoch('subsec') * 1000)
      OR EXISTS (SELECT 1 FROM signed_relay_auth p WHERE p.capability_hash=g.capability_hash
        AND p.rowid<a.rowid AND p.admitted_at>a.admitted_at)))
    AND ((g.expires_at <= round(unixepoch('subsec') * 1000) AND g.signed_at < round(unixepoch('subsec') * 1000) - 720000
  AND NOT EXISTS (SELECT 1 FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash AND a.phase<>'broadcastTx') AND (SELECT count(*) FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash) <= 1) OR (SELECT a.phase='bind' AND a.admitted_at=g.signed_at FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash ORDER BY a.rowid LIMIT 1))
    AND ((g.lease_hash IS NULL AND g.confirmed_hash IS NULL AND g.confirmed_canonical_hash IS NULL AND EXISTS (SELECT 1 FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash) AND NOT EXISTS (SELECT 1 FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash AND a.phase NOT IN ('bind','signature')))
      OR (g.lane_stage = 'signed' AND g.lease_hash IS NOT NULL AND g.confirmed_hash IS NULL AND g.confirmed_canonical_hash IS NULL AND g.given_back_at <= g.lease_ended_at AND typeof(g.given_back_at)='integer' AND typeof(g.lease_ended_at)='integer' AND (typeof(g.lease_hash)='text' AND length(g.lease_hash)=64 AND g.lease_hash NOT GLOB '*[^0-9a-f]*') AND g.signed_at <= g.given_back_at
  AND NOT EXISTS (SELECT 1 FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash AND a.phase NOT IN ('bind','signature'))
  AND EXISTS (SELECT 1 FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash AND a.phase='signature')) OR ((typeof(g.lease_hash)='text' AND length(g.lease_hash)=64 AND g.lease_hash NOT GLOB '*[^0-9a-f]*') AND (typeof(g.confirmed_hash)='text' AND length(g.confirmed_hash)=64 AND g.confirmed_hash NOT GLOB '*[^0-9a-f]*') AND (typeof(g.confirmed_canonical_hash)='text' AND length(g.confirmed_canonical_hash)=64 AND g.confirmed_canonical_hash NOT GLOB '*[^0-9a-f]*')
  AND ((g.expires_at <= round(unixepoch('subsec') * 1000) AND g.signed_at < round(unixepoch('subsec') * 1000) - 720000
  AND NOT EXISTS (SELECT 1 FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash AND a.phase<>'broadcastTx') AND (SELECT count(*) FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash) <= 1)
    OR (EXISTS (SELECT 1 FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash AND a.phase='confirmTx')
      AND NOT EXISTS (SELECT 1 FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash AND (
        (a.phase='confirmTx' AND NOT EXISTS (SELECT 1 FROM signed_relay_auth s
          WHERE s.capability_hash=g.capability_hash AND s.phase='signature' AND s.rowid<a.rowid))
        OR (a.phase='broadcast' AND a.rowid < (SELECT max(a.rowid) FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash AND a.phase='confirmTx'))
        OR (a.phase='broadcastTx' AND NOT EXISTS (SELECT 1 FROM signed_relay_auth b
          WHERE b.capability_hash=g.capability_hash AND b.phase='broadcast' AND b.rowid<a.rowid))))
      AND (SELECT count(*) FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash AND a.phase='broadcastTx') <= 1))))))), 0)))
      BEGIN SELECT RAISE(ABORT, 'native_payment_cancel_unproven'); END;
