import { canonicalize } from '@kynesyslabs/dacs/canonical';

export function issueDelivery(db, { operationId, planId, request, requestHash, feeCeilingOs }) {
  const [value] = request.params;
  db.prepare(`INSERT INTO agreement_create_deliveries
    (delivery_id, operation_id, account_id, wallet, terms_hash, kind, request_bytes, request_hash, fee_ceiling_os, state, created_at)
    SELECT ?, id, account_id, json_extract(terms, '$.buyer.wallet'), terms_hash, ?, ?, ?, ?, 'issued', updated_at
    FROM operations WHERE id = ?`).run(planId, value.kind, Buffer.from(canonicalize(value)), requestHash, feeCeilingOs, operationId);
}

// The scripted host answers "retired" with no proof. Only the delivery events can carry that answer.
export function reportRetired(db, id) {
  const now = new Date().toISOString();
  db.prepare("UPDATE agreement_create_deliveries SET state='claimed', claimed_at=? WHERE operation_id=?").run(now, id);
  db.prepare(`INSERT INTO agreement_create_events
    SELECT delivery_id, 1, 'retirement', '{"state":"retired"}', ? FROM agreement_create_deliveries WHERE operation_id=?`).run(now, id);
}

export function readDelivery(db, id) {
  const row = db.prepare(`SELECT d.request_hash AS requestHash, COALESCE(
    (SELECT json_extract(body, '$.state') FROM agreement_create_events WHERE delivery_id=d.delivery_id
      AND kind='retirement' ORDER BY seq DESC LIMIT 1), d.state) AS state
    FROM agreement_create_deliveries d WHERE d.operation_id=?`).get(id);
  return row ? { ...row } : null;
}
