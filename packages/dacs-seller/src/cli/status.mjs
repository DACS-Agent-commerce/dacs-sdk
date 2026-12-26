// `dacs-seller status`: the operator's read-only view of a seller data directory. It shows the operation guard, the KILL file,
// the recorded suspensions, the state lock's holder, the end of the package's deployment record, the pending approval asks, the
// reported payments a person has to check and the write that holds the wallet.
// The suspensions come from the suspension store's own report; every other file and directory it reads is bounded before it is
// parsed. A source over its bound shows as incomplete and an unreadable one as unreadable, never as healthy.
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { domainLinkNotices } from '@kynesyslabs/dacs';
import { suspensionState } from '../dacs/operation-suspension.mjs';
import { PAYMENTS_PER_ORDER, PAYMENTS_TO_CHECK_DIRECTORY, parsePaymentsToCheck } from '../dacs/payments-to-check.mjs';
import { packagedDeploymentRecordEnd } from '../devnet-demo/deployment-qualification.mjs';
import { SELLER_STATE_LOCK_FILE, sellerStateHolderState } from '../devnet-demo/seller-state-lock.mjs';
import { kitOperationAdmitted } from '../kit-operation-guard.mjs';
import { killState } from '../kill-switch.mjs';
import { readBoundSellerConfig } from './config.mjs';
import { readHeldWrite } from './held-write-report.mjs';
import { readListingPublication } from './listing-publication-record.mjs';
import { STATUS_ROW_LIMIT, readBoundedDirectory, readBoundedFile } from './report-limits.mjs';

const PUBLISHED_STAGE = 5, DOMAIN = 'domain:';
const INCOMPLETE = 'incomplete{report_limit_exceeded}';
// A stored string prints bare only in this form; anything else prints JSON-escaped, so it cannot forge a line or a terminal code.
const BARE_TEXT = /^[A-Za-z0-9._:/-]{1,128}$/;
// Characters JSON leaves raw that a terminal may still act on: DEL, the C1 controls and the Unicode line and paragraph separators.
const rawControl = (code) => (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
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

const escapeRawControls = (json) => [...json].map((character) => {
  const code = character.charCodeAt(0);
  return rawControl(code) ? `\\u${code.toString(16).padStart(4, '0')}` : character;
}).join('');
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
  for (const entry of listed.entries) {
    if (entry.kind === 'file' && PAYMENT_TEMPORARY_NAME.test(entry.name)) continue;
    const read = await readBoundedFile(join(directory, entry.name));
    // Removed since the listing: the order's payment is verified.
    if (read.state === 'missing') continue;
    if (read.state !== 'ok') return boundedFailure(name, read);
    const record = parsePaymentsToCheck(read.bytes, entry.name);
    if (record === null) return [header(name, unreadable('record-invalid'))];
    payments.push(...record.payments.map((payment) => ({ ...payment, jobId: record.jobId, orderFull: record.payments.length === PAYMENTS_PER_ORDER })));
  }
  payments.sort((left, right) => left.firstSeenAt - right.firstSeenAt);
  return listSection(name, payments.slice(0, STATUS_ROW_LIMIT).map((payment) => paymentRow(payment, now)), payments.length);
}

async function walletSection(dataDirectory, now) {
  const { state, write } = await readHeldWrite(dataDirectory);
  return [header('wallet', state, write === undefined ? [] : [['write', text(write.hash)], ['kind', text(write.kind)], ['number', integer(write.nonce)],
    ['tries', integer(write.tries)], ['last-try', ageOf(now, write.lastTryAt)], ['reason', text(write.reason)]])];
}

/**
 * The domain links in the published Listing of seller.json's listingId, from the claims stored with it: `{ host, date, notice }` each.
 * Empty when nothing is published or the Listing shows no domain. Throws readListingPublication's refusals.
 */
export async function domainLinks(dataDirectory, { listing }, now) {
  const stages = listing?.listingId == null ? [] : await readListingPublication(dataDirectory, listing.listingId);
  const claims = stages.find(({ stage }) => stage === PUBLISHED_STAGE)?.listing.seller.identity.claims ?? [];
  return claims.filter(({ ref }) => ref.startsWith(DOMAIN)).map(({ ref, metadata }) => {
    const host = ref.slice(DOMAIN.length), at = metadata?.demosGcrDomain?.recordedAt;
    const recordedAt = Number.isSafeInteger(at) && at >= 0 && !Number.isNaN(new Date(at).getTime()) ? at : null;
    const date = recordedAt === null ? 'unknown' : new Date(recordedAt).toISOString().slice(0, 10);
    const [notice] = domainLinkNotices([{ host, recordedAt }], now);
    return { host, date, notice };
  });
}

async function domainSection(dataDirectory, config, now) {
  const links = await domainLinks(dataDirectory, config, now);
  if (!links.length) return [header('domain-links', 'none')];
  return listSection('domain-links', links.map(({ host, date, notice }) => [host, date, notice].filter(Boolean).join(' ')));
}

// A section whose source throws despite its contract shows unreadable, and the other sections still print.
async function section(name, produce) {
  try { return await produce(); } catch (error) {
    return [header(name, unreadable(typeof error?.code === 'string' && ERROR_CODE.test(error.code) ? error.code : 'report_failed'))];
  }
}

/**
 * Prints the seller's state in `dataDirectory` (canonical) to `stdout` in one write: the `guard`, `kill`, `suspensions`, `lock`,
 * `deployment-record`, `approvals`, `payments-to-check`, `domain-links` and `wallet` sections, each a header `<name>: <state>` and, for a complete list, at most
 * STATUS_ROW_LIMIT rows and an `... and <n> more` count. The `wallet` section is one line: `free`, `held` with the write that
 * holds the wallet, or `closed` while no seller has the wallet journals open (readHeldWrite). A source over its bound shows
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
    section('payments-to-check', () => paymentsSection(dataDirectory, now)),
    section('domain-links', () => domainSection(dataDirectory, config, now)),
    section('wallet', () => walletSection(dataDirectory, now)),
  ]);
  stdout.write(`${sections.flat().join('\n')}\n`);
}
