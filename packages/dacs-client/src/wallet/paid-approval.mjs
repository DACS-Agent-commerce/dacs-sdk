import { BUYER_RECORD_KIND, matchesBuyerRecord, uncalledBuyerRequests } from './buyer-record-create.mjs';
// Paid-write approval for the keystore buyer's composition. A read-only preview, made outside any effect pass, gives a paid write's complete
// approval content and the content Demos will sign. The host approves those exact bytes and authorizes them into a one-use permit, which one
// `wallet.request` inside the pass spends: the wallet's approval callback and its final signature check compare against the prepared copies.
// A keystore send without a valid permit is refused before anything is signed or sent. Internal: `node-wallet-session.mjs` binds it.
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalize } from '@kynesyslabs/dacs';
import { readNativeSendAmount } from '@kynesyslabs/dacs/seller/pay-dem-observer';
import { OperationError } from '../client-errors.mjs';
import { OS_DENOMINATION_REQUIRED, assertCanonicalOsSignedContent, requireOsDenominationActive } from '../dacs/os-denomination.mjs';
import { sameSignatureDomain, signatureDomainFromNetworkInfo, transactionSignatureMessage } from '../dacs/transaction-signature-domain.mjs';
import { POSITIVE_OS_AMOUNT } from '../public-admission.mjs';
import { rememberNetwork } from '../util/network-selection.mjs';
import { createKeyRows } from './create-key-row.mjs';
import { DEVNET_AGREEMENT_KIND } from './devnet-native-transport.mjs';
import { duringPaidRequest, noteSigningReadFailure, recordKeyCalls } from './key-calls.mjs';
import { timedPayment } from './payment-time.mjs';
import { openOutcome } from './payment-proof.mjs';
import { referenceBlockWindow } from './reference-block-window.mjs';
import { requestFeeCeilingOf, signedGasAndFeesOs } from './signed-write-fees.mjs';
import { keyCallLane } from './wallet-lane.mjs';

const PAID_JSON_MAX_DEPTH = 64;
const PAID_JSON_MAX_BYTES = 256 * 1024;
const RETAINED_NATIVE_STAGES = ['observed', 'failed'];
const RETAINED_CREATE_STAGE = 'broadcast-accepted';
/** How long an approval lasts, counted from its preview. No host and no caller can change it. */
export const PAID_APPROVAL_MS = 15 * 60 * 1000;
const REFUSALS = Object.freeze({
  'write-fee-cap': 'the finalized CREATE fee is unreadable or the debit is above the session ceiling',
  create_number_held: 'An earlier CREATE holds this wallet number. Check its status or use retireUnsentAgreementPlan on the ended purchase before approving another write.',
  paid_approval_required: 'a keystore paid write needs a one-use approval of its prepared content; nothing was signed or sent',
  paid_approval_not_taken: 'A node read failed. The wallet did not take this request and the permit never reached the transaction key. Prepare a new approval.',
  paid_approval_used: 'This approval was already used. The outcome is open. Check the original purchase before any further action.',
  paid_approval_stale: 'a value of this write changed since the preview, prepare and approve a new preview',
  paid_approval_expired: 'the time for this approval is over, nothing was signed; prepare and approve a new preview',
  paid_approval_height: 'the chosen block height was too old at the signature, also at the second try; nothing was signed',
  paid_approval_mismatch: 'the paid write differs from the content approved for this wallet view; nothing was signed or sent',
});

const fail = (code, message) => { throw new OperationError(code, message); };
const refuseJson = () => fail('invalid_params', 'a paid write is bounded plain JSON: no undefined, symbol, function, accessor, hole, cycle, non-plain container or non-NFC string');

function checkPlainJson(value, ancestors, buyerCheck = false) {
  if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return;
  if (typeof value === 'string') {
    if (!buyerCheck) return value === value.normalize('NFC') ? undefined : refuseJson();
    try { if (canonicalize(value) === JSON.stringify(value)) return; } catch { /* refused below */ }
    return refuseJson();
  }
  if (typeof value !== 'object' || ancestors.has(value) || ancestors.size >= PAID_JSON_MAX_DEPTH) refuseJson();
  const isArray = Array.isArray(value), keys = Reflect.ownKeys(value), prototype = Object.getPrototypeOf(value);
  if (isArray ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) refuseJson();
  if (isArray && keys.length !== value.length + 1) refuseJson();
  ancestors.add(value);
  for (const key of keys) {
    if (isArray && key === 'length') continue;
    const descriptor = typeof key === 'string' ? Object.getOwnPropertyDescriptor(value, key) : undefined;
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable || (isArray && !(String(Number(key)) === key && Number(key) < value.length))) refuseJson();
    checkPlainJson(descriptor.value, ancestors, buyerCheck);
  }
  ancestors.delete(value);
}

// The canonical text of a paid write's request or projection, after every own member and array position is checked as bounded plain JSON.
function strictPaidJson(value) {
  checkPlainJson(value, new Set());
  let text;
  // The canonical form also refuses what it cannot carry exactly, such as an integer beyond the safe range.
  try { text = canonicalize(value); } catch { refuseJson(); }
  if (Buffer.byteLength(text) > PAID_JSON_MAX_BYTES) refuseJson();
  return text;
}

// A deeply frozen copy of checked canonical text: what a host displays, detached from the caller's objects.
const frozenCopy = text => JSON.parse(text, (_key, value) => (value !== null && typeof value === 'object' ? Object.freeze(value) : value));

function passCeilingOf(options, sessionCeilingOs) {
  const feeCeilingOs = options?.feeCeilingOs;
  if (options === null || typeof options !== 'object' || Reflect.ownKeys(options).length !== 1 || typeof feeCeilingOs !== 'string' || !POSITIVE_OS_AMOUNT.test(feeCeilingOs)) {
    fail('invalid_params', 'preparePaidWrite takes {feeCeilingOs}, a positive decimal OS amount');
  }
  if (BigInt(feeCeilingOs) > BigInt(sessionCeilingOs)) fail('fee_ceiling_above_session', 'the intended pass fee ceiling is above the session fee ceiling');
  return feeCeilingOs;
}

async function nodeValue(transport, message, data, accept) {
  const answer = await transport.readRpc('/', { method: 'nodeCall', params: [{ message, data }] });
  if (answer?.result !== 200 || !accept(answer.response)) fail('upstream_unavailable', `the pinned node did not answer ${message}; nothing was prepared`);
  return answer.response;
}

// The node's network information and the signature form it reports in force. A refusal without a cause: the node answered, and does not report the denomination fork active.
async function readActiveSignatureDomain(transport, { early = false } = {}) {
  const info = await requireOsDenominationActive(async () => {
    const answer = await transport.readRpc('/', { method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] });
    // Only an explicit false is definitive during the retryable check.
    if (answer?.result !== 200 || (early && typeof answer.response?.forks?.osDenomination?.activated !== 'boolean')) {
      fail(OS_DENOMINATION_REQUIRED, 'the pinned node did not report the OS denomination fork as active; nothing was prepared');
    }
    return answer.response;
  }, { errorFactory: (message, cause) => new OperationError(OS_DENOMINATION_REQUIRED, message, undefined, cause === undefined ? undefined : { cause }) });
  try {
    return { info, signatureDomain: signatureDomainFromNetworkInfo(info) };
  } catch (cause) {
    throw new OperationError('signature_domain_malformed', cause.message, undefined, { cause });
  }
}

// The retained rows of the wallet's lanes, read under their locks with no claim or write: a native row must be finished, and for a CREATE
// the selected anchor journal's row must hold an accepted broadcast. The native lock is released before the anchor lock is taken.
async function refuseUncertainLanes({ transport, anchorJournal, address, create }) {
  const { network, chainIdentity } = transport.pins;
  const native = await transport.inspectWalletNonceLane({ owner: address, network, chainIdentity });
  if (native && !RETAINED_NATIVE_STAGES.includes(native.stage)) fail('outcome_unknown', 'an issued native transfer is retained; read it back before preparing another paid write');
  if (!create) return;
  const lane = JSON.stringify([network, chainIdentity, address]);
  const retained = await anchorJournal.withWalletLock(lane, () => anchorJournal.get(lane));
  if (retained && retained.stage !== RETAINED_CREATE_STAGE) fail('outcome_unknown', 'an issued anchor owns this wallet nonce lane; read it back before preparing another paid write');
}

const isHeight = value => Number.isSafeInteger(value) && value >= 0;
const readNonce = (transport, address) => nodeValue(transport, 'getAddressNonce', { address }, isHeight);
export async function readFees(transport, { copy, anchorJournal, address }) {
  const fee = await nodeValue(transport, 'getNetworkParameters', {}, value => typeof value?.networkFee === 'number' && typeof value?.rpcFee === 'number');
  if (Number.isFinite(fee.networkFee) && Number.isFinite(fee.rpcFee)) return fee;
  // Ordinary projections check the exact debit themselves. A two-sided write refuses at the fee read.
  const tx = copy.params[0], parties = tx.transaction?.content?.data?.[1]?.data?.parties;
  const paired = tx.kind === BUYER_RECORD_KIND || (tx.kind === DEVNET_AGREEMENT_KIND && Array.isArray(parties)
    && parties.some(p => p?.role === 'seller' && p.vetRecordRef?.signer === tx.owner));
  if (paired || (tx.content?.type === 'native' && await timedPayment(anchorJournal, address, null) !== null)) {
    fail('upstream_unavailable', 'the pinned node did not answer getNetworkParameters; nothing was prepared');
  }
  return fee;
}
const readHeight = transport => nodeValue(transport, 'getLastBlockNumber', {}, isHeight);
const inactiveFork = error => error?.code === OS_DENOMINATION_REQUIRED && error.cause === undefined;

// One retry for the whole entry, of the failed read only. No answer supplies a value to the provider or the key gate.
async function beforeTake(transport, record) {
  let retried = false;
  const read = async work => {
    try { return await work(); } catch (error) {
      if (retried || inactiveFork(error)) throw error;
      retried = true;
      await delay(50);
      return work();
    }
  };
  const current = await read(() => readActiveSignatureDomain(transport, { early: true }));
  if (!sameSignatureDomain(current.signatureDomain, record.signatureDomain)) return false;
  await read(() => readNonce(transport, record.address));
  await read(() => readFees(transport, record));
  await read(() => readHeight(transport));
  return true;
}

/** readSigningHead(transport) resolves the block height from one `getLastBlockNumber` over `transport.rpc`, the call and path Demos signs with; else upstream_unavailable. */
export async function readSigningHead(transport) {
  let answer, cause;
  try { answer = await transport.rpc({ method: 'nodeCall', params: [{ message: 'getLastBlockNumber', data: {} }] }); } catch (error) { cause = error; }
  if (answer?.result !== 200 || !isHeight(answer.response)) throw new OperationError('upstream_unavailable', 'the node gave no block height; nothing was signed', undefined, { cause });
  return answer.response;
}

/**
 * startApprovalTimer(clock) reads the wall clock and the steady clock (`clock.monotonicNow`, by default `performance.now`) once and returns a frozen
 * `{expiresAt, expired()}`. `expired()` is true from exactly PAID_APPROVAL_MS on by either clock, and for a clock value that is no number.
 */
export function startApprovalTimer(clock) {
  const read = () => [clock.now(), clock.monotonicNow ? clock.monotonicNow() : performance.now()], start = read();
  return Object.freeze({ expiresAt: start[0] + PAID_APPROVAL_MS,
    expired: () => !read().every((value, i) => Number.isFinite(value) && Number.isFinite(start[i]) && value - start[i] < PAID_APPROVAL_MS) });
}

// The approval request a host approves: the planner's callback with the intended pass ceiling added to its content.
const approvalContent = (callback, feeCeilingOs) => ({ ...callback, content: { ...callback.content, feeCeilingOs } });
// Every member of a signed content but its block height, which the node's own rule judges at the signature.
const withoutHeight = content => strictPaidJson(Object.fromEntries(Object.entries(content).filter(([name]) => name !== 'reference_block')));
// Canonical text, or null for a value that is not bounded plain JSON: such a value never equals an approved copy.
const canonicalOrNull = value => { try { return strictPaidJson(value); } catch { return null; } };
// Entry checks describe this permit. Only the payment journal can establish the outcome of an earlier request.
const entryMessage = (message, native) => native && typeof message === 'string'
  ? message.replace(/[,;] nothing was (?:signed|sent).*$/i, '. ' + openOutcome) : message;
const refusalEnvelope = (error, native) => ({ success: false, data: null, error: { code: error.code, message: entryMessage(error.message, native) } });
// Refuses a native DEM send whose amount settlement could not read, before anything about it is approved, signed or recorded. Other
// transactions, and a send whose two amounts are readable but do not agree, are left to the wallet provider's own checks.
function refuseUnreadableSend(transaction) {
  const content = transaction?.content, send = content?.type === 'native' && content.data?.[0] === 'native' ? content.data[1] : undefined;
  if (send?.nativeOperation === 'send' && readNativeSendAmount(content.amount, send.args?.[1]).status === 'unreadable') {
    fail('transfer_unreadable', 'this form of DEM amount is not supported: a payment names its amount in OS as decimal text; nothing was signed or sent');
  }
}

/**
 * createPaidApproval({session, gate, transport, transactionTransport, relayOrigin, feeCeilingOs, projectPaidWrite, EmbeddedWalletError}) binds the keystore
 * composition's paid-write approval over its SDK wallet session, its raw Agreement transport, the wallet's transport descriptor and relay origin, the
 * session fee ceiling, and the wallet provider's `projectPaidWrite` planner and error class (which only the reviewed session module imports): the
 * provider passes on only its own errors' codes. `clock` is the session's, `journal` its anchor journal that follows the current request. Returns `{viewFor, approvalCheck, paidSigning, refuseForm, keyCallStarts}`.
 *
 * `viewFor(anchorJournal, send)` returns one wallet view's `{preparePaidWrite, authorizePaidWrite, request}`, where `send(request)` is the view's own
 * provider request. `preparePaidWrite(request, {feeCeilingOs})` resolves `{content, signedContent, prepared, expiresAt}`: the deeply frozen approval request
 * `{method, address, purpose, content}` (the planner's content plus `feeCeilingOs`) and Demos-finalized `transaction.content`, and an opaque frozen
 * handle. It rejects, before any node read: invalid_params (options, a request that is not bounded plain JSON, a method other than `sendTransaction`),
 * fee_ceiling_above_session, transfer_unreadable (a native send whose amount is not decimal OS text), locked; then outcome_unknown for an unfinished retained native or anchor lane, the transport's or journal's own refusal,
 * upstream_unavailable, node_window_unknown (no known height rule), and the planner's refusals. It never signs, authenticates, confirms, broadcasts or writes a journal record.
 * `authorizePaidWrite(prepared, approvedContent)` resolves an opaque frozen one-use permit when `prepared` is this view's handle and `approvedContent`
 * is its complete `content`; it rejects EmbeddedWalletError(paid_approval_mismatch) for another view's or session's handle or other content, and
 * (paid_approval_used) once its recheck has started, which builds both contents again: a difference is paid_approval_stale, the time limit paid_approval_expired. `request(request, {paidApproval: permit})` sends a `sendTransaction` only with this
 * view's authorized permit for exactly the prepared request, and answers the closed envelope otherwise, before the provider is entered:
 * transfer_unreadable, paid_approval_required (no permit or an unknown one), paid_approval_used, paid_approval_mismatch (another view, another request), invalid_params
 * (another option member, a request that is not bounded plain JSON). An entered request spends the permit, whatever its outcome. Other methods pass to `send`.
 *
 * The provider calls `approvalCheck(callback, networkInfo)` where it would ask the host to approve a write: inside an entered request it returns true after it
 * compares the callback with the approved content (and, when `networkInfo` is given, its signature domain with the approved one) and consumes the permit;
 * with no entered request it returns undefined for any other method. It throws EmbeddedWalletError(paid_approval_mismatch | paid_approval_used |
 * paid_approval_required for a `sendTransaction` with no entered request).
 * `paidSigning` serves the effect gate. `checkContent(content, debit, head, signed)` runs synchronously before the inner transaction signature: it returns
 * `debit` plus the approved pass ceiling as `requiredCeilingOs` when `content` is the prepared Demos content but for its height, the node surely accepts that
 * height at `head`, the callback consumed this request's permit and (when `signed` is given) `signed.message` matches the approved signature domain for
 * `signed.hash`. It throws EmbeddedWalletError(paid_approval_mismatch, the cause kept) otherwise, also for a message in another form than the approved one,
 * (os_denomination_required), (paid_approval_height), (paid_approval_expired), (paid_approval_used) after a key call or for a CREATE `closeKeyCall` closed, or
 * (paid_approval_required) outside an entered request. `refuseForm(cause)` is the refusal of a transaction whose signature form is not the one in force.
 * Before calling the key, a CREATE refuses with create_number_held while a key call for this wallet and nonce awaits inclusion. Each destination has its own row.
 * An entered request writes it as `request-taken` before the provider, `saveKeyCall(content)`
 * turns exactly that row into `key-called` before the key, and `abandon()` turns it into `key-closed` when a refusal came between. No row is ever deleted.
 * `keyCallStarts()` and then the session's own `keyCallStarts(content)` run in the same synchronous run, right before the key.
 */
export function createPaidApproval({ session, gate, transport, transactionTransport, relayOrigin, feeCeilingOs: sessionCeilingOs, clock, journal, projectPaidWrite, EmbeddedWalletError }) {
  // The records a later one-use approval checks against, keyed by the handle; this composition's own maps and each view's token bind them.
  // A record moves prepared → checking → authorized → inFlight → consumed → signed → closed, and never back; `permits` maps each minted permit to its record.
  const preparedRecords = new WeakMap(), permits = new WeakMap(), requestScope = new AsyncLocalStorage();
  const network = rememberNetwork();
  const calls = { called: new Set(), closed: new Set() };
  const refusePaid = (code, cause) => new EmbeddedWalletError(code, REFUSALS[code], cause === undefined ? {} : { cause });
  const refuseExpired = record => { if (record.timer.expired()) throw refusePaid('paid_approval_expired'); };
  async function prepare(viewToken, anchorJournal, request, options) {
    network.assertWrite();
    const timer = startApprovalTimer(clock);
    const feeCeilingOs = passCeilingOf(options, sessionCeilingOs);
    const requestLimit = requestFeeCeilingOf(request);
    if (requestLimit !== undefined && requestLimit !== feeCeilingOs) throw refusePaid('paid_approval_mismatch');
    const requestCanonical = strictPaidJson(request), copy = frozenCopy(requestCanonical);
    if (copy?.method !== 'sendTransaction' || !Array.isArray(copy.params) || copy.params.length !== 1) fail('invalid_params', 'preparePaidWrite expects {method: "sendTransaction", params: [transaction]}');
    if (copy.params[0]?.kind === BUYER_RECORD_KIND) checkPlainJson(request, new Set(), true);
    refuseUnreadableSend(copy.params[0]);
    const address = session.getPublicAccount()?.address, transaction = copy.params[0];
    if (!address) fail('locked', 'the wallet is locked');
    const create = typeof transaction?.kind === 'string';
    await refuseUncertainLanes({ transport, anchorJournal, address, create });
    const { signedContent, ...projection } = await project({ copy, address, feeCeilingOs, anchorJournal }), prepared = Object.freeze({});
    preparedRecords.set(prepared, { viewToken, requestCanonical, copy, address, anchorJournal, ...projection, feeCeilingOs, requestLimit, createLimit: create ? requestLimit : undefined, timer, state: 'prepared' });
    return Object.freeze({ content: frozenCopy(projection.callbackCanonical), signedContent: frozenCopy(strictPaidJson(signedContent)), prepared, expiresAt: timer.expiresAt });
  }
  // The network information the contents are built from. Before the permit, an answer that no longer reports the fork, or names another signature form than
  // the preview's `approvedDomain`, has changed.
  async function readForm(approvedDomain) {
    const form = await readActiveSignatureDomain(transport).catch(error => {
      throw approvedDomain && inactiveFork(error) ? refusePaid('paid_approval_stale', error) : error;
    });
    if (approvedDomain && !sameSignatureDomain(form.signatureDomain, approvedDomain)) throw refusePaid('paid_approval_stale');
    return form;
  }
  // Reads the node and builds both contents, at the preview and again before the permit, which keeps the preview's own height and signature form.
  async function project({ copy, address, feeCeilingOs, anchorJournal, referenceBlock: givenHeight, signatureDomain: approvedDomain }) {
    const binding = await transport.observeBinding();
    const chainNonce = await readNonce(transport, address) + 1;
    const fee = await readFees(transport, { copy, address, anchorJournal });
    const { info, signatureDomain } = await readForm(approvedDomain), window = referenceBlockWindow(info);
    if (window.rule === 'unknown') {
      // The node's own text is shown bounded and quoted, never raw.
      const version = window.version === null ? 'no readable version' : JSON.stringify(window.version.slice(0, 64).replace(/[^\x20-\x7e]/g, '?'));
      throw new EmbeddedWalletError('node_window_unknown', `this wallet does not know the block height rule of node version ${version}, nothing was signed`);
    }
    // The SDK reads the head again at signing; `checkContent` judges the height it chose.
    const referenceBlock = givenHeight ?? await readHeight(transport);
    const planned = projectPaidWrite({ checkBuyerRecord: content => matchesBuyerRecord(anchorJournal, content), request: copy, transaction: copy.params[0], address, binding, fee, postFork: true, chainNonce, transactionTransport, relayOrigin, referenceBlock, scopedPaidWrite: true });
    // What the planner accepted at the preview and refuses now has changed.
    const { callback, signedContent } = await (givenHeight === undefined ? planned : planned.catch(cause => { throw refusePaid('paid_approval_stale', cause); }));
    if (session.getPublicAccount()?.address !== address) fail('locked', 'the wallet was locked or replaced while the paid write was prepared');
    return { callbackCanonical: strictPaidJson(approvalContent(callback, feeCeilingOs)), signedContent, signedCanonical: withoutHeight(signedContent), window, referenceBlock, signatureDomain };
  }
  async function preflight(record) {
    try {
      if (!await beforeTake(transport, record)) return refusePaid('paid_approval_mismatch');
    } catch (error) { return inactiveFork(error) ? error : refusePaid('paid_approval_not_taken', error); }
  }
  async function authorize(viewToken, prepared, approvedContent) {
    network.assertWrite();
    const record = preparedRecords.get(prepared);
    if (record?.viewToken !== viewToken) throw refusePaid('paid_approval_mismatch');
    if (record.state !== 'prepared') throw refusePaid('paid_approval_used');
    if (canonicalOrNull(approvedContent) !== record.callbackCanonical) throw refusePaid('paid_approval_mismatch');
    refuseExpired(record);
    // Retire the handle before yielding. Concurrent approvals cannot mint a second permit.
    record.state = 'checking';
    const { callbackCanonical, signedCanonical, window } = await project(record);
    if (callbackCanonical !== record.callbackCanonical || signedCanonical !== record.signedCanonical) throw refusePaid('paid_approval_stale');
    refuseExpired(record);
    network.assertWrite();
    // The host opens the pass after authorization. Keep only a refusal for the one request, never read values.
    if (gate) {
      record.earlyRefusal = await preflight(record);
      refuseExpired(record);
      network.assertWrite();
    }
    record.window = window;
    record.buyerCheck = record.copy.params[0].kind === BUYER_RECORD_KIND;
    record.state = 'authorized';
    const permit = Object.freeze({});
    permits.set(permit, record);
    recordKeyCalls(permit, calls);
    return permit;
  }
  // The checks before the provider is entered. A refusal here leaves the permit authorized for its own unchanged request.
  function admitEntry(viewToken, request, options) {
    network.assertWrite();
    if (options.length === 0 || options[0] === undefined) throw refusePaid('paid_approval_required');
    const [option] = options;
    if (options.length !== 1 || option === null || typeof option !== 'object' || Reflect.ownKeys(option).length !== 1 || !Object.hasOwn(option, 'paidApproval')) {
      fail('invalid_params', 'a keystore paid write takes exactly {paidApproval: permit} as its second argument');
    }
    const record = permits.get(option.paidApproval);
    if (!record) throw refusePaid('paid_approval_required');
    if (record.state !== 'authorized') throw refusePaid('paid_approval_used');
    const requestCanonical = strictPaidJson(request);
    if (record.viewToken !== viewToken || requestCanonical !== record.requestCanonical || requestFeeCeilingOf(request) !== record.requestLimit) throw refusePaid('paid_approval_mismatch');
    // A buyer check already holds a handoff. Record even an expired request
    // before refusing it, without entering the provider.
    if (!record.buyerCheck) refuseExpired(record);
    return record;
  }
  const { takeRow, saveKeyCall, withKeyCall, abandon, closeUnread } = createKeyRows(transport, refusePaid, canonicalOrNull);
  async function enter(viewToken, anchorJournal, send, request, options) {
    if (request?.method !== 'sendTransaction') return send(request);
    let record, native;
    try {
      const transaction = request.params?.[0];
      native = transaction?.content?.type === 'native';
      refuseUnreadableSend(transaction);
      record = admitEntry(viewToken, request, options);
    } catch (error) { return refusalEnvelope(error, native); }
    // Entered synchronously, so a concurrent or nested request cannot borrow the permit; every exit retires it.
    record.state = 'inFlight';
    const outcome = await runEntered(record, native, anchorJournal, send, options[0].paidApproval).then(value => () => value, error => () => { throw error; });
    // The permit is closed. Only its own take and the flag set before saving key-called prove the key never ran. A row that
    // cannot be closed stays as it is and holds the wallet; the answer stays the request's own.
    if (record.row && !record.keyCallBegun) await closeUnread(record, anchorJournal, JSON.parse(record.signedCanonical)).catch(() => {});
    return outcome();
  }
  async function runEntered(record, native, anchorJournal, send, permit) {
    try {
      // Without a pass boundary the reads can still run immediately before the take.
      const refused = gate ? record.earlyRefusal ?? gate.takeRefusal() : await preflight(record);
      if (refused) {
        const answer = refusalEnvelope(refused, native);
        return gate && refused.code === 'paid_approval_not_taken' ? await gate.reportRefusal(answer, refused) : answer;
      }
      // A buyer check is asked after its row is saved: that row proves that the key never ran, so its plan can end.
      try { if (!record.buyerCheck) refuseExpired(record); } catch (error) { return refusalEnvelope(error, native); }
      const content = JSON.parse(record.signedCanonical);
      if (content.type === 'storageProgram') {
        try { await takeRow(record, anchorJournal, content, gate?.takeRefusal); } catch (error) { return refusalEnvelope({ code: error?.code ?? 'journal_error', message: String(error?.message) }); }
      }
      if (record.buyerCheck) {
        try { refuseExpired(record); } catch (error) { return refusalEnvelope(error); }
      }
      let current;
      // A domain that cannot be read cannot be the approved one. Nothing was signed yet, which the row of a CREATE already says.
      try { current = await readActiveSignatureDomain(transport); } catch (error) {
        return refusalEnvelope(error.code === OS_DENOMINATION_REQUIRED ? error : refusePaid('paid_approval_mismatch', error), native);
      }
      if (!sameSignatureDomain(current.signatureDomain, record.signatureDomain)) return refusalEnvelope(refusePaid('paid_approval_mismatch'), native);
      return await requestScope.run(record, () => duringPaidRequest(record, () => send(JSON.parse(record.requestCanonical))));
    } finally {
      if (record.buyerCheck && record.row && record.state !== 'signed') {
        uncalledBuyerRequests.set(permit, { row: record.row, mustBeClosed: !!record.keyCallBegun });
      }
      record.state = 'closed';
    }
  }
  const approval = {
    viewFor(anchorJournal, send) {
      const viewToken = Object.freeze({});
      const authorizePaidWrite = (prepared, approvedContent) => authorize(viewToken, prepared, approvedContent);
      recordKeyCalls(authorizePaidWrite, calls);
      return {
        preparePaidWrite: (request, options) => prepare(viewToken, anchorJournal, request, options),
        authorizePaidWrite,
        request: (request, ...options) => enter(viewToken, anchorJournal, send, request, options),
      };
    },
    approvalCheck(callback, networkInfo) {
      network.assertWrite();
      const record = requestScope.getStore();
      if (!record) {
        if (callback?.method === 'sendTransaction') throw refusePaid('paid_approval_required');
        return undefined;
      }
      if (record.state !== 'inFlight') throw refusePaid('paid_approval_used');
      if (canonicalOrNull(approvalContent(callback, record.feeCeilingOs)) !== record.callbackCanonical) throw refusePaid('paid_approval_mismatch');
      if (networkInfo !== undefined) {
        let providerDomain;
        try { providerDomain = signatureDomainFromNetworkInfo(networkInfo); } catch (cause) { throw refusePaid('paid_approval_mismatch', cause); }
        if (!sameSignatureDomain(providerDomain, record.signatureDomain)) throw refusePaid('paid_approval_mismatch');
      }
      record.state = 'consumed';
      return true;
    },
    // The refusal of a transaction whose content is unchanged and whose signature form is not the one in force.
    refuseForm: cause => refusePaid('paid_approval_mismatch', cause),
  };
  const paidSigning = Object.freeze({
    readHead: () => readSigningHead(transport).catch(error => { noteSigningReadFailure(); throw error; }),
    checkContent(content, debit, head, signed) {
      network.assertWrite();
      assertCanonicalOsSignedContent(content, { errorFactory: (message, cause) => new EmbeddedWalletError(OS_DENOMINATION_REQUIRED, message, cause === undefined ? {} : { cause }) });
      const record = requestScope.getStore();
      if (!record) throw refusePaid('paid_approval_required');
      if (calls.closed.has(content.to) || ['signed', 'closed'].includes(record.state)) throw refusePaid('paid_approval_used');
      if (record.state !== 'consumed') throw refusePaid('paid_approval_mismatch', new Error('the approval callback did not consume this request\'s permit'));
      refuseExpired(record);
      let signedCanonical;
      try { strictPaidJson(content); signedCanonical = withoutHeight(content); } catch (cause) { throw refusePaid('paid_approval_mismatch', cause); }
      if (signedCanonical !== record.signedCanonical || !isHeight(content.reference_block)) throw refusePaid('paid_approval_mismatch', new Error('the finalized Demos content differs from the prepared content'));
      if (record.savedCall && (record.savedCall.contentJson !== JSON.stringify(content)
        || (signed !== undefined && signed.hash !== record.savedCall.hash))) throw refusePaid('paid_approval_mismatch');
      if (signed !== undefined) {
        const expectedMessage = transactionSignatureMessage(record.signatureDomain, signed.hash);
        if (expectedMessage === null || !(signed.message instanceof Uint8Array) || !Buffer.from(signed.message).equals(Buffer.from(expectedMessage, 'utf8'))) {
          throw refusePaid('paid_approval_mismatch', new Error('the signed transaction message differs from the approved signature domain'));
        }
      }
      const refuseHeight = () => { if (!record.window.surelyAccepted(content.reference_block, head)) throw record.heightRefusal = refusePaid('paid_approval_height'); };
      if (record.createLimit !== undefined) {
        // The purchase already reserved maximum storage. The finalized CREATE matches the approved edits above.
        const fees = signedGasAndFeesOs(content.transaction_fee);
        if (fees === null || BigInt(debit.totalDebitOs) > BigInt(sessionCeilingOs)) throw refusePaid('write-fee-cap');
        refuseHeight();
        return { ...debit, feeDebitOs: String(fees), requiredCeilingOs: record.createLimit };
      }
      refuseHeight();
      return { ...debit, requiredCeilingOs: record.feeCeilingOs };
    },
    keyCallStarts() {
      const record = requestScope.getStore();
      if (record?.state !== 'consumed') throw refusePaid('paid_approval_used');
      record.state = 'signed';
    },
    saveKeyCall: content => saveKeyCall(requestScope.getStore(), journal, content),
    withKeyCall: (content, start) => withKeyCall(requestScope.getStore(), content, start),
    // Closes this request's own row after a refusal between its write and the key. The permit closes first, so it never reaches the key; a failed write holds.
    async abandon(content) {
      const record = requestScope.getStore();
      if (record?.state !== 'consumed' || !record.savedCall) return;
      record.state = 'closed';
      await abandon(record, journal, content);
    },
    // Compared by identity, so an error of the library or the node with the same code never repeats a signature.
    maySignAgain(error) {
      const record = requestScope.getStore();
      return record?.state === 'consumed' && !record.keyCallBegun && error !== undefined && error === record.heightRefusal;
    },
  });
  return Object.freeze({ ...approval, paidSigning, keyCallStarts(content) { calls.called.add(content.to); } });
}

/**
 * createRequestFeeLimit({EmbeddedWalletError, transport}) checks one request's own gas and fee limit for a wallet without paid approvals. `viewFor(send, store, address)` returns
 * `{request, enforcesFeeCeiling}`: `request(request, {feeCeilingOs})` passes the request on under that limit, a positive decimal OS amount or undefined.
 * A direct Agreement CREATE records its request before entering the provider and its key call immediately before signing.
 * The limit bound to the request itself always holds: a missing option takes it, and a different one is answered `write-fee-cap` with nothing signed.
 * A native send whose amount is not decimal OS text is answered `transfer_unreadable` before it is passed on.
 * `signedContentCheck(content, debit)` runs right before the signature and throws EmbeddedWalletError(write-fee-cap) for an unreadable or higher fee.
 */
export function createRequestFeeLimit({ EmbeddedWalletError, transport }) {
  const requestLimit = new AsyncLocalStorage(), network = rememberNetwork();
  const rows = createKeyRows(transport, code => new EmbeddedWalletError(code, code === 'paid_approval_used'
    ? 'This CREATE request is closed or held by another call. Check its status before trying again.'
    : code === 'busy' ? 'another wallet operation is in progress' : REFUSALS[code]), canonicalOrNull);
  async function enterCreate(request, store, address, run) {
    const record = { direct: true };
    try {
      record.copy = JSON.parse(strictPaidJson(request));
      const content = record.copy.params[0].transaction?.content;
      if (!Number.isSafeInteger(content?.nonce) || content.nonce < 1 || content.from !== address) {
        fail('invalid_params', 'An Agreement CREATE needs the wallet address and a positive safe integer nonce.');
      }
      await rows.takeRow(record, store, content);
      await rows.admit(record, store, content);
    } catch (error) {
      rows.leave(record);
      return refusalEnvelope({ code: error?.code ?? 'journal_error', message: String(error?.message) });
    }
    record.callKey = async (content, start) => {
      await rows.saveKeyCall(record, store, content);
      // A refused start can close this exact call. A failed journal check or a throw from the key keeps it held.
      let beforeKey = false;
      try {
        return await rows.withKeyCall(record, content, () => {
          beforeKey = true;
          return start(() => { beforeKey = false; });
        });
      } catch (error) {
        if (beforeKey) await rows.abandon(record, store, content);
        throw error;
      }
    };
    try { return await duringPaidRequest(record, () => run(record.copy)); } finally { rows.leave(record); }
  }
  return Object.freeze({
    viewFor: (send, store, address) => ({
      request(request, { feeCeilingOs } = {}) {
        if (feeCeilingOs !== undefined && (typeof feeCeilingOs !== 'string' || !POSITIVE_OS_AMOUNT.test(feeCeilingOs))) throw new TypeError('feeCeilingOs must be a positive decimal OS amount');
        const bound = requestFeeCeilingOf(request);
        const run = input => {
          let native = false;
          if (input?.method === 'sendTransaction') {
            try {
              network.assertWrite();
              const transaction = input.params?.[0];
              native = transaction?.content?.type === 'native';
              refuseUnreadableSend(transaction);
            } catch (error) { return Promise.resolve(refusalEnvelope(error, native)); }
          }
          if (bound !== undefined && feeCeilingOs !== undefined && feeCeilingOs !== bound) {
            const message = entryMessage('the limit given with this write is not the limit of its purchase; nothing was signed', native);
            return Promise.resolve({ success: false, error: { code: 'write-fee-cap', message } });
          }
          return requestLimit.run(bound ?? feeCeilingOs, () => send(input));
        };
        if (request?.method === 'sendTransaction' && request.params?.[0]?.kind === DEVNET_AGREEMENT_KIND) {
          return enterCreate(request, store, address, run);
        }
        return duringPaidRequest({ rowStore: keyCallLane.store(store, transport.journal), transportStore: transport.journal, pins: transport.pins }, () => run(request));
      },
      enforcesFeeCeiling: true,
    }),
    signedContentCheck(content, debit) {
      network.assertWrite();
      const limit = requestLimit.getStore(), fees = limit === undefined ? 0n : signedGasAndFeesOs(content.transaction_fee);
      if (fees === null || (limit !== undefined && fees > BigInt(limit))) throw new EmbeddedWalletError('write-fee-cap', 'the finalized gas and fees are above the limit of this write; nothing was signed');
      return debit;
    },
  });
}
