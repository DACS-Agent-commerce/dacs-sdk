// The seller owns the session key. Only the delegation and identity need the buyer wallet after begin.
await import('../../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./delegated-buyer-world.mjs');
const { AGREEMENT_CONTEXT_SOURCE, createAgreementContextResolver } = await import('@kynesyslabs/dacs-client');

export const AUTHORITY = 'operator:test-seller-route';
export const resolver = () => createAgreementContextResolver({ authority: AUTHORITY });

/** A purchase ready for the delegated seller's context command, including across a buyer restart. */
export async function resolverWorld(t) {
  const world = await delegatedBuyerWorld(t, { operatorContext: resolver() });
  const purchase = world.purchase({ agreementContext: AGREEMENT_CONTEXT_SOURCE });
  const begin = await purchase.call('agreementBeginRequest', { address: world.address });
  await purchase.call('agreementBeginAccept', { buyerProofSignature: world.walletSign(begin.message) });
  const identity = await purchase.call('agreementIdentity', { address: world.address });
  const presentation = await purchase.call('agreementDelegation', { delegationSignature: world.walletSign(identity.delegation.message) });
  const signature = world.walletSign(presentation.message);
  await purchase.call('agreementIdentityAccept', { presentationSignature: signature });
  const get = () => world.stored(purchase.id);
  const accept = () => purchase.call('agreementContextAccept');
  const plan = () => world.protocol.planRequest(get(), signature);
  return { world, get, accept, plan };
}
