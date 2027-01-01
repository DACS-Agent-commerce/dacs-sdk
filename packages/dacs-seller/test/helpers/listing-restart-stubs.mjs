// The command reads the real stage files and runs its normal admission and readback checks.
// No key, wallet session or connection is opened in this fixture.
const stubs = new Set(['./config.mjs', './init.mjs', './held-write-report.mjs', './seller-composition.mjs',
  './listing-publish-effects.mjs', './service-producer.mjs', '../dacs/effect-history.mjs', '../seller-key.mjs',
  '../devnet-demo/artifact-anchor.mjs', '../devnet-demo/passive-listing-reader.mjs', '../devnet-demo/seller-state-lock.mjs']);

export function resolve(name, context, next) {
  if (context.parentURL?.endsWith('/cli/listing-publish.mjs') && stubs.has(name)) return { url: import.meta.url, shortCircuit: true };
  return next(name, context);
}

export const unexpected = () => { throw new Error('unexpected publication effect'); };
export const credentialAgeReport = unexpected;
export const runtimeSupported = () => true;
export const readBoundSellerConfig = () => ({ listing: { listingId: 'example' } });
export const assertSellerConfigComplete = () => {};
export const sellerApprovalFromConfig = () => null;
export const SellerConfigError = Error;
export const listingTermsFromConfig = () => ({ publicEndpoint: 'https://seller.example.invalid', priceDem: '1', deadlineSecAfterCommit: 3600, title: 'Market data' });
export const listingTermsFromListing = listingTermsFromConfig;
export const readStoredIdentity = (_path, identity) => identity;
export const acquireSellerStateLock = () => ({ release() {} });
export const keptCreatesIn = () => null;
export const sellerNodeConnection = () => ({});
export const createPassiveListingReader = () => ({ close() {}, readPublishedListing: unexpected });
export const SELLER_WALLET_LANE = 'fixture';
export const createEffectHistory = () => ({ read: () => [] });
export const resolveServiceReportSize = () => undefined;
export const LISTING_COMMAND_STOPPED = 'stopped';
export const earlyPublicationRunning = unexpected;
export const openListingPublication = unexpected;
export const assertRetainedKitSignaturesReusable = unexpected;
export const readRetainedListingPins = unexpected;
