import assert from 'node:assert/strict';
import { driveTwoSidedVetStep } from '../../scripts/testnet-buy/steps.mjs';

export async function acceptContext(service, auth, sign, afterContext) {
  const { operation } = await service.agreementContextAccept(auth);
  afterContext?.(operation);
  if (operation.terms.protocol.partyCheck !== 'two-sided') return;

  // vet_signature_required leaves the authenticated command pending. The service
  // takes only auth and resumes the requestId it saved on this operation.
  const { requestId } = operation.state.protocol.contextAcceptance;
  assert.ok(requestId);
  const vetted = await driveTwoSidedVetStep({ operation, ...auth, sign, vetStep: input => service.vetStep(input) });
  const context = vetted.state.protocol.contextAcceptance;
  assert.equal(context.requestId, requestId);
  if (context.resolved) return;
  const { operation: resumed } = await service.agreementContextAccept(auth);
  assert.equal(resumed.state.protocol.contextAcceptance.requestId, requestId);
  assert.ok(resumed.state.protocol.contextAcceptance.resolved);
}
