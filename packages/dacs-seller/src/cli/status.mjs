// `dacs-seller status`: the operator's read-only view of a seller data directory. It shows the operation guard, the KILL file,
// the recorded suspensions, the state lock's holder, the end of the package's deployment record, the pending approval asks, the
// reported payments a person has to check, profile holds, domain link dates and warnings, and the write that holds the wallet.
// The suspensions come from the suspension store's own report; every other file and directory it reads is bounded before it is
// parsed. A source over its bound shows as incomplete and an unreadable one as unreadable, never as healthy.
import { lstat } from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import { isCanonicalJobId } from '@kynesyslabs/dacs';
import Database from 'better-sqlite3';
import { isPrivateDirectory } from '../private-directory.mjs';
import { join } from 'node:path';
import { admitRawJson, domainLinkNotices } from '@kynesyslabs/dacs';
import { LISTING_WITHOUT_NONCE } from '../dacs/listing.mjs';
import { suspensionState } from '../dacs/operation-suspension.mjs';
import { PAYMENTS_PER_ORDER, PAYMENTS_TO_CHECK_DIRECTORY, parsePaymentsToCheck } from '../dacs/payments-to-check.mjs';
import { packagedDeploymentRecordEnd } from '../devnet-demo/deployment-qualification.mjs';
import { SELLER_STATE_LOCK_FILE, sellerStateHolderState } from '../devnet-demo/seller-state-lock.mjs';
import { kitOperationAdmitted } from '../kit-operation-guard.mjs';
import { killState } from '../kill-switch.mjs';
import { SELLER_APPROVAL_LEDGER_FILE, readBoundSellerConfig } from './config.mjs';
import { readHeldWrite } from './held-write-report.mjs';
import { readListingPublication } from './listing-publication-record.mjs';
import { REPORT_DIRECTORY_MAX_ENTRIES, STATUS_ROW_LIMIT, escapeRawControls, readBoundedDirectory, readBoundedFile } from './report-limits.mjs';

const PUBLISHED_STAGE = 5, DOMAIN = 'domain:';
const INCOMPLETE = 'incomplete{report_limit_exceeded}';
// A stored string prints bare only in this form; anything else prints JSON-escaped, so it cannot forge a line or a terminal code.
const BARE_TEXT = /^[A-Za-z0-9._:/-]{1,128}$/;
// Characters JSON leaves raw that a terminal may still act on: DEL, the C1 controls and the Unicode line and paragraph separators.
const ERROR_CODE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
// The suspension problems that make the section unreadable, in the order the first found is named.
const UNREADABLE_SUSPENSION_PROBLEMS = ['root-unreadable', 'foreign-entry', 'lane-unreadable', 'lane-invalid', 'sync-failed'];
const KNOWN_SUSPENSION_PROBLEMS = new Set([null, 'entry-limit', 'lane-full', ...UNREADABLE_SUSPENSION_PROBLEMS]);
// Pending approval asks: `<lowercase v4 uuid>.json`, and the synced temporary a publication in flight or a crash leaves beside it.
const UUID_V4 = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const ASK_NAME = new RegExp(`^(${UUID_V4})\\.json$`);
const ASK_TEMPORARY_NAME = new RegExp(`^${UUID_V4}\\.json\\.\\d+\\.[0-9a-f]{12}\\.tmp$`);
const PENDING_ASKS = ['approvals', 'pending'];
// Payments to check: one record per order, and the synced temporary a write in flight or a crash leaves beside it.
const PAYMENT_RECORDS = ['seller', PAYMENTS_TO_CHECK_DIRECTORY];
const PAYMENT_TEMPORARY_NAME = /^[0-9a-f]{64}\.json\.\d+\.[0-9a-f]{12}\.tmp$/;

const text = (value) => (typeof value === 'string' && BARE_TEXT.test(value) ? value : escapeRawControls(JSON.stringify(value) ?? 'unknown'));
const integer = (value) => (Number.isSafeInteger(value) ? String(value) : 'unknown');
const ageOf = (now, at) => (Number.isSafeInteger(at) ? `${Math.floor(Math.max(0, now - at) / 1000)}s` : 'unknown');
const unreadable = (cause) => `unreadable{${text(cause)}}`;
const header = (name, state, fields = []) => `${name}: ${state}${fields.map(([field, value]) => ` ${field}=${value}`).join('')}`;
// A failed bounded read: its header only, so nothing in it can read as complete.
const boundedFailure = (name, read) => [header(name, read.state === 'incomplete' ? INCOMPLETE : unreadable(read.cause))];

// A complete list: the `ok` header, at most STATUS_ROW_LIMIT of `rows` (or `none`), and the count of the rest of `total`.
function listSection(name, rows, total = rows.length) {
  const shown = rows.slice(0, STATUS_ROW_LIMIT);
  const lines = [header(name, 'ok'), ...(shown.length === 0 ? ['none'] : shown).map((row) => `  ${row}`)];
  if (total > shown.length) lines.push(`  ... and ${total - shown.length} more`);
  return lines;
}

function profileHoldsSection(dataDirectory) {
  const name = 'profile-holds', directory = join(dataDirectory, 'transport'), path = join(directory, 'transport.sqlite');
  if (!lstatSync(directory, { throwIfNoEntry: false })) return listSection(name, []);
  if (!isPrivateDirectory(directory)) return [header(name, unreadable('directory-invalid'))];
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return listSection(name, []);
  if (!file.isFile()) return [header(name, unreadable('file-invalid'))];
  const db = new Database(path, { readonly: true, fileMustExist: true, timeout: 1000 });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kit_profile_holds'").get()) return listSection(name, []);
    const rows = db.prepare('SELECT substr(job, 1, 27) AS job FROM kit_profile_holds ORDER BY rowid LIMIT ?').all(REPORT_DIRECTORY_MAX_ENTRIES + 1);
    if (rows.length > REPORT_DIRECTORY_MAX_ENTRIES) return [header(name, INCOMPLETE)];
    if (rows.some(({ job }) => !isCanonicalJobId(job))) return [header(name, unreadable('record-invalid'))];
    return listSection(name, rows.map(({ job }) => `${job} PROFILE-JOB-HELD`));
  } finally { db.close(); }
}

function killSection(dataDirectory) {
  const { present, cause, fsCode } = killState(dataDirectory);
  return [header('kill', present ? `present{${[cause, fsCode].filter((part) => part !== null).map(text).join(',')}}` : 'absent')];
}

// The section's state comes from the items of the suspension store's own report, whose bounds and lane reader it keeps, before any
// row is printed, so no unavailable or unsynced item is under `ok`.
async function suspensionsSection(dataDirectory) {
  const items = await suspensionState(dataDirectory);
  if (items.some((item) => item.problem === 'entry-limit')) return [header('suspensions', INCOMPLETE)];
  const problem = UNREADABLE_SUSPENSION_PROBLEMS.find((code) => items.some((item) => item.problem === code));
  if (problem !== undefined) return [header('suspensions', unreadable(problem))];
  if (items.some((item) => item.state === 'unavailable' || !KNOWN_SUSPENSION_PROBLEMS.has(item.problem))) return [header('suspensions', unreadable('report_failed'))];
  return listSection('suspensions', items.map((item) => [text(item.operationId), text(item.state), `cause=${text(item.cause)}`, `boundary=${text(item.boundary)}`,
    `acknowledged=${item.acknowledged ? 'yes' : 'no'}`, ...(item.problem === null ? [] : [`problem=${text(item.problem)}`])].join(' ')));
}

async function lockSection(dataDirectory, now) {
  const read = await readBoundedFile(join(dataDirectory, SELLER_STATE_LOCK_FILE));
  if (read.state !== 'ok' && read.state !== 'missing') return boundedFailure('lock', read);
  const { state, liveness, holder } = sellerStateHolderState(dataDirectory, read.state === 'ok' ? read.bytes.toString('utf8') : null);
  if (state === 'absent') return [header('lock', 'absent')];
  const fields = holder === null ? [] : [['host', text(holder.host)], ['pid', integer(holder.pid)], ['age', ageOf(now, holder.acquiredAt)]];
  return [header('lock', state, [...fields, ['liveness', text(liveness)]])];
}

// The end of the package's deployment record. Past it the seller writes nothing on chain, so the row says what happens to paid orders.
async function deploymentRecordSection(now) {
  const end = await packagedDeploymentRecordEnd(), fields = [['ends', text(new Date(end).toISOString())]];
  if (now <= end) return [header('deployment-record', 'ok', fields)];
  return [header('deployment-record', 'ended', fields), "  Paid orders that are not delivered yet are kept and wait for this seller's update."
    + ' Install the newer release and run start again. Buyers do not pay again.'];
}

// One ask row; its age is the entry's modification time, read without opening it.
async function askRow(directory, name, now) {
  let age = 'unknown';
  try { age = ageOf(now, Math.floor((await lstat(join(directory, name))).mtimeMs)); } catch { /* the age stays unknown */ }
  return `ask ${ASK_NAME.exec(name)[1]} age=${age}`;
}

async function approvalsSection(dataDirectory, now) {
  const directory = join(dataDirectory, ...PENDING_ASKS);
  const read = await readBoundedDirectory(directory);
  if (read.state === 'missing') return listSection('approvals', []);
  if (read.state !== 'ok') return boundedFailure('approvals', read);
  const files = read.entries.filter((entry) => entry.kind === 'file');
  const asks = files.filter((entry) => ASK_NAME.test(entry.name));
  const temporaries = files.filter((entry) => ASK_TEMPORARY_NAME.test(entry.name));
  if (asks.length + temporaries.length !== read.entries.length) return [header('approvals', unreadable('foreign-entry'))];
  const rows = await Promise.all(asks.slice(0, STATUS_ROW_LIMIT).map((entry) => askRow(directory, entry.name, now)));
  return listSection('approvals', rows, asks.length);
}

const paymentRow = (payment, now) => [`order ${payment.jobId}`, `tx=${payment.txHash}`, `code=${payment.code}`, `first-seen=${ageOf(now, payment.firstSeenAt)}`,
  `last-seen=${ageOf(now, payment.lastSeenAt)}`, ...(payment.orderFull ? ['order-limit-reached'] : [])].join(' ');

// The payments of every order's record, oldest first. A record that is not valid, or an entry that is none, makes the section unreadable.
async function paymentsSection(dataDirectory, now) {
  const name = 'payments-to-check', directory = join(dataDirectory, ...PAYMENT_RECORDS);
  const listed = await readBoundedDirectory(directory);
  if (listed.state === 'missing') return listSection(name, []);
  if (listed.state !== 'ok') return boundedFailure(name, listed);
  const payments = [];
  let failure;
  for (const entry of listed.entries) {
    if (entry.kind === 'file' && PAYMENT_TEMPORARY_NAME.test(entry.name)) continue;
    const read = await readBoundedFile(join(directory, entry.name));
    // Removed since the listing: the order's payment is verified.
    if (read.state === 'missing') continue;
    if (read.state !== 'ok') { failure ??= boundedFailure(name, read); continue; }
    const record = parsePaymentsToCheck(read.bytes, entry.name);
    if (record === null) { failure ??= [header(name, unreadable('record-invalid'))]; continue; }
    payments.push(...record.payments.map((payment) => ({ ...payment, jobId: record.jobId, orderFull: record.payments.length === PAYMENTS_PER_ORDER })));
  }
  payments.sort((left, right) => left.firstSeenAt - right.firstSeenAt);
  const lines = listSection(name, payments.slice(0, STATUS_ROW_LIMIT).map((payment) => paymentRow(payment, now)), payments.length);
  return failure ? failure.concat(payments.length ? lines.slice(1) : []) : lines;
}
export const paymentReviewLines = (dataDirectory, now) => section('payments-to-check', () => paymentsSection(dataDirectory, now));

async function walletSection(dataDirectory, now) {
  const { state, write, paymentWait, orderReviews } = await readHeldWrite(dataDirectory);
  const lines = [header('wallet', state, write === undefined ? [] : [['write', text(write.hash)], ['kind', text(write.kind)], ['number', integer(write.nonce)],
    ['tries', integer(write.tries)], ['last-try', ageOf(now, write.lastTryAt)], ['reason', text(write.reason)],
    ...(paymentWait ? [['waiting-order', text(paymentWait.jobId)]] : [])])];
  if (!orderReviews) return lines;
  const { ledger, rows, total } = orderReviews;
  lines.push(ledger ? `${boundedFailure('orders-to-review', ledger)[0]} source=${SELLER_APPROVAL_LEDGER_FILE}`
    : header('orders-to-review', 'held'));
  for (const { jobId, kind, hash, reason } of rows) {
    lines.push(`  order ${text(jobId)} kind=${text(kind)} write=${text(hash)} ${reason} Check the seller's node and wallet. Do not request another payment.`);
  }
  if (total > rows.length) lines.push(`  ... and ${total - rows.length} more`);
  return lines;
}

const readDomainFile = dataDirectory => readBoundedFile(join(dataDirectory, 'domain-links.json'));

// The links the two-sided seller's daily check last saved.
function checkedLinks(read) {
  if (read.state === 'missing') return [];
  if (read.state !== 'ok') throw new Error('domain links unavailable');
  return admitRawJson(read.bytes).map(({ host, recordedAt }) => {
    if (recordedAt !== null && (!Number.isSafeInteger(recordedAt) || recordedAt < 0)) throw new TypeError('invalid link time');
    return { host, recordedAt };
  });
}

async function publishedLinks(dataDirectory, { listing }) {
  const stages = listing?.listingId == null ? [] : await readListingPublication(dataDirectory, listing.listingId);
  const claims = stages.find(({ stage }) => stage === PUBLISHED_STAGE)?.listing.seller.identity.claims ?? [];
  return claims.filter(({ ref }) => ref.startsWith(DOMAIN)).map(({ ref, metadata }) => {
    const at = metadata?.demosGcrDomain?.recordedAt;
    return { host: ref.slice(DOMAIN.length), recordedAt: Number.isSafeInteger(at) && at >= 0 && !Number.isNaN(new Date(at).getTime()) ? at : null };
  });
}

async function domainRows(dataDirectory, config, read, now) {
  const links = [...await publishedLinks(dataDirectory, config), ...checkedLinks(read)];
  return links.filter((link, i) => links.findIndex(({ host, recordedAt }) => host === link.host && recordedAt === link.recordedAt) === i).map(({ host, recordedAt }) => {
    const time = recordedAt === null ? null : new Date(recordedAt);
    const date = time && Number.isFinite(time.getTime()) ? time.toISOString().slice(0, 10) : 'unknown';
    const [notice] = domainLinkNotices([{ host, recordedAt }], now);
    return { host, date, notice };
  });
}

/**
 * The domain links in the published Listing of seller.json's listingId, from the claims stored with it, and those the two-sided seller's
 * daily check saved: `{ host, date, notice }` each, a link with the same date once. Empty when neither shows a domain. Throws
 * readListingPublication's refusals, and for a saved list that cannot be read.
 */
export async function domainLinks(dataDirectory, config, now) {
  return domainRows(dataDirectory, config, await readDomainFile(dataDirectory), now);
}

async function domainSection(dataDirectory, config, now) {
  const read = await readDomainFile(dataDirectory);
  if (read.state === 'incomplete') return boundedFailure('domain-links', read);
  const links = await domainRows(dataDirectory, config, read, now);
  if (!links.length) return [header('domain-links', 'none')];
  return listSection('domain-links', links.map(({ host, date, notice }) => [host, date, notice].filter(Boolean).join(' ')));
}

async function talksSection(dataDirectory, now, config) {
  // Without the talk group only saved talks are shown, and a seller that has none loads no talk code.
  if (!config.negotiation && (await readBoundedDirectory(join(dataDirectory, 'seller', 'negotiation'))).state === 'missing') return [];
  const report = await (await import('./talk-approvals.mjs')).talkReport(dataDirectory, now, config);
  if (report.state !== 'ok') return boundedFailure('talks', report);
  const { open, questions, held, entries } = report;
  const limit = integer(config.negotiation?.maxOpenTalks);
  const lines = listSection('talks', entries.slice(0, STATUS_ROW_LIMIT).map(row => escapeRawControls(JSON.stringify(row))), entries.length);
  lines[0] = header('talks', 'ok', [['open', open], ['questions', questions], ['held', held], ['places', open + ' of ' + limit]]);
  return lines;
}

// A section whose source throws despite its contract shows unreadable, and the other sections still print.
async function section(name, produce) {
  try { return await produce(); } catch (error) {
    return [header(name, unreadable(typeof error?.code === 'string' && ERROR_CODE.test(error.code) ? error.code : 'report_failed'))];
  }
}

// An ordinary seller's report has a section of two-sided orders or domain links only when saved rows are there. A source that is
// missing, empty or can't be opened adds no line to it.
async function shownSection(name, produce) {
  const lines = await section(name, produce);
  const rows = lines[1] !== '  none' && [header(name, 'ok'), header(name, INCOMPLETE), header(name, unreadable('record-invalid'))].includes(lines[0]);
  return LISTING_WITHOUT_NONCE || rows ? lines : [];
}

/**
 * Prints the seller's state in `dataDirectory` (canonical) to `stdout` in one write: the `guard`, `kill`, `suspensions`, `lock`,
 * `deployment-record`, `approvals`, `talks`, `profile-holds`, `payments-to-check`, `domain-links` and `wallet` sections, each a header `<name>: <state>` and, for a complete list, at most
 * STATUS_ROW_LIMIT rows and an `... and <n> more` count. `talks` stands only for a seller of price talks. An ordinary seller's `profile-holds` and `domain-links` stand only with something to show. The `wallet` section is one line: `free`, `held` with the write that
 * holds the wallet, or `closed` while no seller has the wallet journals open (readHeldWrite). The optional orders-to-review
 * section keeps proven delivery ends visible even when the approval ledger is unreadable. A source over its bound shows
 * `incomplete{report_limit_exceeded}` and one that cannot be read `unreadable{<cause>}`, with no rows. It reads only: it creates no file, opens nothing for writing, takes no lock, makes no
 * network call and prints nothing from seller.json or the key. Rejects with readBoundSellerConfig's refusals before anything else
 * is read: seller_config_invalid, seller_config_directory_mismatch and seller_data_directory_unavailable (ENOENT before init).
 */
export async function runStatus({ dataDirectory, stdout }) {
  const config = await readBoundSellerConfig(dataDirectory);
  const now = Date.now();
  const sections = await Promise.all([
    section('guard', () => [header('guard', kitOperationAdmitted() ? 'on' : 'off')]),
    section('kill', () => killSection(dataDirectory)),
    section('suspensions', () => suspensionsSection(dataDirectory)),
    section('lock', () => lockSection(dataDirectory, now)),
    section('deployment-record', () => deploymentRecordSection(now)),
    section('approvals', () => approvalsSection(dataDirectory, now)),
    section('talks', () => talksSection(dataDirectory, now, config)),
    shownSection('profile-holds', () => profileHoldsSection(dataDirectory)),
    paymentReviewLines(dataDirectory, now),
    shownSection('domain-links', () => domainSection(dataDirectory, config, now)),
    section('wallet', () => walletSection(dataDirectory, now)),
  ]);
  stdout.write(`${sections.flat().join('\n')}\n`);
}
