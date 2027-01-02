// The seller's authenticated order and its completed wire answer name one commitment.
// The full proof also permits shortening observed dispatch histories. Wallet and approval holds are independent.
import { isDeepStrictEqual } from 'node:util';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS, progressRoute } from '@kynesyslabs/dacs/substrate';
import { DACS_SELLER_HTTP_PATHS as paths, inspectWireOperation, savedOrderKind, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { addressForClaim, normalizeDemosAddress } from '../dacs/demos-claims.mjs';
import { AMOUNT_MISMATCH, openLateReports, paymentReports, recordLateAbsence } from '../dacs/refused-payment-reports.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from '../dacs/native-payment-evidence-consumer.mjs';
import { agreementTerms } from '../dacs/purchase-protocol.mjs';
import { retiredReports, retiredRequests } from '../dacs/unpaid-order-line.mjs';
import { commitmentKey } from './commitment-window.mjs';
import { closedCommitmentProof, NO_UNPAID_VERSION, OTHER_BUILD } from './never-signed-line.mjs';
import { compactUnpaidDispatch, unpaidDispatchObserved } from './unpaid-dispatch.mjs';

const hashOf = value => sha256Hex(canonicalize(value));
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const count = n => Number.isSafeInteger(n) && n >= 0;
const distance = EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;

function openWrites(entries) {
  const jobs = new Set();
  for (const [key, row] of entries) {
    if (!key.startsWith('demo/artifact/') || row?.stage === 'verified' || row?.stage === 'expired' || row?.input?.artifactKind === 'Listing') continue;
    const job = row?.input?.artifact?.jobId;
    jobs.add(typeof job === 'string' ? job : null);
  }
  return jobs;
}

const assignmentFields = assignments => assignments === undefined ? {} : { assignments };

/** Whether `proof` is the whole saved proof that the order of `scope` ended without its payment. */
export function completeUnpaidProof(proof, scope) {
  const { closingBlock, blocks, head, first, last } = proof;
  return proof.scope === scope && hash(closingBlock?.hash) && count(closingBlock.number)
    && count(head) && head >= closingBlock.number + distance && count(first) && first > 0
    && count(last) && count(closingBlock.account) && last >= closingBlock.account && closingBlock.account >= first
    && proof.digest === hashOf({ scope, closingBlock, ...(blocks && { blocks }), head, first, last, ...assignmentFields(proof.assignments) });
}

export function paymentAssignments({ agent, db, seller, profile, inspectOperation, deliveryEvidenceEnabled = true }) {
  const claimOf = hash => db.prepare('SELECT jobId, operationId FROM kit_payment_transactions WHERE tx = ?').get(hash);
  // A saved ordinary order is compared under its own saved profile, every other order under this build's.
  function profileOf(jobId) {
    if (profile?.modules === undefined) return profile;
    try {
      const saved = JSON.parse(db.prepare('SELECT profile FROM kit_purchase_profiles WHERE job = ?').get(jobId).profile);
      return savedOrderKind(saved, profile) === 'ordinary' ? saved : profile;
    } catch { return profile; }
  }
  function assignmentsKept(assignments) {
    if (!(assignments instanceof Map) && !Array.isArray(assignments)) return false;
    const seen = new Set();
    for (const entry of assignments) {
      if (!Array.isArray(entry) || entry.length !== 2) return false;
      const [txHash, saved] = entry;
      if (!hash(txHash) || seen.has(txHash) || !saved || typeof saved !== 'object' || Array.isArray(saved)) return false;
      seen.add(txHash);
      const { settledJob, ...claim } = saved;
      if (Object.hasOwn(saved, 'settledJob') && (typeof settledJob !== 'string' || !settledJob)) return false;
      if (!isDeepStrictEqual(claimOf(txHash), claim) || agent.settlementJob('demos:' + txHash) !== (settledJob ?? claim.jobId)) return false;
    }
    return true;
  }

  // A late command has no wire attempt. Project only the final result needed by the
  // ordinary readback, from the authenticated report and the delivery saved with it.
  function lateAnswer(session, txHash, buyer) {
    const { jobId, latePaymentReport: report, nativeEvidenceWork: work, stage } = session;
    if (report?.jobId !== jobId || report.txHash !== txHash || report.payerPayingKey !== buyer
      || report.nativePaymentEvidence !== NATIVE_PAYMENT_EVIDENCE || !work?.nativeReceipt || !session.deliveryReady?.anchorReceipt) return null;
    const { settlementIdentity: { includedAt }, settlementId, evidenceHash } = work.intake;
    if (!count(includedAt) || !count(report.includedBefore) || includedAt >= report.includedBefore) return null;
    if (deliveryEvidenceEnabled || session.deliveryEvidenceWork) {
      if (stage !== 'delivered' || !session.deliveryEvidenceWork?.receipt) return null;
    } else if (stage !== 'delivery-ready') return null;
    const row = db.prepare('SELECT binding FROM kit_late_payment_reports WHERE jobId = ? AND tx = ? AND reason IS NULL').get(jobId, txHash);
    if (!row) return null;
    const text = JSON.stringify({ status: 'payment-evidenced', settlementId, evidenceAddress: work.address, evidenceHash, delivery: { status: stage } });
    return { state: 'completed', binding: row.binding, outcome: { status: 200, text } };
  }

  // The first reporter can be a different order. Check its claim, then follow the settlement to the paying order.
  function paymentFor({ hash: txHash, blockNumber }, buyer, assignments) {
    const claim = claimOf(txHash), path = paths.payments;
    if (!claim || claim.operationId !== wireOperationId({ jobId: claim.jobId, seller, path })) return null;
    const jobId = agent.settlementJob('demos:' + txHash), target = { jobId, seller, path };
    if (!jobId) return null;
    const session = agent.durableSessionOf(jobId);
    if (session?.jobId !== jobId || session.settlementBound !== true || session.settlementCredit === 'indeterminate'
      || !agent.retainsPaymentClaim(jobId, { txHash, payerPayingKey: buyer })) return null;
    const terms = agreementTerms(session.agreement), work = session.nativeEvidenceWork ?? session.paymentWork;
    if (terms.seller !== seller || terms.buyer !== buyer || terms.jobId !== jobId || terms.price.currency !== 'DEM'
      || work?.intake?.disposition !== 'verified' || !['claim', 'already-claimed'].includes(work.intake.fulfilment)
      || work.intake.settlementIdentity?.txHash?.toLowerCase() !== txHash || work.intake.settlementIdentity.blockNumber !== blockNumber
      || contentHash(session.agreement) !== session.agreementHash) return null;
    const wire = inspectOperation(target);
    const answer = wire.state === 'none' ? lateAnswer(session, txHash, buyer) : wire;
    if (answer?.binding !== wireOperationBinding({ profile: profileOf(jobId), buyer, agreementHash: session.agreementHash })) return null;
    return { jobId, txHash: work.txHash, amountOs: terms.price.amountOs, answer, settlementId: work.intake.settlementId,
      verify: async () => {
        await agent.revalidateCompletedAnswer({ jobId, path, outcome: answer.outcome });
        assignments.set(txHash, claim.jobId === jobId ? claim : { ...claim, settledJob: jobId });
      } };
  }

  return { paymentFor, assignmentsKept, profileOf };
}

export function watchUnpaidCommitments({ agent, admissionRecord, db, journal, seller, profile, now, held, deliveryEvidenceEnabled, inspectOperation = target => inspectWireOperation(journal, target) }) {
  const proven = new Map(), compacted = new Set(), missing = new Set(), timedOut = new Set();
  const withoutVersion = new Set(), otherBuild = new Set();
  const attempted = new Set();
  const { paymentFor, assignmentsKept, profileOf } = paymentAssignments({ agent, db, seller, profile, inspectOperation, deliveryEvidenceEnabled });
  // The saved profile of each order decides. Only a two-sided one ends its open late reports and stays verified between sweeps.
  const twoSidedOf = jobId => Object.hasOwn(profileOf(jobId) ?? {}, 'modules');
  function order(jobId) {
    if (held() !== true) return null;
    const admission = admissionRecord(jobId);
    if (admission?.state !== 'settled' || admission.contextOutcome !== 'success' || !count(admission.admittedAt)
      || admission.jobId !== jobId || admission.seller !== seller) return null;
    const session = agent.durableSessionOf(jobId);
    if (session?.stage !== 'committed' || session.jobId !== jobId || session.settlementBound !== false
      || agent.holdsRecordedPayment(jobId) !== false || agent.retainsPaymentWork(jobId) !== false || !session.commitment) return null;
    const { agreement, agreementHash, agreementAnchor, commitment } = session;
    const terms = agreementTerms(agreement), { buyer, deadline } = terms;
    const address = addressForClaim(buyer), payee = normalizeDemosAddress(terms.payee);
    // Both references name a storage CREATE by its native address and hash. The commitment's receipt also names its block.
    const ref = agreementAnchor?.txRef, written = commitment.anchorTxRef, receipt = commitment.anchorReceipt;
    const tx = { txHash: written?.writeTxHash, blockNumber: Number(receipt?.blockRef?.height) };
    if (buyer !== admission.buyer || buyer !== session.buyerBundle.presentedBy || terms.seller !== seller
      || payee !== addressForClaim(seller) || terms.jobId !== jobId || !count(deadline) || !count(now()) || now() < deadline
      || contentHash(agreement) !== agreementHash || commitment.agreementHash !== agreementHash
      || commitment.record.agreementHash !== agreementHash || commitment.record.jobId !== jobId
      || ref?.kind !== 'storage-program' || !hash(ref.writeTxHash) || !ref.address || ref.address !== agreementAnchor.nativeAddress
      || written?.kind !== 'storage-program' || !hash(tx.txHash) || tx.txHash !== receipt.transactionRef?.value
      || !written.address || written.address !== receipt.nativeAddress
      || !count(tx.blockNumber) || String(tx.blockNumber) !== receipt.blockRef.height || !count(commitment.committedAt)) return null;
    const inspect = path => inspectOperation({ jobId, seller, path });
    const answer = inspect(paths.commitments), signature = inspect(paths.commitmentSignature);
    if (answer.state !== 'completed' || answer.binding !== wireOperationBinding({ profile: profileOf(jobId), buyer, agreementHash })
      || answer.outcome.status !== 200
      || !['none', 'completed'].includes(signature.state)
      || (signature.state === 'completed' && (signature.binding !== answer.binding || signature.outcome.status !== 200))) return null;
    const twoSided = twoSidedOf(jobId);
    const reports = twoSided && db.prepare('SELECT 1 FROM kit_unpaid_order_lines WHERE jobId = ?').get(jobId)
      ? retiredReports(db, jobId, seller) : paymentReports(db, { jobId, seller, binding: answer.binding, view: inspect(paths.payments), allowOpenLate: twoSided });
    if (reports === false) return null;
    const body = JSON.parse(answer.outcome.text);
    if (body.status !== 'committed' || body.address !== commitment.logicalAddress) return null;
    const scope = hashOf({ jobId, seller, buyer, agreementHash, agreementAnchor, commitment, deadline, admittedAt: admission.admittedAt });
    const assignments = new Map();
    return { twoSided, assignments, scope, reports, buyer, agreementHash, address, payee, deadline, ref, tx, commitment, jobId, amountOs: terms.price.amountOs,
      paymentFor: (used, payer = buyer) => paymentFor(used, payer, assignments) };
  }

  // This seller has the money of another amount, so its order ends only once the operator's review list names each such transfer. That
  // also covers a rejection saved before the list took this code, a failed write and a full list: each of them keeps the order.
  async function listedForReview({ jobId, reports }) {
    try {
      for (const { claim, reason } of reports.reports) {
        if (reason === AMOUNT_MISMATCH && await agent.keepPaymentToCheck({ jobId, txHash: claim.tx, code: reason }) !== true) return false;
      }
      return true;
    } catch { return false; }
  }

  // These rows must survive retirement unchanged. The transaction itself closes the owner,
  // drops the peer job and releases the allocation, which the line writer checks separately.
  function records({ jobId, buyer, agreementHash }, retiredProof) {
    const owner = db.prepare(`SELECT o.buyer, o.seller, o.pin, o.agreement_hash, p.profile, p.kept_at, a.record, a.rev
      FROM kit_job_owners o JOIN kit_purchase_profiles p ON p.job = o.job
      JOIN kit_context_admissions a ON a.jobId = o.job JOIN kit_job_holds h ON h.jobId = o.job
      WHERE o.job = ? AND o.buyer = ? AND o.seller = ? AND o.agreement_hash = ?
      AND h.buyer = o.buyer AND h.seller = o.seller AND h.listing_pin = o.pin`).get(jobId, buyer, seller, agreementHash);
    if (!owner || owner.profile !== canonicalize(profileOf(jobId))) return null;
    const rows = retiredProof ? retiredRequests(db, jobId, seller, retiredProof, inspectOperation, buyer)
      : db.prepare(`SELECT r.*, v.result FROM kit_reservations r LEFT JOIN kit_reservation_results v USING(key)
      WHERE r.jobId = ? ORDER BY r.key`).all(jobId);
    if (!rows?.some(row => row.route === paths.commitments) || (!retiredProof && rows.some(row => row.buyer !== buyer))) return null;
    const answers = [...new Set([...rows.map(row => row.route), paths.commitmentSignature])]
      .map(path => inspectOperation({ jobId, seller, path }));
    return { owner, rows, answers };
  }

  const place = job => db.prepare(`SELECT j.context, o.closed, a.* FROM peer_jobs j
    JOIN kit_job_owners o ON o.job = j.job JOIN kit_allocations a ON a.jobId = j.job
    WHERE j.job = ? AND a.state = 'live' AND o.closed = 0`).get(job);

  // usage verifies journal identity and row digests synchronously, without a wallet lock.
  const describe = (key, value) => key.startsWith('demo/artifact/') ? value : null;
  function currentProof({ key, row, artifacts, scope, before, current, allocation }, snapshot) {
    const { jobId, twoSided } = current;
    const latest = order(jobId);
    const refusals = r => twoSided ? r?.reports.map(({ saved, claim, reason }) => [saved.key, claim.tx, reason]).sort() : r;
    if (latest?.scope !== scope || !isDeepStrictEqual(refusals(latest.reports), refusals(current.reports))) return false;
    const entries = snapshot ? [...snapshot] : artifacts.usage(describe).rows.map(({ key, facts }) => [key, facts]);
    const saved = entries.find(([name]) => name === key)?.[1];
    const writing = openWrites(entries);
    return !writing.has(jobId) && !writing.has(null) && isDeepStrictEqual(saved, row)
      && completeUnpaidProof(saved.unpaidClose, scope) && assignmentsKept(saved.unpaidClose.assignments ?? [])
      && (before === null || (allocation && isDeepStrictEqual(before, records(current)))
        || (twoSided && sameLine({ before }, records(current, saved.unpaidClose.digest))));
  }
  function sameLine(entry, records) {
    // Compaction keeps the owner, answers and indexed requests, bound to this exact proof.
    const rows = entry.before.rows.map(({ key, operationId, requestHash, state, route }) => ({ key, operationId, requestHash, state, route }));
    return isDeepStrictEqual({ ...entry.before, rows }, records);
  }

  function ended(jobId, snapshot) {
    try {
      const entry = proven.get(jobId);
      return entry?.verified === true && currentProof(entry, snapshot);
    } catch { return false; }
  }

  // The node is shared by the whole sweep, including orders beyond this turn's read limit.
  let build;
  function observeBuild(current) {
    if (build !== current) for (const entry of proven.values()) if (entry.current.twoSided) entry.verified = false;
    build = current;
  }

  async function check(input, turn) {
    const { key, row, transport } = input;
    const { jobId } = row.input.artifact;
    const twoSided = twoSidedOf(jobId);
    if (!twoSided) proven.delete(jobId);
    withoutVersion.delete(jobId);
    otherBuild.delete(jobId);
    const returned = db.prepare('SELECT 1 FROM kit_slot_retirements WHERE job = ? AND job_retired = 1').get(jobId);
    // The place of a two-sided order stays free only while its proof is confirmed, so each turn reviews it, also after a restart.
    if (returned && !twoSided) {
      missing.delete(jobId);
      timedOut.delete(jobId);
      if (!transport || !row.unpaidClose?.digest || compacted.has(key) || attempted.has(key)) return;
      const file = async () => {
        attempted.add(key);
        if (await unpaidDispatchObserved(transport, row, addressForClaim(seller))) {
          compacted.add(key);
          return;
        }
        await review(input, turn, true);
      };
      return turn.afterOrders ? turn.afterOrders(file) : file();
    }
    return review(input, turn, Boolean(returned));
  }

  async function review({ key, row, artifacts, chain, pins, transport }, turn, returned) {
    const { jobId } = row.input.artifact;
    const previous = proven.get(jobId);
    if (previous) previous.verified = false;
    const retiredProof = returned && row.unpaidClose?.digest;
    const current = order(jobId);
    if (!current) { missing.delete(jobId); timedOut.delete(jobId); return; }
    const { scope, commitment, tx, twoSided } = current;
    const signed = row.signedProjection;
    if (row.stage !== 'verified' || row.commitmentClose?.proven || row.expiredCommitment
      || row.input.writer !== seller || row.inputHash !== hashOf(row.input) || key !== commitmentKey(signed.content)
      || row.input.logicalAddress !== commitment.logicalAddress || !isDeepStrictEqual(row.input.artifact, commitment.record)
      || row.hash !== tx.txHash || signed.hash !== row.hash || signed.content.from !== addressForClaim(seller)
      || signed.content.chainIdentity !== pins.chainIdentity || signed.content.network !== pins.network
      || signed.content.data[1].metadata.artifactBinding.writer !== seller
      || (row.signedTransaction && !isDeepStrictEqual(row.signedTransaction, signed))
      || !isDeepStrictEqual(signed.content.data[1], row.transaction.content.data[1])
      || !isDeepStrictEqual(signed.content.data[1].data, commitment.record)
      || row.receipt.writer !== seller || row.receipt.contentHash !== contentHash(commitment.record)
      || row.receipt.logicalAddress !== commitment.logicalAddress || row.receipt.nativeAddress !== commitment.anchorReceipt.nativeAddress
      || row.receipt.transactionRef.value !== row.hash || row.receipt.blockRef.height !== String(tx.blockNumber)
      || !isDeepStrictEqual(row.receipt.blockRef, commitment.anchorReceipt.blockRef)
      || commitment.anchorReceipt.transactionRef.value !== row.hash) return;
    if (!isDeepStrictEqual(row, await artifacts.get(key))) return;
    const save = async change => {
      turn.check();
      return artifacts.withWalletLock(key, async () => {
        await chain.checkRoute(turn.signal);
        if (!isDeepStrictEqual(row, await artifacts.get(key)) || order(jobId)?.scope !== scope) throw new Error('order changed');
        // The claim can change while waiting for the wallet lock or the journal read.
        const assignments = change.progress?.assignments ?? change.assignments;
        if (assignments !== undefined && !assignmentsKept(assignments)) throw new Error('payment assignments changed');
        turn.check();
        row = { ...row, unpaidClose: { scope, ...change } };
        await artifacts.put(key, row);
        if (!isDeepStrictEqual(row, await artifacts.get(key))) throw new Error('closing record changed');
        turn.progress();
      });
    };
    const before = returned && !twoSided ? null : records(current, retiredProof);
    const allocation = returned ? null : place(jobId);
    if (returned ? twoSided && !before : !before || !allocation) return;
    if (returned && previous && !sameLine(previous, before)) return;
    const saved = row.unpaidClose;
    if (saved !== undefined && (saved?.scope !== scope || !count(saved.closingBlock?.time) || saved.closingBlock.time < current.deadline
      || !count(saved.closingBlock.number) || saved.closingBlock.number < tx.blockNumber || !hash(saved.closingBlock.hash)
      || !count(saved.closingBlock.account))) return;
    if (saved?.digest !== undefined && !completeUnpaidProof(saved, scope)) return;
    // A closing that names no blocks read for the payment is proven again in full, unless it has returned its place before.
    const completed = saved?.digest !== undefined && (saved.blocks || returned) ? saved : undefined;
    const blocks = assignmentsKept(saved?.blocks?.assignments ?? []) ? saved?.blocks : undefined;
    const assigned = () => assignmentFields(current.assignments.size ? [...current.assignments] : undefined);
    // Check the saved build even when the history proof was completed before restart.
    {
      const { network, chainIdentity } = pins;
      const route = progressRoute(pins.endpoint, chainIdentity);
      const bind = (closingBlock, { first, through, block, below, agreementBlock, assignments, route }) =>
        hashOf({ scope, closingBlock, network, chainIdentity, first, through, block, below, agreementBlock,
          ...(route === undefined ? {} : { route }), ...assignmentFields(assignments) });
      // A checkpoint that doesn't name the Agreement's block and whether the lower numbers were read starts again.
      const kept = saved?.progress;
      let progress = count(kept?.agreementBlock) && typeof kept.below === 'boolean' ? kept : undefined;
      if (progress !== undefined && (!hash(progress?.digest) || progress.digest !== bind(saved.closingBlock, progress))) return;
      // Carry only the claims used to exclude payments in this saved prefix.
      const { assignments: prior = [] } = completed ?? progress ?? {};
      if (!Array.isArray(prior) || !assignmentsKept(prior)) return;
      // Validate the old digest and its claims first. A different or absent
      // route gets a full history read, without inherited exclusions.
      if (progress && progress.route !== route) progress = undefined;
      for (const [hash, claim] of completed || progress ? prior : blocks?.assignments ?? []) current.assignments.set(hash, claim);
      const record = (closingBlock, checked) => {
        if (!checked) {
          current.assignments.clear();
          return save({ closingBlock });
        }
        checked = { ...checked, route };
        if (current.assignments.size) checked = { ...checked, assignments: [...current.assignments] };
        if (hash(checked.block.hash)) return save({ closingBlock, blocks: row.unpaidClose.blocks, progress: { ...checked, digest: bind(closingBlock, checked) } });
      };
      const saveBlocks = mark => save({ closingBlock: saved.closingBlock, blocks: { ...mark, ...assigned() } });
      const result = await turn.read(() => closedCommitmentProof({ chain, pins, address: current.address, tx: signed,
        closingBlock: saved?.closingBlock, save: record, unpaid: { ...current, progress, blocks, saveBlocks, complete: completed, observeBuild: twoSided ? observeBuild : undefined, remaining: turn.check } }, turn.signal),
      () => timedOut.add(jobId));
      turn.check();
      if (result.timedOut) timedOut.add(jobId);
      else timedOut.delete(jobId);
      if (result.historyMissing) missing.add(jobId);
      if (result.historyMissing === false) missing.delete(jobId);
      if (result.reason === NO_UNPAID_VERSION) withoutVersion.add(jobId);
      if (result.reason === OTHER_BUILD) otherBuild.add(jobId);
      if (completed) {
        if (!result.verifiedBuild || !isDeepStrictEqual(row, await artifacts.get(key))) return;
      } else {
        if (!result.proven) return;
        const { head, first, last } = result, { closingBlock, blocks } = row.unpaidClose;
        if (!blocks || !assignmentsKept(current.assignments)) return;
        const proof = { closingBlock, blocks, head, first, last, ...assigned() };
        await save({ ...proof, digest: hashOf({ scope, ...proof }) });
      }
    }
    turn.check();
    if (completeUnpaidProof(row.unpaidClose, scope) && (!twoSided || row.unpaidClose.closingBlock.build === build) && order(jobId)?.scope === scope) {
      missing.delete(jobId);
      timedOut.delete(jobId);
      if (!returned && current.reports && !await listedForReview(current)) return;
      turn.check();
      const entry = { key, row, artifacts, scope, before, current, allocation, verified: true };
      if (!currentProof(entry)) return;
      if (!returned && current.reports) {
        const openLate = openLateReports(db, jobId, current.reports.binding);
        if (openLate.length) recordLateAbsence(db, jobId, current.reports.binding, openLate);
      }
      if (transport && !compacted.has(key)) {
        const stillCurrent = () => { turn.check(); return currentProof(entry); };
        if (await compactUnpaidDispatch({ transport, artifacts, key, row, seller,
          buyer: current.buyer, owner: current.payee, current: stillCurrent }).catch(() => false)) compacted.add(key);
        turn.check();
        if (!currentProof(entry)) return;
      }
      await chain.checkRoute(turn.signal);
      turn.check();
      if (!currentProof(entry)) return;
      const proof = row.unpaidClose.digest;
      // The store reads the line of a returned two-sided order as its closed commitment. That line never returns a place again.
      const verify = () => !returned && db.inTransaction && proven.get(jobId) === entry && ended(jobId);
      entry.line = { jobId, seller, proof, proven: verify, reports: current.reports };
      if (returned ? twoSided : isDeepStrictEqual(allocation, place(jobId))) proven.set(jobId, entry);
    }
  }

  let reported = 0, reportedTimeouts = 0, reportedLegacy = 0, reportedBuild = 0;
  return {
    // Called without rows when a sweep starts, and with null when the records can't be read.
    begin(rows) {
      if (rows === null) return proven.clear();
      for (const [jobId, entry] of proven) if (!entry.current.twoSided) proven.delete(jobId);
      if (rows === undefined) return;
      // Reconcile all local evidence before the first node read. A withdrawn entry
      // can compare the original line on retry, but cannot end or retire a job.
      const snapshot = new Map(rows);
      for (const [jobId, entry] of proven) {
        if (!snapshot.has(entry.key)) proven.delete(jobId);
        else if (!ended(jobId, snapshot)) entry.verified = false;
      }
    },
    check,
    ended: jobId => ended(jobId),
    lineFor(jobId) {
      const entry = proven.get(jobId);
      if (!entry?.verified) return;
      if (!db.inTransaction || isDeepStrictEqual(entry.allocation, place(jobId))) return entry.line;
      return { ...entry.line, proven: () => false };
    },
    report() {
      // A place can be returned between visits, including during a timed-out sweep.
      const active = db.prepare(`SELECT 1 FROM kit_job_holds h WHERE h.jobId = ? AND NOT EXISTS
        (SELECT 1 FROM kit_slot_retirements r WHERE r.job = h.jobId AND r.job_retired = 1)`);
      for (const jobs of [withoutVersion, otherBuild, missing, timedOut]) {
        for (const job of jobs) if (!active.get(job)) jobs.delete(job);
      }
      if (reportedLegacy !== withoutVersion.size) {
        reportedLegacy = withoutVersion.size;
        process.stderr.write(`Seller places held because ${NO_UNPAID_VERSION}: ${reportedLegacy}\n`);
      }
      if (reportedBuild !== otherBuild.size) {
        reportedBuild = otherBuild.size;
        process.stderr.write(`Seller places held because the unpaid mark names another node version or fork state: ${reportedBuild}\n`);
      }
      if (reported !== missing.size) {
        reported = missing.size;
        process.stderr.write(`Seller places held because the node no longer shows the buyer's wallet transactions: ${reported}\n`);
      }
      if (reportedTimeouts !== timedOut.size) {
        reportedTimeouts = timedOut.size;
        process.stderr.write(`Seller places held because the unpaid proof timed out: ${reportedTimeouts}\n`);
      }
    },
  };
}
