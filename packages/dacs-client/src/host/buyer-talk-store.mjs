import { AsyncLocalStorage } from 'node:async_hooks';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import {
  durableRfqLifecycleRecordViolation, durableRfqLifecycleTransitionViolation, isCanonicalJobId,
} from '@kynesyslabs/dacs/negotiate';
import { validBuyerTalk } from '../dacs/negotiation-store.mjs';
import { unconfirmed } from '../dacs/negotiation-view.mjs';
import { PURCHASE_LIMITS } from '../purchase-limits.mjs';
import { PURCHASE_TERMINAL_STATUSES } from '../purchase-status.mjs';
import { checksSaved, withChecks } from './buyer-talk-checks.mjs';

const same = (a, b) => canonicalize(a) === canonicalize(b);
const queues = new Map();
const scope = new AsyncLocalStorage();

// Share the queues across connections. SQLite serializes the final check and
// write across processes. Never leave a purchase transaction open across await.
async function locked(key, context, run) {
  const prior = queues.get(key);
  let release;
  const next = new Promise(resolve => { release = resolve; });
  queues.set(key, next);
  try {
    await prior;
    return await scope.run(context, run);
  } finally {
    context.active = false;
    if (queues.get(key) === next) queues.delete(key);
    release();
  }
}

function ensure(condition) {
  if (!condition) throw new Error('Buyer talk store unavailable');
}

function checkLife(life, talk, text, once) {
  once('lifecycle', talk.jobId, text, () => durableRfqLifecycleRecordViolation(life) === null && canonicalize(life) === text);
  ensure(life.role === 'buyer' && life.jobId === talk.jobId
    && life.session.buyer.primaryClaim === talk.binding.buyer && life.session.seller.primaryClaim === talk.binding.seller);
}

function fixed(talk) {
  const { operationId, jobId, limits, consent, binding, terms } = talk;
  return { operationId, jobId, limits, consent, binding, terms };
}

export function openBuyerTalkStore({ db, store, accountId, buyer, stopped, checkStart, limits = PURCHASE_LIMITS }) {
  const key = db.location() || db;
  const owner = {};
  const transaction = fn => store.transaction(db, fn);
  transaction(() => db.exec(`CREATE TABLE IF NOT EXISTS buyer_talks (
    job_id TEXT PRIMARY KEY NOT NULL REFERENCES operations(job_id),
    operation_id TEXT UNIQUE NOT NULL REFERENCES operations(id),
    account_id TEXT NOT NULL, buyer TEXT NOT NULL, talk TEXT NOT NULL, lifecycle TEXT
  ) STRICT`));
  const select = db.prepare('SELECT * FROM buyer_talks WHERE job_id = ?');
  const purchase = db.prepare("SELECT id, status, withdrawn_at FROM operations WHERE job_id = ? AND account_id = ? AND kind = 'purchase'");

  // The last talk text and history text whose content was found good, in memory only. Only exactly the same text of the same job is not checked again.
  const good = {};
  function once(field, jobId, text, check) {
    if (good[field] === jobId + text) return;
    ensure(check());
    good[field] = jobId + text;
  }

  function read(jobId) {
    ensure(isCanonicalJobId(jobId));
    const row = select.get(jobId);
    if (!row) return { talk: null, lifecycle: null };
    const talk = JSON.parse(row.talk);
    ensure(row.account_id === accountId && row.buyer === buyer && row.operation_id === talk.operationId && talk.binding.buyer === buyer);
    once('talk', jobId, row.talk, () => validBuyerTalk(talk, accountId, jobId) && canonicalize(talk) === row.talk);
    const lifecycle = row.lifecycle === null ? null : JSON.parse(row.lifecycle);
    if (row.lifecycle !== null) checkLife(lifecycle, talk, row.lifecycle, once);
    checksSaved(talk.binding);
    return { talk, lifecycle };
  }

  // The one step that adds the session and both check results. It joins the check's own transaction, takes only a talk
  // that has done nothing yet, and never replaces what it saved: the same facts are accepted, others are a conflict.
  function saveChecks(jobId, facts) {
    const held = scope.getStore();
    ensure(held?.owner === owner && held.active && held.jobId === jobId);
    return transaction(() => {
      const { talk: old, lifecycle } = read(jobId);
      if (!old) return { status: 'missing' };
      const binding = withChecks(old.binding, facts);
      if (checksSaved(old.binding)) return same(binding, old.binding) ? { status: 'existing', record: old } : { status: 'conflict' };
      ensure(stopped() === false && !lifecycle && !old.buyerStopped && !old.stop && !old.terminalCause && old.channelId === undefined
        && !old.entry && !old.slots?.length && !old.submissions.length);
      const next = { ...old, binding, revision: old.revision + 1 };
      const result = db.prepare('UPDATE buyer_talks SET talk = ? WHERE job_id = ? AND talk = ?').run(canonicalize(next), jobId, canonicalize(old));
      ensure(result.changes === 1);
      const record = read(jobId).talk;
      ensure(same(record, next));
      return { status: 'written', record };
    });
  }

  function withCapacityLock(run) {
    ensure(!scope.getStore()?.active);
    return locked(key, { owner, active: true }, run);
  }

  function withJobLock(jobId, run) {
    const outer = scope.getStore();
    ensure(isCanonicalJobId(jobId) && (!outer?.active || (outer.owner === owner && !outer.jobId)));
    const context = { owner, jobId, active: true, capacity: outer };
    return locked(JSON.stringify([String(key), jobId]), context, () => {
      const current = purchase.get(jobId, accountId);
      const { talk, lifecycle } = read(jobId);
      ensure(current && (!talk || current.id === talk.operationId));
      const payment = { awaiting_approval: 'committed', approved: 'committed', payment_handoff: 'checking',
        broadcast_reported: 'checking', payment_uncertain: 'checking', settled_verified: 'paid' }[current.status];
      return run({ talk, lifecycle, payment,
        stopped: stopped() !== false || current.withdrawn_at !== null || PURCHASE_TERMINAL_STATUSES.has(current.status),
        unclearMessage: lifecycle ? unconfirmed({ talk, lifecycle }) : Boolean(talk?.submissions.length) });
    });
  }

  function full() {
    const rows = db.prepare(`SELECT t.account_id, t.buyer, o.status FROM buyer_talks t
      LEFT JOIN operations o ON o.id = t.operation_id AND o.job_id = t.job_id AND o.account_id = t.account_id
      WHERE t.account_id = ? OR t.buyer = ?`).all(accountId, buyer);
    const open = rows.filter(row => !PURCHASE_TERMINAL_STATUSES.has(row.status));
    return open.filter(row => row.account_id === accountId).length >= limits.maxUnpaidPerAccount
      || open.filter(row => row.buyer === buyer).length >= limits.maxUnpaidPerWallet;
  }

  function adapter(field) {
    function save(role, jobId, expected, input) {
      const held = scope.getStore(), create = expected === null;
      ensure(held?.owner === owner && held.active && held.jobId === jobId && role === 'buyer');
      const text = canonicalize(input), next = JSON.parse(text);
      return transaction(() => {
        const saved = read(jobId), old = saved[field];
        if (create && old) return same(old, next) ? { status: 'existing', record: old } : { status: 'conflict' };
        if (!create && !old) return { status: 'missing' };
        if (!create && old.revision !== expected) return { status: 'stale' };
        ensure(next.revision === (create ? 0 : expected + 1));
        if (field === 'talk') {
          ensure(validBuyerTalk(next, accountId, jobId) && next.binding.buyer === buyer);
          if (!create) {
            if (!same(fixed(next), fixed(old))) return { status: 'conflict' };
            ensure(next.lastClock >= old.lastClock && (!old.buyerStopped || next.buyerStopped));
          }
        } else {
          checkLife(next, saved.talk, text, once);
          if (!create) ensure(durableRfqLifecycleTransitionViolation(old, next) === null);
        }
        if (create && field === 'talk') {
          ensure(held.capacity?.active && stopped() === false && checkStart(next));
          if (full()) return { status: 'busy' };
          db.prepare('INSERT INTO buyer_talks(job_id, operation_id, account_id, buyer, talk) VALUES (?, ?, ?, ?, ?)')
            .run(jobId, next.operationId, accountId, buyer, text);
        } else {
          const result = db.prepare(`UPDATE buyer_talks SET ${field} = ? WHERE job_id = ? AND ${field} IS ?`)
            .run(text, jobId, old && canonicalize(old));
          ensure(result.changes === 1);
        }
        const record = read(jobId)[field];
        ensure(same(record, next));
        return { status: create ? 'created' : 'written', record };
      });
    }
    return {
      load(role, jobId) {
        ensure(role === 'buyer');
        const record = read(jobId)[field];
        return record ? { status: 'ok', record } : { status: 'missing' };
      },
      create: record => save(record.role, record.jobId, null, record),
      compareAndSwap: (role, jobId, revision, record) => save(role, jobId, revision, record),
    };
  }
  function pendingTalks() {
    return db.prepare(`SELECT t.operation_id FROM buyer_talks t JOIN operations o ON o.id = t.operation_id
      AND o.account_id = t.account_id AND o.job_id = t.job_id WHERE t.account_id = ? AND t.buyer = ?
      AND t.lifecycle IS NOT NULL AND o.kind = 'purchase' AND o.status = 'agreement_pending'`).all(accountId, buyer);
  }
  return { withCapacityLock, withJobLock, savedJob: read, pendingTalks, saveChecks, talk: adapter('talk'), lifecycle: adapter('lifecycle') };
}
