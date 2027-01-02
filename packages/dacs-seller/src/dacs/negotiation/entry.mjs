import { webcrypto } from 'node:crypto';
import { canonicalize, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import {
  DACS_SELLER_HTTP_PATHS as paths, WireError, admitPreAgreementRequest, classifyPurchase, completeWireEffect,
  inspectWireOperation, parseRelay, resumeAcceptedRequest, wireOperationBinding, wireOperationId, wireRequestHash,
} from '@kynesyslabs/dacs/wire';
import { kitOperationAdmitted } from '../../kit-operation-guard.mjs';
import { admissionRecordReader } from '../seller-admission-transaction.mjs';
import { matchesRange } from '../seller-range-scope.mjs';
import { isHex64 } from '../seller-saved-request.mjs';
import { SellerTransportError } from '../seller-transport-auth.mjs';
import { openWireRequest } from '../seller-wire-requests.mjs';
import { createSellerAuthority } from './authority.mjs';

const same = (a, b) => canonicalize(a) === canonicalize(b);
const hash = value => sha256Hex(canonicalize(value));
const domain = 'dacs-x-rfq-entry:v1:';
const fail = (code, status = 409) => { throw new SellerTransportError(code, status); };
const changed = () => fail('changed');
const unavailable = () => fail('operation_uncertain', 503);
const plainRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const uint = value => Number.isSafeInteger(value) && value >= 0;
const isBase64Url64 = value => typeof value === 'string' && Buffer.from(value, 'base64url').length === 64
  && Buffer.from(value, 'base64url').toString('base64url') === value;
const secretNames = ['entrySecret', 'openingSecret', 'talkKey'];

function slotWithoutSignature(slot) {
  if (!plainRecord(slot)) return null;
  const rest = { ...slot };
  delete rest.signature;
  return rest;
}

function validUnsignedEntrySlot(row) {
  const slot = row?.signatureSlots?.entry;
  const target = row?.entry?.unsigned;
  if (!plainRecord(slot) || !plainRecord(target)) return false;
  if (!same(Object.keys(slot).sort(), ['approval', 'bytes', 'domain', 'signer', 'target'])) return false;
  if (slot.domain !== domain || slot.signer !== row.binding?.seller || !same(slot.target, target)) return false;
  if (!plainRecord(slot.approval) || !same(Object.keys(slot.approval), ['entryHash'])) return false;
  const entryHash = hash(target);
  return slot.approval.entryHash === entryHash
    && typeof slot.bytes === 'string'
    && slot.bytes === Buffer.from(signedBytes(domain, entryHash)).toString();
}

function validSignedEntrySlot(row) {
  const slot = row?.signatureSlots?.entry;
  if (!plainRecord(slot) || !Object.hasOwn(slot, 'signature') || !isBase64Url64(slot.signature)) return false;
  if (!same(Object.keys(slot).sort(), ['approval', 'bytes', 'domain', 'signature', 'signer', 'target'])) return false;
  return validUnsignedEntrySlot({ ...row, signatureSlots: { entry: slotWithoutSignature(slot) } });
}

function entrySlotState(row) {
  if (!plainRecord(row?.signatureSlots)) return 'unknown';
  if (!Object.hasOwn(row.signatureSlots, 'entry')) return 'none';
  if (validUnsignedEntrySlot(row)) return 'unsigned';
  if (validSignedEntrySlot(row)) return 'signed';
  return 'unknown';
}

function validEntryDraft(row) {
  const { entry } = row;
  if (!plainRecord(entry) || !plainRecord(entry.unsigned)) return false;
  if (entry.sealedReply !== undefined) return true;
  if (typeof entry.identity !== 'string' || !entry.identity.length || !uint(entry.issuedAt)) return false;
  if (entry.bindingIdentity !== undefined && (typeof entry.bindingIdentity !== 'string' || !entry.bindingIdentity.length)) return false;
  if (entry.requestExpiresAt !== undefined && !uint(entry.requestExpiresAt)) return false;
  return isHex64(entry.unsigned.entryKey);
}

function validSecrets(row) {
  if (row.secrets === undefined) return true;
  if (!plainRecord(row.secrets)) return false;
  return Object.entries(row.secrets).every(([name, value]) =>
    secretNames.includes(name) && typeof value === 'string' && value.length > 0);
}

function validJournalView(view) {
  if (!plainRecord(view)) return false;
  if (view.state === 'none') return true;
  if (!isHex64(view.binding)) return false;
  if (view.state === 'pending') return uint(view.attempt) && isHex64(view.requestHash) && uint(view.leaseUntil);
  if (view.state === 'ended') return uint(view.attempt) && isHex64(view.requestHash) && uint(view.superseded);
  if (view.state === 'completed') return plainRecord(view.outcome) && Number.isInteger(view.outcome.status) && typeof view.outcome.text === 'string';
  return false;
}

function acceptedContext(wire, jobId) {
  const row = admissionRecordReader(wire.store)(jobId);
  const ledger = wire.store.challenges;
  if (row?.jobId !== jobId || row.state !== 'settled' || row.contextOutcome !== 'success' || !matchesRange(wire.range, row)
      || !ledger.acceptedForEntry({ jobId, nonce: row.nonce, buyer: row.buyer, presentationHash: row.presentationHash,
        challengeScopeHash: ledger.retained(row.nonce)?.challengeScopeHash })) fail('session_context_required');
  return row;
}

// A successful context can outlive the process that was to save the two
// Vet results. Only the exact retained reservation can finish that step.
export async function admitEntry(host, authority, jobId) {
  try {
    const row = host.read?.(jobId);
    if (!row || row.purchase || row.terminalCause || row.closedAt !== undefined || host.wire.stopped() !== false) return false;
    const context = acceptedContext(host.wire, jobId);
    if (row.jobId !== jobId || row.binding.buyer !== context.buyer || row.binding.seller !== context.seller
        || !same(row.binding.listingPin, context.listingPin) || row.binding.contextScopeHash !== context.contextScopeHash) return false;
    return (await authority.admit(jobId)).ok === true;
  } catch { return false; }
}

// The command context comes only from the dispatcher. Its precheck also authenticates the
// frozen challenge and presentation when the session already has an Agreement.
function checkCommand(host, command, opened, row, listing) {
  const { jobId, binding } = row;
  const { capabilityDigest, generation, scope, lease } = command;
  const live = host.capabilityStore.readCapabilityJob({ jobId, lease });
  if (command.jobId !== jobId || scope.agreementHash !== null || scope.endpoint !== listing.seller.publicEndpoint
      || !isHex64(capabilityDigest) || !Number.isSafeInteger(generation) || generation < 1
      || live?.jobId !== jobId || live.generation !== generation || live.capabilityDigest !== capabilityDigest
      || live.expiresAt !== binding.session.expiresAt || live.delegationExpiresAt !== live.expiresAt
      || opened.delegation?.payload.expiresAt !== live.expiresAt || command.checkEntry() !== binding.contextScopeHash) changed();
}

function entryScope(host, opened, command, context, relay, inspectEntry) {
  const { wire } = host;
  const { payload: request } = opened;
  const { jobId } = request;
  const { nonce, presentationHash } = context;
  const requestExpiresAt = request.expiresAt;
  const requestCore = { ...request };
  delete requestCore.nonce;
  delete requestCore.expiresAt;
  const bindingIdentity = hash({ nonce, presentationHash, requestCore, delegation: opened.delegation,
    generation: command?.generation ?? null, capabilityDigest: command?.capabilityDigest ?? null });
  const identity = hash({ nonce, presentationHash, requestHash: wireRequestHash(request), delegation: opened.delegation,
    generation: command?.generation ?? null, capabilityDigest: command?.capabilityDigest ?? null });
  const expectedBinding = wireOperationBinding(request);

  let decision = null;
  let activeAttempt = null;
  let prepared = false;
  let entryReplaced = false;
  const hasJournalReader = () => Boolean(inspectEntry) || typeof wire.journal?.directory === 'string';

  function readAttemptView() {
    try {
      const view = inspectEntry
        ? inspectEntry()
        : typeof wire.journal?.directory === 'string' ? inspectWireOperation(wire.journal, request) : null;
      return validJournalView(view) ? view : null;
    } catch { return null; }
  }

  function attemptEndedOrLapsed(view, now) {
    if (!validJournalView(view) || view.state === 'none' || view.binding !== expectedBinding) return false;
    return view.state === 'ended' || (view.state === 'pending' && now >= view.leaseUntil);
  }

  function ownAttemptLive(now) {
    if (!activeAttempt || activeAttempt.state !== 'pending') return false;
    if (activeAttempt.hasLease && now >= activeAttempt.leaseUntil) return false;
    const view = readAttemptView();
    if (view === null) return !hasJournalReader();
    if (activeAttempt.hasLease) {
      return view.state === 'pending' && view.binding === expectedBinding
        && view.attempt === activeAttempt.attempt && view.leaseUntil === activeAttempt.leaseUntil
        && now < view.leaseUntil;
    }
    return view.state === 'pending' && view.binding === expectedBinding && now < view.leaseUntil;
  }

  function ownAttemptCompleted() {
    if (!activeAttempt || activeAttempt.state !== 'completed') return false;
    const view = readAttemptView();
    if (view === null) return !hasJournalReader();
    return view.state === 'completed' && view.binding === expectedBinding;
  }

  function replaceableDraft(row, now) {
    const { entry } = row;
    const slotState = entrySlotState(row);
    if (!entry || entry.identity === identity) return false;
    return (slotState === 'none' || slotState === 'unsigned') && !entry.sealedReply
      && row.closedAt === undefined && !row.purchase
      && typeof entry.bindingIdentity === 'string' && entry.bindingIdentity === bindingIdentity
      && uint(entry.requestExpiresAt) && now >= entry.requestExpiresAt;
  }

  function signedRecoverable(row) {
    return Boolean(row.entry && row.entry.identity === identity && entrySlotState(row) === 'signed');
  }

  function begin(effect, mode) {
    if (!['new', 'recover', 'completed'].includes(effect?.state)) unavailable();
    if (mode.replacing && effect.state !== 'recover') changed();
    if (effect.state === 'new' || effect.state === 'recover') {
      const hasLease = effect.attempt !== undefined || effect.leaseUntil !== undefined;
      if (hasLease && (!uint(effect.attempt) || !uint(effect.leaseUntil))) unavailable();
      if (hasJournalReader() && !hasLease) unavailable();
      decision = mode.replacing ? 'replace' : mode.recovering ? 'recover-signed' : 'normal';
      activeAttempt = { attempt: hasLease ? effect.attempt : null, leaseUntil: hasLease ? effect.leaseUntil : null,
        hasLease, state: 'pending' };
    } else {
      decision = 'normal';
      activeAttempt = null;
    }
  }

  function completeAttempt() {
    if (activeAttempt) activeAttempt.state = 'completed';
  }

  function markPrepared() {
    prepared = true;
  }

  function canEndAttempt() {
    if (entryReplaced || !activeAttempt || activeAttempt.state !== 'pending') return false;
    const now = wire.now();
    if (!uint(now) || (activeAttempt.hasLease && now >= activeAttempt.leaseUntil)) return false;
    return hasJournalReader() ? ownAttemptLive(now) : true;
  }

  function check(row, fresh = false) {
    const now = wire.now();
    if (!kitOperationAdmitted() || wire.stopped() !== false) fail('seller_stopped', 503);
    if (!uint(now) || !uint(row?.lastClock) || now < row.lastClock) fail('peer_expired', 408);
    if (activeAttempt?.state === 'pending' && !ownAttemptLive(now)) fail('seller_effect_pending', 503);
    let replacing;
    let recovering;
    if (decision === null) {
      const view = readAttemptView();
      const endedOrLapsed = attemptEndedOrLapsed(view, now);
      replacing = replaceableDraft(row, now) && endedOrLapsed;
      recovering = signedRecoverable(row) && endedOrLapsed;
    } else if (activeAttempt?.state === 'completed') {
      replacing = false;
      recovering = decision === 'recover-signed' && signedRecoverable(row) && ownAttemptCompleted();
    } else {
      replacing = decision === 'replace' && !prepared && replaceableDraft(row, now);
      recovering = decision === 'recover-signed' && signedRecoverable(row);
    }
    if (now >= requestExpiresAt && !recovering) fail('peer_expired', 408);
    if (!same(acceptedContext(wire, jobId), context) || !same(host.relay, relay)) changed();
    const { binding, entry, B } = row;
    if (row.jobId !== jobId || row.purchase || binding.contextScopeHash !== request.agreementHash
        || binding.buyer !== request.buyer || binding.seller !== request.seller || !same(binding.listingPin, request.listingPin)) changed();
    const listing = JSON.parse(binding.listingBytes);
    const kind = classifyPurchase({ disposition: 'verified', listing, pin: binding.listingPin });
    if (kind.kind !== 'rfq') changed();
    if (command) {
      if (command.scope.buyer !== binding.buyer || command.scope.seller !== binding.seller
          || !same(command.scope.listingPin, binding.listingPin) || command.scope.identityPresentationHash !== presentationHash) changed();
      checkCommand(host, command, opened, row, listing);
    }
    if (fresh && !replacing) changed();
    const issuedAt = replacing || !entry ? now : entry.issuedAt;
    const expiresAt = Math.min(issuedAt + kind.timeoutSec * 1000, B);
    if (now > expiresAt) fail('expired');
    const unsigned = entryKey => ({ entryVersion: '1', jobId, buyer: binding.buyer, seller: binding.seller,
      listingRef: binding.listingPin, ...relay, entryKey, expiresAt });
    if (entry && !replacing && (entry.identity !== identity || !uint(issuedAt) || issuedAt > now
        || !isHex64(entry.unsigned.entryKey) || !same(entry.unsigned, unsigned(entry.unsigned.entryKey)))) {
      if (prepared && entry.identity !== identity) entryReplaced = true;
      changed();
    }
    return { issuedAt, unsigned, replacing, recovering };
  }

  // The signing pass calls current again at the key and before attaching a signature.
  const authority = createSellerAuthority({ ...host, now: wire.now, current(id) {
    check(host.read(id));
    return host.current(id);
  } });
  function allowed(row, fresh = false) {
    const target = check(row, fresh);
    if (!authority.talkAllowed(jobId)) fail('seller_stopped', 503);
    return target;
  }
  return { allowed, begin, completeAttempt, prepared: markPrepared, canEndAttempt, identity, bindingIdentity, requestExpiresAt, authority };
}

async function prepare(talk, row, scope, replacing = false) {
  if (row.entry && !replacing) {
    scope.prepared();
    return row;
  }
  const slotState = entrySlotState(row);
  if (slotState === 'signed' || slotState === 'unknown' || row.closedAt !== undefined
      || (!replacing && row.secrets?.entrySecret)) unavailable();
  if (replacing && (!row.entry || row.entry.sealedReply)) unavailable();
  const pair = await webcrypto.subtle.generateKey('X25519', true, ['deriveBits']);
  const { x, d } = await webcrypto.subtle.exportKey('jwk', pair.privateKey);
  const entryKey = Buffer.from(x, 'base64url').toString('hex');
  if (!isHex64(entryKey) || Buffer.from(d, 'base64url').length !== 32) unavailable();
  const { issuedAt, unsigned } = scope.allowed(row, replacing);
  const signatureSlots = { ...row.signatureSlots };
  if (replacing) delete signatureSlots.entry;
  const next = { ...row, revision: row.revision + 1, lastClock: issuedAt,
    signatureSlots,
    secrets: { ...row.secrets, entrySecret: d },
    entry: { identity: scope.identity, bindingIdentity: scope.bindingIdentity,
      requestExpiresAt: scope.requestExpiresAt, issuedAt, unsigned: unsigned(entryKey) } };
  const saved = await talk.compareAndSwap('seller', row.jobId, row.revision, next);
  if (saved.status !== 'written') unavailable();
  scope.prepared();
  return next;
}

function signingSlot(row) {
  const target = row.entry.unsigned;
  const approval = { entryHash: hash(target) };
  const bytes = Buffer.from(signedBytes(domain, approval.entryHash)).toString();
  return { domain, target, bytes, approval, signer: row.binding.seller };
}

async function load(talk, jobId, scope) {
  const loaded = await talk.load('seller', jobId);
  if (loaded?.status !== 'ok' || !plainRecord(loaded.record)) unavailable();
  const row = loaded.record;
  if (row.jobId !== jobId || !plainRecord(row.binding) || !plainRecord(row.signatureSlots) || !validSecrets(row)) unavailable();
  if (row.entry !== undefined && !validEntryDraft(row)) unavailable();
  if (entrySlotState(row) === 'unknown') unavailable();
  if (row.entry && !row.secrets?.entrySecret && !row.entry.sealedReply) unavailable();
  const { replacing, recovering } = scope.allowed(row);
  return { row, replacing, recovering };
}

async function reserve(wire, payload, checked, row) {
  const { journal, reservations } = wire;
  const view = inspectWireOperation(journal, payload);
  if (!validJournalView(view)) unavailable();
  if (view.state !== 'none' && view.binding !== wireOperationBinding(payload)) changed();
  if (view.state === 'completed') {
    if (entrySlotState(row) !== 'signed') unavailable();
    return view;
  }
  if (view.state === 'pending' && wire.now() < view.leaseUntil) fail('seller_effect_pending', 503);
  if (view.state !== 'none' && wire.store.reservationAccounting.reservedRequest(payload)) {
    const retry = resumeAcceptedRequest(journal, payload, wire.now());
    if (!retry) fail('seller_effect_pending', 503);
    payload = retry.request;
    checked = { ...checked, reserve: retry.reserve };
  }
  return reservations.reserveCoordinated({ payload, checked, route: paths.entry, operationId: wireOperationId(payload),
    keepProfile: payload.profile, retainedWork: false });
}

export async function runEntry(host, { opened, command = null, reserveEntry, completeEntry, inspectEntry = null }) {
  const { talk, wire } = host;
  const { payload } = opened;
  const { jobId } = payload;
  const relay = parseRelay(host.relay);
  if (!relay || ![host.queue, host.read, host.current, host.authorize, host.lifecycle?.load, host.effectBoundary?.signPass, host.effectSigner?.sign,
    talk?.withJob, talk?.load, talk?.compareAndSwap, reserveEntry, completeEntry,
    wire?.now, wire?.stopped, wire?.store?.challenges?.acceptedForEntry, wire?.store?.challenges?.retained,
    ...(command !== null ? [host.capabilityStore?.readCapabilityJob, command?.checkEntry] : [])].every(f => typeof f === 'function')) fail('runtime', 503);
  if (!wire.range || payload.path !== paths.entry || payload.method !== 'POST'
      || wire.requireDelegation !== (command !== null) || (opened.delegation !== null) !== wire.requireDelegation) changed();
  const context = acceptedContext(wire, jobId);
  if (payload.buyer !== context.buyer || payload.seller !== context.seller || !same(payload.listingPin, context.listingPin)
      || payload.agreementHash !== context.contextScopeHash || payload.bodyHash !== hash({ jobId })) changed();
  const scope = entryScope(host, opened, command, context, relay, inspectEntry);
  let reserved = null;
  let completed = false;
  try {
    const { effect, row } = await talk.withJob(jobId, async () => {
      const { row: saved, replacing, recovering } = await load(talk, jobId, scope);
      const effect = await reserveEntry(saved);
      if (!['new', 'recover', 'completed'].includes(effect?.state)) unavailable();
      if (effect.state === 'new' || effect.state === 'recover') reserved = effect;
      scope.begin(effect, { replacing, recovering });
      scope.allowed(saved, replacing);
      return { effect, row: await prepare(talk, saved, scope, replacing) };
    });
    const slot = signingSlot(row);
    if (!row.signatureSlots.entry?.signature) {
      const signed = await scope.authority.maySellerSign(jobId, { talk: row.revision, lifecycle: null },
        'entry', Buffer.from(slot.bytes), slot.approval);
      if (!signed.ok) fail(signed.code, 503);
    }
    return await talk.withJob(jobId, async () => {
      const { row: saved } = await load(talk, jobId, scope);
      const value = saved.signatureSlots.entry?.signature;
      if (!isBase64Url64(value) || !same(saved.signatureSlots.entry, { ...slot, signature: value })
          || !same(saved.entry.unsigned, slot.target)) unavailable();
      const signature = { signatureVersion: '1', signer: slot.signer, algorithm: 'ed25519', value };
      const signedEntry = { ...slot.target, signature };
      const outcome = { status: 200, text: canonicalize(signedEntry) };
      if (effect.state === 'completed') {
        if (!same(effect.outcome, outcome)) changed();
      } else {
        scope.allowed(saved);
        completed = true;
        scope.completeAttempt();
        await completeEntry(effect, outcome);
      }
      scope.allowed(saved);
      if (saved.closedAt === undefined) host.queue(jobId);
      scope.allowed(saved);
      return signedEntry;
    });
  } catch (error) {
    if (reserved && !completed && scope.canEndAttempt()) {
      try { await completeEntry(reserved, null); } catch { /* preserve the original error */ }
    }
    throw error;
  }
}

// Private Base handler. Only the authenticated dispatcher supplies command and its opened request.
export async function handleEntry(host, input, command = null) {
  try {
    const { wire } = host;
    const { path, method, rawBody, header, onOpened, request } = input;
    if (!wire?.range || path !== paths.entry || method !== 'POST') fail('not_found', 404);
    if (input.resumeHeader != null || input.explicitResumeScope != null) fail('explicit_resume_mismatch');
    if (input.readbackOnly || input.replayOnly || wire.requireDelegation !== (command !== null)) fail('session_scope_refused', 403);
    if (typeof wire.reservations?.reserveCoordinated !== 'function'
        || typeof wire.store?.challenges?.acceptedForEntry !== 'function'
        || typeof wire.store?.challenges?.retained !== 'function'
        || typeof wire.store?.reservationAccounting?.reservedRequest !== 'function'
        || typeof wire.now !== 'function') fail('runtime', 503);
    const opened = await openWireRequest(wire, header, onOpened);
    if (command ? !same(request, opened.payload) : opened.delegation !== null) changed();
    const context = acceptedContext(wire, opened.payload.jobId);
    const { jobId, buyer, seller, contextScopeHash } = context;
    const checked = await admitPreAgreementRequest(opened, { route: 'entry', binding: wire.binding, local: wire.local(),
      purchaseProfile: wire.tuple(jobId), seller, listingPin: wire.range.listingPin, method, path, rawBody, now: wire.now(),
      requireDelegation: wire.requireDelegation, ready: wire.ready(), requestJournal: wire.journal,
      retained: { jobId, buyer, seller, agreementHash: contextScopeHash, accepted: true } });
    const signed = await runEntry(host, { opened, command,
      inspectEntry: () => inspectWireOperation(wire.journal, opened.payload),
      reserveEntry: row => reserve(wire, opened.payload, checked, row),
      completeEntry: (effect, outcome) => completeWireEffect(wire.journal, effect, outcome) });
    return { status: 200, text: canonicalize(signed) };
  } catch (error) {
    if (error instanceof SellerTransportError || error instanceof WireError) throw error;
    unavailable();
  }
}
