// What the seller's transport store judges from its saved rows and the seller's own readers. Nothing here writes a row.
import { contentHash } from '@kynesyslabs/dacs';
import { admitParticipant } from '@kynesyslabs/dacs/ingress/v1';
import { DACS_SELLER_HTTP_PATHS as PATHS, TP1_PROFILE_REVISION, savedOrderKind } from '@kynesyslabs/dacs/wire';
import { provenUnpaid } from './abandoned-purchase.mjs';
import { isCanonicalEd25519Signature } from './demos-claims.mjs';
import { heldJobRefusal, readSavedRequestFromDb } from './seller-saved-request.mjs';
import { PAYMENT, PROPOSAL, exact, isHash, record } from './seller-transport-body.mjs';

export const CHALLENGE_RATE_WINDOW_MS = 3600000;

/**
 * The one list of the records behind each reservation limit. Reservation accounting counts only these, so
 * a record any of these tables holds counts against every limit. Each source selects `job`, or a unit's
 * `buyer` and `at`; an owner source also selects the buyer, seller and Listing pin that hold the job.
 * Total records are the accounting rows that still count (see RETIRABLE_RESERVATION).
 */
export const RESERVATION_LEDGER = Object.freeze({
  buyerUnits: Object.freeze(['SELECT buyer, at FROM kit_reservations']),
  jobs: Object.freeze(['SELECT job FROM peer_jobs', 'SELECT job FROM peer_context_admissions', 'SELECT jobId AS job FROM kit_job_holds', 'SELECT jobId AS job FROM kit_context_admissions']),
  contextRecords: Object.freeze(['SELECT job FROM peer_context_admissions', 'SELECT jobId AS job FROM kit_job_holds WHERE context = 1', 'SELECT jobId AS job FROM kit_context_admissions']),
  owners: Object.freeze([
    'SELECT job, buyer, seller, pin FROM kit_job_owners',
    "SELECT job, json_extract(context, '$.buyer') AS buyer, json_extract(context, '$.seller') AS seller, json_extract(context, '$.listingPin') AS pin FROM peer_jobs",
    'SELECT job, buyer, seller, listing_pin AS pin FROM peer_context_admissions',
    'SELECT jobId AS job, buyer, seller, listing_pin AS pin FROM kit_job_holds',
    "SELECT job, json_extract(owner, '$.buyer') AS buyer, json_extract(owner, '$.seller') AS seller, json_extract(owner, '$.listingPin') AS pin FROM kit_slot_retirements WHERE owner IS NOT NULL",
    "SELECT jobId AS job, buyer, json_extract(record, '$.seller') AS seller, json_extract(record, '$.listingPin') AS pin FROM kit_context_admissions"]),
});

/** The queries of RESERVATION_LEDGER in one store. */
export function createLedgerSources({ admissions, readPaymentState }) {
  // RESERVATION_LEDGER's sources in this store: the context admission table exists only once a first admission commits.
  const activeK1 = (job, slot) => `SELECT 1 FROM kit_context_admissions k WHERE k.jobId = ${job} AND k.state <> 'aborted' AND NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = k.jobId AND r.${slot}_retired = 1)`;
  const activeHold = job => `SELECT 1 FROM kit_job_holds h WHERE h.jobId = ${job} AND NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = h.jobId AND r.job_retired = 1)`;
  const paymentTracked = column => readPaymentState === null ? `EXISTS (SELECT 1 FROM kit_saved_requests s WHERE s.job = ${column})` : '1';
  const ledgerSources = (kind) => {
    const hasAdmissions = kind !== 'buyerUnits' && admissions();
    return RESERVATION_LEDGER[kind].filter(sql => hasAdmissions || !sql.includes('peer_context_admissions')).map(sql =>
    kind === 'jobs' && sql === 'SELECT job FROM peer_jobs' ? `${sql} WHERE NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = peer_jobs.job AND r.job_retired = 1)` :
    kind !== 'owners' && sql.includes('peer_context_admissions') ? `${sql} WHERE NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = peer_context_admissions.job AND r.${kind === 'jobs' ? 'job' : 'context'}_retired = 1)` :
    kind !== 'owners' && sql.includes('kit_job_holds') ? `${sql}${sql.includes('WHERE') ? ' AND' : ' WHERE'} EXISTS (${activeHold('kit_job_holds.jobId')})` :
    kind !== 'owners' && sql.includes('kit_context_admissions') ? `${sql} WHERE EXISTS (${activeK1('kit_context_admissions.jobId', kind === 'jobs' ? 'job' : 'context')})` : sql);
  };
  return { activeK1, activeHold, paymentTracked, ledgerSources };
}

/** `'two-sided'`, `'ordinary'`, or null when the saved rows of the order do not tell. */
// Only this order's saved buyer admission distinguishes the two-sided path.
// An ordinary opening can also have a policy digest, but no buyer admission.
export function orderKindOf({ db, get, immediate }, jobId) {
  try {
    const { saved, admission } = readSavedRequestFromDb(db, db.inTransaction ? read => read() : immediate, jobId);
    if (saved === undefined || admission === undefined) return null;
    if (admission !== null) {
      const { admittedAt, ...expected } = admission;
      const party = get('SELECT buyer FROM kit_job_owners WHERE job = ?', jobId)?.buyer ?? admission.party;
      return admitParticipant(expected, { jobId, role: 'buyer', party }, admittedAt).ok ? 'two-sided' : null;
    }
    // A retained Vet operation still names a two-sided job after its copy was retired.
    const context = get('SELECT record FROM kit_context_admissions WHERE jobId = ?', jobId);
    if (context) {
      const row = JSON.parse(context.record);
      if (row.jobId !== jobId) return null;
      if (row.vetOperationId != null) return saved === null ? 'two-sided' : null;
    }
    return 'ordinary';
  } catch { return null; }
}

/** The readers that say whether an order was delivered, was never paid or was never committed. A reader that fails proves nothing. */
export function createOrderReads({ db, get, sellerOf, orderKind, admissions, unpaidLine, wireOperationView, retainsCommitmentWork, holdsPayment, retainsOrder }) {
  // A finished delivery can have its proof in the seller's records alone. It never completes an open wire attempt.
  const delivered = view => ['none', 'ended'].includes(view?.state) && view.delivered === true;
  // A completed commitment step reads as closed only when its view says so and a reader of the order's unpaid proof is bound.
  const stepState = (view, jobId) => view?.state === 'completed' && view.closed === true && unpaidLine(jobId)?.jobId === jobId
    ? 'closed' : view?.state;
  // Whether a commitment step answered without that proof. Without a wire reader the accounting tells which steps answered.
  const commitmentAnswered = (jobId, seller) => [PATHS.commitments, PATHS.commitmentSignature].some(path => {
    const view = wireOperationView({ jobId, seller, path });
    return view ? stepState(view, jobId) === 'completed' : Boolean(get("SELECT 1 FROM kit_reservations WHERE jobId = ? AND route = ? AND state = 'completed' LIMIT 1", jobId, path));
  });
  const deliveredOrUnpaid = jobId => {
    try {
      const seller = sellerOf(jobId);
      const payment = wireOperationView({ jobId, seller, path: PAYMENT });
      if (payment?.state === 'completed') {
        const kind = orderKind(jobId);
        return kind === 'ordinary' || (kind === 'two-sided' && payment.delivered === true);
      }
      if (delivered(payment)) return true;
      const operationState = target => target.path === PAYMENT ? payment?.state : stepState(wireOperationView({ ...target, seller }), jobId);
      const known = retainsOrder(jobId) === true;
      // Without a wire reader the accounting ledger can independently prove completion of every reserved operation.
      // Require a stored answer for each operation and a known unpaid order with no answered commitment. A malformed view is never such proof.
      if (payment === null && known && [PROPOSAL, PATHS.commitments, PATHS.commitmentSignature].every(path => wireOperationView({ jobId, seller, path }) === null)) {
        const answers = db.prepare("SELECT MAX(state = 'completed') AS complete FROM kit_reservations WHERE jobId = ? GROUP BY operationId").all(jobId);
        return answers.length > 0 && answers.every(row => row.complete === 1) && !commitmentAnswered(jobId, seller) && retainsCommitmentWork(jobId) === false && holdsPayment(jobId) === false;
      }
      // Earlier stores kept the purchase steps alongside the context effect. Only the admission's own effect is context alone.
      if (!known && get(`SELECT 1 FROM peer_effect_jobs m WHERE m.job = ?
        ${admissions() ? 'AND NOT EXISTS (SELECT 1 FROM peer_context_admissions a WHERE a.job = m.job AND a.effect = m.effect)' : ''} LIMIT 1`, jobId)) return false;
      return provenUnpaid(jobId, { operationState, retainsCommitmentWork, holdsPayment, retainsOrder: () => known });
    } catch { return false; }
  };
  // An unpaid order has no payment step and no recorded payment. An ended step needs the watcher's saved rejections, which the
  // retirement compares again. A completed, open or unreadable step is no such proof.
  const neverPaid = ({ jobId, seller, reports }) => {
    let payment;
    try { payment = wireOperationView({ jobId, seller, path: PAYMENT }); } catch { /* Still read the seller record. */ }
    return holdsPayment(jobId) === false
      && (payment?.state === 'none' || (payment?.state === 'ended' && reports?.view?.state === 'ended'))
      && payment.delivered !== true;
  };
  // No commitment step began, no Agreement is bound and the seller retains no commitment work. Anything unreadable is no such proof.
  const neverCommitted = (jobId, seller) => {
    try {
      return retainsCommitmentWork(jobId) === false && !get('SELECT 1 FROM kit_job_owners WHERE job = ? AND agreement_hash IS NOT NULL', jobId)
        && [PROPOSAL, PATHS.commitments, PATHS.commitmentSignature].every(path => wireOperationView({ jobId, seller, path })?.state === 'none');
    } catch { return false; }
  };
  return { stepState, commitmentAnswered, deliveredOrUnpaid, neverPaid, neverCommitted };
}

/** The plans of the jobs and context records that may leave the store, and the count of orders held by their saved profile. */
export function createReclaimPlans({ db, get, admissions, activeHold, activeK1, paymentTracked, keptProfileText, terminalForReclamation, finishedOrUnpaid, readSavedRequest, damaged, contextCount, maxContextRecords }) {
  function emptyBinding(job) {
    if (get('SELECT 1 FROM peer_effect_jobs WHERE job = ?', job) ||
        (admissions() && get('SELECT 1 FROM peer_context_admissions WHERE job = ?', job))) return false;
    if (get(`SELECT 1 FROM kit_job_owners WHERE job = ? UNION ALL SELECT 1 FROM kit_saved_requests WHERE job = ?
      UNION ALL SELECT 1 FROM kit_payment_transactions WHERE jobId = ? UNION ALL SELECT 1 FROM kit_reservations WHERE jobId = ?
      UNION ALL SELECT 1 FROM kit_job_holds WHERE jobId = ? UNION ALL SELECT 1 FROM kit_context_admissions WHERE jobId = ?`, job, job, job, job, job, job)) return false;
    return keptProfileText(job) === null;
  }
  // `skip` holds jobs another plan already frees, so one job never counts as leaving twice.
  function reclaimableJobs(needed, jobId, time, skip = new Set()) {
    if (!needed || get('SELECT 1 FROM peer_effects e WHERE NOT EXISTS (SELECT 1 FROM peer_effect_jobs m WHERE m.effect = e.effect) LIMIT 1')) return [];
    const hasAdmissions = admissions();
    const jobs = [];
    for (const { job } of db.prepare(`SELECT j.job FROM peer_jobs j WHERE
      ${jobId === undefined ? '' : 'j.job = ? AND '}
      NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = j.job AND r.job_retired = 1 AND ${paymentTracked('r.job')})
      AND NOT EXISTS (SELECT 1 FROM peer_effect_jobs m WHERE m.job = j.job)
      AND NOT EXISTS (${activeHold('j.job')})
      AND NOT EXISTS (${activeK1('j.job', 'job')})
      ${hasAdmissions ? 'AND NOT EXISTS (SELECT 1 FROM peer_context_admissions a WHERE a.job = j.job)' : ''}
      `).iterate(...(jobId === undefined ? [] : [jobId]))) {
      if (!skip.has(job) && (emptyBinding(job) || terminalForReclamation(job))) jobs.push(job);
      if (jobs.length === needed) break;
    }
    if (time === undefined || jobs.length === needed) return jobs;
    // Complete terminal jobs, admission-only ones included, retire only after the context retention window.
    // Active accounted holds and admission holders fence reclamation.
    for (const { job } of db.prepare(`SELECT job FROM (SELECT job FROM peer_jobs${hasAdmissions ? ' UNION SELECT job FROM peer_context_admissions' : ''}) j
      WHERE (EXISTS (SELECT 1 FROM peer_jobs p WHERE p.job = j.job AND NOT ${paymentTracked('p.job')})
        OR NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = j.job AND r.job_retired = 1))
      AND NOT EXISTS (${activeHold('j.job')})
      AND NOT EXISTS (${activeK1('j.job', 'job')}) AND NOT EXISTS (
      SELECT 1 FROM peer_effect_jobs m LEFT JOIN peer_effects e ON e.effect = m.effect WHERE m.job = j.job
      AND (e.state IS NULL OR e.state <> 'complete'))
      ${hasAdmissions ? 'AND NOT EXISTS (SELECT 1 FROM peer_context_admissions a WHERE a.job = j.job AND a.admitted_at > ?)' : ''}`)
      .iterate(...(hasAdmissions ? [time - CHALLENGE_RATE_WINDOW_MS] : []))) {
      if (!jobs.includes(job) && !skip.has(job) && terminalForReclamation(job)) jobs.push(job);
      if (jobs.length === needed) break;
    }
    return jobs;
  }
  // Plan reclamation with reads only. Full-capacity refusals must execute no
  // mutations, even ones a transaction could roll back. Only terminal context
  // slots may retire; unresolved effects and live requests fence retirement.
  function reclaimableContexts(time, count) {
    if (!admissions()) return [];
    count ??= contextCount();
    const needed = Math.max(0, count - maxContextRecords + 1);
    if (!needed) return [];
    const rows = [];
    for (const row of db.prepare(`SELECT a.job, a.effect FROM peer_context_admissions a
      JOIN peer_effects e ON e.effect = a.effect WHERE a.admitted_at <= ? AND e.state = 'complete'
      AND NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = a.job AND r.context_retired = 1)
      AND NOT EXISTS (${activeHold('a.job')})
      AND NOT EXISTS (${activeK1('a.job', 'context')})`).iterate(time - CHALLENGE_RATE_WINDOW_MS)) {
      if (terminalForReclamation(row.job)) rows.push(row);
      if (rows.length === needed) break;
    }
    return rows;
  }
  const unretiredJobs = (time, jobId) => db.prepare(`SELECT job FROM (SELECT jobId AS job FROM kit_context_admissions WHERE state = 'settled' AND admittedAt <= ? UNION SELECT jobId AS job FROM kit_job_holds) candidates
      WHERE NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = candidates.job AND r.job_retired = 1 AND r.context_retired = 1)${jobId === undefined ? '' : ' AND job = ?'}`)
    .all(time - CHALLENGE_RATE_WINDOW_MS, ...(jobId === undefined ? [] : [jobId])).map(row => row.job);
  // The kind of the profile kept for a job, or null when none is kept.
  const keptKind = (jobId, own) => {
    const text = keptProfileText(jobId);
    if (text === null) return null;
    try { return savedOrderKind(JSON.parse(text), own); } catch { return 'unreadable'; }
  };
  // The gate checks the same saved profile for paid and uncertain work. Under a two-sided build it judges two-sided orders only:
  // an ordinary order goes on under its own profile, and one of no readable kind is named and refused by itself.
  function countProfileHolds(agent, profileGate, seller, local) {
    const jobs = new Set((agent.durableSessions?.() ?? []).map(session => session.jobId));
    for (const { job } of db.prepare(`SELECT job FROM kit_job_owners UNION SELECT job FROM peer_jobs
      UNION SELECT job FROM kit_purchase_profiles UNION SELECT job FROM kit_saved_requests
      UNION SELECT jobId FROM kit_context_admissions UNION SELECT jobId FROM kit_payment_transactions
      UNION SELECT jobId FROM kit_job_holds UNION SELECT job FROM peer_effect_jobs
      ${admissions() ? 'UNION SELECT job FROM peer_context_admissions' : ''}`).iterate()) jobs.add(job);
    let held = 0;
    for (const jobId of jobs) {
      if (damaged.has(jobId) || finishedOrUnpaid(jobId)) continue;
      const kind = TP1_PROFILE_REVISION === 'TP-1' ? null : keptKind(jobId, local.profile);
      if (kind === 'ordinary') continue;
      if (kind === 'unreadable') { heldJobRefusal(jobId); continue; }
      try {
        const buyer = db.prepare('SELECT buyer FROM kit_job_owners WHERE job = ?').get(jobId)?.buyer;
        const result = profileGate.verify({ role: 'seller', seller, local, jobId, buyer, ...readSavedRequest(jobId), payment: undefined });
        if (result.ok === true) continue;
      } catch { /* unreadable facts keep new purchases closed */ }
      held++;
    }
    return held;
  }
  return { emptyBinding, reclaimableJobs, reclaimableContexts, unretiredJobs, countProfileHolds };
}

/** Whether `p` names the Agreement that both parties signed for the rfq order in `range`. */
export function boundFinal(range, p) {
  if (!isHash(p.agreementHash) || range.boundAgreementHashOf?.(p.jobId) !== p.agreementHash) return false;
  const agreement = range.transportAgreementOf?.(p.jobId);
  const parties = agreement?.parties, signatures = agreement?.signatures;
  return agreement?.derivedFromPattern === 'rfq' && agreement.jobId === p.jobId && record(agreement.listingRef) && exact(agreement.listingRef, p.listingPin)
    && Array.isArray(parties) && parties.length === 2 && parties[0]?.role === 'buyer' && parties[0].primaryClaim === p.buyer
    && parties[1]?.role === 'seller' && parties[1].primaryClaim === p.seller
    && Array.isArray(signatures) && signatures.length === 2
    && parties.every(({ primaryClaim }) => signatures.some(signature => signature?.party === primaryClaim
      && signature.algorithm === 'ed25519' && isCanonicalEd25519Signature(signature.value)))
    && contentHash(agreement) === p.agreementHash;
}
