import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { claimForAddress } from '../../src/signatures.mjs';

const digest = value => sha256Hex(canonicalize(value));

/** Reads the current purchase, approval and withdrawal together on the buyer's connection. */
export function fixtureApproval({ db, binding, control = { calls: [] }, approvedAt = null }) {
  db.exec('CREATE TABLE IF NOT EXISTS approval_withdrawals(operation_id TEXT PRIMARY KEY REFERENCES operations(id), withdrawn_at TEXT NOT NULL)');
  const lookup = db.prepare(`SELECT o.*, w.withdrawn_at, a.approved_at FROM operations o
    LEFT JOIN approval_withdrawals w ON w.operation_id=o.id
    LEFT JOIN approvals a ON a.operation_id=o.id AND a.terms_hash=o.terms_hash
    WHERE o.id=? AND o.kind='purchase'`);
  function answer(method, id) {
    const row = lookup.get(id);
    if (!row) return { current: false, code: 'approval_missing' };
    if (row.withdrawn_at) return { current: false, code: 'approval_withdrawn' };
    const { protocol } = JSON.parse(row.state);
    if (!protocol || typeof protocol !== 'object' || Array.isArray(protocol)) throw new Error('invalid purchase');
    if (protocol.sellerSessionFinalAt !== undefined) return { current: false, code: 'approval_terminal' };
    if (method === 'readBeginState') return { current: true };
    const terms = JSON.parse(row.terms), { payload, signature } = protocol.sessionDelegation;
    const signedDelegation = { payload, signature }, at = row.approved_at ? Date.parse(row.approved_at) : approvedAt;
    return { current: true, purchaseId: id, buyer: claimForAddress(terms.buyer.wallet), binding, signedDelegation,
      rev: digest(signedDelegation), originalDeadline: Date.parse(terms.approvalExpiresAt), currentDeadline: Date.parse(row.expires_at),
      approvedAt: at, approvedAmountOs: at === null ? null : terms.price.amountOs, terminal: false, withdrawn: false };
  }
  const read = method => id => {
    control.calls.push({ method, id });
    let result;
    try { result = answer(method, id); } catch { result = { current: false, code: 'approval_unreadable' }; }
    return control.change ? control.change(method, id, result) : result;
  };
  return { readBeginState: read('readBeginState'), read: read('read') };
}

export const offlineBinding = {
  profile: { chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion },
  recordDigest: digest(TP1_APPROVED_IDENTITY_RECORD),
  local: { endpoint: 'https://node.invalid', transportAuthority: 'offline' },
};

/** Seeds the comparison values of a fixture that starts after the wallet step. */
export function seedApproval(db, operation, binding, approvedAt = null) {
  const { protocol } = operation.state, { sessionBegin, sessionDelegation } = protocol;
  if (!sessionBegin) return;
  const { buyer, expiresAt } = sessionBegin.scope;
  const { profile, local: { endpoint, transportAuthority } } = binding;
  const pins = { network: TP1_APPROVED_IDENTITY_RECORD.network, chainIdentity: profile.chainIdentity, pinVersion: profile.pinVersion, endpoint, transportAuthority };
  sessionBegin.approvalSnapshot = { purchaseId: operation.id, buyer, bindingDigest: digest({ profile, pins }), expiresAt,
    originalDeadline: Date.parse(operation.terms.approvalExpiresAt), currentDeadline: Date.parse(operation.expiresAt),
    signedRev: sessionDelegation?.signature ? digest({ payload: sessionDelegation.payload, signature: sessionDelegation.signature }) : null,
    approved: approvedAt === null ? null : { approvedAt, approvedAmountOs: operation.terms.price.amountOs } };
  db.prepare('UPDATE operations SET state=? WHERE id=?').run(JSON.stringify(operation.state), operation.id);
}

// Only the second selection, used to construct the client, has the real reader.
export function alternateBeginReader(world) {
  const calls = { selections: 0, wrong: 0 };
  const decoy = () => { calls.wrong++; throw new Error('probe'); };
  world.setEndpoint(() => ({ endpoint: world.host.native.listing.seller.publicEndpoint,
    approval: ++calls.selections === 2 ? world.reader : { readBeginState: decoy, read: decoy } }));
  return calls;
}

export function incompleteReader(reader, missing) {
  return { begin: { read: reader.read }, read: { readBeginState: reader.readBeginState },
    'bad read': { ...reader, read: true }, 'bad begin': { ...reader, readBeginState: true } }[missing];
}

// Let the state query finish before refusing the payment at the write boundary.
export function refuseResumedPayment(world, closed) {
  const seen = { routes: [], checks: 0 };
  world.control.beforeTransmit = route => {
    seen.routes.push(route);
    if (route === DACS_SELLER_HTTP_PATHS.payments) world.control.change = (method, id, answer) => {
      seen.checks++;
      return closed ? { current: false, code: 'approval_withdrawn' } : { ...answer, approvedAt: null, approvedAmountOs: null };
    };
  };
  return seen;
}
