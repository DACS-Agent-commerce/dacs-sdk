// `dacs-seller start`: runs the seller host from seller.json until SIGTERM or SIGINT. The host takes the data directory's state
// lock and builds its capabilities through the start capability factory; a stop drains the host, gives committed work a drain
// period, then closes it within one deadline. A stop that does not settle in time keeps the lock and every journal for the next
// start and ends the process.
import { join } from 'node:path';
import { listingRefusal, readListingPublication } from './listing-publication-record.mjs';
import { assertConfigBindsDirectory, assertSellerConfigComplete, parseSellerConfig, SELLER_CONFIG_FILE } from './config.mjs';
import { readConfigBytes } from './init.mjs';
import { createSellerCapabilityFactory, readPackagedListingEvidence, sellerNodeConnection } from './seller-composition.mjs';
import { createSellerEnrollmentSource } from './seller-enrollment-source.mjs';
import { createTestnetAdmission } from './testnet-admission.mjs';
import { createPassiveListingReader } from '../devnet-demo/passive-listing-reader.mjs';
import { startSellerHost } from '../host.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { OperationError } from '../operations.mjs';
import { runtimeSupported } from '../seller-key.mjs';

/** The whole stop's bound, in milliseconds: drain period and close together. A service manager's stop timeout must exceed it. */
export const START_DRAIN_DEADLINE_MS = 60_000;
/** The part of START_DRAIN_DEADLINE_MS that committed work gets to finish before the host closes, in milliseconds. */
export const START_DRAIN_PERIOD_MS = 30_000;
const STOP_SIGNALS = ['SIGTERM', 'SIGINT'];
const EXIT_REFUSED = 1;
const PUBLISHED_STAGE = 5;

// The manual approval answer until the operator's approval channel exists: never given. The manual approver races it against
// the host's close signal, so a held write ends undecided and unsigned when the host stops.
const authorizeManual = () => new Promise(() => {});

// Ends the process at the next turn with exit status 1: for a stop or an aborted start that did not settle, whose late work must
// not go on changing stores while the lock is kept.
const endProcessSoon = () => { setImmediate(() => process.exit(EXIT_REFUSED)); };

// The testnet admission over the hook's session admission: the stage-5 Listing of seller.json's listingId, read back through a
// passive reader on the configured node that the lease closes.
async function testnetAdmissionFor(sessionAdmission, hook, config, stdout) {
  const published = (await readListingPublication(hook.lease.dataDirectory, config.listing.listingId)).find((record) => record.stage === PUBLISHED_STAGE);
  if (published === undefined) throw listingRefusal('seller_listing_unpublished');
  const { endpoint, fetchImpl } = sellerNodeConnection(config);
  const reader = createPassiveListingReader({ endpoint, fetchImpl });
  hook.lease.register(() => reader.close());
  return createTestnetAdmission({ sessionAdmission, chainIdentity: hook.binding.profile.chainIdentity, observeIdentity: hook.observeIdentity, reader,
    logicalAddress: published.logicalAddress, listing: published.listing, reference: published.reference, signedProjection: published.signedProjection,
    endpoint, stdout, now: Date.now });
}

// Stops the running host: drain at once, the drain period for committed work, then close within the rest of the deadline.
async function stopHost(host) {
  host.drain().catch(() => {});
  await host.idle({ deadlineMs: START_DRAIN_PERIOD_MS });
  return host.close({ deadlineMs: START_DRAIN_DEADLINE_MS - START_DRAIN_PERIOD_MS });
}

/**
 * Runs the seller in `dataDirectory` until SIGTERM or SIGINT. In order: the kit's operation guard, the Node runtime, seller.json
 * (read bounded, parsed, bound to `dataDirectory` and complete), the SIGTERM and SIGINT handlers, the package's rail and deployment
 * evidence, the capability factory, then startSellerHost, which locks the directory and runs the factory. Once listening it
 * writes `listening: <url>` and `public origin: <origin>` to `stdout`. A signal during startup aborts it; after startup it drains
 * the host, waits up to START_DRAIN_PERIOD_MS for committed work and closes it within the rest of START_DRAIN_DEADLINE_MS.
 * Resolves when the stop settled, with both handlers removed. Rejects OperationError drain_deadline_exceeded (the close outcome's
 * cause as `cause`) when it did not, and startSellerHost's host_start_unsettled as given; for both the lock stays and the process
 * exits with status 1 at the next turn. Rejects with every other startup refusal unchanged (host_start_aborted after a signal),
 * with both handlers removed. Throws seller_identity_unavailable without `identity`.
 */
export async function runStart({ dataDirectory, identity, stdout }) {
  assertKitOperationAdmitted('runStart');
  if (!runtimeSupported(process.version)) throw new OperationError('runtime_unsupported', 'this Node runtime is not supported');
  const config = parseSellerConfig(await readConfigBytes(join(dataDirectory, SELLER_CONFIG_FILE)));
  assertConfigBindsDirectory(config, dataDirectory);
  assertSellerConfigComplete(config);
  if (identity === undefined) throw listingRefusal('seller_identity_unavailable');
  const startup = new AbortController();
  let requestStop;
  const stopRequested = new Promise((resolve) => { requestStop = resolve; });
  const onSignal = (name) => { startup.abort(new Error(`${name} during startup`)); requestStop(); };
  const removeHandlers = () => { for (const name of STOP_SIGNALS) process.off(name, onSignal); };
  for (const name of STOP_SIGNALS) process.on(name, onSignal);
  let host;
  try {
    const { railAuthority, readDeploymentEvidence } = await readPackagedListingEvidence({ signal: startup.signal });
    const factory = createSellerCapabilityFactory(config, { identity, authorizeManual, now: Date.now, railAuthority, readDeploymentEvidence,
      enrollmentSourceFactory: createSellerEnrollmentSource });
    const buildCapabilities = async (lease) => {
      const capabilities = await factory(lease);
      return { ...capabilities, afterFinalize: async (hook) => {
        const members = await capabilities.afterFinalize(hook);
        return { ...members, sessionAdmission: await testnetAdmissionFor(members.sessionAdmission, hook, config, stdout) };
      } };
    };
    host = await startSellerHost({ dataDirectory, buildCapabilities, signal: startup.signal, abortDeadlineMs: START_DRAIN_DEADLINE_MS });
  } catch (error) {
    removeHandlers();
    if (error?.code === 'host_start_unsettled') endProcessSoon();
    throw error;
  }
  stdout.write(`listening: ${host.url}\npublic origin: ${host.publicOrigin}\n`);
  await stopRequested;
  const outcome = await stopHost(host);
  if (outcome.settled) { removeHandlers(); return; }
  // The handlers stay: a further signal before the exit changes nothing.
  endProcessSoon();
  throw Object.assign(new OperationError('drain_deadline_exceeded', 'the stop did not settle within its deadline; the state lock is kept'), { cause: outcome.cause });
}
