import { LISTING_WITHOUT_NONCE, assertNoSessionNonce } from '../dacs/listing.mjs';
// `dacs-seller listing publish`: publishes the seller's Listing once and reports it. A new Listing goes through five stage
// files, each published before it is used: the intent (version, terms, times and the presentation message), the presentation
// signature, the draft, the Listing signature and, only after an authenticated finalized readback, the published Listing. A
// rerun resumes at the first missing stage from the stored bytes, and once the Listing signature is stored it first reads the
// Listing CREATE's dispatch history (listing-create-history.mjs): when a send may have reached the node it reads back, and a
// CREATE the node does not have goes out again as the same signed bytes once it is due; it sends the retained CREATE when nothing
// may have reached the node or after a usable confirmation, and refuses otherwise. It signs a second CREATE only for a first one
// proven never to have run through its own closed execution window, and only with a new approval. With a stored
// stage 5 it reads the Listing back and reports it; with no stage and the Listing already on chain it adopts it. After the report
// it posts the unsigned Directory hint (directory-hint.mjs) when seller.json names a Directory, and reports the hint's outcome
// without changing the command's.
import { DEMOS_CCI_RESPONSE_LIMITS, DacsError, canonicalize, contentHash, deriveRfqPriceBand, listingAddress, ownCredentialClaims, readListedSocialLinks, sha256Hex } from '@kynesyslabs/dacs';
import { fetchBoundedJson } from '../util/http.mjs';
import { networkIdentityRecord, stampEvidence } from '@kynesyslabs/dacs/rig';
import { WireError, inspectListingTerms, isPublicEndpoint } from '@kynesyslabs/dacs/wire';
import { addressForClaim } from '../dacs/demos-claims.mjs';
import { createEffectHistory } from '../dacs/effect-history.mjs';
import { assertListingFitsStorage, attachIdentityPresentation, attachListingSignature, buildListingDraft, identityBundleAtSignedSize, isReportableTitle,
  listingDraftTerms, logicalListingAddress, normalizeDemAmount, purchaseSupport, rebuildListingDraft } from '../dacs/listing.mjs';
import { SELLER_WALLET_LANE } from '../devnet-demo/artifact-anchor.mjs';
import { authenticatedListingReadback } from '../devnet-demo/listing.mjs';
import { createPassiveListingReader } from '../devnet-demo/passive-listing-reader.mjs';
import { acquireSellerStateLock } from '../devnet-demo/seller-state-lock.mjs';
import { requestStop, stopRequested, stopSignal } from '../devnet-demo/stop-request.mjs';
import { KitOperationGuardError, assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { runtimeSupported } from '../seller-key.mjs';
import { SellerConfigError, assertSellerConfigComplete, listingTermsFromConfig, listingTermsFromListing, readBoundSellerConfig, sellerApprovalFromConfig } from './config.mjs';
import { postDirectoryHint } from './directory-hint.mjs';
import { keptCreatesIn } from './held-write-report.mjs';
import { readStoredIdentity } from './init.mjs';
import { retainedCreateAction } from './listing-create-history.mjs';
import { createListingHistoryScanner, scanListingHistory } from './listing-history-scan.mjs';
import { LISTING_COMMAND_STOPPED, earlyPublicationRunning, openListingPublication } from './listing-publish-effects.mjs';
import { LISTING_HISTORY_SCAN_LIMIT, listingRefusal, publishListingStage, readListingPublication, syncListingStages, unsignedListingIdentity } from './listing-publication-record.mjs';
import { assertRetainedKitSignaturesReusable, readRetainedListingPins, sellerNodeConnection } from './seller-composition.mjs';
import { resolveServiceReportSize } from './service-producer.mjs';

// The exit status of a run that has printed its own refusal.
const EXIT_REFUSED = 1;
const PUBLISHED_STAGE = 5;
// A new Listing's validity starts this long before its presentation and lasts NEW_LISTING_VALIDITY_MS.
const NOT_BEFORE_LEAD_MS = 60_000;
const NEW_LISTING_VALIDITY_MS = 30 * 24 * 3600_000;
// A seller's discovery document names at most this many Listing pins.
const MAX_RETAINED_LISTING_PINS = 32;
const STOP_SIGNALS = ['SIGINT', 'SIGTERM'];
// The details of listing_publication_unresolved after which this Listing's CREATE was not sent and no later run sends it, and what
// the command then prints.
const NOT_SENT_DETAILS = new Set(['not-sent', 'confirmation-unknown', 'confirmation-not-usable']);
const NOT_SENT_TEXT = 'This Listing was not sent, and no later run sends it. Set a new listingId in seller.json, then run the command again.\n';
const NOT_SENT_HELD_TEXT = 'This Listing was not sent, and no later run sends it. The wallet stays held by the unsent write; a new listingId cannot be published while it holds the wallet.\n';
const NOT_SENT_UNKNOWN_TEXT = 'This Listing was not sent, and no later run sends it. Whether a retained write still holds the wallet could not be read; run dacs-seller status before publishing a new listingId.\n';
// What the command prints for a stored attempt whose Listing would not fit one storage CREATE once signed.
const attemptTooLargeText = ({ signedBytes, limitBytes }, signed) => `This stored Listing is ${signedBytes} bytes with its signature, over the ${limitBytes} bytes one storage CREATE carries. `
  + (signed ? 'Its signature is saved locally. This run will not sign it or send a storage CREATE again. '
    : 'It was not sent, and no later run signs or sends it. ')
  + 'Shorten its text and set a new listingId in seller.json, then run the command again.';

// The artifact anchor's operation ID of a wallet CREATE at `logicalAddress` for `claim` on the approved TP-1 chain, the only
// chain the seller's wallet and the passive reader accept.
const createOperationId = (claim, logicalAddress) => `demo/artifact/${sha256Hex(canonicalize([networkIdentityRecord().network,
  networkIdentityRecord().chainIdentity, claim, logicalAddress]))}`;

// True when the wallet CREATE lane holds a record for one of this Listing's first versions. Throws the history's own
// refusal for a lane that cannot be read whole: that is never proof that nothing was sent.
async function laneHoldsListingCreate(dataDirectory, claim, listingId) {
  const operations = new Set();
  for (let version = 1; version <= LISTING_HISTORY_SCAN_LIMIT; version += 1) operations.add(createOperationId(claim, listingAddress(claim, listingId, version)));
  const records = await createEffectHistory({ dataDirectory }).read(SELLER_WALLET_LANE);
  return records.some((record) => operations.has(record.operationId));
}

// Read the seller's current claims for new attempts and unsigned intents.
async function chosenClaims({ endpoint, fetchImpl }, claim, chosen = []) {
  if (!chosen.length) return [];
  const address = addressForClaim(claim), account = address.slice(2);
  let record, claims;
  try {
    record = await fetchBoundedJson(endpoint, {
      fetchImpl, method: 'POST', expectedOrigin: new URL(endpoint).origin, timeoutMs: 10000, maxBytes: DEMOS_CCI_RESPONSE_LIMITS.maxEncodedBytes,
      headers: { identity: 'ed25519:', signature: '', timestamp: '' },
      body: { method: 'gcr_routine', params: [{ method: 'getIdentities', params: [address] }] },
    });
    if (record?.result !== 200 || !Object.hasOwn(record, 'response')) throw new TypeError('incomplete account record');
  } catch (cause) { throw new SellerConfigError('own_credentials_unavailable', 'ownCredentials', cause); }
  try {
    claims = ownCredentialClaims({ account, record, chosen });
  } catch (cause) {
    const error = new SellerConfigError('own_credentials_unavailable', 'ownCredentials', cause);
    if (cause instanceof DacsError && cause.code === 'identity.cci_claim_conflict') error.reason = cause.message;
    throw error;
  }
  if (readListedSocialLinks(account, record) === null) throw new SellerConfigError('own_credentials_unavailable', 'ownCredentials');
  if (claims.length !== chosen.length) throw new SellerConfigError('own_credential_not_found', 'ownCredentials');
  return claims;
}

// True when `bundle` shows the credentials seller.json chooses. A link that changed since the claims were stored makes no difference.
const sameChoice = (bundle, { ownCredentials = [] }) => canonicalize(bundle.claims.slice(1).map(({ ref }) => ref)) === canonicalize(ownCredentials);

// True when `listing` has the seller `claim` and the terms the config gives at that version; a Listing the kit would not build differs.
async function sameTerms(listing, config, claim) {
  let fromListing;
  try { fromListing = listingTermsFromListing(listing); } catch (error) {
    if (error?.code === 'listing_terms_unrecognized') return false;
    throw error;
  }
  const expectedSizeBytes = await resolveServiceReportSize(config, claim, listing.listingVersion, { expectedSizeBytes: fromListing.expectedSizeBytes, identity: listing.seller.identity });
  return sameChoice(listing.seller.identity, config) &&
    canonicalize(fromListing) === canonicalize(listingTermsFromConfig(config, claim, listing.listingVersion, expectedSizeBytes));
}

/**
 * Refuses Listing terms (listingTermsFromConfig's projection) that no TP-1 Listing may carry, before anything is signed:
 * SellerConfigError `seller_config_invalid` at `publicOrigin` for an endpoint that is not a public https origin, at
 * `listing.priceDem` for a price that is not a positive DEM amount of at most 2^53 - 1 OS, and at `listing.title` for a title
 * the purchased report cannot carry (empty or over 200 characters). A band returns its checked RFQ terms for preview.
 */
export function assertTp1ListingTerms(terms) {
  if (!Number.isSafeInteger(terms.deadlineSecAfterCommit) || terms.deadlineSecAfterCommit < 61) {
    throw new SellerConfigError('seller_config_invalid', 'listing.deadlineSecAfterCommit');
  }
  let origin = null;
  try { origin = new URL(terms.publicEndpoint).origin; } catch { /* refused below */ }
  if (!isPublicEndpoint(terms.publicEndpoint) || origin !== terms.publicEndpoint) throw new SellerConfigError('seller_config_invalid', 'publicOrigin');
  if (Object.hasOwn(terms, 'band')) {
    if (!isReportableTitle(terms.title)) throw new SellerConfigError('seller_config_invalid', 'listing.title');
    if (!Number.isSafeInteger(terms.deadlineSecAfterCommit) || !Number.isSafeInteger(terms.deadlineSecAfterCommit * 1000)
        || terms.deadlineSecAfterCommit <= 0) throw new SellerConfigError('seller_config_invalid', 'listing.deadlineSecAfterCommit');
    try {
      return inspectListingTerms(listingDraftTerms({ ...terms, identityBundle: { presentedBy: terms.seller } }));
    } catch (cause) { throw new SellerConfigError('seller_config_invalid', 'listing.band', cause); }
  }
  try {
    if (BigInt(normalizeDemAmount(terms.priceDem).amountOs) > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('the price is over the bound');
  } catch (cause) { throw new SellerConfigError('seller_config_invalid', 'listing.priceDem', cause); }
  if (!isReportableTitle(terms.title)) throw new SellerConfigError('seller_config_invalid', 'listing.title');
}

function previewRange(stdout, { band, deadlineSecAfterCommit }, { range, maxTurns, timeoutSec }) {
  const seconds = value => value.toLocaleString('en-US');
  stdout.write(`Centre ${band.bandCenter.amount} DEM. Offers from ${range.lower} to ${range.upper} DEM, including both ends. `
    + `Buyer starts. Up to ${maxTurns} turns, ${seconds(timeoutSec)} seconds per turn. `
    + `Delivery time ${seconds(deadlineSecAfterCommit)} seconds. No price agreed.\n`);
  if (deadlineSecAfterCommit === 3600) stdout.write('That delivery time leaves at most 30 minutes for the talk.\n');
  const need = (maxTurns + 4) * timeoutSec * 1000 + 30_000;
  if (need > 5_400_000 || need > deadlineSecAfterCommit * 1000 - 1_800_000) {
    throw new SellerConfigError('talk-too-long', 'listing.band');
  }
}

function previewBand(stdout, { listing: { band, deadlineSecAfterCommit } }) {
  const { minimum, maximum } = deriveRfqPriceBand({ kind: 'negotiable', bandCenter: band.bandCenter, minPct: band.minPct, maxPct: band.maxPct });
  previewRange(stdout, { band, deadlineSecAfterCommit }, {
    range: { lower: minimum.amount, upper: maximum.amount },
    maxTurns: band.maxTurns,
    timeoutSec: band.timeoutSec,
  });
}

// Refuses listing_pin_capacity when a new Listing would take the seller past MAX_RETAINED_LISTING_PINS published ones; an
// unreadable or inconsistent pin view refuses listing_publication_unresolved{history-unavailable}.
async function assertPinCapacity(dataDirectory) {
  if ((await readRetainedListingPins(dataDirectory)).size >= MAX_RETAINED_LISTING_PINS) throw listingRefusal('listing_pin_capacity');
}

// Adopts the highest version of the seller's complete on-chain history: its seller and terms must be the config's, and a fresh
// authenticated readback yields the reference and the signed CREATE that stage 5 keeps. A history with no version is a new Listing: a full set of
// pins refuses it, and otherwise it is published at the next version. Returns the published stage 5 after the stage barrier.
async function adoptOrPublishListing(run) {
  const { dataDirectory, config, claim, reader } = run, { listingId } = config.listing;
  const { size, highest } = await scanListingHistory({ scanOwnedListings: run.scanOwnedListings, owner: addressForClaim(claim), claim, listingId });
  if (highest === null) {
    await assertPinCapacity(dataDirectory);
    const version = size + 1;
    const expectedSizeBytes = await resolveServiceReportSize(config, claim, version);
    // The evidence is loaded before the intent, so a refused load leaves no attempt behind.
    const evidence = await publicationEvidence(run);
    await publishIntent(run, listingTermsFromConfig(config, claim, version, expectedSizeBytes), version);
    return resumePublication(run, version, evidence);
  }
  const { listing, logicalAddress } = highest;
  if (!(await sameTerms(listing, config, claim))) throw listingRefusal('listing_already_published');
  const { reference, receipt, signedProjection } = await authenticatedListingReadback({ reader, logicalAddress, listing, expectedReference: null, signedProjection: null });
  const published = await publishListingStage(dataDirectory, listingId, PUBLISHED_STAGE, { origin: 'adopted', listing, logicalAddress,
    listingVersion: listing.listingVersion, reference, signedProjection, contentHash: contentHash(listing), observedAt: receipt.observedAt });
  await syncListingStages(dataDirectory, listingId);
  return published;
}

// Refuses listing_too_large, with the hint to use a new listingId, for a stored, unfinished attempt whose Listing would not fit
// one storage CREATE once signed: its terms are stored, so a shorter text cannot continue it. Any other fault is left to its step.
async function assertAttemptFitsStorage([intent, , stored, signed], credentialAges) {
  try {
    await assertListingFitsStorage(stored?.draft ?? intentDraft(intent, identityBundleAtSignedSize(intent.unsignedIdentityBundle), credentialAges));
  } catch (error) {
    if (error?.code !== 'listing_too_large') return;
    error.details.hint = 'publish-with-new-listing-id';
    error.message = attemptTooLargeText(error.details, signed);
    throw error;
  }
}

// Refuses a stored, unfinished attempt that this key and seller.json cannot continue: seller_key_claim_mismatch for an intent of
// another seller, a session nonce in the identity of a two-sided or a price-range Listing, an oversized two-sided Listing or a change in
// terms. The attempt is kept.
async function assertSameAttempt(stages, { config, claim, connection }) {
  const [intent] = stages;
  if (intent.terms.seller !== claim) throw listingRefusal('seller_key_claim_mismatch');
  assertNoSessionNonce(intent.unsignedIdentityBundle);
  if (Object.hasOwn(intent.terms, 'band') && Object.hasOwn(intent.unsignedIdentityBundle, 'sessionNonce')) throw listingRefusal('listing_identity_session_nonce');
  // An ordinary attempt is refused at its publication, as before this check was made.
  if (LISTING_WITHOUT_NONCE) await assertAttemptFitsStorage(stages, config.credentialAges);
  const expectedSizeBytes = await resolveServiceReportSize(config, claim, intent.listingVersion);
  if (!sameChoice(intent.unsignedIdentityBundle, config) ||
      (stages.length === 1 && canonicalize(intent.unsignedIdentityBundle.claims.slice(1)) !== canonicalize(await chosenClaims(connection, claim, config.ownCredentials))) ||
      canonicalize(intent.terms) !== canonicalize(listingTermsFromConfig(config, claim, intent.listingVersion, expectedSizeBytes))) {
    throw listingRefusal('listing_terms_differ_from_attempt');
  }
}

// The Listing draft of stage 1's `intent` with `identityBundle` as its seller's identity.
const intentDraft = ({ terms, listingVersion, notBefore, notAfter }, identityBundle) => rebuildListingDraft({ ...terms, identityBundle, listingVersion, notBefore, notAfter });

// Publishes stage 1 of a new Listing at `version`: one clock reading gives the presentation time and the validity, and the
// unsigned identity bundle and its presentation message are built from it. Nothing is signed. A Listing too large to store
// once signed is refused listing_too_large before stage 1, so no attempt is left that a shortened seller.json would differ from.
async function publishIntent({ dataDirectory, config, claim, claims }, terms, version) {
  const { listingId } = config.listing, presentedAt = Date.now(), notBefore = presentedAt - NOT_BEFORE_LEAD_MS;
  const { bundle, bundleHash, message } = unsignedListingIdentity(terms, { address: addressForClaim(claim), claims, presentedAt, sessionSeed: `dacs-seller-listing:${listingId}:${version}` });
  const intent = { listingVersion: version, terms, presentedAt, notBefore, notAfter: notBefore + NEW_LISTING_VALIDITY_MS, unsignedIdentityBundle: bundle, bundleHash, message };
  const draft = buildListingDraft({ ...terms, identityBundle: identityBundleAtSignedSize(bundle), listingVersion: version, notBefore, notAfter: intent.notAfter });
  await assertListingFitsStorage(draft);
  earlyPublicationRunning(dataDirectory);
  await publishListingStage(dataDirectory, listingId, 1, intent);
}

// The signed rail record and verified deployment reader the effects need: the loader's, or the explicit pair. A mixed or
// incomplete set refuses listing_evidence_unavailable before any effect.
async function publicationEvidence({ railAuthority, readDeploymentEvidence, readPackagedListingEvidence }) {
  const explicit = railAuthority !== undefined || readDeploymentEvidence !== undefined;
  if (readPackagedListingEvidence !== null && !explicit) return readPackagedListingEvidence({ signal: stopSignal });
  if (readPackagedListingEvidence !== null || railAuthority == null || typeof readDeploymentEvidence !== 'function') throw listingRefusal('listing_evidence_unavailable');
  return { railAuthority, readDeploymentEvidence };
}

// The signed CREATE `tx` in the public form `{ hash, content, signature }` a readback compares.
const publicProjection = ({ hash, content, signature }) => ({ hash, content, signature });

// What a failed step ends with: the stop, once the command was asked to stop, otherwise `refusal`.
function stopOr(error, refusal) {
  if (error?.code === 'seller_stopped') return error;
  return stopRequested() ? new WireError('seller_stopped', 503, LISTING_COMMAND_STOPPED, error) : refusal;
}

// Reads the Listing back for a retained CREATE whose send may have reached the node. When the node has nothing at the CREATE's
// address, the wallet reads its kept CREATE back itself and sends the same bytes again if they are due; it signs nothing. Throws
// listing_publication_unresolved (`broadcast-not-accepted` when the node's answer to the send did not prove acceptance) with the
// refusal as cause, which names the time of the next try, detail `not-sent` when the wallet holds no send of the CREATE, or
// seller_stopped. Resolves null when that read proved that the CREATE can never land, so the Listing may be published again.
async function readBackRetained({ reader, dataDirectory }, effects, { listing, logicalAddress, history }) {
  const unresolved = (cause) => listingRefusal('listing_publication_unresolved', { cause, ...(history.submission === 'not-accepted' ? { detail: 'broadcast-not-accepted' } : {}) });
  const readBack = () => authenticatedListingReadback({ reader, logicalAddress, listing, expectedReference: null, signedProjection: publicProjection(history.signed.tx) });
  try { return await readBack(); } catch (cause) {
    if (cause?.cause?.observation !== 'native-address-miss') throw unresolved(cause);
  }
  try {
    earlyPublicationRunning(dataDirectory);
    const { status, reason } = await effects.sendAgainIfDue(logicalAddress);
    if ((await effects.readCreateHistory(logicalAddress)).signed === null) return null;
    if (status !== 'present') {
      if (!await effects.keptForSend(history.signed.tx.hash)) throw listingRefusal('listing_publication_unresolved', { detail: 'not-sent', cause: new Error(reason) });
      throw new Error(reason);
    }
    return await readBack();
  } catch (error) { throw stopOr(error, error?.detail === 'not-sent' ? error : unresolved(error)); }
}

// Follows the retained CREATE history of `listing` to an authenticated readback: one explicit send when the history allows it,
// then the history again decides. Resolves readBackRetained's answer; throws listing_publication_unresolved or listing_publication_held. A
// CREATE the client held right after its signature, with nothing after that held pass, is sent through the client's signed-held
// grant; any other history holding a held signature stays held with detail `outcome_unknown`.
async function settleRetainedCreate(run, effects, { listing, logicalAddress, history }) {
  const choice = retainedCreateAction(history);
  if (choice.code !== undefined) throw listingRefusal(choice.code, { detail: choice.detail });
  if (choice.action === 'readback') return readBackRetained(run, effects, { listing, logicalAddress, history });
  let sendFailure = null;
  try {
    earlyPublicationRunning(run.dataDirectory);
    await (choice.signedHeld === true ? effects.dispatchRetained(history, { signedHeldListingCreate: true }) : effects.dispatchRetained(history));
  } catch (error) { sendFailure = error; }
  const after = await effects.readCreateHistory(logicalAddress);
  if (after.signed !== null && retainedCreateAction(after).action === 'readback') return readBackRetained(run, effects, { listing, logicalAddress, history: after });
  if (sendFailure?.eligibility === 'unavailable') throw listingRefusal('listing_publication_unresolved', { detail: 'history-unavailable', cause: sendFailure });
  throw listingRefusal('listing_publication_held', { detail: sendFailure?.code ?? 'outcome_unknown', cause: sendFailure ?? undefined });
}

// Signs and publishes what stages 2 to 4 still miss, then sends the CREATE or follows its retained history, and resolves the
// stage-5 fields after an authenticated finalized readback. A presentation or Listing signature the kit held back after it was
// made is reused only while no Listing CREATE is retained; otherwise the run ends held before anything is signed or sent
// (assertRetainedKitSignaturesReusable).
async function publishStoredStages(run, effects) {
  const { dataDirectory, config } = run, { listingId } = config.listing;
  const stage = async (number) => (await readListingPublication(dataDirectory, listingId)).find((record) => record.stage === number);
  const intent = await stage(1);
  await assertRetainedKitSignaturesReusable({ dataDirectory, stages: await readListingPublication(dataDirectory, listingId), readCreateHistory: effects.readCreateHistory });
  if ((await stage(3)) === undefined) {
    earlyPublicationRunning(dataDirectory);
    const presentationSignature = await effects.signPresentation(intent);
    const identityBundle = attachIdentityPresentation({ bundle: intent.unsignedIdentityBundle, bundleHash: intent.bundleHash }, presentationSignature);
    const draft = intentDraft(intent, identityBundle, config.credentialAges);
    const mode = Object.hasOwn(intent.terms, 'band') ? 'rfq' : undefined;
    if (!purchaseSupport(draft, mode).supported) throw new SellerConfigError('seller_config_invalid', 'listing');
    await publishListingStage(dataDirectory, listingId, 3, { draft });
  }
  const { draft } = await stage(3), signature = await stage(4);
  if (signature !== undefined) {
    const listing = attachListingSignature(draft, signature.signature.value), logicalAddress = logicalListingAddress(listing);
    const history = await effects.readCreateHistory(logicalAddress);
    if (history.signed !== null || history.records.length > 0) {
      const readback = await settleRetainedCreate(run, effects, { listing, logicalAddress, history });
      if (readback !== null) return { listing, logicalAddress, readback };
    }
  }
  earlyPublicationRunning(dataDirectory);
  let published;
  // The draft is stage 3's stored one; publishIntent checked the text of a new one.
  try { published = await effects.publisher(draft, draft); } catch (error) {
    // The core reports a refused CREATE, as while an earlier write holds the wallet, as an indeterminate publication. No room in the
    // wallet journals is reported as itself, and once the command was asked to stop, the stop is the cause.
    if (error?.cause?.code === 'seller_wallet_journal_full') throw error.cause;
    throw stopOr(error, error?.name === 'SubstrateError' && error.code === undefined ? listingRefusal('listing_publication_unresolved', { cause: error }) : error);
  }
  return { listing: published.listing, logicalAddress: published.logicalAddress, readback: published.readback };
}

// Resumes the stored stages 1 to 4 of `run`'s Listing under effects opened with `evidence` and publishes stage 5 once the
// Listing reads back. The stage barrier runs first; the effects close before any error is reported.
async function resumePublication(run, version, { railAuthority, readDeploymentEvidence }) {
  const { dataDirectory, config } = run, { listingId } = config.listing;
  await syncListingStages(dataDirectory, listingId);
  const effects = await openListingPublication({ dataDirectory, config, expectedClaim: run.claim, identity: run.identity, stateLock: run.lock, authorize: run.authorize,
    version, historyScanner: run.scanOwnedListings, railAuthority, readDeploymentEvidence, connection: run.connection, reader: run.reader });
  let fields;
  try { fields = await publishStoredStages(run, effects); } catch (error) {
    if (error?.code === 'listing_publication_unresolved' && NOT_SENT_DETAILS.has(error.detail)) {
      const held = await effects.heldWrite().catch(() => null);
      run.onNotSentWallet?.(held?.state === 'free' ? 'free' : held?.state === 'held' ? 'held' : 'unknown');
    }
    await effects.close().catch(() => {});
    throw error;
  }
  await effects.close();
  const { listing, logicalAddress, readback: { reference, receipt, signedProjection } } = fields;
  const published = await publishListingStage(dataDirectory, listingId, PUBLISHED_STAGE, { origin: 'local-stages', listing, logicalAddress,
    listingVersion: listing.listingVersion, reference, signedProjection, contentHash: contentHash(listing), observedAt: receipt.observedAt });
  await syncListingStages(dataDirectory, listingId);
  return published;
}

// The publication stage 5 holds after this run: a stored one read back again, an adopted one, or one this run published.
async function settlePublication(run) {
  const { dataDirectory, config, claim, reader } = run, { listingId } = config.listing;
  const stages = await readListingPublication(dataDirectory, listingId, { expectedSeller: claim });
  const laneHoldsCreate = await laneHoldsListingCreate(dataDirectory, claim, listingId);
  assertTp1ListingTerms(listingTermsFromConfig(config, claim));
  const published = stages.find((record) => record.stage === PUBLISHED_STAGE);
  if (published === undefined) {
    if (stages.length > 0) {
      await assertSameAttempt(stages, run);
      await assertPinCapacity(dataDirectory);
      return resumePublication(run, stages[0].listingVersion, await publicationEvidence(run));
    }
    if (laneHoldsCreate) throw listingRefusal('listing_records_disagree');
    return adoptOrPublishListing({ ...run, claims: await chosenClaims(run.connection, claim, config.ownCredentials) });
  }
  if (!(await sameTerms(published.listing, config, claim))) throw listingRefusal('listing_already_published');
  await authenticatedListingReadback({ reader, logicalAddress: published.logicalAddress, listing: published.listing,
    expectedReference: published.reference, signedProjection: published.signedProjection });
  await syncListingStages(dataDirectory, listingId);
  return published;
}

// The report line of a failed hint: its code and closed cause, with the answer's status and the certificate code where present.
const hintFailureLine = ({ code, cause, status, tlsCode }) => ({ code, cause, ...(status === undefined ? {} : { status }), ...(tlsCode === undefined ? {} : { tlsCode }) });

// Posts the Directory hint for `published`, the stage 5 this run reported, and writes its outcome to `stdout` as one JSON line:
// `{"directoryHint":<outcome>}`, the failure, or a guard refusal on its own. Publication completed before it, so none of them throws.
async function reportDirectoryHint(stdout, { directoryOrigin, listing }, claim, published) {
  let line;
  try {
    const { outcome } = await postDirectoryHint({ directoryOrigin, hint: { primaryClaim: claim, displayName: listing.displayName,
      listingAnchors: [published.reference.nativeAddress] } });
    line = { directoryHint: outcome };
  } catch (error) {
    line = error instanceof KitOperationGuardError ? { code: error.code, entry: error.entry } : hintFailureLine(error);
  }
  stdout.write(`${JSON.stringify(stampEvidence(line))}\n`);
}

function listingPublishReport(published) {
  return `listing: ${published.logicalAddress}\nversion: ${published.listingVersion}\n`;
}

/**
 * Publishes the Listing seller.json in `dataDirectory` describes, or confirms or adopts the one already published, and writes
 * `listing: <logical address>` and `version: <listing version>` to `stdout`. If another job's commitment is pending, it reports
 * the held write and returns without publishing. When seller.json names a `directoryOrigin`, a completed publication then
 * posts the unsigned Directory hint, after the lock is released, and writes one JSON line: `{"directoryHint":"registered"}` or
 * `{"directoryHint":"already-registered"}`, `{"code":"directory_hint_failed","cause":...}` or, if the guard was turned off
 * meanwhile, `{"code":"kit_operation_guard_off","entry":"postDirectoryHint"}`; none of them changes the command's result.
 * It reads and checks seller.json before it takes the seller state lock, and holds the lock until the passive reader has closed;
 * a reader that fails to close keeps the lock until this process exits. SIGINT and SIGTERM ask it to stop while it runs: no stage
 * file or dispatch record is removed, what was not yet signed or sent is not, and no operation suspension is recorded, so a
 * rerun in a new process continues from the stored stages; a KILL entry is recorded as the operation's suspension. `identity`
 * supplies `validateMnemonic` and `deriveWalletIdentity`; `authorize({ approvalHash,
 * request })` answers the CREATE approval (without it the operator is asked on the TTY). Only a branch that signs or sends loads
 * the rail and deployment evidence: from `readPackagedListingEvidence({ signal })`, or the explicit `railAuthority` and
 * `readDeploymentEvidence`. `fetchImpl` is the node connection's fetch; `historyScanner` replaces the keyless history scanner.
 * Throws, among others, kit_operation_guard_off, runtime_unsupported, SellerConfigError refusals (assertTp1ListingTerms'
 * included), transport_mismatch, seller_state_locked, seller_identity_unavailable, seller_key_*, listing_records_disagree,
 * listing_already_published, listing_terms_differ_from_attempt, listing_pin_capacity, listing_too_large, listing_identity_session_nonce, listing_evidence_unavailable,
 * listing_evidence_invalid, deployment_unqualified, listing_publication_unconfirmed{detail}, listing_publication_unresolved
 * (detail history-unavailable, broadcast-not-accepted, not-sent, confirmation-unknown or confirmation-not-usable; the last three
 * after it wrote to `stdout` that the Listing was not sent and either needs a new listingId when the wallet is free, that the
 * wallet stays held by the unsent write when a retained write still blocks the next write, or that whether a retained write
 * still holds the wallet could not be read when the check failed),
 * listing_publication_held{cause, outcome_unknown or retained-signature}, seller_stopped, seller_wallet_journal_full (nothing was
 * signed for the CREATE; a rerun asks again), seller_not_ready, listing_durability_failed and eb_history_unavailable.
 */
export async function runListingPublish({ dataDirectory, stdout, identity, authorize, railAuthority, readDeploymentEvidence, readPackagedListingEvidence = null,
  fetchImpl = globalThis.fetch, historyScanner = null }) {
  assertKitOperationAdmitted('runListingPublish');
  if (!runtimeSupported(process.version)) throw listingRefusal('runtime_unsupported');
  const bound = await readBoundSellerConfig(dataDirectory);
  assertSellerConfigComplete(bound);
  // A null approval is the seller policy default; the Listing CREATE itself is always asked manually.
  const config = Object.freeze({ ...bound, sellerApproval: sellerApprovalFromConfig(bound) });
  if (Object.hasOwn(config.listing, 'band')) previewBand(stdout, config);
  const connection = sellerNodeConnection(config, { fetchImpl });
  for (const signal of STOP_SIGNALS) process.on(signal, requestStop);
  let lock = null, reader = null, published, claim, notSentWallet = 'unknown';
  try {
    lock = await acquireSellerStateLock(dataDirectory);
    if (identity === undefined) throw listingRefusal('seller_identity_unavailable');
    ({ claim } = await readStoredIdentity(config.keyPath, identity));
    reader = createPassiveListingReader({ endpoint: connection.endpoint, fetchImpl: connection.fetchImpl, keptBy: keptCreatesIn(dataDirectory) });
    const scanOwnedListings = historyScanner ?? createListingHistoryScanner({ endpoint: connection.endpoint });
    published = await settlePublication({ dataDirectory, config, claim, identity, lock, authorize, railAuthority, readDeploymentEvidence, readPackagedListingEvidence,
      connection, reader, scanOwnedListings, onNotSentWallet: (state) => { notSentWallet = state; } });
  } catch (error) {
    const pending = error?.cause?.cause?.pendingCommitment;
    if (error?.code === 'listing_publication_unresolved' && /^[a-f0-9]{64}$/.test(pending)) {
      stdout.write(`Listing publication pending. The wallet awaits readback of commitment ${pending}. Run the seller to reconcile it, then retry publication.\n`);
      return EXIT_REFUSED;
    }
    if (error?.code === 'listing_publication_unresolved' && NOT_SENT_DETAILS.has(error.detail)) {
      stdout.write(notSentWallet === 'free' ? NOT_SENT_TEXT : notSentWallet === 'held' ? NOT_SENT_HELD_TEXT : NOT_SENT_UNKNOWN_TEXT);
    }
    if (error?.code === 'listing_too_large' && error.details.hint !== undefined) stdout.write(`${error.message}\n`);
    throw error;
  } finally {
    // A close that throws skips the release: the lock stays until this process exits.
    try { await reader?.close(); lock?.release(); } finally { for (const signal of STOP_SIGNALS) process.off(signal, requestStop); }
  }
  stdout.write(listingPublishReport(published));
  if (config.directoryOrigin !== null) await reportDirectoryHint(stdout, config, claim, published);
}
