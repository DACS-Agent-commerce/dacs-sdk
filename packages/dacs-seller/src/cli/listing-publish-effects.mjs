// The effects `listing publish` opens for one publication: the seller key, the exact operator approval, the production
// wallet-session port and the host's stages finalized with the command's own stop, the Listing publisher over that port, and
// the Listing CREATE lane's history read and retained send. The command's stop is read synchronously right before every
// signature and transmission these effects make. Two stops are told apart: KILL is the plain seller_stopped that the effect
// boundary records as the operation's suspension, while SIGINT or SIGTERM is seller_stopped carrying the host's graceful-close
// reason, which records none, so a rerun in a fresh process continues from the stored stages.
import { join } from 'node:path';
import { WireError, rememberNetwork } from '@kynesyslabs/dacs/wire';
import { isNativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { addressForClaim, decodeSignature } from '../dacs/demos-claims.mjs';
import { openSellerStages } from '../dacs/host-stages.mjs';
import { attachIdentityPresentation, storedListingMessage, verifyComponent } from '../dacs/listing.mjs';
import { createDevnetDemoListingPublisher } from '../devnet-demo/listing.mjs';
import { SELLER_POLICY_DEFAULTS, composeSellerApproval, createExactOperatorApproval } from '../devnet-demo/operator-approval.mjs';
import { recoveryKeyOf } from '../devnet-demo/retained-create-recovery.mjs';
import { createSellerWalletSession } from '../devnet-demo/seller-wallet-session.mjs';
import { stopRequested } from '../devnet-demo/stop-request.mjs';
import { findHeldWrite } from '../devnet-demo/wallet-lane-hold.mjs';
import { signRetainedInPass } from '../devnet-demo/wallet-signature-pass.mjs';
import { HOST_CLOSED } from '../host-effect-gate.mjs';
import { createStopCheck, killState } from '../kill-switch.mjs';
import { SELLER_KEY_FORMAT, loadKeyFile, openSellerKey } from '../seller-key.mjs';
import { readOpenOrders } from './doctor-reports.mjs';
import { listingRefusal, publishListingStage, readListingPublication } from './listing-publication-record.mjs';
import { LISTING_PRESENTATION_LANE, dispatchRetainedListingCreate, readListingCreateHistory, sellerJournalMode, sellerListingRailResolution, sellerPublicationAuthority,
  sellerPublications, sellerStageInputs } from './seller-composition.mjs';

/** The detail of a refusal caused by the command's own stop (SIGINT or SIGTERM). */
export const LISTING_COMMAND_STOPPED = 'listing-command-stopped';
// The approval ledger the exact operator approval writes, the one `start` writes too.
const APPROVAL_LEDGER = 'seller-approvals.jsonl';
// The pass class of the identity presentation's signature; a Listing has no job.
const LISTING_PASS_CLASS = 'job-create';

// A new refusal for the command's own stop: seller_stopped with an own host-closed reason. Each call makes a new object, as
// the effect boundary handles each refusal object once.
const operatorStopRefusal = () => Object.assign(new WireError('seller_stopped', 503, LISTING_COMMAND_STOPPED), { reason: HOST_CLOSED });

/**
 * The command's stop check before a pass is open: returns true when KILL is present in `dataDirectory` (the next pass records
 * it) or nothing asked the command to stop; throws WireError `seller_stopped` (503, detail `listing-command-stopped`) with own
 * `reason: 'host-closed'` once SIGINT or SIGTERM asked it to stop.
 */
export function earlyPublicationRunning(dataDirectory) {
  if (killState(dataDirectory).present) return true;
  if (stopRequested()) throw operatorStopRefusal();
  return true;
}

// The command's stop check inside a pass, its `currentAuthorization`: KILL in `dataDirectory` refuses the plain seller_stopped,
// a command stop the marked one; otherwise true.
function passRunning(dataDirectory) {
  return () => {
    if (killState(dataDirectory).present) throw new WireError('seller_stopped', 503);
    if (stopRequested()) throw operatorStopRefusal();
    return true;
  };
}

// Wraps `isStopped` (the KILL check) so it is called once per read. KILL, seen before the call or after its answer, answers
// true. Otherwise a command stop seen after the answer gives `onCommandStop()`. With neither, the answer or failure passes
// through unchanged, so the boundary keeps its own codes. A synchronous answer is decided synchronously, a promise when it settles.
function stopAdapter(dataDirectory, isStopped, onCommandStop) {
  return () => {
    const killedBefore = killState(dataDirectory).present;
    const decide = (settle) => {
      if (killedBefore || killState(dataDirectory).present) return true;
      return stopRequested() ? onCommandStop() : settle();
    };
    let answer;
    try { answer = isStopped(); } catch (error) { return decide(() => { throw error; }); }
    if (typeof answer?.then !== 'function') return decide(() => answer);
    return Promise.resolve(answer).then((value) => decide(() => value), (error) => decide(() => { throw error; }));
  };
}

// A signer's answer (bytes, canonical base64url text or 0x hex text) as unpadded base64url text.
const signatureText = (answer) => (typeof answer === 'string' ? decodeSignature(answer) : Buffer.from(answer)).toString('base64url');

const storedStage = async (dataDirectory, listingId, stage) => (await readListingPublication(dataDirectory, listingId)).find((record) => record.stage === stage);

// The publisher's `sign`: for the stored draft's Listing signing bytes, the stored stage-4 signature with no signer call;
// otherwise one key signature, normalized, checked for the seller and published as stage 4 before it is returned.
function storedListingSigner({ dataDirectory, listingId, key, network }) {
  return async (bytes) => {
    network.assertWrite();
    const message = Buffer.from(bytes), draft = await storedStage(dataDirectory, listingId, 3), stored = await storedStage(dataDirectory, listingId, 4);
    if (stored !== undefined && draft !== undefined && message.equals(Buffer.from(storedListingMessage(draft.draft)))) {
      if (stored.signature.signer !== key.claim) throw listingRefusal('seller_key_claim_mismatch');
      return stored.signature.value;
    }
    network.assertWrite();
    const signature = { algorithm: 'ed25519', signer: key.claim, value: signatureText(await key.sign(Uint8Array.from(message))) };
    if (!verifyComponent({ signedBytes: message, signature })) throw new Error('the seller key\'s Listing signature does not verify for the seller');
    await publishListingStage(dataDirectory, listingId, 4, { signature });
    return signature.value;
  };
}

// Signs stage 1's presentation message once in its retained pass and resolves the signature stage 2 holds. Inside the pass's
// signer, a stored stage 2 is reused; otherwise the key signs, the presentation is verified and stage 2 is published first.
async function signStoredPresentation({ runCreate, dataDirectory, listingId, key, intent, currentAuthorization, network }) {
  network.assertWrite();
  const op = { runCreate, operationId: `listing-presentation-${intent.bundleHash}`, lane: LISTING_PRESENTATION_LANE, operationClass: LISTING_PASS_CLASS,
    currentAuthorization };
  const value = await signRetainedInPass(op, async () => {
    const stored = await storedStage(dataDirectory, listingId, 2);
    if (stored !== undefined) return stored.presentationSignature;
    network.assertWrite();
    const signed = signatureText(await key.sign(Buffer.from(intent.message, 'utf8')));
    attachIdentityPresentation({ bundle: intent.unsignedIdentityBundle, bundleHash: intent.bundleHash }, signed);
    await publishListingStage(dataDirectory, listingId, 2, { presentationSignature: signed });
    return signed;
  });
  // A retained signature with no stage 2, or another one, is not this publication's.
  if ((await storedStage(dataDirectory, listingId, 2))?.presentationSignature !== value) throw listingRefusal('listing_records_disagree');
  return value;
}

// Runs every close in `steps`, each even when an earlier one failed, and rethrows the first failure.
async function closeInOrder(steps) {
  let failure = null;
  for (const step of steps) {
    try { await step?.(); } catch (error) { failure ??= error; }
  }
  if (failure !== null) throw failure;
}

/**
 * Opens one Listing publication's effects for the stored stage-1 `version`, in this order: the seller key at `config.keyPath`
 * (its claim must be `expectedClaim`), the exact operator approval (`authorize`, or the TTY prompt without it) in
 * `<dataDirectory>/seller-approvals.jsonl`, the production wallet-session port over `connection`, the host's stages finalized
 * under `stateLock` with the command's stop checks and local hook, and the Listing publisher over the port, `reader` and
 * `historyScanner`. The wallet's stop check answers true for KILL and throws the marked seller_stopped for a command stop; the
 * kit boundary's answers false for a command stop, so its local hook right after refuses with the mark. `now` is the one wall
 * clock of the wallet, the approval and the stages. The Listing takes no room of the wallet journals that an open order of the
 * stopped seller keeps. `openKey`, `isStopped` and `policyApproval` replace the key opener, the KILL check and the policy approval
 * slot. Resolves `{ publisher, signPresentation(intent), readCreateHistory(logicalAddress), dispatchRetained(history,
 * { signedHeldListingCreate }), sendAgainIfDue(logicalAddress), keptForSend(hash), heldWrite(), close() }` (`signedHeldListingCreate` selects the client's grant for a Listing CREATE held
 * right after its signature; `sendAgainIfDue` is the wallet's own read of its kept CREATE, which signs nothing; `keptForSend` says whether the wallet's journal
 * holds the CREATE `hash` as a send: the wallet saves it there before the bytes leave, so one it does not hold was not sent; `heldWrite` reports whether any retained write in the transport or artifact journal still holds the wallet); `close()` stops
 * the approval, closes the stages and the port, then the key, each once. Rejects listing_input_invalid for a `now` that is not a
 * function, listing_evidence_invalid for a rail record that does not verify and seller_not_ready for a store whose open orders
 * cannot be read (doctor's readiness check says why), all before anything opens; otherwise the first opening step's error, after
 * closing what was opened.
 */
export async function openListingPublication({ dataDirectory, config, expectedClaim, identity, stateLock, authorize, version, historyScanner, railAuthority,
  readDeploymentEvidence, connection, reader, openKey = openSellerKey, isStopped = createStopCheck(dataDirectory), policyApproval = null, now = () => Date.now() }) {
  const network = rememberNetwork();
  if (typeof now !== 'function') throw listingRefusal('listing_input_invalid', { detail: 'now' });
  const loadRailResolution = sellerListingRailResolution(railAuthority);
  const { listingId } = config.listing, openOrders = readOpenOrders(dataDirectory);
  if (openOrders.status !== 'ok') throw listingRefusal('seller_not_ready');
  let key = null, exact = null, port = null, stages = null;
  try {
    key = await openKey({ filePath: config.keyPath, dataDirectory, keyFormat: SELLER_KEY_FORMAT, listingSeller: expectedClaim, validateMnemonic: identity.validateMnemonic,
      derive: async (mnemonic) => {
        const { claim, privateKey } = await identity.deriveWalletIdentity(mnemonic);
        return { claim, ed25519PrivateKey: privateKey, cleanup: () => privateKey.fill(0) };
      } });
    exact = createExactOperatorApproval({ maxTotalOs: config.sellerApproval.maxWriteTotalOs ?? SELLER_POLICY_DEFAULTS.maxWriteTotalOs,
      evidencePath: join(dataDirectory, APPROVAL_LEDGER), authorize, sellerApproval: { mode: 'manual' }, now });
    // A Listing always takes the manual branch; the policy slot never decides one.
    const approve = composeSellerApproval({ mode: config.sellerApproval.mode, policy: policyApproval ?? exact, manual: exact });
    const loadKeyRecord = async () => {
      const loader = await loadKeyFile(config.keyPath);
      try { return loader.bytes(); } finally { loader.destroy(); }
    };
    port = createSellerWalletSession({ ...connection, signer: { claim: key.claim, sign: key.sign }, loadKeyRecord, approve, approvalMode: 'manual',
      journalMode: sellerJournalMode(dataDirectory), publications: sellerPublications(sellerPublicationAuthority()), readDeploymentEvidence, clock: { now }, buyerAccess: null });
    stages = await openSellerStages({ walletSession: port, ...sellerStageInputs({ claim: key.claim, listingId, version }), retainedJob: () => null, maxConcurrent: 1 });
    const publicationRunning = passRunning(dataDirectory);
    const stopped = stopAdapter(dataDirectory, isStopped, () => { throw operatorStopRefusal(); });
    const stopCheck = stopAdapter(dataDirectory, isStopped, () => false);
    // The local hook refuses only the command's own stop, and never while KILL is present: KILL is left to the stop reads and the
    // pass's current authorization, which refuse it plainly, so it is recorded where the boundaries record it.
    const assertLocalEffectAdmission = () => { earlyPublicationRunning(dataDirectory); };
    const { session } = await stages.finalize({ dataDirectory, stopped, stopCheck, assertLocalEffectAdmission, stateLock, now });
    session.journalRoom.bindOpenOrders(() => openOrders.orders);
    const publisher = createDevnetDemoListingPublisher({ anchor: port.artifactAnchor, runCreate: port.runCreate, reader, currentAuthorization: publicationRunning,
      earlyCheck: () => earlyPublicationRunning(dataDirectory), sign: storedListingSigner({ dataDirectory, listingId, key, network }), loadRailResolution,
      scanOwnListings: (prefix) => historyScanner({ owner: addressForClaim(key.claim), prefix }) });
    const opened = { key, exact, stages };
    return Object.freeze({
      publisher,
      signPresentation: (intent) => signStoredPresentation({ runCreate: port.runCreate, dataDirectory, listingId, key, intent, currentAuthorization: publicationRunning, network }),
      readCreateHistory: (logicalAddress) => readListingCreateHistory({ transport: session.transport, artifactJournal: session.artifactJournal, address: session.address, logicalAddress }),
      dispatchRetained: (history, { signedHeldListingCreate = false } = {}) => dispatchRetainedListingCreate({ session, runCreate: port.runCreate, history, approve, signer: key,
        currentAuthorization: publicationRunning, signedHeldListingCreate }),
      sendAgainIfDue: (logicalAddress) => port.artifactAnchor.readRetained({ logicalAddress, artifactKind: 'Listing' }, { resend: true, authorizeResend: publicationRunning }),
      keptForSend: async (hash) => (await session.transport.journal.entries()).some(([key, row]) => !key.startsWith('eb/') && row?.hash === hash),
      heldWrite: async () => findHeldWrite({ sourceRows: await session.transport.journal.entries(), artifactRows: await session.artifactJournal.entries(),
        isNativeWalletLaneKey, recoveryKeyOf }),
      close: () => closeInOrder([() => opened.exact.stop(), () => opened.stages.close(), () => opened.key.close()]),
    });
  } catch (error) {
    // The stages close the port they were opened over; before they exist the port is closed alone.
    await closeInOrder([stages === null ? () => port?.close() : () => stages.close(), () => exact?.stop(), () => key?.close()]).catch(() => {});
    throw error;
  }
}
