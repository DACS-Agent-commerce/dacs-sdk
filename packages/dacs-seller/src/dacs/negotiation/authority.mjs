import { canonicalize, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { kitOperationAdmitted } from '../../kit-operation-guard.mjs';
import { createAgentEffectSigner } from '../agent-effect-signer.mjs';
import { readSellerProfileFacts } from '../seller-saved-request.mjs';
import { admissionFor, withLaterFacts } from './admission.mjs';
import { safeTime as time } from './clock.mjs';
import { stopDeadline } from './wait-end.mjs';
import { signingTarget } from './signing-target.mjs';

const same = (a, b) => canonicalize(a) === canonicalize(b);
const ok = value => ({ ok: true, value });
const refuse = code => ({ ok: false, code });
const held = Object.freeze(refuse('store'));
const denied = Object.freeze(refuse('denied'));
const revisions = (row, life) => ({ talk: row.revision, lifecycle: life === null ? null : life.revision });
class DenyError extends Error {}

const TERMINAL_KINDS = ['turn', 'receipt', 'proof'];
const rawSignature = sig => {
  if (typeof sig !== 'string' || sig.length === 0) return null;
  const raw = Buffer.from(sig, 'base64url');
  return raw.length === 64 && raw.toString('base64url') === sig ? raw : null;
};

function savedAbort(row, at) {
  const slots = row.signatureSlots;
  if (!slots || typeof slots !== 'object' || slots.agreement || row.agreementApproval !== undefined) return false;
  const aborts = Object.entries(slots).filter(([name, slot]) => name.startsWith('turn:') && slot?.target?.type === 'abort');
  if (aborts.length !== 1) return false;
  const [name, slot] = aborts[0];
  const seq = Number(name.slice(5));
  const { target, domain, bytes, signer, signature, approval } = slot;
  if (!Number.isSafeInteger(seq) || seq <= 0 || name !== 'turn:' + seq
      || domain !== 'dacs-canonical-channel-message:v1:' || signer !== row.binding?.seller
      || target.sender !== row.binding?.seller || target.sequence !== seq || !rawSignature(signature)) return false;
  const r = target.body?.reason;
  if (r === 'invalid-message' && (!time(row.preStopDeadline) || at > row.preStopDeadline)) return false;
  if (approval?.action !== 'abort' || approval.sequence !== seq || approval.reason !== r) return false;
  try {
    if (bytes !== Buffer.from(signedBytes(domain, sha256Hex(canonicalize(target)))).toString()) return false;
  } catch { return false; }
  if (row.terminalCause !== undefined) {
    const okEnd = (row.terminalCause === 'stopped' && row.stopped === true && r === 'withdrawn')
      || (row.terminalCause === 'channel-failure' && r === 'channel-failure')
      || (row.terminalCause === 'aborted' && r === 'invalid-message');
    if (!okEnd) return false;
  }
  return !row.stopped || r === 'withdrawn';
}

// read and current are synchronous, job-scoped readers. Refresh the authenticated view after
// each wait. Unknown standing, cancellation or Stop must never produce an affirmative reading.
// Callers of admit and maySellerSign must not already hold the job lock.
export function createSellerAuthority(host = {}) {
  const { talk, lifecycle, now, current, read, authorize, effectBoundary, effectSigner, pinVersion } = host;
  const sign = createAgentEffectSigner({ effectBoundary, effectSigner, pinVersion });

  function check(row, at, kind, facts) {
    const result = current(row.jobId);
    if (!kitOperationAdmitted() || result?.ok !== true || pinVersion !== row.binding?.versions?.pinVersion) return null;
    const live = result.value;
    if (live.kill !== false || live.shutdown !== false || row.paused !== false || live.revision.talk !== row.revision
        || (row.terminalCause !== undefined && !TERMINAL_KINDS.includes(kind))
        || (row.closedAt !== undefined && (!Number.isSafeInteger(row.closedAt) || row.closedAt > row.B || row.closedAt > at))
        || (row.purchase ? live.purchaseStop !== false : live.stop !== false && !(kind && live.stop === true))
        || (row.stopped !== false && !kind) || (row.closedAt === undefined && at > row.B)
        || (row.closedAt !== undefined && !row.purchase && at > row.B + 1_260_000)) return null;
    const evidence = admissionFor(host, row, facts ? { ...live, facts } : live, at);
    return evidence && { live, evidence };
  }

  function talkAllowed(jobId) {
    try {
      const row = read(jobId);
      return row?.jobId === jobId && row.admission !== undefined && check(row, now()) !== null;
    } catch { return false; }
  }

  function terminalAllowed(jobId, kind) {
    try {
      if (!TERMINAL_KINDS.includes(kind)) return false;
      const row = read(jobId);
      const at = now();
      if (row?.jobId !== jobId || row.admission === undefined || row.purchase
          || (row.stopped !== true && row.terminalCause === undefined)
          || (row.closedAt !== undefined && kind !== 'proof')
          || !time(at) || !time(row.B) || at > row.B) return false;
      const checked = check(row, at, kind);
      if (!checked || (checked.live.stop && row.stopped !== true)) return false;
      return kind !== 'turn' || savedAbort(row, at);
    } catch { return false; }
  }

  async function swap(row, at, changes) {
    const next = { ...row, ...changes, revision: row.revision + 1, lastClock: at };
    const saved = await talk.compareAndSwap('seller', row.jobId, row.revision, next);
    const loaded = await talk.load('seller', row.jobId);
    return saved.status === 'written' && loaded.status === 'ok' && same(next, loaded.record) ? loaded.record : null;
  }

  async function admit(jobId) {
    if (![talk?.withJob, talk?.load, talk?.compareAndSwap, host.readPayment, host.readSavedRequest, current, now, read]
      .every(f => typeof f === 'function')) return refuse('runtime');
    try {
      return await talk.withJob(jobId, async () => {
        const loaded = await talk.load('seller', jobId);
        if (loaded.status !== 'ok') return held;
        const row = loaded.record;
        if (row.jobId !== jobId || row.closedAt !== undefined || row.purchase) return denied;
        if (row.admission === undefined) {
          const facts = await readSellerProfileFacts({ jobId, readPayment: host.readPayment, readSavedRequest: host.readSavedRequest });
          const at = now();
          // The later facts and the evidence for them are one write, before the seller answers.
          const joined = withLaterFacts(row, current(jobId)?.value);
          const checked = check(joined, at, null, facts);
          if (!checked) return denied;
          if (!await swap(row, at, { binding: joined.binding, admission: checked.evidence })) return held;
        }
        return talkAllowed(jobId) ? ok(true) : denied;
      });
    } catch { return held; }
  }

  function target(row, life, kind, bytes, approval) {
    if (!row.admission || (row.terminalCause !== undefined && kind === 'turn' && life?.draft?.type !== 'abort')) return null;
    if (life) {
      if (life.session.channelId !== life.channelId || !same(life.session.listingPin, row.binding.listingPin)) return null;
      const { sellerAboutBuyer, buyerAboutSeller } = row.admission.mutual;
      for (const [role, pass] of [['buyer', sellerAboutBuyer], ['seller', buyerAboutSeller]]) {
        const party = life.session[role];
        if (party.primaryClaim !== row.binding[role] || party.bundleHash !== pass.record.bundleHash
            || !same(party.vetRecordRef, pass.receipt)) return null;
      }
    }
    const at = now();
    const checked = check(row, at, kind);
    if (!checked || !same(checked.live.revision, revisions(row, life))) return null;
    const { live } = checked;
    const permit = authorize(row, life, kind, at);
    if (permit?.ok !== true || !same(permit.value.approval, approval) || !approval
        || !Number.isSafeInteger(permit.value.through) || at > permit.value.through
        || live.settingsRevision !== row.settingsRevision || !same(live.settings, row.settings)) return null;
    const built = signingTarget(row, life, kind, approval, live.socket, at);
    if (!built || !bytes.equals(Buffer.from(built.slot.bytes))) return null;
    if (live.stop && (!row.stopped || (kind !== 'receipt' && kind !== 'proof' && built.slot.target.type !== 'abort'))) return null;
    if (built.slot.target.type === 'abort' && built.slot.target.body?.reason === 'invalid-message') {
      const preStopDeadline = stopDeadline(row, life);
      if (preStopDeadline === null || at > Math.min(row.B, preStopDeadline)) return null;
      return { ...built, at, preStopDeadline };
    }
    return { ...built, at };
  }

  async function useSlot(asksKey, jobId, revision, kind, bytes, approval) {
    if (![talk?.withJob, talk?.load, talk?.compareAndSwap, lifecycle?.load, current, now, authorize,
      effectBoundary?.signPass, effectSigner?.sign].every(f => typeof f === 'function')) return refuse('runtime');
    if (!(bytes instanceof Uint8Array) || !Number.isSafeInteger(revision?.talk)
        || (revision.lifecycle !== null && !Number.isSafeInteger(revision.lifecycle))) return refuse('invalid');
    try {
      const exact = Buffer.from(bytes);
      const request = structuredClone({ revision, approval });
      return await talk.withJob(jobId, async () => {
        const loaded = await talk.load('seller', jobId);
        const state = await lifecycle.load('seller', jobId);
        if (loaded.status !== 'ok' || !['ok', 'missing'].includes(state.status)) return held;
        let row = loaded.record;
        const life = state.status === 'ok' ? state.record : null;
        if (row.jobId !== jobId || !same(request.revision, revisions(row, life))) return refuse('changed');
        const build = () => target(row, life, kind, exact, request.approval);
        const first = build();
        if (!first) return denied;
        const { id, slot, at } = first;
        const saved = row.signatureSlots[id];
        const save = (entry, time, extra = {}) => swap(row, time, {
          ...extra, signatureSlots: { ...row.signatureSlots, [id]: entry },
          ...('preStopDeadline' in first ? { preStopDeadline: first.preStopDeadline } : {}),
        });
        if (saved === undefined) {
          row = await save(slot, at, kind === 'agreement' ? { agreementApproval: slot.target } : {});
          if (!row) return held;
        } else if (!same(saved, saved.signature === undefined ? slot : { ...slot, signature: saved.signature })) return refuse('changed');
        const recheck = () => {
          const fresh = build();
          if (!fresh || fresh.id !== id || !same(fresh.slot, slot)) throw new DenyError('denied');
          return fresh.at;
        };
        if (!asksKey) {
          recheck();
          return ok(true);
        }
        let signature = saved?.signature;
        if (signature === undefined) {
          const raw = await sign(exact, { jobId, lane: `talk-${jobId}`, recheck });
          if (!(raw instanceof Uint8Array) || raw.length !== 64) return denied;
          signature = Buffer.from(raw).toString('base64url');
          const latest = await talk.load('seller', jobId);
          if (latest.status !== 'ok') return held;
          if (latest.record.revision !== row.revision
              || (kind === 'entry' && !same(latest.record.entry, row.entry))) return refuse('changed');
          row = await save({ ...slot, signature }, recheck());
          if (!row) return held;
        }
        recheck();
        const raw = rawSignature(signature);
        return raw ? ok(Uint8Array.from(raw)) : held;
      });
    } catch (error) { return error instanceof DenyError ? denied : held; }
  }

  const maySellerSign = (jobId, revision, kind, bytes, approval) => useSlot(true, jobId, revision, kind, bytes, approval);
  // Saves the Agreement's one slot and its approval in one write. The key is asked later and only for this same slot.
  const reserveAgreement = async (jobId, revision, kind, bytes, approval) => kind === 'agreement'
    ? useSlot(false, jobId, revision, kind, bytes, approval) : refuse('invalid');

  return Object.freeze({ admit, talkAllowed, terminalAllowed, reserveAgreement, maySellerSign });
}
