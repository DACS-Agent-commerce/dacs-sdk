// The parent owns the directory and reopens it after each committed answer step.
import { loadRecoveryStart } from './seller-recovery-profile.mjs';

await loadRecoveryStart();
const { jobOf } = await import('./delegated-custody-fixture.mjs');
const { NOW, PATHS, pendingIdentity, requestBytesOf, seller, sessionAnswerWorld } = await import('./session-answer-world.mjs');

const [dataDirectory, route, step] = process.argv.slice(2);
const wire = { signer: seller, readSigner: () => ({ sign: seller.signBytes }) };
const w = await sessionAnswerWorld({ after() {} }, { wire }, dataDirectory);
const stop = () => process.kill(process.pid, 'SIGKILL');
if (step === 'stage') {
  if (route === 'begin') {
    const { stageBeginAnswer } = w.answers;
    w.answers = { ...w.answers, stageBeginAnswer(input) { stageBeginAnswer(input); stop(); } };
  }
  if (route === 'bootstrap') w.complete = stop;
  await pendingIdentity(w);
} else if (step === 'permission' || step === 'refusal') {
  const delegationExpiresAt = NOW + 120_000;
  if (step === 'refusal') {
    const { reservePreCapability, REFUSAL_MESSAGES } = w.answers;
    w.answers = { ...w.answers, reservePreCapability(input) {
      const row = reservePreCapability(input);
      if (input.route !== PATHS[route]) return row;
      const { requestId, bodyHash, jobId, buyer, seller: claim, scope, lease } = input;
      const code = 'peer_context_mismatch', path = input.route;
      const request = { requestId, method: 'POST', path, route: path, bodyHash, wireBodyHash: null, jobId, buyer, seller: claim,
        listingPin: scope.listingPin, contextScopeHash: scope.contextScopeHash, agreementHash: null, nonce: null, expiresAt: null, generation: null };
      w.answers.stageRefusalAnswer({ requestId, route: path, bodyHash, jobId, buyer, seller: claim, request, status: 409, code,
        message: REFUSAL_MESSAGES[code], expectedRevision: row.revision, lease, delegationExpiresAt });
      stop();
    } };
  } else if (route === 'bootstrap') w.complete = stop;
  await pendingIdentity(w, 1, delegationExpiresAt);
} else {
  const requestId = `TEST-${route}-1`;
  await w.complete(PATHS[route], requestId, requestBytesOf(requestId, jobOf(1)));
}
stop();
