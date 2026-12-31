// Files the journal rows of delivered orders and of orders that ended unpaid. Both journals keep their original rows. One commit in the
// transport journal names the exact versions outside the active budget. unpaid-dispatch.mjs can shorten an unpaid history before that.
import { createRequire } from 'node:module';
import { isDeepStrictEqual as same } from 'node:util';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS, savedWindowBuild } from '@kynesyslabs/dacs/substrate';
import { DACS_SELLER_HTTP_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { addressForClaim } from '../dacs/demos-claims.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from '../dacs/native-payment-evidence-consumer.mjs';
import { savedTwoSided } from '../dacs/refused-payment-reports.mjs';
import { retiredReports } from '../dacs/unpaid-order-line.mjs';
import { unstartedOnly } from '../dacs/unstarted-reservations.mjs';
import { commitmentKey } from './commitment-window.mjs';
import { MAX_LISTING_CREATES, recoveryKeyOf, replacementIdOf } from './retained-create-recovery.mjs';
import { signedHistoryReader } from './signed-judge.mjs';
import { signedContentDebitOs } from './operator-approval.mjs';
import { completeUnpaidProof } from './unpaid-commitment.mjs';
import { isReleasedRow, retiredVet } from './wallet-lane-hold.mjs';

const vet = 'CompositeVerificationRecord', commitment = 'FinalityCommitmentRecord';
const delivery = 'Deliverable', evidence = 'SettlementEvidence';
const digest = value => sha256Hex(canonicalize(value));
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const height = n => Number.isSafeInteger(n) && n >= 0;
const transfer = 'devnet/native-transfer/';
const check = ok => { if (!ok) throw new Error('incomplete seller journal group'); };

// A single wire claim names the payment directly. Otherwise the verified intake must identify the report.
const paidOrders = db => db.prepare(`SELECT r.job, a.record, o.agreement_hash,
    EXISTS (SELECT 1 FROM kit_reservations WHERE jobId = r.job AND state = 'reserving') AS reserving,
    CASE WHEN count(p.tx) = 1 THEN min(p.tx) END AS tx FROM kit_slot_retirements r
  JOIN kit_terminal_closures t ON t.jobId = r.job JOIN kit_job_owners o ON o.job = r.job
  JOIN kit_allocations a ON a.jobId = r.job LEFT JOIN kit_payment_transactions p ON p.jobId = r.job
  WHERE r.job_retired = 1 AND r.context_retired = 1 AND o.closed = 1 AND o.seller = ? AND a.state = 'released'
    AND NOT EXISTS (SELECT 1 FROM peer_jobs WHERE job = r.job)
    AND NOT EXISTS (SELECT 1 FROM kit_unpaid_order_lines WHERE jobId = r.job)
  GROUP BY r.job`);

// A retired order that no payment names, or whose saved line holds its unpaid proof.
const unpaidOrders = db => db.prepare(`SELECT r.job, a.record, o.agreement_hash, u.proof FROM kit_slot_retirements r
  JOIN kit_terminal_closures t ON t.jobId = r.job JOIN kit_job_owners o ON o.job = r.job
  JOIN kit_allocations a ON a.jobId = r.job LEFT JOIN kit_unpaid_order_lines u ON u.jobId = r.job
  WHERE r.job_retired = 1 AND r.context_retired = 1 AND o.closed = 1 AND o.seller = ? AND a.state = 'released'
    AND t.state = 'aborted-by-self' AND NOT EXISTS (SELECT 1 FROM peer_jobs WHERE job = r.job)
    AND (u.jobId IS NOT NULL OR NOT EXISTS (SELECT 1 FROM kit_payment_transactions WHERE jobId = r.job))`);

// A first late report is kept in the durable session after verification, without a wire reservation.
function verifiedReport(db, agent, session, payment) {
  const { jobId, nativeEvidenceWork: { txHash, payerPayingKey, intake }, latePaymentReport: late } = session;
  const { settlementIdentity: identity } = intake;
  check(hash(txHash) && intake.disposition === 'verified' && ['claim', 'already-claimed'].includes(intake.fulfilment)
    && identity.txHash.toLowerCase() === txHash);
  const claim = db.prepare('SELECT jobId FROM kit_payment_transactions WHERE tx = ?').get(txHash);
  if (claim) {
    check(claim.jobId === jobId || (intake.settlementId === 'demos:' + txHash && agent.settlementJob(intake.settlementId) === jobId));
    return txHash;
  }
  check(payment.delivered === true && late.jobId === jobId && late.txHash === txHash
    && late.nativePaymentEvidence === NATIVE_PAYMENT_EVIDENCE && late.payerPayingKey === payerPayingKey
    && typeof payerPayingKey === 'string' && payerPayingKey && payerPayingKey === session.buyerBundle.presentedBy
    && Number.isSafeInteger(identity.includedAt) && identity.includedAt >= 0
    && Number.isSafeInteger(late.includedBefore) && identity.includedAt < late.includedBefore);
  return late.txHash;
}

const placesReturned = (allocation, job, seller) => check(allocation.jobId === job && allocation.seller === seller
  && [paths.context, paths.proposals, paths.commitments, paths.payments].every(route => Object.hasOwn(allocation.slots, route))
  && Object.values(allocation.slots).every(value => value === 'returned'));

// Throws unless this order ended without a payment: its commitment was included and its line holds the complete unpaid proof, its
// commitment is proven never to run, or it made none. A payment this seller holds or still works on keeps the order charged.
export function unpaidOrder({ seller, agent, wireOperationView, commitmentEnded, db }, { job, record, agreement_hash: agreementHash, proof }) {
  const session = agent.durableSessionOf(job), view = path => wireOperationView({ seller, jobId: job, path });
  // An ordinary order that ended unpaid keeps its rows in the active budget, as in Phase 0.
  check(session?.twoSidedProfile === true || Boolean(session?.proofStart) || savedTwoSided(db, job));
  placesReturned(JSON.parse(record), job, seller);
  const committed = view(paths.commitments), payment = view(paths.payments), kinds = [vet, vet], expected = new Map();
  const expired = proof === null && commitmentEnded(job) === true, reports = proof !== null && retiredReports(db, job, seller);
  check((payment.state === 'none' || (reports && payment.state === 'ended')) && !payment.delivered
    && agent.holdsRecordedPayment(job) === false && agent.retainsPaymentWork(job) === false);
  if (proof !== null) {
    check(hash(proof) && reports !== false && committed.state === 'completed' && committed.outcome.status === 200 && session.jobId === job
      && session.agreementHash === agreementHash && session.stage === 'committed' && session.settlementBound === false);
    expected.set(commitment, session.commitment.anchorReceipt.transactionRef.value);
  } else check(expired || (committed.state === 'none' && agent.retainsCommitmentWork(job) === false));
  check(expired || ['none', 'completed'].includes(view(paths.commitmentSignature).state));
  if (proof !== null || expired) kinds.push(commitment);
  return { kinds, expected, seller, unpaid: true, proof };
}

// Read the stored payment answer and the authenticated session again. Throws unless the seller delivered this order in full.
export function deliveredOrder({ seller, agent, wireOperationView, artifactKinds, db }, { job, record, agreement_hash: agreementHash, tx, reserving }) {
  const session = agent.durableSessionOf(job), view = path => wireOperationView({ seller, jobId: job, path });
  placesReturned(JSON.parse(record), job, seller);
  // Only an unused signature route can still say 'reserving'. Recheck its startup proof against the live journal as retirement does.
  if (reserving) check(db.prepare('SELECT 1 FROM kit_job_holds WHERE jobId = ? AND seller = ?').get(job, seller)
    && unstartedOnly(db, job, target => target.path === paths.commitmentSignature ? wireOperationView(target) : null));
  const committed = view(paths.commitments), payment = view(paths.payments);
  check(committed.state === 'completed' && committed.outcome.status === 200
    && ['none', 'completed'].includes(view(paths.commitmentSignature).state)
    && (payment.state === 'completed' || payment.delivered === true));
  if (tx !== session.nativeEvidenceWork.txHash) tx = verifiedReport(db, agent, session, payment);
  check(hash(tx) && session.jobId === job && session.agreementHash === agreementHash && session.nativeEvidenceWork.txHash === tx
    && session.settlementBound === true && session.settlementCredit !== 'indeterminate');
  const expected = new Map([[commitment, session.commitment.anchorReceipt.transactionRef.value],
    [delivery, session.deliveryReady.anchorReceipt.transactionRef.value]]);
  if (artifactKinds.includes(evidence) || session.deliveryEvidenceWork) expected.set(evidence, session.deliveryEvidenceWork.receipt.transactionRef.value);
  return { kinds: [vet, vet, ...expected.keys()], expected, seller };
}

// Each signed pass belongs to these exact bytes and each started step has its answer. Only a dispatch may stay open, which then needs
// the block of its own hash. Returns the highest reference block the transaction was confirmed with.
export function historyFor(records, readSigned, tx, operation, pins) {
  const lane = nativeWalletLaneKey(pins, tx.content.from), signed = new Map(), started = new Set();
  let reference = tx.content.reference_block;
  check(height(reference));
  for (const { key, facts: r } of records) {
    const { state, passId, artifactHash } = r;
    check(r.lane === lane && r.operationId === operation && r.pinVersion === pins.pinVersion
      && key === ['eb', encodeURIComponent(lane), artifactHash, encodeURIComponent(passId), encodeURIComponent(state)].join('/'));
    if (state === 'signed') {
      check(same(readSigned(r), tx));
      signed.set(passId, artifactHash);
      continue;
    }
    check(signed.get(passId) === artifactHash);
    if (state === 'signed-held' || state === 'observed') continue;
    const [, stage, action] = /^((?:recovery-)?(?:confirm|dispatch))-(started|acknowledged|withheld|unknown)$/.exec(state);
    const id = passId + '/' + stage;
    if (action === 'started') started.add(id);
    else check(started.delete(id));
    const block = r.confirmation?.response?.data?.reference_block;
    if (block !== undefined) { check(height(block)); reference = Math.max(reference, block); }
  }
  check(signed.size > 0 && [...started].every(id => id.endsWith('dispatch')));
  return reference;
}

// A replaced CREATE is filed only with its own proof: a known build and a closing block after its last possible block.
export function fullWindowEnd(row, reference) {
  const { storageWriteReferenceBlock: confirmed = 0 } = row;
  return isReleasedRow(row) && !row.receipt && row.failure.unsent === undefined && height(reference) && height(confirmed)
    && row.closing.block.number >= Math.max(reference, confirmed) + EXECUTION_WINDOW_BLOCKS;
}

const unresolved = line => line.openAttempt || (line.contextHold && !line.released)
  || (line.decision === 'approved' && (line.signAuthorized || line.held || (line.policy && line.reservationId)) && line.outcome === null);

// The saved end of an unpaid order's CREATE that no receipt names: a commitment closed by its own window, or a withheld Vet.
// Its block must follow the last block the CREATE could run in, and both journals must keep the same bytes under the same mark.
function endedUnpaid({ id, row, intent, close, tx, reference, line }) {
  const { content } = tx, kept = intent?.expiredCommitment ?? intent, block = close ? close.closingBlock : line.closingBlock;
  const confirmed = kept?.storageWriteReferenceBlock ?? 0;
  check(height(confirmed) && height(block.number) && hash(block.hash) && savedWindowBuild(block.build.split(' ')[0])
    && block.number >= Math.max(reference, confirmed) + EXECUTION_WINDOW_BLOCKS);
  if (!close) return check(retiredVet(intent) && same(row.vetClose, intent.vetClose) && same(intent.withheldVet.signedTransaction, tx));
  check(intent.stage === 'failed' && same(kept.signedTransaction, tx) && kept.hash === id && !kept.receipt
    && (row.stage === 'expired' ? row.expiredCommitment.hash === id && same(intent.commitmentClose, close) && same(row.expiredCommitment.signedTransaction, tx)
      : close.resolved === true && close.neverRuns === true)
    && close.proven === true && !close.observed && !close.numberUsedBy && close.nonce === content.nonce && height(close.head) && close.head >= close.needed
    && close.needed === block.number + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS + (close.sent ? 1 : 0));
}

function collect(group, { kinds, expected, seller, unpaid = false, proof = null }, { native, artifacts, operations, signedByJob, readSigned, approvals }) {
  const jobId = group[0].facts.input.artifact.jobId, hashes = new Set(), rows = [...group];
  const own = approvals.filter(line => line.jobId === jobId);
  // An order can end after its first Vet. No other write of it may have been approved then.
  if (unpaid && kinds.length === 2 && group.length === 1 && !own.some(line => line.decision === 'approved'
    && line.request.content.logicalAddress !== group[0].facts.input.logicalAddress)) kinds.pop();
  check(group.length === kinds.length && !own.some(unresolved));
  for (const { key, facts: row } of group) {
    const { input, receipt, supersedes: prior } = row, { artifactKind: kind, logicalAddress } = input;
    const close = unpaid && kind === commitment && !expected.has(kind) ? row.commitmentClose : null;
    const gone = Boolean(close) || (unpaid && kind === vet && retiredVet(row)), current = close ? close.hash : row.hash;
    if (gone) check(kinds.includes(kind) && !receipt && !row.signedProjection && row.inputHash === digest(input) && input.writer === seller);
    else check(kinds.includes(kind) && row.stage === 'verified' && row.inputHash === digest(input) && input.writer === seller
      && !row.expiredCommitment && !row.withheldVet && !row.commitmentClose && !row.vetClose
      && (kind === commitment && proof !== null ? row.unpaidClose.digest === proof && hash(row.unpaidClose.scope)
        && completeUnpaidProof(row.unpaidClose, row.unpaidClose.scope) && savedWindowBuild(row.unpaidClose.closingBlock.build.split(' ')[0]) : !row.unpaidClose?.digest)
      && receipt.writer === seller && receipt.logicalAddress === logicalAddress && receipt.contentHash === contentHash(input.artifact)
      && receipt.transactionRef.value === row.hash && (kind === vet || expected.get(kind) === row.hash));
    kinds.splice(kinds.indexOf(kind), 1);
    const ledger = prior?.approvalHash;
    if (prior !== undefined) check(ledger !== undefined ? hash(ledger) && prior.earlier === undefined : Array.isArray(prior.earlier));
    const chain = prior ? [...(prior.earlier ?? []), prior.hash, current] : [current];
    check(chain.length <= MAX_LISTING_CREATES);
    for (const [index, id] of chain.entries()) {
      check(hash(id) && !hashes.has(id));
      hashes.add(id);
      // A CREATE that was signed and never sent has no transfer row. Its approval line holds its proof.
      const source = native.get(transfer + id), intent = source?.facts, unsent = ledger !== undefined && index === 0;
      const ended = gone && id === current, bare = unsent || ended;
      const operation = index ? replacementIdOf(chain[index - 1]) : key, history = operations.get(operation);
      const tx = bare ? readSigned(history[0].facts) : intent.signedTransaction, { content } = tx, create = content.data[1];
      const pins = bare ? { ...content, pinVersion: history[0].facts.pinVersion } : intent.networkBinding;
      check(id === tx.hash && (bare || id === intent.hash && intent.nonce === content.nonce) && content.from === addressForClaim(seller)
        && content.type === 'storageProgram' && create.metadata.artifactBinding.writer === seller
        && content.network === pins.network && content.chainIdentity === pins.chainIdentity && commitmentKey(content) === key
        && create.metadata.artifactKind === kind && create.metadata.artifactBinding.jobId === jobId
        && create.metadata.logicalAddress === logicalAddress && same(create.data, input.artifact));
      check(own.some(line => line.decision === 'approved' && line.request.content.logicalAddress === logicalAddress
        && line.request.content.nonce === content.nonce));
      const recovery = recoveryKeyOf(id), retries = operations.get(recovery);
      let reference = historyFor(history, readSigned, tx, operation, pins);
      rows.push(...(source ? [source] : []), ...history);
      if (retries || artifacts.has(recovery)) {
        const saved = artifacts.get(recovery);
        check(['issued', 'intent'].includes(saved.facts.stage) && saved.facts.projectionHash === digest(tx));
        // The native transport can append recovery passes to the original signing operation.
        if (retries) reference = Math.max(reference, historyFor(retries, readSigned, tx, recovery, pins));
        rows.push(saved, ...retries ?? []);
      }
      if (unsent) {
        const { closingBlock: block } = own.find(line => line.operationId === operation && line.neverRuns === true && line.outcome === 'released'
          && line.approvalHash === ledger && line.referenceBlock === content.reference_block && signedContentDebitOs(content, line.request) !== null);
        check(!source && height(block.number) && hash(block.hash) && savedWindowBuild(block.build.split(' ')[0])
          && block.number >= reference + EXECUTION_WINDOW_BLOCKS
          && same(prior.transaction.content.data, content.data) && prior.transaction.content.nonce === content.nonce);
      } else if (ended) {
        const line = own.find(line => line.operationId === operation && line.neverRuns === true && line.outcome === 'released'
          && line.referenceBlock === content.reference_block && signedContentDebitOs(content, line.request) !== null);
        endedUnpaid({ id, row, intent, close, tx, reference, line });
      } else if (id !== current) check(fullWindowEnd(intent, reference));
      else check(intent.stage === 'observed' && same(tx, row.signedProjection) && intent.receipt.hash === id
        && [...history, ...retries ?? []].some(item => /^(recovery-)?dispatch-acknowledged$/.test(item.facts.state)
          || hash(intent.receipt.blockHash) && /^(recovery-)?dispatch-started$/.test(item.facts.state)
          || unpaid && item.facts.state === 'observed' && item.facts.audit.hash === id && item.facts.audit.outcome === 'included'
            && item.facts.audit.nonce === content.nonce && item.facts.audit.blockNumber === intent.receipt.blockNumber)
        && (!row.signedTransaction || same(tx, row.signedTransaction)) && !intent.failure
        && intent.receipt.nonce === intent.nonce && height(intent.receipt.blockNumber)
        && String(intent.receipt.blockNumber) === receipt.blockRef.height);
    }
  }
  // No other signed or sent write of this order may stay behind.
  const selected = new Set(rows);
  for (const record of signedByJob.get(jobId) ?? []) check(selected.has(record));
  for (const [key, { facts }] of native) {
    const binding = facts.signedTransaction?.content?.data?.[1]?.metadata?.artifactBinding;
    if (binding?.jobId !== jobId) continue;
    check(hashes.has(facts.hash) && same(facts.signedTransaction, native.get(transfer + facts.hash).facts.signedTransaction));
    if (key.startsWith(transfer)) check(key === transfer + facts.hash);
    else check(key.startsWith('devnet/native-wallet/') && ['observed', 'failed'].includes(facts.stage));
  }
  return rows;
}

export function completedGroups(transport, publications, approvals, orderOf) {
  const native = new Map(), artifacts = new Map(), operations = new Map(), jobs = new Map(), groups = [], signedByJob = new Map();
  function add(map, id, row) {
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(row);
  }
  for (const row of transport) {
    if (!row.history) { native.set(row.key, row); continue; }
    const r = row.facts;
    add(operations, r.operationId, row);
    if (r.state === 'signed' && r.lane.startsWith('devnet/native-wallet/')) {
      const create = JSON.parse(Buffer.from(r.bytes, 'base64').toString('utf8')).content.data[1];
      add(signedByJob, create?.metadata?.artifactBinding?.jobId ?? create?.data?.jobId, row);
    }
  }
  for (const row of publications) {
    artifacts.set(row.key, row);
    if (row.key.startsWith('demo/artifact/') && row.facts.input.artifactKind !== 'Listing') add(jobs, row.facts.input.artifact.jobId, row);
  }
  const readSigned = signedHistoryReader([...native, ...artifacts].map(([key, row]) => [key, row.facts]));
  for (const [jobId, group] of jobs) {
    if (group.every(row => row.archived)) continue;
    try {
      const order = orderOf(jobId);
      if (order) groups.push({ jobId, rows: collect(group, order, { native, artifacts, operations, signedByJob, readSigned, approvals }) });
    } catch { /* An incomplete group keeps its entire active charge. */ }
  }
  return groups;
}

// Both files stay locked for other writers until the lists are committed. Any lock on a row stops the filing.
const describe = (_, value) => value;
function snapshot(db, journal) {
  db.exec('BEGIN IMMEDIATE');
  check(db.prepare("SELECT value FROM meta WHERE key = 'journal_id'").get().value === journal.journalId);
  check(!db.prepare('SELECT 1 FROM locks LIMIT 1').get());
  const { rows } = journal.usage(describe), saved = db.prepare('SELECT key, digest FROM records ORDER BY seq').all();
  check(saved.length === rows.length && rows.every((row, i) => row.key === saved[i].key));
  return new Map(rows.map((row, i) => [row, saved[i].digest]));
}

/** Files every delivered or unpaid ended order among the `unfiled` jobs whose rows are complete. Anything else stays charged; it signs and sends nothing. */
export function fileDeliveredOrders(source) {
  const { transportJournal, artifactJournal, held, filingApprovals, unfiled } = source;
  let transport, artifacts;
  try {
    if (!held()) return;
    const read = (statement, judge) => statement.all(source.seller).filter(({ job }) => unfiled.has(job)).map(order => [order.job, () => judge(source, order)]);
    const orders = new Map([...read(paidOrders(source.db), deliveredOrder), ...read(unpaidOrders(source.db), unpaidOrder)]);
    if (!orders.size) return;
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    transport = new DatabaseSync(transportJournal.path);
    transport.exec('PRAGMA synchronous=FULL');
    artifacts = new DatabaseSync(artifactJournal.path);
    const left = snapshot(transport, transportJournal), right = snapshot(artifacts, artifactJournal);
    const groups = completedGroups([...left.keys()], [...right.keys()], filingApprovals(),
      job => orders.get(job)?.());
    commitMembership(transport, groups, [[transportJournal.journalId, left], [artifactJournal.journalId, right]], held);
  } catch { /* Closing an uncommitted connection rolls back both lists. Admission reads the durable usage. */ }
  finally { artifacts?.close(); transport?.close(); }
}

export function commitMembership(db, groups, indexes, held) {
  check(db.isTransaction !== false); // The lowest supported Node versions do not have this property.
  const insert = db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)'), saved = db.prepare('SELECT value FROM meta WHERE key = ?');
  for (const { rows } of groups) {
    const pair = indexes.map(([journalId, index]) => [journalId,
      JSON.stringify(rows.filter(row => !row.archived && index.has(row)).map(row => index.get(row)))]);
    const batch = sha256Hex(JSON.stringify([...pair].sort())), nameOf = journalId => 'archive/' + journalId + '/batch/' + batch;
    // Half of a damaged batch leaves its order charged and does not stop the others.
    if (pair.some(([journalId, text]) => text === '[]' || saved.get(nameOf(journalId)))) continue;
    for (const [journalId, text] of pair) {
      insert.run(nameOf(journalId), text);
      check(saved.get(nameOf(journalId)).value === text);
    }
  }
  check(held());
  db.exec('COMMIT');
}
