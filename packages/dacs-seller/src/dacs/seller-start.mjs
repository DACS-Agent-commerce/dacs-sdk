import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { canonicalize, contentHash, isCanonicalJobId, isSellerFulfilmentHandoff, isValidSellerReceiptClaim, sha256Hex } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { networkIdentityRecord, readEvidence } from '@kynesyslabs/dacs/rig';
import { DACS_SELLER_HTTP_PATHS, isTp1WireProfile, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION, TP1_PROFILE_REVISIONS, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { isSellerLockText, sellerStateHolderState } from '../devnet-demo/seller-state-lock.mjs';
import { leaseHolderState, PROCESS_NAMESPACE } from './process-lease.mjs';
import { requestsOf, retiredReports, UNPAID_LINE_TABLES, UNPAID_ROUTES } from './unpaid-order-line.mjs';
import { hasEveryPaymentRecord } from './payment-phase.mjs';
import { releasedDelivery } from './released-payment.mjs';
import { deliveryEvidenceAddress } from './purchase-protocol.mjs';
import { sellerRecordReader } from './seller-durable-state.mjs';
export const TERMINAL_CONTEXT_STATES = new Set(['finalised', 'vet-failed', 'negotiate-failed', 'commit-failed', 'settle-failed', 'aborted-by-self', 'aborted-by-other', 'failed-substrate']);
export const PAYMENT_ATTEMPTS_TABLE = `kit_payment_attempts (key TEXT PRIMARY KEY REFERENCES kit_reservations(key) ON DELETE CASCADE,
      binding TEXT NOT NULL, attempt INTEGER NOT NULL, leaseUntil INTEGER NOT NULL, holder TEXT NOT NULL)`;
// These are the session stages persisted by the ordinary TP-1 seller.
const sessionStages = new Set(['proposed', 'committed', 'settlement-indeterminate', 'native-payment-evidence-held',
  'native-payment-evidenced', 'delivery-ready', 'delivered']);
const transportTables = `peer_meta peer_jobs peer_effects peer_effect_jobs peer_context_admissions kit_purchase_profiles kit_slot_retirements kit_job_owners
  kit_context_admissions kit_job_holds kit_reservations kit_payment_attempts kit_payment_requests kit_payment_transactions kit_terminal_closures kit_challenges kit_job_bindings kit_accepted_challenges
  kit_allocations kit_capacity_exhaustion kit_reservation_results kit_accounting_reconciliation kit_saved_requests kit_ordinary_completions kit_profile_holds
  kit_unpaid_order_lines kit_unpaid_keys kit_unpaid_totals kit_unpaid_reports kit_late_payment_reports kit_refused_messages sqlite_sequence own_list credential_passes checked_blocks checked_record_starts checked_record_proofs
  seller_delegated_keys seller_delegated_retirement_reports seller_delegated_answers seller_delegated_challenge_use seller_replies seller_delegated_capabilities delegated_command_requests`;
export const PREVIOUS_PURCHASE = 'An open purchase has to be finished with the previous version first. Nothing was changed.';
// `cause` keeps what stopped the check when it was not an open purchase, such as a file that cannot be read.
const refuse = (job, cause) => { throw Object.assign(new Error(PREVIOUS_PURCHASE + (isCanonicalJobId(job) ? ` Purchase: ${job.slice(0, 10)}...` : ''), cause && { cause }), { code: 'previous_purchase_open' }); };
const checkTables = (db, list) => { if (db?.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().some(row => !list.split(/\s+/).includes(row.name))) refuse(); };

const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
function hasTable(db, definition) {
  const name = definition.split(' ', 1)[0];
  const schema = db?.prepare('SELECT sql FROM sqlite_schema WHERE name = ? COLLATE NOCASE').get(name);
  if (!schema) return false;
  if (schema.sql !== `CREATE TABLE ${definition}`) refuse();
  return true;
}

// The released transport could retire a proposal without a line reader and
// keep the tuple for late reports. Reopening does not make the job live.
function closedTransportJob(db, job, profile) {
  if (profile?.revision !== 'TP-1' || Object.hasOwn(profile, 'modules')) return false;
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='delegated_command_requests' COLLATE NOCASE").get() &&
      db.prepare('SELECT 1 FROM delegated_command_requests WHERE jobId=? AND route=?').get(job, DACS_SELLER_HTTP_PATHS.payments)) return false;
  const closed = db.prepare(`SELECT c.state FROM kit_terminal_closures c
    JOIN kit_job_owners o ON o.job=c.jobId AND o.closed=1
    JOIN kit_job_holds h ON h.jobId=o.job AND h.seller=o.seller AND h.buyer=o.buyer AND h.listing_pin=o.pin
    WHERE c.jobId=? AND NOT EXISTS (SELECT 1 FROM peer_jobs WHERE job=c.jobId)
    AND NOT EXISTS (SELECT 1 FROM peer_effect_jobs m LEFT JOIN peer_effects e ON e.effect=m.effect
      WHERE m.job=c.jobId AND e.state IS NOT 'complete')
    AND NOT EXISTS (SELECT 1 FROM kit_reservations WHERE jobId=c.jobId)
    AND NOT EXISTS (SELECT 1 FROM kit_allocations WHERE jobId=c.jobId AND state IS NOT 'released')
    AND NOT EXISTS (SELECT 1 FROM kit_context_admissions WHERE jobId=c.jobId AND
      (state NOT IN ('settled', 'aborted') OR json_extract(record, '$.cleanup.releasePending') IS NOT 0
       OR coalesce(json_extract(record, '$.cleanup.holdCall'), '') NOT IN ('none', 'settled')
       OR json_extract(record, '$.cleanup.cause') IS NOT NULL))`).get(job);
  return TERMINAL_CONTEXT_STATES.has(closed?.state);
}

// The base stores a retired unpaid order as one line plus a binary key index and count.
// Check both directions so an orphan, a duplicate or a missing key cannot hide a request.
function checkUnpaidLines(db, retired, profiles) {
  const present = UNPAID_LINE_TABLES.filter(table => hasTable(db, table));
  const proven = new Set();
  if (!present.length) return proven;
  const reports = present.some(table => table.startsWith('kit_unpaid_reports '));
  if (present.length !== UNPAID_LINE_TABLES.length - (reports ? 0 : 1)) refuse();
  const indexed = db.prepare('SELECT jobId FROM kit_unpaid_keys WHERE key = unhex(?)');
  const keysFor = db.prepare('SELECT count(*) FROM kit_unpaid_keys WHERE jobId = ?').pluck();
  let count = 0;
  for (const line of db.prepare(`SELECT l.*, h.seller FROM kit_unpaid_order_lines l
      LEFT JOIN kit_job_owners o ON o.job = l.jobId AND o.closed = 1 AND o.agreement_hash IS NOT NULL
      LEFT JOIN kit_job_holds h ON h.jobId = l.jobId AND h.seller = o.seller AND h.buyer = o.buyer`).iterate()) {
    const { jobId, seller } = line;
    if (!profiles.has(jobId)) {
      // The total spans both kinds of order. Leave ordinary request bytes to their reader.
      count += keysFor.get(jobId);
      continue;
    }
    if (!retired.has(jobId) || !isCanonicalJobId(jobId) || !hash(line.proof) || typeof seller !== 'string' ||
        typeof line.requests !== 'string') refuse();
    proven.add(jobId);
    const operations = UNPAID_ROUTES.map(path => wireOperationId({ seller, jobId, path }));
    // Recognize the operation for indexing. Reconciliation and slot release independently require its refusal proof.
    if (reports) operations.push(wireOperationId({ seller, jobId, path: DACS_SELLER_HTTP_PATHS.payments }));
    const seen = new Set();
    for (const { key, operationId } of requestsOf(line)) {
      if (seen.has(key) || !operations.includes(operationId) || indexed.get(key)?.jobId !== jobId) refuse();
      seen.add(key);
      count++;
    }
  }
  const total = db.prepare('SELECT requests FROM kit_unpaid_totals WHERE id = 1').get();
  if ((count ? total?.requests !== count : total !== undefined) ||
      db.prepare('SELECT COUNT(*) AS n FROM kit_unpaid_keys').get().n !== count) refuse();
  return proven;
}

function checkPaymentAttempts(db, known, profiles) {
  if (!hasTable(db, PAYMENT_ATTEMPTS_TABLE)) return;
  const uint = value => Number.isSafeInteger(value) && value >= 0;
  // Start with every attempt: an orphan must not disappear in a join. Use the same
  // profile/retirement decision as the payment reservation, even after its lease ends.
  for (const row of db.prepare(`SELECT a.*, r.jobId, r.route, r.operationId, r.requestHash, r.state, r.rev,
      r.buyer, o.seller, o.agreement_hash AS agreementHash
    FROM kit_payment_attempts a LEFT JOIN kit_reservations r ON r.key = a.key
    LEFT JOIN kit_job_holds h ON h.jobId = r.jobId AND h.buyer = r.buyer
    LEFT JOIN kit_job_owners o ON o.job = r.jobId AND o.buyer = r.buyer AND o.seller = h.seller`).iterate()) {
    const { key, binding, attempt, leaseUntil, holder, jobId, route, buyer, seller, agreementHash } = row;
    if (jobId !== null && !profiles.has(jobId)) continue;
    if (!hash(key) || !hash(binding) || !uint(attempt) || !uint(leaseUntil) || typeof holder !== 'string' ||
        !isCanonicalJobId(jobId) || !known(jobId) || route !== DACS_SELLER_HTTP_PATHS.payments ||
        row.rev !== 2 || row.state !== (attempt === 0 ? 'new' : 'recover') || !hash(row.requestHash) ||
        !hash(agreementHash) || wireOperationId({ seller, jobId, path: route }) !== row.operationId) refuse();
    const profile = profiles.get(jobId);
    if (profiles.has(jobId) && (!profile || wireOperationBinding({ profile, buyer, agreementHash }) !== binding)) refuse();
    const { text, lease } = JSON.parse(holder);
    if (!isSellerLockText(text) || (lease !== null && (typeof lease !== 'string' || !/^\d+:\d+$/.test(lease))) ||
        canonicalize({ text, lease }) !== holder) refuse();
  }
}

const stat = path => lstatSync(path, { throwIfNoEntry: false });
const text = path => stat(path)?.isFile() ? readFileSync(path, 'utf8') : refuse();
const SIDE = ['-journal', '-wal', '-shm'], PREFIX = '.dacs-start-check-', JNL = Buffer.from('d9d505f920a163d7', 'hex'), ZERO28 = Buffer.alloc(28);
const OWNER = /^\.dacs-start-check-(\d+)-(\d+)-(\d+)-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|bt\d{1,20})-[0-9a-f]{16}$/;
const startTicks = s => { const v = s.slice(s.lastIndexOf(')') + 2).split(' ')[19]; return /^\d{1,20}$/.test(v ?? '') ? v : null; };
function copyOwnerGone(name, self = PROCESS_NAMESPACE) {
  const m = self?.pids === 'proc' && OWNER.exec(name);
  if (!m || m[3] !== self.ns || m[4] !== self.boot) return false;
  const pid = Number(m[1]);
  if (!Number.isSafeInteger(pid) || pid < 1 || pid === process.pid) return false;
  try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return true; }
  try { const cur = startTicks(readFileSync(`/proc/${pid}/stat`, 'utf8')); return cur !== null && cur !== m[2]; } catch { return false; }
}
function cleanCopies(dir, dirs) {
  let names; try { names = readdirSync(dir); } catch { return; }
  for (const n of names) {
    const p = join(dir, n);
    try { const i = !dirs.includes(p) && n.startsWith(PREFIX) && copyOwnerGone(n) && stat(p); if (i?.isDirectory() && !i.isSymbolicLink() && i.uid === process.getuid?.()) rmSync(p, { recursive: true, force: true }); } catch { /* ignore one leftover */ }
  }
}
const pow2 = n => n >= 512 && n <= 65536 && (n & (n - 1)) === 0;
function snapshot(path) {
  const p = ['', ...SIDE].map(s => { const f = lstatSync(path + s, { throwIfNoEntry: false, bigint: true }); if (!f) return '-'; if (!f.isFile() || !s && !f.size) refuse(); return [f.dev, f.ino, f.size, f.ctimeNs].join('/'); });
  if (p[0] === '-' && p.slice(1).some(x => x !== '-')) refuse();
  return p[0] === '-' ? null : p.join('|');
}
function copyPrivate(src, dst) {
  const from = openSync(src, constants.O_RDONLY | constants.O_NOFOLLOW), to = openSync(dst, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try { for (let b = Buffer.allocUnsafe(65536), n; (n = readSync(from, b, 0, b.length, null)) > 0;) for (let o = 0; o < n;) o += writeSync(to, b, o, n - o); } finally { closeSync(to); closeSync(from); }
}
function checkSide(file, mode, pageSize) {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size, h = Buffer.alloc(mode === 1 ? 28 : 32); if (!size) return;
    if (size < h.length || readSync(fd, h, 0, h.length, 0) !== h.length) refuse();
    if (mode === 1) { const m = h.subarray(0, 8), t = Buffer.alloc(8), z = h.equals(ZERO28); if (!m.equals(JNL) && !z && !m.equals(ZERO28.subarray(0, 8)) || !z && (!pow2(h.readUInt32BE(20)) || h.readUInt32BE(24) !== pageSize) || readSync(fd, t, 0, 8, size - 8) === 8 && t.equals(JNL)) refuse(); return; }
    const m = h.readUInt32BE(0), le = m === 0x377f0682, r = i => le ? h.readUInt32LE(i) : h.readUInt32BE(i); let s1 = 0, s2 = 0;
    for (let i = 0; i < 24; i += 8) { s1 = (s1 + r(i) + s2) >>> 0; s2 = (s2 + r(i + 4) + s1) >>> 0; }
    if (m !== 0x377f0682 && m !== 0x377f0683 || h.readUInt32BE(4) !== 3007000 || h.readUInt32BE(8) !== pageSize || s1 !== h.readUInt32BE(24) || s2 !== h.readUInt32BE(28)) refuse();
  } finally { closeSync(fd); }
}
function restoredCopy(path, dirs, primary = false, always = false) {
  cleanCopies(dirname(path), dirs);
  const snap = snapshot(path); if (!snap) return { file: null, copied: false };
  const sideFiles = SIDE.some(s => stat(path + s));
  if (!sideFiles && !primary && !always) return { file: path, copied: false };
  const hdr = Buffer.alloc(20);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { if (readSync(fd, hdr, 0, 20, 0) !== 20) refuse(); } finally { closeSync(fd); }
  const raw = hdr.readUInt16BE(16), pageSize = raw === 1 ? 65536 : raw, mode = hdr[18], hasJnl = Boolean(stat(path + '-journal')), hasWal = Boolean(stat(path + '-wal')), hasShm = Boolean(stat(path + '-shm'));
  if (hdr.subarray(0, 16).toString() !== 'SQLite format 3\0' || !pow2(pageSize) || hdr[19] !== mode || mode !== 1 && mode !== 2 || mode === 1 && (hasWal || hasShm) || mode === 2 && hasJnl) refuse();
  // Opening even a checkpointed WAL database can create side files. Only open a private copy.
  if (!sideFiles && mode === 1 && !always) return { file: path, copied: false };
  const self = PROCESS_NAMESPACE, tag = self ? `${process.pid}-${self.start}-${self.ns}-${self.boot}` : `${process.pid}-0-0-bt0`;
  const dir = join(dirname(path), `${PREFIX}${tag}-${randomBytes(8).toString('hex')}`), target = join(dir, basename(path));
  mkdirSync(dir, { mode: 0o700 }); dirs.push(dir);
  copyPrivate(path, target); const side = mode === 1 ? hasJnl && '-journal' : hasWal && '-wal';
  if (side) { copyPrivate(path + side, target + side); checkSide(target + side, mode, pageSize); }
  if (snapshot(path) !== snap) refuse();
  return { file: target, copied: true, wal: mode === 2 };
}
function open({ file, copied }) {
  if (!file) return null;
  const db = new Database(file, copied ? { fileMustExist: true, timeout: 0 } : { readonly: true, fileMustExist: true, timeout: 0 });
  try {
    db.exec(copied ? 'BEGIN IMMEDIATE' : 'PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
    if (db.pragma('quick_check', { simple: true }) !== 'ok') refuse();
    return db;
  } catch (error) { db.close(); if (error?.code === 'previous_purchase_open') throw error; refuse(undefined, error); }
}
export const hasCommitmentWork = session => Boolean(session && (session.commitCreatedAt !== undefined || session.commitment ||
  session.signatureCommitmentAttempt || session.commitmentPublishAsked));
function permit(root, intake, explain) {
  const file = join(root, 'seller/sdk-receipts/seller-receipts');
  if (stat(file + '.lock') || stat(file + '.reclaim') || text(file + '.initialized') !== '{"markerVersion":1,"stateFile":"seller-receipts.json"}') refuse();
  const source = text(file + '.json'), record = JSON.parse(source);
  if (JSON.stringify(record) !== source) refuse();
  const { storeVersion, records, permits } = readEvidence(record);
  const { disposition, fulfilment, reason, permitId, ...authorization } = intake;
  const id = sha256Hex('dacs-seller-receipt-record:v1:' + intake.settlementId);
  const { consumed, selected } = records[id];
  explain(consumed.handoff.auditSourceCommitment.signature.value, intake.jobId);
  const verified = fulfilment === 'claim' && reason === 'payment-verified' ||
    fulfilment === 'already-claimed' && ['payment-already-claimed', 'payment-already-consumed'].includes(reason);
  return disposition === 'verified' && verified && storeVersion === 1 && permits[sha256Hex('dacs-seller-receipt-permit:v1:' + permitId)] === id &&
    isValidSellerReceiptClaim(selected) && consumed.permitId === permitId && isSellerFulfilmentHandoff(consumed.handoff) &&
    canonicalize(selected) === canonicalize(consumed.claim) &&
    isValidSellerReceiptClaim(consumed.claim) && consumed.claim.jobId === intake.jobId && canonicalize(consumed.claim.authorization) === canonicalize(authorization);
}
// Before retirement the release kept the original purchase identity in
// peer_jobs. Delivery can finish before the terminal observer records a closure.
function retainedPurchase(transport, jobId, seller, work) {
  const peer = transport.prepare('SELECT context FROM peer_jobs WHERE job = ?').get(jobId);
  const closure = transport.prepare('SELECT state FROM kit_terminal_closures WHERE jobId = ?').get(jobId);
  return (!closure || closure.state === 'finalised') && peer?.context === canonicalize({
    jobId, buyer: work.payerPayingKey, seller, listingPin: work.listingPin, agreementHash: work.agreementHash,
  });
}

// A late report opens no wire attempt. The session keeps the verified report and every payment record.
function recordedLate({ jobId, latePaymentReport: late, nativeEvidenceWork: work }) {
  const { includedAt } = work.intake.settlementIdentity;
  return late?.jobId === jobId && late.txHash === work.txHash && late.payerPayingKey === work.payerPayingKey &&
    Number.isSafeInteger(late.includedBefore) && Number.isSafeInteger(includedAt) && includedAt >= 0 && includedAt < late.includedBefore;
}
// A report can end in progress. The seller's own pass or a late report then finishes the order without a wire answer.
// Returns how many attempts ended that way, or null if one is open or has an answer.
function unansweredAttempts(file, read, operationId) {
  if (stat(file('.done'))) return null;
  let count = 0;
  for (; stat(file('-' + count)); count++) {
    if (!stat(file('-' + count + '.end'))) return null;
    const attempt = read('-' + count), end = read('-' + count + '.end');
    if ([attempt, end].some(row => row.operationId !== operationId || row.attempt !== count) || end.outcome !== null) return null;
  }
  return stat(file('-' + count + '.end')) ? null : count;
}
function delivered(root, seller, session, settlement, explain, { released, twoSided = false }) {
  const { jobId, nativeEvidenceWork: work, deliveryReady: ready } = session;
  const { intake } = work, operationId = wireOperationId({ seller, jobId, path: DACS_SELLER_HTTP_PATHS.payments });
  const file = suffix => join(root, 'wire-journal', 'o-' + operationId + suffix), read = suffix => readEvidence(JSON.parse(text(file(suffix))));
  // Only a two-sided order can be finished here without a wire answer.
  const unanswered = twoSided && !released ? unansweredAttempts(file, read, operationId) : null;
  if (unanswered > 0 || unanswered === 0 && recordedLate(session)) return hasEveryPaymentRecord(session) && finished(root, seller, session, settlement, explain);
  const { attempt, outcome, operationId: id } = read('.done'), end = read('-' + attempt + '.end');
  const body = Buffer.from(outcome.textBytes, 'base64url').toString('utf8');
  const answer = JSON.parse(body), delivery = answer.delivery;
  if (released) {
    if (JSON.stringify(answer) !== body || Buffer.from(body).toString('base64url') !== outcome.textBytes) return false;
    const transactions = released.transport.prepare('SELECT tx, operationId FROM kit_payment_transactions WHERE jobId = ?').all(jobId);
    if (transactions.length !== 1 || transactions[0].tx !== work.txHash || transactions[0].operationId !== operationId) return false;
  }
  return id === operationId && read('-0').operationId === id && end.operationId === id && end.attempt === attempt &&
    canonicalize(end.outcome) === canonicalize(outcome) && outcome.status === 200 && answer.status === 'payment-evidenced' &&
    answer.settlementId === intake.settlementId && answer.evidenceAddress === work.address && answer.evidenceHash === intake.evidenceHash &&
    delivery.contentHash === ready.contentHash && delivery.fulfilmentId === ready.fulfilmentId && delivery.status === session.stage &&
    delivery.evidencePublication !== 'held-readback-only' && finished(root, seller, session, settlement, explain) && (!released || releasedDelivery(session, settlement, answer, released));
}
// What a finished order's own records must show, whether a wire answer or a late report led to them.
function finished(root, seller, session, settlement, explain) {
  const { jobId, nativeEvidenceWork: work, deliveryReady: ready, deliveryEvidenceWork: publication } = session, { intake } = work;
  return intake.jobId === jobId && settlement.job === jobId && !settlement.contested && settlement.claims.length === 1 &&
    settlement.claims[0].jobId === jobId && Number.isSafeInteger(settlement.claims[0].phaseIndex) && permit(root, intake, explain) &&
    /^[a-f0-9]{64}$/.test(work.txHash) && work.txHash === intake.settlementIdentity.txHash.toLowerCase() &&
    work.agreementHash === contentHash(session.agreement) && work.commitmentHash === contentHash(session.commitment.record) &&
    ready.paymentPermitId === intake.permitId && ready.contentHash === ready.anchorReceipt.contentHash &&
    ready.anchorReceipt.writer === seller && (!publication || publication.address === deliveryEvidenceAddress(jobId) && publication.evidenceHash === ready.evidenceHash) &&
    (session.stage === 'delivery-ready' && !publication ||
      session.stage === 'delivered' && publication.receipt.contentHash === ready.evidenceHash && contentHash(ready.evidence) === ready.evidenceHash);
}
// Journal holders require a comparable PID namespace and clock as well as a free lease.
// Only inspect here. The journal owns the fenced replacement of an exited holder.
function journalHolderExited(root, { instance, pid, acquired_at: acquiredAt }) {
  if (!PROCESS_NAMESPACE?.pids || typeof instance !== 'string' || typeof acquiredAt !== 'string') return false;
  const match = /^[a-f0-9]{32}:([1-9]\d{0,14}):([a-f0-9-]{36}):(\d{1,20})\.([a-f0-9-]{36}|bt\d{1,20})\.(\d{1,20})$/.exec(instance);
  if (!match) return false;
  const [, owner, lease, ns, boot, start] = match;
  if (Number(owner) !== pid || ns !== PROCESS_NAMESPACE.ns || boot !== PROCESS_NAMESPACE.boot) return false;
  const now = Date.now();
  if (!Number.isFinite(now) || !(Date.parse(acquiredAt) <= now) || pid === process.pid) return false;
  return leaseHolderState(root, { process: lease, pid, namespace: { ns, boot, start } }) === 'exited';
}
// A signed seller session can outlive the transport snapshot. Older sessions
// first identify themselves when the host saves its commitment proof start.
function sessionMarks(state) {
  const marks = new Map();
  if (!state?.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'seller_jobs'").get()) return marks;
  let reader;
  for (const { job, revision, value } of state.prepare('SELECT job, revision, value FROM seller_jobs').iterate()) {
    let candidate;
    try { candidate = JSON.parse(value)?.payload?.body?.session; } catch { continue; }
    if (!candidate || !Object.hasOwn(candidate, 'twoSidedProfile') && !Object.hasOwn(candidate, 'proofStart')) continue;
    if (!reader) {
      const context = state.prepare("SELECT value FROM seller_meta WHERE key='context'").pluck().get();
      const { seller, listingPin } = JSON.parse(context).payload;
      reader = sellerRecordReader(seller, listingPin);
      reader(context, 'context', 'context');
    }
    const saved = reader(value, 'session', job);
    if (!isCanonicalJobId(job) || saved.revision !== revision || saved.session.jobId !== job ||
        JSON.stringify(JSON.parse(value)) !== value) refuse(job);
    marks.set(job, Object.hasOwn(saved.session, 'twoSidedProfile') ? saved.session.twoSidedProfile : true);
  }
  return marks;
}

export function matchesProfileMark(profile, mark) {
  // A proof-only session or a direct agent without a wire reader has no
  // tuple digest. Require the complete approved tuple on its own job.
  return profile && (mark === true
    ? (profile.revision === 'TP-1' || profile.revision === PHASE1_PROFILE_REVISION) &&
      profile.base === TP1_BASE_REVISION && profile.chainIdentity === TP1_APPROVED_IDENTITY_RECORD.chainIdentity &&
      profile.pinVersion === TP1_APPROVED_IDENTITY_RECORD.pinVersion && canonicalize(profile.modules) === canonicalize(PHASE1_MODULE_VERSIONS) &&
      profile.recordWrites === 'before-agreement/v1'
    : mark === sha256Hex(canonicalize(profile)));
}

// The released wire profile has five fields. Select on this order's own
// module tuple or explicit private revision, before validating that tuple.
function twoSidedProfiles(db, marks) {
  const profiles = new Map();
  if (!db?.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'kit_purchase_profiles'").get()) return profiles;
  for (const { job, profile } of db.prepare('SELECT job, profile FROM kit_purchase_profiles').iterate()) {
    let parsed;
    try { parsed = JSON.parse(profile); }
    catch {
      if (!marks.has(job) && /"modules"\s*:/.test(profile)) refuse(job);
      continue;
    }
    if (!parsed || !Object.hasOwn(parsed, 'modules')) {
      if (!marks.has(job) && (parsed?.revision === PHASE1_PROFILE_REVISION || Object.hasOwn(parsed ?? {}, 'recordWrites'))) refuse(job);
      continue;
    }
    if (!isCanonicalJobId(job) || !isTp1WireProfile(parsed) || parsed.id !== TP1_PROFILE_ID || canonicalize(parsed) !== profile) {
      if (marks.has(job)) continue;
      refuse(job);
    }
    profiles.set(job, parsed);
  }
  return profiles;
}

// The live orders with no saved profile at all. The transport store holds the same ones when it opens.
function ordersWithoutProfile(db) {
  const has = name => Boolean(db?.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
  if (!has('peer_jobs')) return [];
  return db.prepare(`SELECT job FROM peer_jobs WHERE
    ${has('kit_purchase_profiles') ? 'job NOT IN (SELECT job FROM kit_purchase_profiles)' : '1'} AND
    ${has('kit_slot_retirements') ? 'job NOT IN (SELECT job FROM kit_slot_retirements WHERE job_retired = 1)' : '1'}`).pluck().all();
}

// The parts of a session that carry a signature of the seller, each saved as an effect too.
const signedParts = session => [session?.sellerContribution, session?.commitment?.record, session?.nativeEvidenceWork?.evidence, session?.deliveryReady?.evidence];

const OTHER_VERSION = 'it was saved under another base or pin version', UNREADABLE = 'one of its saved records cannot be read';
// The live two-sided orders whose profile names another base or pin version than this seller works with.
function otherVersionOrders(db, profiles) {
  const { pinVersion } = networkIdentityRecord();
  const other = [...profiles].filter(([, profile]) => profile.base !== TP1_BASE_REVISION || profile.pinVersion !== pinVersion);
  if (!other.length || !db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'kit_slot_retirements'").get()) return other.map(([job]) => job);
  const retired = db.prepare('SELECT 1 FROM kit_slot_retirements WHERE job = ? AND job_retired = 1');
  return other.map(([job]) => job).filter(job => !retired.get(job));
}

/** Returns the orders to hold. `onHeld(job, reason)` hears of each order set aside for its version or an unreadable record,
 * and `onHeld(null, id)` of an unreadable record that belongs to no known order. Throws when the seller itself cannot start. */
export function checkSellerStart(root, kept = TP1_PROFILE_REVISIONS, { now = Date.now, path, statePath, readPaymentState, onHeld } = {}) {
  // While TP-1 is the revision new orders get, its open orders continue here. Once a later one is, TP-1 orders end first.
  if (TP1_PROFILE_REVISION !== 'TP-1') kept = kept.filter(rev => rev !== 'TP-1');
  let transport, state; const dirs = [];
  try {
    const transportCopy = restoredCopy(path ?? join(root, 'transport/transport.sqlite'), dirs, true);
    transport = open(transportCopy);
    const stateCopy = restoredCopy(statePath ?? join(root, 'seller/seller-state.sqlite'), dirs, true);
    state = open(stateCopy);
    const marks = sessionMarks(state), profiles = twoSidedProfiles(transport, marks);
    // Phase 0 reopens ordinary stores in DELETE mode. Keep the existing journal
    // restriction for stores that carry two-sided orders.
    if ((transportCopy.wal || stateCopy.wal) && (marks.size || profiles.size)) refuse();
    const held = new Set(), retired = new Set();
    // One order that this version cannot use is held alone. The checks below go on with the others.
    let aside = false;
    const setAside = (job, reason) => { aside = true; held.add(job); profiles.delete(job); retired.delete(job); onHeld?.(job, reason); };
    for (const job of otherVersionOrders(transport, profiles)) setAside(job, OTHER_VERSION);
    for (const [job, mark] of marks) {
      if (held.has(job)) continue;
      const profile = profiles.get(job);
      if (matchesProfileMark(profile, mark)) {
        // A live peer needs its own opening. Direct sessions and retired peers can have neither row.
        try {
          if (transport.prepare('SELECT 1 FROM peer_jobs WHERE job = ?').get(job) &&
              !transport.prepare('SELECT 1 FROM kit_saved_requests WHERE job = ?').get(job)) held.add(job);
        } catch { held.add(job); }
        continue;
      }
      held.add(job);
      profiles.delete(job);
    }
    for (const job of ordersWithoutProfile(transport)) held.add(job);
    // An order set aside leaves the stores to be checked like any other.
    if (!profiles.size && !aside) return held;
    const lock = join(root, 'seller-state.lock');
    if (stat(lock)) { const s = sellerStateHolderState(root, text(lock)); if (s.liveness !== 'this-process' && s.state !== 'exited') refuse(); }
    if (!stat(lock) || !path && !statePath) for (const [name, tables] of [['seller-party-vet', 'meta jobs'], ['seller-payment-evidence', 'journal_meta evidence_creates'],
      ['node2-transport', 'meta records locks'], ['seller-artifacts', 'meta records locks']]) {
      // Read a private copy, so opening a journal never adds a file beside the original.
      const copy = restoredCopy(join(root, name + '.sqlite'), dirs, false, true); if (!copy.file) continue;
      const db = new Database(copy.file, { fileMustExist: true, timeout: 0 });
      try {
        db.exec('BEGIN IMMEDIATE');
        checkTables(db, tables);
        if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') refuse();
        if (tables.includes('locks')) for (const row of db.prepare('SELECT instance, pid, acquired_at FROM locks').iterate()) {
          if (!journalHolderExited(root, row)) refuse();
        }
      } finally { db.close(); }
    }
    checkTables(transport, transportTables); checkTables(state, 'seller_meta seller_locks seller_jobs seller_effects seller_settlements seller_anchors');
    if (!Number.isSafeInteger(now())) refuse();
    const config = transport?.prepare("SELECT value FROM peer_meta WHERE key='config'").get();
    if (config) {
      const binding = JSON.parse(config.value);
      if (canonicalize(binding) !== config.value || readEvidence(binding).storeVersion !== '1') refuse();
    }
    // A remaining profile cannot by itself account for unfinished retired work.
    const locked = new Set();
    const invalid = transport?.prepare(`SELECT job FROM kit_slot_retirements
      WHERE typeof(job_retired) <> 'integer' OR job_retired NOT IN (0, 1)`).all().find(({ job }) => profiles.has(job));
    if (invalid) refuse(invalid.job);
    const retirement = transport?.prepare('SELECT job_retired FROM kit_slot_retirements WHERE job = ?');
    const known = job => retired.has(job) || (retirement?.get(job)?.job_retired === 1 && Boolean(retired.add(job))) || profiles.has(job);
    for (const job of profiles.keys()) known(job);
    const storedProfile = profile => isTp1WireProfile(profile) && profile.id === TP1_PROFILE_ID &&
      (Object.hasOwn(profile, 'modules') || (profile.revision === 'TP-1' && profile.base === TP1_BASE_REVISION &&
        profile.chainIdentity === TP1_APPROVED_IDENTITY_RECORD.chainIdentity && profile.pinVersion === TP1_APPROVED_IDENTITY_RECORD.pinVersion));
    const currentProfile = job => {
      const profile = profiles.get(job);
      return !retired.has(job) && kept.includes(profile?.revision) && storedProfile(profile);
    };
    for (const profile of profiles.values()) {
      if (profile?.revision === 'TP-1' && kept.includes('TP-1') && Object.hasOwn(profile, 'modules')) refuse();
    }
    const hold = job => refuse(job !== undefined && known(job) && retired.has(job) ? job : undefined);
    for (const { job } of state?.prepare('SELECT job FROM seller_locks').all() ?? []) {
      if (!profiles.has(job)) continue;
      if (!known(job) || profiles.has(job) && !currentProfile(job)) hold(job);
      locked.add(job);
    }
    checkPaymentAttempts(transport, known, profiles);
    const unpaidLines = checkUnpaidLines(transport, retired, profiles);
    // An order proven unpaid has ended and does not stop the seller. A payment report without its own refusal holds that order alone.
    const endedUnpaid = job => {
      if (!unpaidLines.has(job)) return false;
      let refused = false;
      try {
        const { seller } = transport.prepare('SELECT seller FROM kit_job_owners WHERE job = ?').get(job);
        refused = retiredReports(transport, job, seller) !== false
          && !transport.prepare('SELECT 1 FROM kit_reservations WHERE jobId = ? AND route = ?').get(job, DACS_SELLER_HTTP_PATHS.payments);
      } catch { /* a report that can't be read proves nothing */ }
      if (!refused) held.add(job);
      return true;
    };
    const sessions = new Map(), settlements = new Map(), effects = new Set(), signatures = new Set();
    const owners = new Map();
    const explain = (signature, job) => {
      const owner = owners.get(signature);
      if (owner !== undefined && owner !== job || !known(job)) hold(job);
      // Phase 0 saved a signature without its job. The signed record of an order with its profile accounts for it.
      if (!currentProfile(job) || owner === undefined && !Object.hasOwn(profiles.get(job), 'modules')) signatures.delete(signature);
    };
    if (state) {
      const context = state.prepare("SELECT value FROM seller_meta WHERE key='context'").get().value;
      const { seller, listingPin } = JSON.parse(context).payload;
      const reader = sellerRecordReader(seller, listingPin); reader(context, 'context', 'context');
      const verified = (value, kind, id, job) => { try { return reader(value, kind, id); } catch { hold(job); } };
      const releasedSignatures = new Map(), lost = [], present = new Set();
      const unnamedSignatures = new Set();
      const jobs = new Set([...profiles.keys(), ...held, ...state.prepare('SELECT job FROM seller_jobs').pluck().all()]);
      for (const { id, value } of state.prepare('SELECT * FROM seller_effects').all()) {
        // Unlike the other tables, effects have no separate job column.
        // Use the hint only for selection. Authenticate before using any fact.
        let job, effect;
        try { job = JSON.parse(value).payload.body.jobId; }
        // Cut text can still name its order. Without a name the sessions below show which order misses it.
        catch { job = [...jobs].find(known => String(value).includes(JSON.stringify(known))); }
        if (!profiles.has(job) && jobs.has(job)) continue;
        try { effect = reader(value, 'effect', id); }
        catch { if (jobs.has(job)) setAside(job, UNREADABLE); else lost.push(id); continue; }
        // Only a record that was read counts as present.
        present.add(effect.signature);
        if (effect.kind === 'signature' && effect.jobId === undefined && typeof effect.signature === 'string') unnamedSignatures.add(effect.signature);
        if (!profiles.has(job)) continue;
        const { kind, jobId, pending, state, bytesHash, signature } = effect;
        if (kind === 'signature') {
          if (jobId !== undefined && !known(jobId) || id !== 'signature:' + bytesHash || !/^[a-f0-9]{64}$/.test(bytesHash)) refuse();
          const retained = currentProfile(jobId);
          if (retained && state === 'intent' && signature === undefined) continue;
          if (state !== 'complete' || typeof signature !== 'string' || !/^[\w-]{86}$/.test(signature) || owners.has(signature)) hold(jobId);
          owners.set(signature, jobId);
          if (Object.keys(effect).sort().join() === 'bytesHash,kind,signature,state') releasedSignatures.set(signature, bytesHash);
          if (!retained) signatures.add(signature);
        } else if (!known(jobId) || id.startsWith('signature-buyer:') !== (kind === 'signature-buyer')) refuse();
        else if (kind !== 'signature-buyer') effects.add(jobId);
        else if (pending !== false && !currentProfile(jobId)) hold(jobId);
      }
      for (const { job, revision, value } of state.prepare('SELECT * FROM seller_jobs').all()) {
        if (!profiles.has(job)) continue;
        const saved = verified(value, 'session', job, job);
        if (!known(job) || JSON.stringify(JSON.parse(value)) !== value || saved.revision !== revision || saved.session.jobId !== job) hold(job);
        if (currentProfile(job) && profiles.get(job).revision === 'TP-1' && !sessionStages.has(saved.session.stage)) hold(job);
        sessions.set(job, saved.session);
      }
      if (lost.length) {
        let missing = 0;
        for (const [job, session] of sessions) {
          const count = signedParts(session).filter(part => part?.signature?.value !== undefined && !present.has(part.signature.value)).length;
          if (count) { missing += count; setAside(job, UNREADABLE); }
        }
        if (lost.length > missing) for (const id of lost) onHeld?.(null, id);
      }
      for (const { address, job, value } of state.prepare('SELECT * FROM seller_anchors').all()) {
        if (!profiles.has(job)) continue;
        const anchor = verified(value, 'anchor', address, job);
        explain(anchor.writerSignature, job);
        if (anchor.logicalAddress !== address || anchor.jobId !== job || (anchor.state !== 'complete' || !sessions.get(job)?.nativeEvidenceWork && !unpaidLines.has(job)) && !currentProfile(job)) hold(job);
      }
      for (const { job, id, value } of state.prepare('SELECT * FROM seller_settlements').all()) {
        if (!profiles.has(job)) continue;
        if (sessions.get(job)?.nativeEvidenceWork?.intake?.settlementId !== id && !currentProfile(job)) hold(job);
        settlements.set(job, verified(value, 'settlement', id, job));
      }
      const checkJob = (job, profile) => {
        const isRetired = retired.has(job), session = sessions.get(job);
        if (!isCanonicalJobId(job) || !isRetired && !storedProfile(profile)) refuse();
        const work = session?.nativeEvidenceWork;
        const missingFlow = work && (typeof work.deliveryFirst !== 'boolean' || typeof work.deliveryEvidenceRequired !== 'boolean');
        // The released host kept the committed purchase's five-field profile
        // after removing its peer job. Neither absent flow flag is evidence.
        const stored = profiles.get(job);
        const closure = isRetired ? transport.prepare('SELECT state FROM kit_terminal_closures WHERE jobId = ?').get(job)?.state : 'finalised';
        const released = missingFlow && storedProfile(stored) && stored.revision === 'TP-1' &&
          !Object.hasOwn(stored, 'modules') && closure === 'finalised' && settlements.has(job) &&
          (isRetired || retainedPurchase(transport, job, seller, work)) &&
          delivered(root, seller, session, settlements.get(job), explain,
            { released: { seller, listingPin, signatures: releasedSignatures, transport } });
        if (missingFlow && !released) refuse(job);
        const recorded = released || (isRetired && work && hasEveryPaymentRecord(session));
        // A transport reopening an unfinished payment after retirement needs its payment reader.
        if (isRetired && path && readPaymentState === null && work && !recorded) refuse(job);
        if (released || currentProfile(job) || (closure === 'finalised' && work &&
            (!isRetired || (settlements.has(job) && recorded)) && delivered(root, seller, session, settlements.get(job), explain,
              { twoSided: marks.has(job) || Object.hasOwn(stored ?? {}, 'modules') }))) {
          for (const part of signedParts(session)) {
            const signature = part?.signature?.value;
            // An unnamed Phase 0 signature can stay unless this kept session needs it.
            if (unnamedSignatures.has(signature) && !owners.has(signature) && currentProfile(job)) hold(job);
            explain(signature, job);
          }
          return;
        }
        if (isRetired && closure !== undefined && !locked.has(job) && !effects.has(job)
            && !(session?.payment || session?.paymentWork || work || session?.deliveryReady) && endedUnpaid(job)) {
          for (const part of signedParts(session)) explain(part?.signature?.value, job);
          return;
        }
        if (locked.has(job) || effects.has(job) || hasCommitmentWork(session) || session && (!session.buyerBundle || session.stage !== 'proposed' || session.payment || session.paymentWork ||
            session.nativeEvidenceWork || session.deliveryReady) || transport.prepare('SELECT 1 FROM kit_payment_transactions WHERE jobId=? UNION ALL SELECT 1 FROM kit_reservations WHERE jobId=? AND route=?').get(job, job, DACS_SELLER_HTTP_PATHS.payments)) refuse();
        // An unpaid purchase was retired with its closure, and its signed proposal is the only signature it may leave.
        if (!isRetired || closure === undefined || transport.prepare(`SELECT 1 FROM kit_reservations
          WHERE jobId = ? AND route IN (?, ?) AND state = 'completed'`).get(job, DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.commitmentSignature)) refuse();
        if (isRetired) explain(session?.sellerContribution?.signature?.value, job);
      };
      for (const [job, profile] of profiles) if (!retired.has(job)) checkJob(job, profile);
      // A record of a retired job that is missing or can't be read refuses with the job's name.
      for (const job of retired) try { checkJob(job); } catch (error) { refuse(job, error?.code === 'previous_purchase_open' ? error.cause : error); }
      for (const signature of signatures) if (profiles.has(owners.get(signature))) hold(owners.get(signature));
    } else {
      for (const job of retired) {
        if (endedUnpaid(job)) continue;
        if (!closedTransportJob(transport, job, profiles.get(job))) refuse(job);
        if (transport.prepare(`SELECT 1 FROM kit_payment_transactions WHERE jobId=?
          UNION ALL SELECT 1 FROM kit_reservations WHERE jobId=? AND route=?`).get(job, job, DACS_SELLER_HTTP_PATHS.payments)) refuse(job);
      }
      for (const [job, profile] of profiles) if (!isCanonicalJobId(job) || !storedProfile(profile) || !kept.includes(profile.revision)) refuse();
    }
    return held;
  } catch (error) { if (error?.code === 'previous_purchase_open') throw error; refuse(undefined, error); }
  finally { state?.close(); transport?.close(); for (const d of dirs) try { rmSync(d, { recursive: true, force: true }); } catch { /* keep check answer */ } }
}

// What only two-sided orders leave in the stored bytes: the profile's own members and the marks of the seller's session.
const TWO_SIDED_MARKS = ['"modules":', '"recordWrites":', '"twoSidedProfile":', '"proofStart":'];

/** `checkSellerStart` for the lock and the seller's commands. An ordinary seller goes on as before this check was made: a store that
 * can't be checked stops it only if two-sided orders are in it. */
export function checkStoredOrders(root, kept, options) {
  try { return checkSellerStart(root, kept, options); } catch (error) {
    if (error?.code !== 'previous_purchase_open' || TP1_PROFILE_REVISION === PHASE1_PROFILE_REVISION) throw error;
    for (const name of ['transport/transport.sqlite', 'transport/transport.sqlite-wal', 'seller/seller-state.sqlite', 'seller/seller-state.sqlite-wal']) {
      let bytes = null;
      try { bytes = readFileSync(join(root, name)); } catch (readError) { if (readError?.code !== 'ENOENT') throw error; }
      if (TWO_SIDED_MARKS.some(mark => bytes?.includes(mark))) throw error;
    }
    return new Set();
  }
}
