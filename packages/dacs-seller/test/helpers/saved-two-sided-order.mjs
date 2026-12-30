import { canonicalize } from '@kynesyslabs/dacs';
import { FIXTURE_PROFILE } from './wire-authority-fixture.mjs';

// The session store and the purchase store share this job key across restarts.
export function saveTwoSidedOrder(db, jobId, at) {
  db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)')
    .run(jobId, canonicalize(FIXTURE_PROFILE), at);
}

// These timeout tables mix both modes on the same wire. At first contact
// the only saved profile belongs to the issued challenge, before admission.
export function saveTwoSidedChallenge(w, { nonce, scope: { jobId } }) {
  const { db, transaction } = w.internals;
  transaction(() => {
    const { evaluationInputs } = db.prepare("SELECT evaluationInputs FROM kit_challenges WHERE jobId = ? AND nonce = ? AND state = 'issued'").get(jobId, nonce);
    const inputs = JSON.parse(evaluationInputs);
    if (inputs.jobId !== jobId) throw new Error('test challenge belongs to another order');
    db.prepare('UPDATE kit_challenges SET evaluationInputs = ? WHERE jobId = ? AND nonce = ?')
      .run(canonicalize({ ...inputs, profile: FIXTURE_PROFILE }), jobId, nonce);
  });
  const read = w.behaviour.savedEvaluation;
  w.behaviour.savedEvaluation = job => {
    const saved = read(job);
    return job === jobId ? { ...saved, session: { ...saved.session, profile: FIXTURE_PROFILE } } : saved;
  };
}
