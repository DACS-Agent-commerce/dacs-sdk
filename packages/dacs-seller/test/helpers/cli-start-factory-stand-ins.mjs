// Unshipped test stand-ins for `dacs-seller start`'s capability factory, reached only through the test-only import redirect of
// cli-start-hooks.mjs. installFactoryStandIns() points the composition's import of buildSessionCapabilities, the approvers' import
// of sellerRecordsPurchaseResolver and the composition's import of createSellerWalletSession here; each calls the real export
// and records what it was given and what it answered. Imported from any other module, each of the three is the real one. It
// also records the approvers the composition builds, the approval they compose and the seller agent the host creates. This
// module loads the real ones only when first called, so a test can register the redirects before any seller module loads.
//
// One stand-in changes an answer, and only for a data directory a test registers with standInFor(): the scripted node cannot
// prove a Listing's revocation marker absent, so the port's own revocation check answers `unavailable` for every Listing. The
// registered build's session admission reads that one answer as an active Listing, as seller-session-host-world.mjs does; a
// marker the check finds, and any other failure, come back unchanged.
import { redirectImport, recordCalls } from './cli-start-hooks.mjs';

const COMPOSITION = '/src/cli/seller-composition.mjs';
const APPROVERS = '/src/cli/seller-approvers.mjs';
const registered = new Map();
let walletSessions = null, approvers = null, composedApprovals = null, sellerAgents = null;

/** Each session-capability build the composition made, `{ args, result }`; `result` is the build's promise. */
export const sessionBuilds = [];
/**
 * Each purchase the approvers' resolver resolved, `{ sessionOf, jobId, purchase, observations }`: the session reader it was built
 * over, the job, the projection it answered, and every payment query it made with the observer's answer, `{ query, reading }`
 * or `{ query, error }`.
 */
export const resolutions = [];
/** The options of each purchase resolver the approvers built, in order. */
export const resolverBuilds = [];
/** Each wallet session the composition created, `{ args, result }`, once installFactoryStandIns() ran. */
export const walletSessionCalls = () => walletSessions;
/** Each approvers object the composition built (createSellerApprovers), `{ args, result }`, once installFactoryStandIns() ran. */
export const approverCalls = () => approvers;
/**
 * Each approval the approvers composed (composeSellerApproval), `{ args, result }`, once installFactoryStandIns() ran. Setting
 * `replaceResult` on the list replaces what the approvers get (cli-start-hooks.mjs).
 */
export const composedApprovalCalls = () => composedApprovals;
/** Each seller agent the host created (createSellerAgent), `{ args, result }`, once installFactoryStandIns() ran. */
export const sellerAgentCalls = () => sellerAgents;

/**
 * Registers the redirects: the three stand-ins above, and the recorded calls the composition makes to createSellerApprovers, the
 * approvers make to composeSellerApproval and the host makes to createSellerAgent. Call it once, before the composition module
 * and the host are first imported.
 */
export function installFactoryStandIns() {
  redirectImport({ target: '/src/cli/testnet-capabilities.mjs', from: COMPOSITION, replacement: import.meta.url });
  redirectImport({ target: '/src/devnet-demo/seller-purchase-source.mjs', from: APPROVERS, replacement: import.meta.url });
  walletSessions = recordCalls({ target: '/src/devnet-demo/seller-wallet-session.mjs', from: COMPOSITION, name: 'createSellerWalletSession' });
  approvers = recordCalls({ target: APPROVERS, from: COMPOSITION, name: 'createSellerApprovers' });
  composedApprovals = recordCalls({ target: '/src/devnet-demo/operator-approval.mjs', from: APPROVERS, name: 'composeSellerApproval' });
  sellerAgents = recordCalls({ target: '/src/dacs/seller-agent.mjs', from: '/src/host.mjs', name: 'createSellerAgent' });
}

/**
 * Applies the revocation stand-in to every session-capability build for `dataDirectory` until `t` ends. `beforeBuild(inputs)`,
 * when given, is awaited inside the factory's afterFinalize hook, after the approvers were bound and before the capabilities are
 * built: the host has finalized its wallet session and has not made its agent yet.
 */
export function standInFor(t, dataDirectory, { beforeBuild = null } = {}) {
  registered.set(dataDirectory, { beforeBuild });
  t.after(() => registered.delete(dataDirectory));
}

/** buildSessionCapabilities as the composition calls it: the real build, recorded, with the stand-in for a registered directory. */
export function buildSessionCapabilities(inputs, options) {
  const standIn = registered.get(inputs.lease.dataDirectory);
  const call = { args: [inputs, options] };
  sessionBuilds.push(call);
  call.result = (async () => {
    const { buildSessionCapabilities: build } = await import('../../src/cli/testnet-capabilities.mjs');
    if (standIn === undefined) return build(inputs, options);
    await standIn.beforeBuild?.(inputs);
    const [built, { listingAdmissionOver }] = await Promise.all([build(inputs, options), import('./seller-session-host-world.mjs')]);
    return { ...built, sessionAdmission: listingAdmissionOver(inputs.walletSession, inputs.now) };
  })();
  return call.result;
}

/** sellerRecordsPurchaseResolver as the approvers call it: the real resolver over the same options, each resolution recorded. */
export function sellerRecordsPurchaseResolver(options) {
  resolverBuilds.push(options);
  return async (jobId) => {
    const observations = [], resolution = { sessionOf: options.sessionOf, jobId, observations };
    resolutions.push(resolution);
    const observePayment = async (query, limits) => {
      const seen = { query: structuredClone(query) };
      observations.push(seen);
      try { seen.reading = await options.observePayment(query, limits); } catch (error) { seen.error = error; throw error; }
      return seen.reading;
    };
    const { sellerRecordsPurchaseResolver: resolver } = await import('../../src/devnet-demo/seller-purchase-source.mjs');
    resolution.purchase = await resolver({ ...options, observePayment })(jobId);
    return resolution.purchase;
  };
}
