import { twoSidedOrder } from '../host/purchase-ops.mjs';
import { finalBasis, paymentBasis } from './payment-proof-display.mjs';
import { canonicalize, checkedBy, contentHash, credentialAt, credentialWords, describeRequirement, sameCanonicalClaimIdentity, sha256Hex, vetKey } from '@kynesyslabs/dacs';
import { admissionRefusal } from '@kynesyslabs/dacs/ingress/v1';
import { isKnownProfile } from '@kynesyslabs/dacs/wire';
import { paymentFeeCeilingOs } from '../public-admission.mjs';
import { claimForAddress, normalizeDemosAddress } from '../signatures.mjs';
import { CONTINUE_STATEMENT, continueBinding } from './continue-request.mjs';
import { paymentReceipts } from './purchase-completion.mjs';
import { displayNetwork, VERSION_SENTENCES, PAYMENT_HANDOFF_STATUSES, UNPAID_ENDED_STATUSES } from './purchase-display.mjs';
import { purchaseCommitment } from './retained-native-lane-proof.mjs';
import { NO_PAYMENT_REQUEST, paymentFacts, releasedUnmarked } from './unpaid-closing.mjs';

const HEX64 = /^[0-9a-f]{64}$/;
const CANONICAL_OS = /^(?:0|[1-9][0-9]{0,77})$/;
const PRINTABLE_LINE = /^[\x20-\x7e]*$/;
const COMPOSITE_SEPARATOR = 'dacs-composite:v1:';
const OPEN_BEFORE_HANDOUT = new Set(['agreement_pending', 'awaiting_approval', 'approved']);
const START_STATEMENT = 'Approve Start for this DEM testnet purchase. No payment is sent at Start.';
const PAY_STATEMENT = 'Approve Pay for this DEM testnet purchase. Your wallet will ask separately before any transaction is sent.';
const STATEMENTS = { Start: START_STATEMENT, Pay: PAY_STATEMENT, Continue: CONTINUE_STATEMENT };

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const isText = (v) => typeof v === 'string' && v.length > 0 && v.isWellFormed();
const isHex64 = (v) => typeof v === 'string' && HEX64.test(v);
const isOs = (v) => typeof v === 'string' && CANONICAL_OS.test(v);
const isSafeInt = (v, min = 0) => Number.isSafeInteger(v) && v >= min;
const isoTime = (ms) => (isSafeInt(ms) ? new Date(ms).toISOString() : null);
const dirOf = (expected, verified, control = 'unknown') => ({ expected, control, verified, historical: false });
const operationIdOf = (body) => `vet-signature-${sha256Hex(`${COMPOSITE_SEPARATOR}${contentHash(body)}`)}`;

function sameAddress(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  try { return normalizeDemosAddress(actual) === normalizeDemosAddress(expected); } catch { return false; }
}

// Only a closed list of words ever becomes a problem.
function versionProblem(version) {
  const why = version?.why;
  if (typeof why !== 'string' || !Object.hasOwn(VERSION_SENTENCES, why)) return null;
  try { return admissionRefusal(why).error; } catch { return null; }
}

function readBuyer(operation) {
  try {
    const buyer = claimForAddress(operation?.terms?.buyer?.wallet), seller = operation?.terms?.seller?.claim, p = operation?.state?.protocol;
    if (!isText(seller) || buyer === seller) return '';
    if (p?.buyerBundle?.presentedBy !== undefined && p.buyerBundle.presentedBy !== buyer) return '';
    if (p?.agreement?.terms?.buyer !== undefined && p.agreement.terms.buyer !== buyer) return '';
    return buyer;
  } catch { return ''; }
}

// A service that only reads may have no profile of its own. Then nothing can be compared: `null`, neither yes nor no.
function readProfile(operation, currentProfile) {
  const own = isPlain(currentProfile), unread = { profile: 'unknown-profile', profileKnown: own ? false : null };
  try {
    const wp = operation?.terms?.protocol?.wireProfile, chain = operation?.terms?.domain?.chainIdentity;
    if (!isPlain(wp) || !isText(wp.id)) return unread;
    const profile = isText(wp.revision) ? `${wp.id}@${wp.revision}` : wp.id;
    return { profile, profileKnown: own ? wp.chainIdentity === chain && isKnownProfile(wp, currentProfile) === true : null };
  } catch { return unread; }
}

function readCommitmentSigner(operation) {
  try {
    const signer = operation?.state?.protocol?.commitment?.signer;
    return isText(signer) && signer === operation?.terms?.seller?.claim ? signer : null;
  } catch { return null; }
}

export function readCheck(read) {
  try {
    const value = read();
    if (typeof value?.then !== 'function') return value;
    Promise.resolve(value).catch(() => {});
  } catch { /* No synchronous answer. */ }
  return null;
}

// Whether an open purchase is not proven unpaid. The same question as `status` asks for `held`. No answer means held.
export function readHeld(operation, purchaseChecks) {
  if (!OPEN_BEFORE_HANDOUT.has(operation?.status)) return false;
  return readCheck(() => purchaseChecks.provenUnpaid(operation)) !== true;
}

// The buyer's own list and the buyer's own record. Nothing here comes from what the seller says about its version.
function readVersion(operation, purchaseChecks, nothingHandedOut) {
  try {
    const record = operation?.state?.protocol?.versionAdmission, seller = operation?.terms?.seller?.claim;
    const own = isPlain(record) && isPlain(record.pin) && record.jobId === operation.terms.protocol.jobId && record.role === 'seller' && sameCanonicalClaimIdentity(record.party, seller);
    if (!own) return nothingHandedOut ? { state: 'ended', base: null, revision: null, admittedAt: null, why: 'ADMISSION-MISSING' } : null;
    const saved = record.admittedAt === undefined ? 'expected' : 'matched';
    const shown = { base: record.pin.base, revision: record.pin.revision, admittedAt: isoTime(record.admittedAt), why: null };
    // Once something was handed out, or the purchase has ended, the list isn't asked any more.
    if (!nothingHandedOut) return { state: saved, ...shown };
    const answer = readCheck(() => (saved === 'expected' && purchaseChecks.expectation ? purchaseChecks.expectation(operation) : purchaseChecks.admission(operation)));
    if (answer?.status === 'ok') return { state: saved, ...shown };
    return { state: answer?.status === 'ended' ? 'ended' : 'unknown', ...shown, why: answer?.code ?? null };
  } catch { return null; }
}

// The one saved answer about the seller's credentials. It is never read afresh for a screen.
function readSavedCredentials(operation, purchaseChecks) {
  try {
    const read = purchaseChecks.credentialsOf(operation);
    if (read === null) return OPEN_BEFORE_HANDOUT.has(operation.status) ? { state: 'not yet', items: [], notGiven: [] } : null;
    const items = read.credentials.map((c) => {
      // Judged at the time of this purchase's check and with the limit saved with it, never with the clock or the setting of today.
      const checked = c.standing === 'checked', { words, detail } = credentialWords(c, 'seller', read.judgedAt);
      const now = checked ? credentialAt(c, read.judgedAt) : null;
      return {
        claim: c.claim, standing: c.standing, result: now?.decision ?? null, reason: now?.reason ?? null, note: checked ? null : c.note,
        provenAt: checked ? isoTime(c.verifiedAt) : null, validUntil: checked ? isoTime(c.countsUntil) : null, checkedAt: checked ? isoTime(c.fetchedAt) : null, words, detail,
      };
    });
    return { state: 'read', items, notGiven: [...read.notGiven] };
  } catch { return null; }
}

// The buyer's requirement as it was saved with this purchase. `null` means not known; `[]` means that nothing was required.
function readRequired(operation, purchaseChecks) {
  try {
    const lines = describeRequirement(purchaseChecks.requirementOf(operation), 'seller');
    return lines.ok === true ? [...lines.value] : null;
  } catch { return null; }
}

function readPaymentFinal(operation, coords, receipts) {
  try {
    if (operation?.status !== 'settled_verified') return false;
    const t = operation?.terms, p = operation?.state?.protocol;
    if (!isPlain(coords) || !isText(coords.verifiedAt) || !isHex64(coords.reportedTxHash)) return false;
    if (coords.from !== t?.buyer?.wallet || coords.target !== t?.seller?.payee || coords.amountOs !== t?.price?.amountOs || coords.network !== t?.network) return false;
    const obs = coords.observation;
    if (!isPlain(obs) || obs.txHash !== coords.reportedTxHash || obs.chainMode !== 'public-chain-read' || obs.txStatus !== 'confirmed') return false;
    if (obs.txNonce !== coords.expectedNonce || obs.slotConsumed !== true || !Array.isArray(obs.mismatches) || obs.mismatches.length !== 0) return false;
    const inner = obs.observation;
    if (!isPlain(inner) || inner.status !== 'included' || inner.txHash !== coords.reportedTxHash || !isSafeInt(inner.blockNumber, 0)) return false;
    if (!sameAddress(inner.payer, t.buyer.wallet) || !sameAddress(inner.payee, t.seller.payee) || inner.amountOs !== t.price.amountOs) return false;
    if (Object.hasOwn(inner, 'sourceDisposition') && inner.sourceDisposition !== 'included') return false;
    if (!isPlain(p?.transfer) || p.transfer.txHash !== coords.reportedTxHash || p.transfer.blockNumber !== inner.blockNumber) return false;
    return receipts.payment?.txHash === coords.reportedTxHash;
  } catch { return false; }
}

function readDeliveryAndAudit(operation, view, paymentFinal, moneyClear) {
  try {
    const p = operation?.state?.protocol, seller = operation?.terms?.seller?.claim, stage = view?.stage ?? null;
    if (paymentFinal === true) {
      const d = view?.delivery;
      const verified = isPlain(d) && (d.status === 'delivery-ready' || d.status === 'delivered') && d.evidenceHold?.status !== 'rejected'
        && isHex64(d.payloadHash) && d.deliverableRef?.contentHash === d.payloadHash
        && d.anchorReceipt?.contentHash === d.payloadHash && d.anchorReceipt?.writer === seller
        && isPlain(d.report) && contentHash(d.report) === d.payloadHash;
      const auditVerified = stage === 'completed' && p?.bundle?.buyerCopyReadBack === true && isHex64(p.bundle?.bundleHash)
        && isText(p.bundle?.buyerSignature) && isPlain(p.bundle?.buyerCopyRef) && isPlain(p.bundle?.sellerCopyRef);
      return { delivery: verified ? 'verified' : 'due', payloadHash: verified ? d.payloadHash : null, audit: auditVerified ? 'verified' : 'pending' };
    }
    if (moneyClear === true) {
      const open = operation.status === 'agreement_pending' || operation.status === 'awaiting_approval' || operation.status === 'approved';
      return { delivery: 'not due', payloadHash: null, audit: open ? 'pending' : 'unknown' };
    }
    return { delivery: 'unknown', payloadHash: null, audit: 'unknown' };
  } catch { return { delivery: 'unknown', payloadHash: null, audit: 'unknown' }; }
}

function readExpectedRequirement(read) {
  try {
    const req = read();
    return isPlain(req) ? { hash: sha256Hex(canonicalize(req)), checked: checkedBy(req) } : { hash: null, checked: null };
  } catch { return { hash: null, checked: null }; }
}

function readBuyerDirection(db, operationId, jobId, buyer, seller, reqSpec) {
  const expected = { evaluator: buyer, subject: seller, requirementHash: reqSpec.hash };
  try {
    const markRow = db.prepare('SELECT vet_operation_id AS kept FROM operations WHERE job_id = ?').get(jobId);
    if (!markRow) return dirOf(expected, null);
    const kept = markRow.kept ?? null, rawRow = db.prepare('SELECT value FROM directed_vet_rows WHERE key = ?').get(vetKey(buyer, jobId));
    const row = rawRow ? JSON.parse(rawRow.value) : null;
    if (row === null && kept === null) {
      // Only the newest challenge decides. A stranger's or a late answer to a replaced one says nothing about the seller.
      const newest = db.prepare('SELECT state, why FROM identity_challenges WHERE operation_id = ? ORDER BY position DESC LIMIT 1').get(operationId);
      if (newest?.state === 'accepted') return dirOf(expected, { for: expected, state: 'absent' }, 'proved');
      // A check that was cut off or stopped with the purchase gave no answer: not known, never a refusal.
      if (newest?.state === 'attempted' || newest?.why === 'check-lost' || newest?.why === 'job-stopped') return dirOf(expected, null);
      if (newest?.state === 'failed') return dirOf(expected, { for: expected, state: 'refused', why: newest.why });
      return dirOf(expected, { for: expected, state: 'absent' });
    }
    if (!isPlain(row) || !isPlain(row.body) || !isText(kept) || row.operationId !== kept || operationIdOf(row.body) !== row.operationId) return dirOf(expected, null);
    if (row.body.jobId !== jobId || row.body.evaluatedParty !== seller || row.body.requirementHash !== reqSpec.hash) return dirOf(expected, null);
    if (row.signature === null) {
      // A result that couldn't be reached is neither pending nor failed.
      const unsigned = row.body.overallDecision === 'fail' ? 'failed-unsigned' : row.body.overallDecision === 'pass' ? 'absent' : undefined;
      return dirOf(expected, unsigned === undefined ? null : { for: expected, state: unsigned }, 'proved');
    }
    const record = { ...row.body, signature: row.signature }, recHash = contentHash(record);
    const receipt = isPlain(row.receipt) && isHex64(row.receipt.contentHash) && row.receipt.contentHash === recHash && row.receipt.writer === buyer ? { contentHash: row.receipt.contentHash } : null;
    return dirOf(expected, { for: expected, state: 'recorded', record, checked: reqSpec.checked, receipt }, 'proved');
  } catch { return dirOf(expected, null); }
}

function readSellerDirection(db, operation, jobId, buyer, seller, reqSpec) {
  const expected = { evaluator: seller, subject: buyer, requirementHash: reqSpec.hash };
  try {
    const key = `${vetKey(seller, jobId)}/copies`, listRow = db.prepare('SELECT value FROM directed_vet_rows WHERE key = ?').get(key);
    const controlHint = operation?.state?.protocol?.contextAcceptance?.resolved ? 'proved' : 'unknown';
    if (!listRow) return dirOf(expected, { for: expected, state: 'absent' }, controlHint);
    const list = JSON.parse(listRow.value);
    if (!isPlain(list) || !Array.isArray(list.proven) || !Array.isArray(list.unproven) || !Array.isArray(list.notKept) || typeof list.leftOut !== 'boolean') return dirOf(expected, null);
    if (list.proven.length + list.notKept.length >= 2) return dirOf(expected, { for: expected, state: 'undecided' }, 'proved');
    if (list.notKept.length > 0 || (list.proven.length === 0 && list.leftOut)) return dirOf(expected, null);
    if (list.proven.length === 0) return dirOf(expected, { for: expected, state: 'absent' }, controlHint);
    const entry = list.proven[0];
    if (!isPlain(entry) || !isHex64(entry.id) || !isHex64(entry.content)) return dirOf(expected, null);
    const copyRow = db.prepare('SELECT value FROM directed_vet_rows WHERE key = ?').get(`${key}/${entry.id}`);
    const copy = copyRow ? JSON.parse(copyRow.value) : null;
    if (!isPlain(copy) || contentHash(copy) !== entry.content) return dirOf(expected, null);
    const p = operation?.state?.protocol, parties = p?.agreement?.artifact?.parties ?? p?.planned?.draft?.parties;
    const ref = Array.isArray(parties) ? parties.find((e) => e?.role === 'buyer')?.vetRecordRef : null;
    const receipt = isPlain(entry.receipt) && entry.receipt.contentHash === entry.content && entry.receipt.writer === seller
      ? { contentHash: entry.receipt.contentHash }
      : (isPlain(ref) && ref.contentHash === entry.content && ref.signer === seller ? { contentHash: ref.contentHash } : null);
    return dirOf(expected, { for: expected, state: 'recorded', record: copy, checked: reqSpec.checked, receipt }, 'proved');
  } catch { return dirOf(expected, null); }
}

function readAmounts(operation, feeCeilingOs) {
  try {
    const p = operation?.state?.protocol, principalOs = operation?.terms?.price?.amountOs;
    if (operation?.status === 'agreement_pending' || !isPlain(p?.commitment) || !isOs(feeCeilingOs) || !isOs(principalOs)) return { feeCapOs: null, maximumDebitOs: null };
    const feeCapOs = paymentFeeCeilingOs(operation, feeCeilingOs);
    return { feeCapOs, maximumDebitOs: (BigInt(principalOs) + BigInt(feeCapOs)).toString() };
  } catch { return { feeCapOs: null, maximumDebitOs: null }; }
}

/** Builds the deterministic Start, Pay or Continue review prompt without issuing a challenge or starting a timer. A Continue prompt has no amount and no recipient. */
export function buildReviewPrompt(operation, { step, revision, buyer, profile, network, feeCapOs, maximumDebitOs, expiresAt, approvalBinding, connection }) {
  if (step !== 'Start' && step !== 'Pay' && step !== 'Continue') return null;
  const t = operation?.terms, p = operation?.state?.protocol, principalOs = t?.price?.amountOs;
  if (!isPlain(t) || !isPlain(t.protocol) || !isText(operation.id) || !isText(t.protocol.jobId) || !isSafeInt(revision, 0)) return null;
  if (!isText(buyer) || !isText(profile) || !isText(network) || !isText(expiresAt) || !isOs(principalOs)) return null;
  if (!isText(t.buyer?.wallet) || !isText(t.seller?.payee) || !isText(t.seller?.claim) || !isText(t.listing?.listingId) || !isSafeInt(t.listing?.version, 1)) return null;
  if (step === 'Continue' && !isHex64(connection)) return null;
  if (step !== 'Pay' ? (feeCapOs !== null || maximumDebitOs !== null) : (!isOs(feeCapOs) || !isOs(maximumDebitOs) || BigInt(principalOs) + BigInt(feeCapOs) !== BigInt(maximumDebitOs))) return null;
  const listing = p?.listing;
  if (!isPlain(listing)) return null;
  const counterpartyRows = [['Listing title', listing.title], ['Listing summary', listing.description], ['Seller endpoint', listing.seller?.publicEndpoint ?? t.protocol.sellerAgent], ['Seller identity', t.seller.claim]]
    .filter(([, text]) => typeof text === 'string' && text.trim().length > 0 && text.isWellFormed())
    .map(([label, text]) => ({ label, text }));
  if (counterpartyRows.length === 0) return null;
  const binding = step === 'Pay' ? (typeof approvalBinding === 'function' ? approvalBinding(operation) : null) : null;
  if (step === 'Pay' && !isPlain(binding)) return null;
  const fields = step === 'Pay'
    ? { ...binding, 'fee-cap-os': feeCapOs, 'maximum-debit-os': maximumDebitOs, 'expires-at': expiresAt }
    : step === 'Continue' ? { ...continueBinding(operation, connection), 'expires-at': expiresAt } : { account: operation.accountId, asset: 'DEM', buyer, chain: t.domain?.chainIdentity, commitment: purchaseCommitment(operation), 'dacs-job': t.protocol.jobId, 'expires-at': expiresAt, listing: `${t.listing.listingId}@v${t.listing.version}`, 'listing-hash': t.listing.contentHash, network: t.network, operation: operation.id, payee: t.seller.payee, payer: t.buyer.wallet, 'principal-os': principalOs, profile, seller: t.seller.claim, 'terms-hash': operation.termsHash };
  if (Object.values(fields).some(value => !isText(value))) return null;
  const lines = [`DACS ${step} review`, '', STATEMENTS[step], '', ...Object.keys(fields).sort().map((k) => `${k}: ${fields[k]}`)];
  if (lines.some((line) => typeof line !== 'string' || !PRINTABLE_LINE.test(line))) return null;
  const text = lines.join('\n'), nonce = p?.challenge?.sessionNonce;
  if (isText(nonce) && (text.includes(nonce) || counterpartyRows.some((row) => row.text.includes(nonce)))) return null;
  const prompt = { step, operationId: operation.id, jobId: t.protocol.jobId, revision, hash: sha256Hex(text), expiresAt, text, counterpartyRows };
  const names = { network, chain: t.domain.chainIdentity, profile, seller: t.seller.claim, buyer, listingId: t.listing.listingId, listingVersion: t.listing.version };
  if (step === 'Continue') return { ...prompt, ...names, connection };
  return { ...prompt, payer: t.buyer.wallet, recipient: t.seller.payee, asset: 'DEM', principalOs, feeCapOs, maximumDebitOs, ...names };
}

function readEligibleReview(operation, { version, directions, amounts, commitmentSigner, buyer, profile, profileKnown, network, revision, nowMs, paymentHeld, handoff, approvalBinding, continuation }) {
  try {
    if (profileKnown !== true || paymentHeld !== false || handoff !== 'none' || (version?.state !== 'expected' && version?.state !== 'matched')) return null;
    const endMs = Date.parse(operation.expiresAt);
    if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
    const expiresAt = new Date(endMs).toISOString(), dirs = [directions.buyerAboutSeller, directions.sellerAboutBuyer];
    if (operation.status === 'agreement_pending') {
      // Until the buyer lets this program go on, no other step of this purchase can run.
      if (continuation) {
        const prompt = buildReviewPrompt(operation, { step: 'Continue', revision, buyer, profile, network, feeCapOs: null, maximumDebitOs: null, expiresAt, connection: continuation.connection });
        return prompt ? { step: 'Continue', hash: prompt.hash, expiresAt: prompt.expiresAt } : null;
      }
      if (operation.state?.protocol?.signatures?.agreement) return null;
      for (const dir of dirs) {
        if (!dir?.verified || dir.historical === true || ['unavailable', 'undecided', 'refused'].includes(dir.verified.state)
          || (dir.verified.state === 'failed-unsigned' && dir !== directions.buyerAboutSeller)) return null;
        if (dir.verified.state === 'recorded' && dir.verified.record?.overallDecision !== 'pass') return null;
      }
      const prompt = buildReviewPrompt(operation, { step: 'Start', revision, buyer, profile, network, feeCapOs: null, maximumDebitOs: null, expiresAt, approvalBinding });
      return prompt ? { step: 'Start', hash: prompt.hash, expiresAt: prompt.expiresAt } : null;
    }
    if (operation.status === 'awaiting_approval') {
      if (!isText(commitmentSigner) || version.state !== 'matched') return null;
      for (const dir of dirs) {
        if (dir?.historical === true || dir?.verified?.state !== 'recorded' || dir.verified.record?.overallDecision !== 'pass' || !isHex64(dir.verified.receipt?.contentHash)) return null;
      }
      const prompt = buildReviewPrompt(operation, { step: 'Pay', revision, buyer, profile, network, feeCapOs: amounts.feeCapOs, maximumDebitOs: amounts.maximumDebitOs, expiresAt, approvalBinding });
      return prompt ? { step: 'Pay', hash: prompt.hash, expiresAt: prompt.expiresAt } : null;
    }
    return null;
  } catch { return null; }
}

/** Synchronous, read-only assembly of every joined fact for one purchase inside an open read transaction. `view` is the saved protocol view, or null when it can't be read. */
export function readDisplayFacts({ db, operation, coords, history, view, nowMs, networkName, feeCeilingOs, purchaseChecks, approvalBinding, continuation = null,
  paymentHeld = readHeld(operation, purchaseChecks),
  receipts = paymentReceipts({ operation, coordinates: coords, history }), handoff = paymentFacts(db, operation.id, null).handoff }) {
  const buyer = readBuyer(operation), seller = operation?.terms?.seller?.claim ?? '', jobId = operation?.terms?.protocol?.jobId ?? '';
  const { profile, profileKnown } = readProfile(operation, purchaseChecks?.currentProfile);
  const commitmentSigner = readCommitmentSigner(operation);
  const observed = readPaymentFinal(operation, coords, receipts);
  const basis = twoSidedOrder(operation) ? paymentBasis(operation, coords, history, () => observed) : undefined;
  const paymentFinal = basis === undefined ? observed : finalBasis(basis);
  const version = readVersion(operation, purchaseChecks, OPEN_BEFORE_HANDOUT.has(operation?.status) && handoff === 'none' && !coords);
  const saved = operation?.state?.protocol;
  const unpaidEndedClear = UNPAID_ENDED_STATUSES.has(operation?.status) && (saved?.paymentRequest === NO_PAYMENT_REQUEST || releasedUnmarked(operation.terms, saved)) && (saved.nativePaymentLaneIssued ?? false) === false;
  const moneyClear = !paymentFinal && !PAYMENT_HANDOFF_STATUSES.has(operation?.status) && !coords && paymentHeld === false && (handoff === 'none' || unpaidEndedClear);
  const { delivery, payloadHash, audit: observedAudit } = readDeliveryAndAudit(operation, view, observed, moneyClear);
  const audit = basis === 'node-only' && observedAudit === 'verified' ? 'pending' : observedAudit;
  const directions = {
    buyerAboutSeller: readBuyerDirection(db, operation.id, jobId, buyer, seller, readExpectedRequirement(() => purchaseChecks.requirementOf(operation))),
    sellerAboutBuyer: readSellerDirection(db, operation, jobId, buyer, seller, readExpectedRequirement(() => operation.state.protocol.listing.buyerRequirement)),
  };
  const amounts = readAmounts(operation, feeCeilingOs);
  const required = readRequired(operation, purchaseChecks), credentials = readSavedCredentials(operation, purchaseChecks);
  // Unavailable optional display detail has no bearing on the review. Required checks still need an answer.
  const eligible = required === null || (required.length > 0 && !credentials) || coords ? null : readEligibleReview(operation, {
    version, directions, amounts, commitmentSigner, buyer, profile, profileKnown,
    network: displayNetwork(operation?.terms?.network, networkName), revision: history.at(-1)?.seq ?? 0,
    nowMs, paymentHeld, handoff, approvalBinding, continuation,
  });
  return {
    buyer, profile, profileKnown, commitmentSigner, delivery, payloadHash, audit, problem: versionProblem(version),
    feeCapOs: amounts.feeCapOs, maximumDebitOs: amounts.maximumDebitOs, version, credentials, required,
    directions, eligible, blocked: null, paymentFinal, paymentHeld, ...(basis && { paymentBasis: basis }),
  };
}
