// Module-customization hooks behind composed-recovery-world.mjs. Unshipped. Each one fails at load when the source line it
// serves is gone, so a moved call site is a loud test failure, never a silent pass:
// - the client's continuation module is served a wire module whose `retainedPurchaseContinuation` records each minted kind;
// - the same module is served a DEM delivery context module whose readback answers present for the world's route caller only;
// - the seller host's reservation coordinator is wrapped so a test can cut a reservation, as a crash would;
// - the seller's Agreement-state route handler records each call it runs;
// - the buyer's payment path reports each Agreement read that does not verify, with its reason, which the product's error leaves out;
// - the stand-in seller connector runs the client's transmit steps, where the client writes its dispatch rows, as the real one does.
// Every served module reports to `globalThis[Symbol.for('TEST-composed-recovery')]`, which the world sets.
const STATE = "globalThis[Symbol.for('TEST-composed-recovery')]";
const CONTINUATION = '/src/dacs/retained-seller-continuation.mjs';
const RIG = '/test/helpers/seller-https-rig.mjs';
const HOST = '/dacs-seller/src/host.mjs';
const PAYMENT_CONSUMER = '/src/dacs/native-agreement-payment-consumer.mjs';
const AGREEMENT_READER = './seller-sr2-agreement-consumer.mjs';
const CONTINUATION_IMPORTS = [['retainedPurchaseContinuation', '@kynesyslabs/dacs/wire'], ['readBackDemDeliveryContext', './dem-delivery-context-consumer.mjs']];
const SELLER_HTTP = '/dacs-seller/src/dacs/seller-http-routes.mjs';
const COORDINATOR_CALL = 'createReservationCoordinator({ accounting: store.reservationAccounting';
const STATE_HANDLER = "'/dacs/v1/agreements/state': async (agent, { transportIdentity }) => {";
/** The route caller's authority; only its readback is answered by the stand-in. */
export const COMPOSED_CONTEXT_AUTHORITY = 'TEST-composed-context';

const served = (text) => ({ url: `data:text/javascript,${encodeURIComponent(text)}`, shortCircuit: true, format: 'module' });
const fromContinuation = (context) => context.parentURL?.split('?')[0].endsWith(CONTINUATION);

/**
 * Serves the continuation module's wire and DEM delivery context imports through the recording and readback stand-ins, and the
 * stand-in seller connector of the stored-request-flow loader with the real connector's transmit order: the awaited prepare
 * step, then the synchronous last checks, then the first byte. The client writes its dispatch rows in those two steps.
 */
export async function resolve(specifier, context, nextResolve) {
  if (context.parentURL?.split('?')[0].endsWith(HOST) && specifier.endsWith('/seller-endpoint-proof.mjs')) {
    const real = JSON.stringify((await nextResolve(specifier, context)).url);
    return served(`export * from ${real};
      import { createSellerEndpointProof as actual } from ${real};
      export const createSellerEndpointProof = (options) => actual({ ...options, readDiscovery: (...args) => {
        ${STATE}?.proofReads.push(args);
        return options.readDiscovery(...args);
      } });`);
  }
  if (context.parentURL?.endsWith('/src/dacs/protocol-purchases.mjs') && specifier.endsWith('/seller-session-command-client.mjs')) {
    const real = JSON.stringify((await nextResolve(specifier, context)).url);
    return served(`export * from ${real};
      import { createSellerSessionCommandClient as actual } from ${real};
      export const createSellerSessionCommandClient = (options) => {
        const client = actual(options);
        return Object.freeze({ ...client, command(input) {
          const started = client.command(input);
          ${STATE}?.commandStarted?.(input.body, started);
          return started;
        } });
      };`);
  }
  if (context.parentURL?.split('?')[0].endsWith(PAYMENT_CONSUMER) && specifier === AGREEMENT_READER) {
    const real = JSON.stringify((await nextResolve(specifier, context)).url);
    return served(`export * from ${real};
      import { createSellerSr2AgreementAnchor as actual } from ${real};
      export const createSellerSr2AgreementAnchor = (options) => {
        const anchor = actual(options);
        const reported = (name) => async (request) => {
          const started = performance.now(), result = await anchor[name](request);
          if (result.disposition !== 'present') ${STATE}?.agreementReadFailed?.({ name, ms: Math.round(performance.now() - started), result });
          return result;
        };
        return Object.freeze({ ...anchor, readAgreement: reported('readAgreement'), recheckAgreement: reported('recheckAgreement') });
      };`);
  }
  if (specifier.endsWith(RIG) && context.parentURL?.startsWith('data:')) {
    // The real rig under a query, which this case does not match again.
    const real = `${(await nextResolve(specifier, context)).url}?transmit-order`;
    const connector = JSON.stringify(new URL('../../src/dacs/seller-https-connector.mjs', real).href);
    return served(`export * from ${JSON.stringify(real)};
      import { connectorFromFetch as actual } from ${JSON.stringify(real)};
      import { SellerHttpsConnectorError } from ${connector};
      export const connectorFromFetch = (fetchImpl) => Object.freeze({
        async send({ prepareTransmit, beforeTransmit, ...request }) {
          try { await prepareTransmit?.(); beforeTransmit?.(); } catch (cause) { throw new SellerHttpsConnectorError('prepare', 'other', 'the request was refused before its first byte', cause); }
          return actual(fetchImpl).send(request);
        },
      });`);
  }
  if (!fromContinuation(context) && !context.parentURL?.endsWith('/seller-endpoint-proof.mjs')) return nextResolve(specifier, context);
  if (specifier === '@kynesyslabs/dacs/wire') {
    const real = JSON.stringify((await nextResolve(specifier, context)).url);
    return served(`export * from ${real};
      import { retainedPurchaseContinuation as actual } from ${real};
      export function retainedPurchaseContinuation(binding, scope) {
        const capability = actual(binding, scope);
        ${STATE}?.kinds.push({ path: scope.path, kind: scope.kind, bodyHash: scope.bodyHash });
        return capability;
      }`);
  }
  if (specifier === './dem-delivery-context-consumer.mjs') {
    const real = JSON.stringify((await nextResolve(specifier, context)).url);
    return served(`export * from ${real};
      import { readBackDemDeliveryContext as actual } from ${real};
      export function readBackDemDeliveryContext(capability, input) {
        if (capability?.authority === ${JSON.stringify(COMPOSED_CONTEXT_AUTHORITY)}) return Promise.resolve({ disposition: 'present', reason: 'TEST composed-context readback stand-in' });
        return actual(capability, input);
      }`);
  }
  return nextResolve(specifier, context);
}

// Replaces the one `text` in `source` with `replacement`, or throws when the source no longer holds it exactly once.
function replaceOnce(source, text, replacement, where) {
  if (source.split(text).length !== 2) throw new Error(`TEST ${where} no longer holds exactly one ${text.slice(0, 60)}`);
  return source.replace(text, replacement);
}

/** Serves the host with its reservation coordinator wrapped, and the seller HTTP module with its state handler recorded. */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  const path = url.split('?')[0];
  if (!path.endsWith(HOST) && !path.endsWith(SELLER_HTTP) && !path.endsWith(CONTINUATION) && !path.endsWith(PAYMENT_CONSUMER)) return loaded;
  let source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source);
  if (path.endsWith(CONTINUATION)) {
    // The resolve hook serves these two imports; without them it would serve nothing and the stand-ins would never run.
    for (const [name, from] of CONTINUATION_IMPORTS) {
      if (!new RegExp(`import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*'${from}'`).test(source)) throw new Error(`TEST the continuation module no longer imports ${name} from ${from}`);
    }
    return loaded;
  }
  if (path.endsWith(PAYMENT_CONSUMER)) {
    if (!source.includes(`import { createSellerSr2AgreementAnchor, SELLER_SR2_PUBLIC_PROJECTION } from '${AGREEMENT_READER}'`)) throw new Error('TEST the payment consumer no longer imports its Agreement reader as expected');
    return loaded;
  }
  if (path.endsWith(HOST)) {
    source = replaceOnce(source, COORDINATOR_CALL, `(${STATE}?.wrapCoordinator ?? ((factory) => factory))(createReservationCoordinator)({ accounting: store.reservationAccounting`, 'the seller host');
  } else {
    source = replaceOnce(source, STATE_HANDLER, `${STATE_HANDLER} ${STATE}?.stateHandlerCalls.push(transportIdentity?.jobId ?? null);`, 'the seller HTTP module');
  }
  return { ...loaded, source };
}
