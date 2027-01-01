// The read-time resend of a retained CREATE: the one place the seller sends one again, as its exact stored bytes, in a kit pass
// under its own recovery id that also consults the operations the signed CREATE belongs to. The wallet's transport alone decides,
// under its own lock, whether the bytes go out and how far apart; it keeps payment evidence to one resend.
import { canonicalize, isCanonicalJobId, paymentEvidenceAddress, sha256Hex } from '@kynesyslabs/dacs';
import { EXECUTION_WINDOW_BLOCKS } from '@kynesyslabs/dacs/substrate';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { commitmentKey, commitmentWindow } from './commitment-window.mjs';
import { isHostClosed } from '../host-effect-gate.mjs';
import { kitOperationAdmitted } from '../kit-operation-guard.mjs';
import { readStopPredicate } from '../kill-switch.mjs';
import { SIGNED, UNSIGNED, WALLET_MAY_BE_ASKED, judgeSigned } from './signed-judge.mjs';

/** The recovery row's reason for a write whose used account number does not free the wallet: its kind, or a row without its tries. */
export const RELEASE_NOT_ALLOWED = 'release_not_allowed';
/** The reason to show for a write that names no tries: RELEASE_NOT_ALLOWED once its `recovery` row says so, else `otherwise`. */
export const untriedReason = (recovery, otherwise) => (recovery?.reason === RELEASE_NOT_ALLOWED ? RELEASE_NOT_ALLOWED : otherwise);
// The codes a stop gives inside runCreate: the kit boundary and the pass (seller_stopped), the client boundary (writes_stopped).
const STOP_REFUSALS = new Set(['seller_stopped', 'writes_stopped']);
// The kinds of CREATE only a paid order has.
const PAID_ORDER_KINDS = new Set(['Deliverable', 'SettlementEvidence']);
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

/** The most CREATEs of one publication, a Listing's or an order record's: the first and up to three replacements. */
export const MAX_LISTING_CREATES = 4;
const REPLACEMENT_ROOT = 'demo/replacement/';
// What a person can do about a history with a gap.
const HISTORY_ADVICE = 'keep the data directory and check on the chain what this wallet sent. A history that could not be read is read again by the next try; one that stays incomplete ends only with a new data directory, which gets a new key.';
/** The anchor journal key and kit operation id of the resends of the retained CREATE `hash`. Never throws. */
export const recoveryKeyOf = (hash) => `demo/recovery/${hash}`;
/** The kit operation id of the CREATE that replaces the released CREATE `hash`: one operation signs once, so one replacement. */
export const replacementIdOf = (hash) => `${REPLACEMENT_ROOT}${hash}`;
/** The operation of the publication `key`'s CREATE, by its row's `supersedes`; a replacement also consults the publication's own. */
export const operationOf = (key, supersedes) => (supersedes ? { operationId: replacementIdOf(supersedes.hash), suspensionOf: [key] } : { operationId: key });

/** Whether the wallet was given the publication `row`'s CREATE and never answered. The key may have signed it with nothing saved. Only a write
 * whose key call no approval line records carries this mark: a Listing, and every write in manual mode. */
export const unanswered = (row) => row?.requestState === 'entered' && row.stage === 'intent' && !row.hash && !row.signedTransaction;
/** The row once the wallet's request has a known end. */
export function answered(row) {
  const rest = { ...row };
  delete rest.requestState;
  delete rest.unansweredBlock;
  return rest;
}
/** Whether, after a wallet request without success, the key may have signed with nothing saved: the `approval` hold says that its key was
 * reached, or the request was `entered` and the hold does not say that it was not. `saved` reads whether a signature is recorded, which then
 * decides instead; when it cannot be read the question stays open. */
export async function keyMayHaveSigned(approval, entered, saved) {
  const reached = approval?.keyReached?.();
  if (reached === false || (!entered && reached !== true)) return false;
  try { return !await saved(); } catch { return true; }
}
/** The answer for such a CREATE while its end is not proven. */
export const unansweredHold = ({ input, transaction }) => ({ status: 'indeterminate', noResend: true,
  reason: `the wallet did not answer for ${input.artifactKind} ${input.logicalAddress} at account number ${transaction.content.nonce}, so a signed transaction may exist. It is held and nothing is signed again until the chain proves that it can never run` });
/** Frees each unanswered CREATE with no saved signature whose end `prove` shows, the proof of a line whose key was asked (never-signed-line.mjs):
 * a closing block saved now, and later its whole window read with the account number still unused. The caller holds the wallet's publication
 * locks and the lock of `heldKey`. Whatever is not proven stays held. */
export async function endUnanswered({ journal, owner, snapshot, prove, heldKey }) {
  const { walletRows, addresses } = await snapshot();
  for (const [key, { input } = {}] of walletRows.filter(([, row]) => unanswered(row))) {
    const review = async () => {
      const row = await journal.get(key);
      if (!unanswered(row) || addresses.has(input.logicalAddress)) return;
      const { from, nonce, data } = row.transaction.content, closingBlock = row.unansweredBlock ?? null;
      if (from !== owner) return;
      // The block the key was given is not known. It was at most the head of the chain, so the window starts at the closing block read here.
      const end = await prove({ operationId: operationOf(key, row.supersedes).operationId, reservationId: key, walletAsked: true, closingBlock, referenceBlock: -EXECUTION_WINDOW_BLOCKS,
        request: { content: { wallet: owner, nonce, exactCreate: canonicalize(data[1]), artifactKind: input.artifactKind } } });
      if (end?.closingBlock) await journal.put(key, { ...row, unansweredBlock: end.closingBlock });
      else if (closingBlock && end?.outcome === 'released' && end.reason === 'never-executed' && !end.numberUsed) await journal.put(key, answered(row));
    };
    // A failed check proves nothing, so the CREATE stays held for the next one.
    try { await (key === heldKey ? review() : journal.withWalletLock(key, review)); } catch { /* still held */ }
  }
}

/** What a caller's second record says of the wallet's request: it was never asked, or the record does not say whether it was. */
export const NEVER_ASKED = 'never asked', NOT_SAID = 'not said', UNANSWERED = 'unanswered';
// The stages of a publication row whose approval or wallet answer ended the request without a signature.
const ENDED_UNSIGNED = new Set(['closing', 'unsigned', 'denied']);
/** A replacement begins after the row of its predecessor. For the same CREATE, an earlier wallet request remains possible
 * through later approval outcomes. An intent without a mark also leaves the question open, including on older rows. */
export function askedOf(row, supersedes) {
  // The mark of an unanswered request belongs to the row's own CREATE, not to the one that replaces it after its proven end.
  if (row && supersedes && row.supersedes?.hash !== supersedes.hash) return NEVER_ASKED;
  if (unanswered(row)) return UNANSWERED;
  if (row?.asked === true) return NOT_SAID;
  return ENDED_UNSIGNED.has(row?.stage) ? NEVER_ASKED : NOT_SAID;
}

/** The CREATE `{ hash, content }` that `operationId` signed for `owner` on the network of `pins`, as judgeSigned reads the wallet's dispatch history in `journal`; null
 * when nothing was signed for it. `second` is what the caller's second record says; without one an operation with no record is not known. With
 * NOT_SAID a whole history that holds no record of the operation answers null too: the wallet saves a signature before the node sees it, so
 * none was sent. Every gap in the history fails indeterminate: it is unknown whether the operation signed, so nothing may be signed. */
export async function signedCreateOf(journal, { pins, owner, operationId, second }) {
  const judged = await judgeSigned(() => journal.entries(), { lane: nativeWalletLaneKey(pins, owner), address: owner, operationId, neverAsked: second === NEVER_ASKED });
  if (judged.verdict === SIGNED) return judged.transactions[0];
  if (judged.verdict === UNSIGNED || (judged.reason === WALLET_MAY_BE_ASKED && second === NOT_SAID)) return null;
  const write = operationId.startsWith(REPLACEMENT_ROOT) ? 'replacement' : 'CREATE';
  throw Object.assign(new Error(`it is unknown whether this ${write} was signed: ${judged.reason}; this call signed nothing. A person must decide: ${HISTORY_ADVICE}`, { cause: judged.cause }), { code: 'indeterminate' });
}
/** The hash of signedCreateOf's CREATE, or null. */
export const signedHashOf = async (journal, scope) => (await signedCreateOf(journal, scope))?.hash ?? null;

/**
 * The read-time resend over the artifact anchor's own parts: `journal`, `sourceCapability`, `runCreate` (createSellerCreatePass's,
 * with its `recordStoppedBeforePass`), `stopped`, `qualify`, `signRpc`, `claim`, `keyFor`, `projectionAuthentic`, `lane` and `now`.
 * Returns `{ readBack(address, hash, writeProof), waitsFor(hash, observed), resendIfEligible(hash, projection, observed, { resend, authorizeResend, currentAuthorization }) }`. The latter
 * resolves false, asking and sending nothing, unless the read asked for a resend, its readback `observed` is pending, there is an
 * RPC signer and `projection` is a storage CREATE, and unless the next time the readback names for a try has come (`tries.nextAt`;
 * null: never) or it says `noFurtherSend`. A stop, or the guard switched off, then also resolves false, after queuing the suspension of the recovery id (its record may still be pending when the read answers; a graceful close, the shutdown flag without KILL, records nothing, and neither does a stop of a paid
 * order's CREATE, which a read after the stop resends). Otherwise it runs the resend step and resolves true, so the caller reads back again; the
 * step rejects `indeterminate` for a CREATE that does not authenticate for `hash` or belongs to no operation it can consult,
 * `invalid` for a recovery row of other bytes, and with the caller's check's or runCreate's own error.
 */
export function createRetainedCreateRecovery({ journal, sourceCapability, runCreate, stopped, qualify, signRpc, claim, keyFor, projectionAuthentic, lane, now, canResend }) {
  // The host's stop check, read before a recovery pass of `hash` would start: a stop queues that recovery's suspension, except a
  // graceful close (a stop check that throws with the host-closed reason) or the stop of a paid order's CREATE, which record nothing.
  // True when stopped.
  function stoppedBeforeRecovery(hash, signedTransaction) {
    let hostClosed = false;
    const stop = readStopPredicate(() => {
      try { return stopped(); } catch (error) {
        hostClosed = isHostClosed(error);
        throw error;
      }
    });
    if (stop.stopped && !hostClosed && !ofPaidOrder(hash, signedTransaction)) runCreate.recordStoppedBeforePass({ operationId: recoveryKeyOf(hash), cause: stop.cause ?? 'seller_stopped' });
    return stop.stopped;
  }

  // The operation ids whose suspension also refuses the resend of `signedTransaction`, beside its recovery id: for a pay-dem
  // SettlementEvidence the payment-evidence adapter signed at this seller's payment address, its sign and send passes; for a
  // CREATE the anchor published under its own binding (a SettlementEvidence only at its job's dacs4:evidence address), its
  // publication. A projection that does not authenticate for `hash`, or a CREATE that is neither, fails indeterminate.
  function operationsOf(hash, signedTransaction) {
    if (!projectionAuthentic(signedTransaction, { transactionRef: { value: hash } })) fail('indeterminate', 'the retained CREATE does not authenticate for its transaction hash; nothing was resent');
    const { metadata, data } = signedTransaction.content.data?.[1] ?? {}, address = metadata?.logicalAddress;
    if (typeof address !== 'string' || address === '') fail('indeterminate', 'the retained CREATE has no signed logical address; nothing was resent');
    const binding = metadata.artifactBinding, payment = sourceCapability.settlementPublication;
    if (binding === undefined && metadata.artifactKind === 'SettlementEvidence' && data?.phase === 'pay-dem' && payment && isCanonicalJobId(data.jobId)
      && address === paymentEvidenceAddress(data.jobId, payment.railId, payment.phaseIndex)) return [`payment-evidence-sign-${sha256Hex(address)}`, `payment-evidence-send-${hash}`];
    if (binding?.authority === sourceCapability.demoArtifactPublication.authority && binding.logicalAddress === address && binding.writer === claim
      && (metadata.artifactKind !== 'SettlementEvidence' || address === `dacs4:evidence:${binding.jobId}`)) return [keyFor(address)];
    return fail('indeterminate', 'the retained CREATE is neither this seller\'s payment evidence nor a publication of this anchor; nothing was resent');
  }

  // Whether `signedTransaction` is a paid order's payment evidence, Deliverable or delivery evidence. A CREATE operationsOf refuses is not.
  function ofPaidOrder(hash, signedTransaction) {
    try { operationsOf(hash, signedTransaction); } catch { return false; }
    return PAID_ORDER_KINDS.has(signedTransaction.content.data[1].metadata.artifactKind);
  }

  // The resend itself, under the recovery lock. Before the caller's check the CREATE must name the operations it belongs to
  // (operationsOf); the pass consults their suspensions with its own. The caller's check is asked once, after the awaited
  // qualification preflight and right before the intent is recorded, so authority that closed during that check sends and records
  // nothing. The host's stop is read again after it, with no await before runCreate. The pass's current-authorization check
  // (publish's own, or for a read the caller's resend check) is asked synchronously before each RPC-authentication signature and
  // transmission. The intent is recorded inside the pass, so a refusal before it leaves the row as it was. A stop refusal from
  // runCreate (seller_stopped or writes_stopped) ends the resend, and the read answers its readback. The row keeps the reason of the
  // last try.
  async function recoverExactRetainedCreate({ hash, signedTransaction, authorizeResend, currentAuthorization }) {
    const recoveryKey = recoveryKeyOf(hash);
    await journal.withWalletLock(recoveryKey, async () => {
      const prior = await journal.get(recoveryKey), projectionHash = sha256Hex(canonicalize(signedTransaction));
      if (prior && prior.projectionHash !== projectionHash) fail('invalid', 'retained recovery projection differs');
      const suspensionOf = operationsOf(hash, signedTransaction), resumesAfterStop = ofPaidOrder(hash, signedTransaction);
      // A replacement was signed under its own operation, so a suspension of that one refuses its resend too.
      const retained = await journal.get(suspensionOf[0]);
      const create = signedTransaction.content.data[1];
      if (retained?.commitmentClose || retained?.vetClose || (!retained && create.metadata.artifactKind === 'CompositeVerificationRecord')) return;
      const supersedes = retained?.supersedes;
      if (create.metadata.artifactKind === 'FinalityCommitmentRecord') {
        const window = commitmentWindow(journal, create.data);
        if (window.remaining() <= 0) return;
        const authorized = currentAuthorization;
        currentAuthorization = () => window.check() && authorized();
      }
      if (supersedes && supersedes.hash !== hash) suspensionOf.push(replacementIdOf(supersedes.hash));
      await qualify({ phase: 'recovery' });
      if (await authorizeResend() !== true) return;
      if (!await canResend(retained, signedTransaction, create.metadata.artifactBinding === undefined)) return;
      if (stoppedBeforeRecovery(hash, signedTransaction)) return;
      let answer;
      try {
        answer = await runCreate({ operationId: recoveryKey, lane, operationClass: 'job-create', currentAuthorization, suspensionOf, resumesAfterStop }, async ({ guardedSigner }) => {
          await journal.put(recoveryKey, { ...prior, stage: 'intent', projectionHash });
          return sourceCapability.recoverStorageWrite({ signedTransaction, signRpc: guardedSigner(signRpc) });
        });
      } catch (error) {
        if (STOP_REFUSALS.has(error?.code)) return;
        throw error;
      }
      await journal.put(recoveryKey, { stage: 'issued', projectionHash, ...(answer?.reason ? { reason: answer.reason } : {}) });
    });
  }

  return Object.freeze({
    // Reads the CREATE `hash` of `address` back. The process can end between the start of a send and its saved rows. The wallet then doesn't
    // know the CREATE as sent, and only its own proof ends it: until then it stays pending and its bytes are not sent again.
    async readBack(address, hash, writeProof) {
      try { return await sourceCapability.binding({ phase: 'readback', address, hash, ...(writeProof ? { writeProof } : {}) }); }
      catch (error) {
        if (error?.code !== 'not_issued') throw error;
        return { disposition: 'pending', hash, reason: 'it was signed and no record says that it was sent', noFurtherSend: true, noResend: true };
      }
    },
    // What a refusal says of the write `hash` it waits for: the hash and, when its readback names its tries, when the same bytes may
    // go out again and why the last try left it pending. A write without a count was saved before the tries were kept.
    async waitsFor(hash, { tries }, projection) {
      if (!tries) return `; write ${hash}`;
      const recovery = await journal.get(recoveryKeyOf(hash)), reason = tries.count === null ? untriedReason(recovery, 'saved_before_resend_rule') : recovery?.reason ?? 'none';
      const create = projection?.content?.data?.[1];
      let noSend = tries.nextAt === null;
      if (create?.metadata?.artifactKind === 'FinalityCommitmentRecord') {
        const window = commitmentWindow(journal, create.data);
        const readOnly = `; write ${hash}; readback only (no Agreement window); last try: ${reason}`;
        if (!window.bound) return readOnly;
        noSend ||= Boolean((await journal.get(commitmentKey(projection.content)))?.commitmentClose);
        try { noSend ||= window.remaining() <= 0; }
        catch { return readOnly; }
      }
      return `; write ${hash}; ${noSend ? 'its bytes are not sent again' : `its same bytes may be sent again after ${new Date(tries.nextAt).toISOString()}`}; last try: ${reason}`;
    },
    async resendIfEligible(hash, projection, observed, { resend, authorizeResend, currentAuthorization }) {
      if (!(resend && observed.disposition === 'pending' && signRpc && projection?.content?.type === 'storageProgram')) return false;
      // An early read opens no pass, so it records and costs nothing; nor does one of payment evidence that may not go out again.
      if (observed.noFurtherSend === true) return false;
      const create = projection.content.data[1];
      if (create.metadata?.artifactKind === 'FinalityCommitmentRecord') {
        const window = commitmentWindow(journal, create.data);
        if (!window.bound || window.remaining() <= 0) return false;
      }
      if (observed.tries && (observed.tries.nextAt === null || observed.tries.nextAt > now())) return false;
      if (stoppedBeforeRecovery(hash, projection)) return false;
      if (!kitOperationAdmitted()) {
        runCreate.recordStoppedBeforePass({ operationId: recoveryKeyOf(hash), cause: 'kit_operation_guard_off' });
        return false;
      }
      await recoverExactRetainedCreate({ hash, signedTransaction: projection, authorizeResend, currentAuthorization });
      return true;
    },
  });
}
