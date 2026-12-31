// The steps and the checks the challenge expiry tests share, over a world of delegated-buyer-world.mjs.
import assert from 'node:assert/strict';

const message = "The seller's challenge expired. Nothing was paid. Start a new purchase when you are ready.";
export const expired = { code: 'context_challenge_expired', message };
export const ends = (w, id) => w.events(id).filter(e => e.data.stage === 'bootstrap-failed').length;
export const purchases = w => w.db.prepare("SELECT count(*) AS n FROM operations WHERE kind = 'purchase'").get().n;

export async function challenge(w) {
  const p = w.purchase();
  const begin = await p.call('agreementBeginRequest', { address: w.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: w.address });
  const delegationSignature = w.walletSign(identity.delegation.message);
  const presentation = await p.call('agreementDelegation', { delegationSignature });
  const presentationSignature = w.walletSign(presentation.message);
  return { ...p, delegationSignature, presentationSignature, expiresAt: w.stored(p.id).state.protocol.challenge.expiresAt };
}

export function checkStatus(w, p) {
  const row = w.stored(p.id);
  assert.equal(row.status, 'agreement_rejected');
  assert.equal(row.state.protocol.stage, 'bootstrap-failed');
  assert.deepEqual(row.state.protocol.bootstrapEnd, { kind: 'failed-bootstrap', code: expired.code, local: true });
  assert.equal(row.state.protocol.buyerBundle, undefined);
  const status = w.service.status(row.accountId, p.id, p.token);
  assert.equal(status.next, message);
  assert.equal(status.protocol.next, message);
  assert.equal(w.service.portalEvidence(p.id, p.token).next, message);
  assert.equal(ends(w, p.id), 1);
}
