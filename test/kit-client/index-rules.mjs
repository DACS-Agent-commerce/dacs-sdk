// The flip protocol's rules for harness-index.json (K12 section 1), as a check over an index value so the meta-test can also run it on synthetic indexes.
import { canonicalize, contentHash } from '@kynesyslabs/dacs';
import { isRecord } from '../../packages/dacs-client/src/dacs/chain.mjs';
import { deliverableAddress } from '../../packages/dacs-client/src/dacs/purchase-protocol.mjs';
import { isDevnetPurchasedReport } from '../../packages/dacs-client/src/devnet-demo/deliverable.mjs';
import { isRecord } from '../../packages/dacs-client/src/dacs/chain.mjs';

const PR_ID = /^P\d+(?:[a-z]+\d*)*$/;
export const CASE_IDS = ['K12-H1', 'K12-H2', 'K12-H3', 'K12-H4-wire', 'K12-H4-host', 'K12-H5', 'K12-H6a', 'K12-H6b', 'K12-H7'];
const ENTRY_MEMBERS = ['id', 'today', 'target', 'owner', 'flippedBy'];
const CURRENT_MEMBERS = ['step', 'code', 'failureClass', 'layer', 'counters', 'updatedBy'];
const H7 = 'K12-H7';
// The positive progress of a flipped H7: each step in order and the retained stage it reaches.
const PROGRESS_STAGES = [['plan', ['agreement-signing']], ['agreement', ['agreement-anchored']], ['commitment', ['seller-committed']], ['payment', ['payment-observed']],
  ['payment-evidence', ['payment-evidenced']], ['deliverable', ['delivery-ready', 'delivered']]];
const ROW_MEMBERS = 'counters,source,stage,step', FINAL_ROW_MEMBERS = 'counters,delivery,purchase,source,stage,step';
const COUNTERS = ['sellerRoutes', 'sellerSignatures', 'walletEffects'];
const RECEIPT_MEMBERS = ['receiptVersion', 'substrate', 'finalityProfile', 'logicalAddress', 'nativeAddress', 'contentHash', 'writer', 'nonce', 'state', 'observationDisposition', 'transactionRef', 'blockRef'];
const HASH = /^[0-9a-f]{64}$/;

const extraMembers = (value, allowed) => Object.keys(value).filter((key) => !allowed.includes(key));
const isCount = (value) => Number.isInteger(value) && value >= 0;
const isIdentifier = (value) => typeof value === 'string' && value.length > 0 && value.trim() === value;

function currentProblems(entry) {
  if (entry.id !== H7) return entry.current === undefined ? [] : [`${entry.id} has a current observation; only ${H7} does`];
  const { current } = entry;
  if (current === undefined) return [`${H7} has no current observation`];
  const problems = extraMembers(current, CURRENT_MEMBERS).map((key) => `${H7} current has unknown member ${key}`);
  if (!current.step || !current.layer) problems.push(`${H7} current names its step and layer`);
  if (current.code !== null && typeof current.code !== 'string') problems.push(`${H7} current code is a string or null`);
  if (!current.failureClass) problems.push(`${H7} current names the error class of its failed context exchange`);
  if (!PR_ID.test(current.updatedBy ?? '')) problems.push(`${H7} current names the PR that last updated it`);
  const counters = Object.entries(current.counters ?? {});
  if (counters.length === 0 || !counters.every(([, count]) => isCount(count))) problems.push(`${H7} current counters are non-negative integers`);
  return problems;
}

function receiptProblems(receipt) {
  if (!isRecord(receipt)) return [`${H7} progress has no anchor receipt`];
  const problems = RECEIPT_MEMBERS.filter((key) => receipt[key] === undefined).map((key) => `${H7} anchor receipt has no ${key}`);
  if (receipt.receiptVersion !== '1' || receipt.state !== 'finalized' || receipt.observationDisposition !== 'established') problems.push(`${H7} anchor receipt is not a finalized established version 1 receipt`);
  if (!['substrate', 'finalityProfile', 'logicalAddress', 'nativeAddress', 'writer', 'nonce'].every((key) => isIdentifier(receipt[key]))) problems.push(`${H7} anchor receipt identifiers are canonical`);
  if (!HASH.test(receipt.contentHash ?? '')) problems.push(`${H7} anchor receipt content hash is lowercase 64-hex`);
  if (!isIdentifier(receipt.transactionRef?.kind) || !isIdentifier(receipt.transactionRef?.value)) problems.push(`${H7} anchor receipt names its transaction`);
  if (!isIdentifier(receipt.blockRef?.id) || !isIdentifier(receipt.blockRef?.height) || !Number.isSafeInteger(receipt.blockRef?.timestamp)) problems.push(`${H7} anchor receipt names its block`);
  return problems;
}

// The final row's purchase, reference, receipt, source and report name one job, Agreement, seller, Listing, settlement, address and content.
function deliverableProblems({ purchase, delivery, source }) {
  if (!isRecord(purchase) || !isRecord(delivery)) return [`${H7} final progress row carries its purchase and delivery`];
  const { deliverableRef: ref, anchorReceipt: receipt, report } = delivery;
  if (!isRecord(ref) || ref.anchor?.kind !== 'storage-program') return [`${H7} progress has no deliverable reference`];
  if (!isRecord(source) || source.kind !== 'canonical-deliverable-readback' || source.disposition !== 'present' || source.authenticated !== true) return [`${H7} progress has no authenticated readback source`];
  const problems = receiptProblems(receipt);
  if (problems.length) return problems;
  if (![ref.contentHash, source.contentHash, purchase.payloadHash, purchase.agreementHash].every((hash) => HASH.test(hash ?? ''))) problems.push(`${H7} progress hashes are lowercase 64-hex`);
  const address = deliverableAddress(purchase.jobId);
  if (![ref.anchor.locator, source.logicalAddress, receipt.logicalAddress].every((value) => value === address)) problems.push(`${H7} progress names the job's deliverable address`);
  const hash = report === undefined ? null : contentHash(report);
  if (![ref.contentHash, source.contentHash, receipt.contentHash, purchase.payloadHash].every((value) => value === hash)) problems.push(`${H7} progress content hashes are the report's`);
  if (source.writer !== purchase.seller || receipt.writer !== purchase.seller) problems.push(`${H7} progress writer is the purchased seller`);
  if (!isDevnetPurchasedReport(report, { jobId: purchase.jobId, agreementHash: purchase.agreementHash, producer: purchase.seller })) problems.push(`${H7} progress report is the purchased seller's report for this job and Agreement`);
  else if (canonicalize(report.listing) !== canonicalize(purchase.listing ?? null)) problems.push(`${H7} progress report names the purchased Listing`);
  else if (report.settlementId !== purchase.settlementId) problems.push(`${H7} progress report names the verified settlement`);
  return problems;
}

/** Every way the progress rows of a flipped H7 break the record: the six steps in order, each row's members and stage, and the final row's bindings. Empty when they hold. */
export function progressProblems(progress) {
  if (!Array.isArray(progress)) return [`${H7} is flipped with no progress rows`];
  const steps = progress.map((row) => row?.step);
  if (JSON.stringify(steps) !== JSON.stringify(PROGRESS_STAGES.map(([step]) => step))) return [`${H7} progress has the six steps once each, in order`];
  const problems = [];
  progress.forEach((row, index) => {
    const final = index === progress.length - 1;
    if (Object.keys(row).sort().join() !== (final ? FINAL_ROW_MEMBERS : ROW_MEMBERS)) problems.push(`${H7} progress row ${row.step} has exactly its members`);
    if (!PROGRESS_STAGES[index][1].includes(row.stage)) problems.push(`${H7} progress row ${row.step} names its retained stage`);
    if (!final && !isIdentifier(row.source)) problems.push(`${H7} progress row ${row.step} names its source`);
    if (!isRecord(row.counters) || Object.keys(row.counters).sort().join() !== COUNTERS.join() || !COUNTERS.every((key) => isCount(row.counters[key]))) {
      problems.push(`${H7} progress row ${row.step} counters are non-negative integers`);
    }
  });
  return [...problems, ...deliverableProblems(progress.at(-1))];
}

function entryProblems(entry) {
  const flippedH7 = entry.id === H7 && entry.flippedBy !== null;
  const problems = extraMembers(entry, [...ENTRY_MEMBERS, 'current', ...(flippedH7 ? ['progress'] : [])]).map((key) => `${entry.id} has unknown member ${key}`);
  if (!entry.today || !entry.target) problems.push(`${entry.id} states today's and the target behaviour`);
  if (!PR_ID.test(entry.owner ?? '')) problems.push(`${entry.id} names its owning PR`);
  if (entry.flippedBy !== null && entry.flippedBy !== entry.owner) problems.push(`${entry.id} is unflipped or flipped by its owner`);
  return [...problems, ...currentProblems(entry), ...(flippedH7 ? progressProblems(entry.progress) : [])];
}

/** The index record of the purchase through the public entries: the one case with a current observation and, once flipped, progress rows. */
export const purchaseCaseOf = (index) => index.find((entry) => entry.id === H7);

/** Every way `index` breaks the protocol: unknown, repeated or missing case ids, and each entry's own problems. Empty when it holds. */
export function indexProblems(index, expectedIds = CASE_IDS) {
  const ids = index.map((entry) => entry.id);
  const problems = [];
  if (new Set(ids).size !== ids.length) problems.push('a case id repeats');
  if (JSON.stringify(ids) !== JSON.stringify(expectedIds)) problems.push(`the index holds ${JSON.stringify(ids)}, not exactly ${JSON.stringify(expectedIds)}`);
  return [...problems, ...index.flatMap(entryProblems)];
}
