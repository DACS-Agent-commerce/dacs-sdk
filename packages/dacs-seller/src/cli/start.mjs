// `dacs-seller start`: runs the seller host from seller.json until SIGTERM or SIGINT. The host takes the data directory's state
// lock and builds its capabilities through the start capability factory; a stop drains the host, gives committed work a drain
// period, then closes it within one deadline. A stop that does not settle in time keeps the lock and every journal for the next
// start and ends the process.
import { keptCreatesIn } from './held-write-report.mjs';
import { listingRefusal, readListingPublication } from './listing-publication-record.mjs';
import { assertSellerConfigComplete, credentialAgeReport, readBoundSellerConfig, sellerApprovalFromConfig, sellerClockBounds } from './config.mjs';
import { domainLinks } from './status.mjs';
import { createSellerCapabilityFactory, readPackagedListingEvidence, sellerNodeConnection } from './seller-composition.mjs';
import { createSellerEnrollmentSource } from './seller-enrollment-source.mjs';
import { createTestnetAdmission } from './testnet-admission.mjs';
import { serveApprovalAborts } from './approval-channel.mjs';
import { readSellerSessionKey } from './session-key.mjs';
import { assertTwoSidedStart } from '../dacs/two-sided-release.mjs';
import { createPassiveListingReader } from '../devnet-demo/passive-listing-reader.mjs';
import { KIT_TP1_VET_MODE, startSellerHost } from '../host.mjs';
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

// Ends the process at the next turn with exit status 1: for a stop or an aborted start that did not settle, whose late work must
// not go on changing stores while the lock is kept.
const endProcessSoon = () => { setImmediate(() => process.exit(EXIT_REFUSED)); };

// The testnet admission over the hook's session admission: the stage-5 Listing of seller.json's listingId, read back through a
// passive reader on the configured node that the lease closes.
async function testnetAdmissionFor(sessionAdmission, hook, config, stdout) {
  const published = (await readListingPublication(hook.lease.dataDirectory, config.listing.listingId)).find((record) => record.stage === PUBLISHED_STAGE);
  if (published === undefined) throw listingRefusal('seller_listing_unpublished');
  const { endpoint, fetchImpl } = sellerNodeConnection(config);
  const reader = createPassiveListingReader({ endpoint, fetchImpl, keptBy: keptCreatesIn(hook.lease.dataDirectory) });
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
 * (read bounded, parsed, bound to `dataDirectory` and complete; a null `sellerApproval` resolved to the seller policy
 * defaults), the wallet identity, the delegated sessions key when seller.json turns them on (read from the one fixed file in
 * the private data directory), the SIGTERM and SIGINT handlers, the package's rail and deployment
 * evidence, the capability factory, then startSellerHost, which locks the directory and runs the factory. The host always runs
 * with `publishSignedCreates: true`. Before the host listens
 * it delivers the operator's queued abort requests (serveApprovalAborts), and serves new ones until the stop begins; a queue it
 * cannot read whole, or an abort it cannot deliver, refuses the start with OperationError `report_limit_exceeded` or
 * `operator_abort_pending` (the cause kept). Once listening it
 * writes `listening: <url>` and `public origin: <origin>` to `stdout`. A signal during startup aborts it; after startup it drains
 * the host, waits up to START_DRAIN_PERIOD_MS for committed work and closes it within the rest of START_DRAIN_DEADLINE_MS.
 * Resolves when the stop settled, with both handlers removed. Rejects OperationError drain_deadline_exceeded (the close outcome's
 * cause as `cause`) when it did not, and startSellerHost's host_start_unsettled as given; for both the lock stays and the process
 * exits with status 1 at the next turn. Rejects with every other startup refusal unchanged (host_start_aborted after a signal),
 * with both handlers removed. Throws seller_identity_unavailable without `identity`. A `delegatedSessions` member in
 * seller.json is read before any handler: its refusals are SellerKeyError `seller_session_key_missing`,
 * `seller_session_key_unavailable`, `seller_session_key_format_invalid` and `seller_session_key_location_invalid`, and the
 * CLI zero-fills its own key copy once the host start settles.
 */
export async function runStart({ dataDirectory, identity, stdout }) {
  assertKitOperationAdmitted('runStart');
  if (!runtimeSupported(process.version)) throw new OperationError('runtime_unsupported', 'this Node runtime is not supported');
  const bound = await readBoundSellerConfig(dataDirectory);
  if (KIT_TP1_VET_MODE === 'counterparty') sellerClockBounds(bound);
  assertSellerConfigComplete(bound);
  if (KIT_TP1_VET_MODE === 'counterparty') await assertTwoSidedStart(sellerClockBounds(bound));
  // A null approval is the seller policy default, resolved before any handler, lock or key, so every reader sees one mode.
  const config = Object.freeze({ ...bound, sellerApproval: sellerApprovalFromConfig(bound) });
  if (identity === undefined) throw listingRefusal('seller_identity_unavailable');
  // A seller.json that turns delegated sessions on names the file the key is read from; a refusal here leaves no handler
  // installed and writes nothing, because nothing before this step writes.
  const delegatedSessions = config.delegatedSessions === undefined ? undefined
    : { encryptionKey: await readSellerSessionKey({ filePath: config.delegatedSessions.encryptionKeyPath, dataDirectory }) };
  const startup = new AbortController();
  let requestStop;
  const stopRequested = new Promise((resolve) => { requestStop = resolve; });
  const onSignal = (name) => { startup.abort(new Error(`${name} during startup`)); requestStop(); };
  const removeHandlers = () => { for (const name of STOP_SIGNALS) process.off(name, onSignal); };
  for (const name of STOP_SIGNALS) process.on(name, onSignal);
  const abortServing = new AbortController();
  let host, aborts = null;
  const stopAborts = () => { abortServing.abort(); return aborts?.closed; };
  try {
    const { railAuthority, readDeploymentEvidence } = await readPackagedListingEvidence({ signal: startup.signal });
    const factory = createSellerCapabilityFactory(config, { identity, now: Date.now, railAuthority, readDeploymentEvidence,
      enrollmentSourceFactory: createSellerEnrollmentSource });
    // The host puts the seller's own signed CREATEs in its answers (the commitment in the commit answer, the Deliverable in a
    // delivery-ready payments answer), so a buyer can authenticate them on chain without a node of its own.
    const buildCapabilities = async (lease, purchaseProfile) => {
      const capabilities = await factory(lease, purchaseProfile);
      return { ...capabilities, publishSignedCreates: true, afterFinalize: async (hook) => {
        const members = await capabilities.afterFinalize(hook);
        return { ...members, sessionAdmission: await testnetAdmissionFor(members.sessionAdmission, hook, config, stdout) };
      } };
    };
    // The operator's queued abort requests are delivered before the host listens, then served while it runs. The lease calls
    // the server's stop on a failed start, before the lock is released.
    const beforeListen = async ({ requestAdmissionCompensation, register }) => {
      aborts = serveApprovalAborts({ dataDirectory, requestCompensation: requestAdmissionCompensation, signal: abortServing.signal });
      register(stopAborts, undefined, { stop: stopAborts });
      await aborts.initial;
    };
    host = await startSellerHost({ dataDirectory, buildCapabilities, signal: startup.signal, abortDeadlineMs: START_DRAIN_DEADLINE_MS, beforeListen,
      ...(delegatedSessions === undefined ? {} : { delegatedSessions }) });
  } catch (error) {
    removeHandlers();
    if (error?.code === 'host_start_unsettled') endProcessSoon();
    await stopAborts();
    throw error;
  } finally {
    // The host keeps its own copy; this one is the CLI's, zero-filled once the host start settled or anything before it threw.
    delegatedSessions?.encryptionKey.fill(0);
  }
  const links = KIT_TP1_VET_MODE === 'counterparty' ? await domainLinks(dataDirectory, config, Date.now()).catch(() => null) : [];
  const seconds = config.listing.deadlineSecAfterCommit;
  if (seconds < 61) stdout.write(`The published Listing has deadlineSecAfterCommit set to ${seconds} seconds. New commitments need at least 61 seconds.\n`);
  stdout.write(`listening: ${host.url}\npublic origin: ${host.publicOrigin}\n`);
  if (links === null) stdout.write('warning: The domain links in your published Listing could not be read, so their age is not known.\n');
  for (const { notice } of links ?? []) if (notice) stdout.write(`warning: ${notice}\n`);
  if (KIT_TP1_VET_MODE === 'counterparty') stdout.write(credentialAgeReport(config));
  await stopRequested;
  // No abort is served once the stop begins; the host's close waits for a running pass as a registered stop, within its deadline.
  stopAborts();
  const outcome = await stopHost(host);
  if (outcome.settled) { removeHandlers(); return; }
  // The handlers stay: a further signal before the exit changes nothing.
  endProcessSoon();
  throw Object.assign(new OperationError('drain_deadline_exceeded', 'the stop did not settle within its deadline; the state lock is kept'), { cause: outcome.cause });
}
