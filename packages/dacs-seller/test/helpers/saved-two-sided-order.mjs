import { canonicalize, DACS_STANDARD_PIN, sha256Hex } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { FIXTURE_PROFILE } from './wire-authority-fixture.mjs';

// The session store and the purchase store share this job key across restarts.
export function saveTwoSidedOrder(db, jobId, at) {
  db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)')
    .run(jobId, canonicalize(FIXTURE_PROFILE), at);
}

// The saved buyer admission alone marks an order as two-sided; the profile above does not.
export function saveTwoSidedAdmission(db, jobId, buyer, at) {
  const bytes = Buffer.from('{}'), pin = { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS };
  db.prepare('INSERT INTO kit_saved_requests VALUES (?, ?, ?, ?, ?, ?)').run(jobId, bytes, sha256Hex(bytes), sha256Hex('policy'),
    canonicalize({ jobId, party: buyer, role: 'buyer', admittedAt: at, pin }), at);
}

// These timeout tables mix both modes on the same wire. At first contact
// the only saved profile belongs to the issued challenge, before admission.
// An ordinary host saves no inputs with its challenge, so they are written here.
export function saveTwoSidedChallenge(w, { nonce, scope: { jobId } }) {
  const { db, transaction } = w.internals;
  transaction(() => {
    const inputs = db.prepare("SELECT jobId, buyer, challengeScopeHash FROM kit_challenges WHERE jobId = ? AND nonce = ? AND state = 'issued'").get(jobId, nonce);
    db.prepare('UPDATE kit_challenges SET evaluationInputs = ? WHERE jobId = ? AND nonce = ?')
      .run(canonicalize({ ...inputs, profile: FIXTURE_PROFILE }), jobId, nonce);
  });
  const read = w.behaviour.savedEvaluation;
  w.behaviour.savedEvaluation = job => {
    const saved = read(job);
    return job === jobId ? { ...saved, session: { ...saved.session, profile: FIXTURE_PROFILE } } : saved;
  };
}
