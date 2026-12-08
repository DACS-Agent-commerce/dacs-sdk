// A purchase the seller retains, driven through the real protocol service: its seller client, request records, dispatch
// history, wire signing and Agreement gate. The seller's discovery document can announce `ready: false`, as a seller that
// drains does, and its answers are signed with the wire's own response signer.
import * as wire from '@kynesyslabs/dacs/wire';
import { contentHash, createFixedPriceAgreementSignatureContribution, createFixedPriceAgreementSigningPlan, fixedPriceAgreementSignedBytes } from '@kynesyslabs/dacs';
import { sellerFlow } from './stored-request-flows.mjs';
import { party } from './wire-client-fixture.mjs';
import { exchangeAgreement } from '../../src/dacs/purchase-protocol.mjs';
import { agreementContextScope } from '../../src/dacs/agreement-context-consumer.mjs';
import { createDemDeliveryContext, DEM_DELIVERY_CONTEXT_SOURCE } from '../../src/dacs/dem-delivery-context-consumer.mjs';
import { attachIdentityPresentation, buildUnsignedIdentityBundle } from '../../src/dacs/listing.mjs';
import { SellerHttpsConnectorError } from '../../src/dacs/seller-https-connector.mjs';
import { connectorFromFetch } from './seller-https-rig.mjs';
import { presentReadBack } from './dem-delivery-readback-stub.mjs';

// The seller connector's transmit order: the awaited prepare step, then the synchronous last checks, then the first byte. A
// refusal in either rejects as the connector does, having written nothing.
const transmittingConnector = (fetchImpl) => Object.freeze({
  async send({ prepareTransmit, beforeTransmit, ...request }) {
    try { await prepareTransmit?.(); beforeTransmit?.(); } catch (cause) { throw new SellerHttpsConnectorError('prepare', 'other', 'the request was refused before its first byte', cause); }
    return connectorFromFetch(fetchImpl).send(request);
  },
});

/** The signed request payload of a seller POST. */
export const payloadOf = (init) => JSON.parse(Buffer.from(init.headers[wire.DACS_SELLER_HTTP_HEADER], 'base64url')).payload;
/** True for a refusal with `code`, raised directly or kept as the cause of an unsent seller error. */
export const refusal = (code) => (error) => [error, error?.cause].some((value) => value?.code === code);
/** A seller answer that is lost after the seller accepted the request: unsigned, so its outcome stays unknown. */
export const LOST_ANSWER = () => new Response('TEST lost answer', { status: 503 });

/** A DEM delivery capability with a TEST authority whose readback answers what `answer()` returns (present by default). */
export function demContext(answer = presentReadBack) {
  return createDemDeliveryContext({ authority: 'TEST-retained-context', resolveBuyer: async () => null, resolveSeller: async () => null, readBack: async (input) => answer(input) });
}

/**
 * Opens the world. `commitOnSignature` runs the purchase in the commit-on-signature mode; `configPatch` adds to the protocol
 * config (a `demDeliveryContext`, say); `listingValidity` is the signed Listing's window; `factoryOptions` adds factory options.
 * Returns the stored world `s` and:
 * - `submit(drive)` / `recheck(drive, options)`: submits or rechecks the Agreement; its exchange runs `drive(seller, world)` with
 *   the service's own seller client (`recheck` runs as a readback, so a held route's stored bytes may be sent again, and
 *   `options` are the recheck's own, a `resumeSuspensionId` say);
 * - `coordinate(input => changes)`: makes the exchange the real SDK coordinator over the service's own seller client, gate and
 *   anchor adapter, with `changes(input)` merged into its input;
 * - `answer[path] = (body, signed) => answer`: the seller's answer on a route (a Response is returned as it is, and
 *   `signed(status, value)` signs one with another status);
 * - `restart()`, `drain()`, `kinds` (each signed request's continuation kind, or null), `signed` (each signed request's
 *   `{path, kind}`), `anchors` (the wallet bridge's anchor calls), `resumes` (its resume calls), `counts()`, `row()`, `log(path)`.
 */
export async function retainedWorld(t, { commitOnSignature = false, configPatch = {}, listingValidity, factoryOptions = {} } = {}) {
  const world = { kinds: [], signed: [], answer: {}, anchors: [], resumes: 0 };
  // The exchange runs the drive, or the real coordinator once `coordinate` set its input changes; as the signature flow does,
  // it returns only once a commitments/signature request the anchor fired has ended.
  let coordinated = null;
  const exchange = async (input) => {
    if (coordinated) {
      const progress = await exchangeAgreement({ ...input, ...coordinated(input) });
      await globalThis[Symbol.for('TEST-stored-request-flows')].signature;
      return progress;
    }
    await world.drive(input.seller, world);
    return { disposition: 'indeterminate', stage: 'proposal', reason: 'TEST-retained' };
  };
  // Each anchor call is kept with whether a proposal result was saved on the stored row when it ran.
  const bridge = { anchor: async (expected) => { world.anchors.push({ ...expected, resultSaved: Boolean(world.row().state.protocol.proposalResult) }); return { status: 'indeterminate' }; },
    resume: async () => { world.resumes += 1; return { status: 'indeterminate' }; } };
  const walletAgreement = { bridgeFor: () => bridge, ...(commitOnSignature ? { onCreateAuthorized: (_id, notify) => notify({ version: 1 }) } : {}) };
  world.drive = async () => {};
  const flow = await sellerFlow(t, 'route', (s, state) => {
    state.exchange = exchange;
    state.connector = transmittingConnector((url, init) => state.fetch(url, init));
    state.authentication = (authentication) => ({ ...authentication, async request(...args) {
      const signed = await authentication.request(...args);
      world.kinds.push(signed.continuation);
      world.signed.push({ path: args[0], kind: signed.continuation });
      return signed;
    } });
    const reply = s.reply;
    s.reply = async (init) => {
      const handler = world.answer[payloadOf(init).path];
      if (!handler) return reply(init);
      const answer = await handler(JSON.parse(init.body), (status, value) => reply(init, status, value));
      return answer instanceof Response ? answer : reply(init, 200, answer);
    };
  }, { listingValidity, commitOnSignature, walletAgreement, ...configPatch }, factoryOptions);
  const { s } = flow;
  let service = flow.service;
  return Object.assign(world, { s, flow,
    submit: (drive) => { if (drive) { world.drive = drive; coordinated = null; } return service.submitAgreement(s.p.get()); },
    recheck: (drive, options) => { if (drive) { world.drive = drive; coordinated = null; } return service.recheck(s.p.get(), {}, options); },
    coordinate: (changes = () => ({})) => { coordinated = changes; },
    restart: () => { s.restart(); service = flow.rebuild(); },
    drain: () => { s.w.state.discoveryReady = false; },
    counts: () => ({ keyCalls: s.w.state.signs.length, posts: s.fetches.length }),
    row: () => s.p.get(),
    log: (path) => s.p.get().state.protocol.sellerDispatchHistory?.[path],
  });
}

/**
 * Gives `world`'s purchase a real Agreement plan, the buyer's wallet signature over it and a seller that contributes to it:
 * the proposals route answers complete with the seller's contribution, and the state route answers the proposal it holds.
 * Returns `{plan, contribution, held}`, where `held.proposal` is the proposal the seller accepted.
 */
export async function realProposal(world) {
  const { s } = world, { signatures, ...draft } = s.made.agreement;
  const plan = createFixedPriceAgreementSigningPlan(draft), buyer = party(1), seller = party(2);
  const contribution = await createFixedPriceAgreementSignatureContribution(plan, 'seller', { party: seller.claim, algorithm: 'ed25519', sign: (bytes) => seller.sign(bytes) });
  const p = s.p.get().state.protocol;
  s.patch({ planned: { ...p.planned, plan, draft }, buyerBundle: buyerBundleAt(draft.generatedAt), signatures: { agreement: buyer.sign(fixedPriceAgreementSignedBytes(plan)).toString('base64url') } });
  const held = { proposal: null };
  world.answer[wire.DACS_SELLER_HTTP_PATHS.proposals] = (body) => { held.proposal = body.proposal; return { disposition: 'complete', contribution }; };
  world.answer[wire.DACS_SELLER_HTTP_PATHS.state] = () => ({ proposal: held.proposal, contribution: held.proposal ? contribution : null });
  return { plan, contribution, held, signatures };
}

// The buyer's identity bundle presented at `presentedAt`.
function buyerBundleAt(presentedAt) {
  const buyer = party(1), unsigned = buildUnsignedIdentityBundle({ address: buyer.address, presentedAt, sessionNonce: 'a'.repeat(64) });
  return attachIdentityPresentation(unsigned, buyer.sign(Buffer.from(unsigned.message)).toString('hex'));
}

/** Saves the DEM delivery context `capability` gave as the purchase's planned context, as the plan step does. */
export function saveDemContext(world, capability) {
  const { s } = world, operation = s.p.get(), generatedAt = operation.state.protocol.planned.draft.generatedAt;
  const buyerBundle = operation.state.protocol.buyerBundle ?? buyerBundleAt(generatedAt);
  s.patch({ buyerBundle, challengeScope: { generatedAt }, agreementContext: { source: DEM_DELIVERY_CONTEXT_SOURCE, authority: capability.authority,
    scopeHash: contentHash(agreementContextScope({ operation, buyerBundle, generatedAt })), resolvedAt: new Date(0).toISOString() } });
}
