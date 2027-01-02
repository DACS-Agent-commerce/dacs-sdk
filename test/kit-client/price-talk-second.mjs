// A further order of the same buyer with the same seller, up to the point where the seller has given it a place. It takes the
// same calls as the first order in price-talk-whole-purchase.mjs. The seller's host decides by its own saved records.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fetchAsHost } from '../../packages/dacs-seller/test/helpers/listener-host.mjs';
import { readTalkSnapshot } from '../../packages/dacs-seller/src/dacs/negotiation/store.mjs';
import { acceptContext } from './whole-purchase-context.mjs';

/** The seller's saved talk of one order, read only. */
export const sellerTalk = async (dataDirectory, jobId) => (await readTalkSnapshot(join(dataDirectory, 'seller', 'negotiation'), jobId)).talk;

export async function secondOrder({ world, buyer, service, sign, address, topPrice, onJob }) {
  // The seller spaces the starts of all orders, whatever their price. Its public status says how long to wait.
  const answer = await fetchAsHost({ authority: new URL(world.config.publicOrigin).host })(world.started.host.url + '/status');
  const { nextStartFreeInMs } = await answer.json();
  assert.ok(Number.isSafeInteger(nextStartFreeInMs));
  if (nextStartFreeInMs > 0) world.clock.advance(nextStartFreeInMs + 1000);
  const { listingId, version, seller, protocol } = world.selection(buyer);
  const { operation } = await service.prepare({ accountId: buyer.accountId, listingId, version, seller, protocol, idempotencyKey: 'TEST-second-talk', walletAddress: address });
  const { jobId } = operation.terms.protocol, auth = { operationId: operation.id, token: buyer.handoffTokenFor(operation.id) };
  onJob(jobId);
  // The seller's operator also approves the check record of this order.
  const { answer: approve } = world.manual;
  world.manual.answer = shown => shown.request.content.jobId === jobId || approve(shown);
  const { terms, state: { protocol: { listing } } } = operation;
  const limits = { answerMode: 'rules', firstOffer: '2.1', topPrice, until: Date.parse(terms.preparedAt) + 75 * 60_000,
    listing: terms.listing && { listingId: terms.listing.listingId, version: terms.listing.version, contentHash: terms.listing.contentHash },
    seller: terms.seller.claim, item: listing.offering.title, currency: 'DEM', jobId };
  const started = await service.startTalk({ ...auth, jobId, limits, consent: { initiator: 'buyer', oneAgreement: true } });
  assert.equal(started.ok, true, started.code);
  const begin = await service.agreementBeginRequest({ ...auth, address });
  await service.agreementBeginAccept({ ...auth, buyerProofSignature: await sign(begin.message) });
  const identity = await service.agreementIdentity({ ...auth, address });
  const presentation = await service.agreementDelegation({ ...auth, delegationSignature: await sign(identity.delegation.message) });
  await service.agreementIdentityAccept({ ...auth, presentationSignature: await sign(presentation.message) });
  await acceptContext(service, auth, sign);
  return { ...auth, jobId };
}
