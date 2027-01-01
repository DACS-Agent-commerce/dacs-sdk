// Test-only signing composition for a seller agent built outside the host: the given signer as the effect role, a
// journal-only integrity role and a read-only answer role over it, and an effect boundary of its own over a fresh history
// directory, bound with the wire fixture's authority reader; and an issued runCreate over such a boundary for the Vet provider
// and the Listing publisher. Never in `files`, never under `src/`.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { assertAnswerPurpose } from '../../src/dacs/answer-body-check.mjs';
import { matchesCommandRefusal } from '../../src/dacs/delegated-answer.mjs';
import { WRITE_FEE_CEILING_OS, createEffectBoundary } from '../../src/dacs/effect-boundary.mjs';
import { createEffectHistory } from '../../src/dacs/effect-history.mjs';
import { isFinalRefusal } from '../../src/dacs/final-command-refusal.mjs';
import { createOperationSuspensions } from '../../src/dacs/operation-suspension.mjs';
import { SELLER_STATE_SIGNING_DOMAIN } from '../../src/dacs/seller-durable-state.mjs';
import { createSellerCreatePass } from '../../src/devnet-demo/create-pass.mjs';
import { TEST_CONNECTION, authorityReader } from './wire-authority-fixture.mjs';

const JOURNAL_DOMAIN = Buffer.from(SELLER_STATE_SIGNING_DOMAIN);
const histories = [];
process.on('exit', () => { for (const directory of histories) rmSync(directory, { recursive: true, force: true }); });

/** The effect boundary's clock: a monotonic source and a cancellable timer, as the host composes it. */
export const MONOTONIC_CLOCK = Object.freeze({
  now: () => performance.now(),
  after: (ms, callback) => { const timer = setTimeout(callback, ms); return () => clearTimeout(timer); },
});

/** The binding every test boundary is built over: the approved TP-1 record, the test connection and an admitting reader. */
export const TEST_BINDING = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: { ...TEST_CONNECTION }, readAuthority: authorityReader() });

const READ_ONLY_PURPOSES = Object.freeze(['discovery', 'read-answer', 'refusal', 'payment-progress', 'delegated-refusal']);
// The purposes of a refusal, whose bodies the role checks with the key's own check.
const REFUSAL_PURPOSES = Object.freeze(['refusal', 'delegated-refusal']);
const sha256Hex = (text) => createHash('sha256').update(text).digest('hex');
const refusedBody = (reason, cause) => new Error(`TEST read-only role: ${reason}`, { cause });
// Runs the seller key's own body check (answer-body-check.mjs) on the answer the signed `bytes` carry; a `refusal` takes no evidence.
function assertRefusalBody({ purpose, body, evidence }, bytes) {
  if (purpose === 'refusal' && evidence !== undefined) throw refusedBody('evidence');
  const text = Buffer.from(bytes).toString('utf8');
  assertAnswerPurpose({ purpose, body, evidence }, JSON.parse(text.slice(text.indexOf('{'))), refusedBody);
}

/**
 * A read-only answer role over `signer`, in the shape of the key's `readOnlyAnswerSigner`: `({ purpose })` resolves a signer that
 * signs once. It refuses a purpose other than discovery, read-answer, payment-progress, refusal or delegated-refusal with a TypeError; it checks no binding.
 * A `refusal` and a `delegated-refusal` are signed only for a body the seller key signs under that purpose: the closed `{ error, message? }`
 * body, and the one text of a final refusal for the signed request, the capability digest and the context scope hash `evidence` names. So a
 * delegated command's undecided answer is not signed.
 * As the key's role, it asks a given `live` right before it signs: a throw, kept as the refusal's cause, or any answer but true refuses.
 */
export const readOnlyRoleOf = (signer) => answerRoleOf(signer, assertRefusalBody);

/**
 * The host capabilities `built` for a seller that brings a key object of its own. A host takes any object with the key's roles; this one
 * signs a refusal with any body, also the undecided answer of a withheld payment, which the key of this package does not sign. Everything
 * else it leaves to the signer of `built`. Only the cases about the buyer's explicit resume after a signed suspension use it, as
 * seller-key-delegated-refusal.test.mjs checks.
 */
export function withOwnKeyObject(built) {
  const { signer } = built, signsAnyBody = answerRoleOf(signer, () => {});
  return { ...built, signer: { ...signer, readOnlyAnswerSigner: (request) => (REFUSAL_PURPOSES.includes(request.purpose) ? signsAnyBody(request) : signer.readOnlyAnswerSigner(request)) } };
}

// The whole refusal check of the seller key (`commandRefusal` in seller-key.mjs, then its body check): the key also signs the refusal of
// another payment's claim, while the wire's own live check proves that the seller retains a different payment.
function assertKeyRefusal(scope, bytes) {
  const { purpose, body, live } = scope, text = Buffer.from(bytes).toString('utf8'), payload = JSON.parse(text.slice(text.indexOf('{')));
  let parsed = null;
  try { parsed = JSON.parse(body); } catch { /* the body check below refuses it */ }
  if (purpose === 'refusal' && payload.status >= 400 && payload.status <= 599 && Buffer.byteLength(body) <= 4096 && payload.bodyHash === sha256Hex(body)
    && parsed?.request && !isFinalRefusal(payload.path, payload.status, parsed.result?.answer) && matchesCommandRefusal(payload, body, parsed, live)) return;
  assertRefusalBody(scope, bytes);
}
/** The host capabilities `built` whose signer signs exactly the refusals the shipped seller key signs; everything else is `built`'s own. */
export function withKeyRefusals(built) {
  const { signer } = built, refusals = answerRoleOf(signer, assertKeyRefusal);
  return { ...built, signer: { ...signer, readOnlyAnswerSigner: (request) => (REFUSAL_PURPOSES.includes(request.purpose) ? refusals(request) : signer.readOnlyAnswerSigner(request)) } };
}

// The read-only answer role over `signer` whose refusals pass `assertBody` before they are signed.
function answerRoleOf(signer, assertBody) {
  const assertLive = (live) => {
    let answer;
    try { answer = live(); } catch (cause) { throw new Error('TEST no longer live', { cause }); }
    if (answer !== true) throw new Error('TEST no longer live');
  };
  return async ({ purpose, live, body, evidence }) => {
    if (!READ_ONLY_PURPOSES.includes(purpose)) throw new TypeError(`TEST read-only role: purpose ${purpose}`);
    let used = false;
    return Object.freeze({ claim: signer.claim, async sign(bytes) {
      if (used) throw new TypeError('TEST read-only role: single use');
      used = true;
      if (REFUSAL_PURPOSES.includes(purpose)) assertBody({ purpose, body, evidence, live }, bytes);
      if (live !== undefined || purpose === 'payment-progress') assertLive(live);
      return signer.sign(bytes);
    } });
  };
}

/** A journal-only role over `signer`, as the key's integrity role: it refuses any bytes outside the seller-state domain. */
export function integrityRoleOf(signer) {
  return Object.freeze({
    claim: signer.claim,
    sign(bytes) {
      if (!Buffer.from(bytes).subarray(0, JOURNAL_DOMAIN.length).equals(JOURNAL_DOMAIN)) throw new TypeError('TEST integrity role: not seller-state journal bytes');
      return signer.sign(bytes);
    },
  });
}

/**
 * A new effect boundary, `{ effectBoundary, dataDirectory }`, over the history in `dataDirectory` (given, as for a restart
 * over the same directory, or a new temporary one removed when the process exits). `stopped()` defaults to never
 * stopped; `binding` to TEST_BINDING, `currentLocal()` to the test connection and `clock` to MONOTONIC_CLOCK.
 */
export function testEffectBoundary({ stopped = () => false, dataDirectory = null, binding = TEST_BINDING, currentLocal = () => ({ ...TEST_CONNECTION }), clock = MONOTONIC_CLOCK } = {}) {
  if (dataDirectory === null) {
    dataDirectory = mkdtempSync(join(tmpdir(), 'TEST-agent-effects-'));
    histories.push(dataDirectory);
  }
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  const effectBoundary = createEffectBoundary({ assertLocalEffectAdmission: () => {}, stopped, binding, currentLocal, feeCeilingOs: String(WRITE_FEE_CEILING_OS), history: createEffectHistory({ dataDirectory }), clock,
    suspensions: createOperationSuspensions({ dataDirectory, now: () => Date.now() }) });
  return { effectBoundary, dataDirectory };
}

/**
 * An in-memory wallet session for createSellerCreatePass: a connection fence whose release does nothing, a pass that is its
 * input, and a pass run that awaits the pass's refresh and final stop, runs its synchronous checks, then runs the work.
 */
export const TEST_PASS_SESSION = Object.freeze({
  acquireConnectionFence: async () => Object.freeze({ release() {} }),
  effectPass: (input) => input,
  async runInEffectPass(handle, work) {
    await handle.refreshAuthority();
    await handle.finalStop();
    for (const check of handle.synchronousChecks) check();
    return work();
  },
});

/** An issued runCreate over `effectBoundary` (a new test boundary over `stopped` by default) and TEST_PASS_SESSION: `{ runCreate }`. */
export const testRunCreate = ({ stopped = () => false, effectBoundary = testEffectBoundary({ stopped }).effectBoundary } = {}) =>
  createSellerCreatePass({ effectBoundary, session: TEST_PASS_SESSION, stopped, feeCeilingOs: String(WRITE_FEE_CEILING_OS), clock: MONOTONIC_CLOCK });

/**
 * The signing options of createSellerAgent for `signer`: `{ effectSigner, integritySigner, readOnlyAnswerSigner, effectBoundary }`,
 * the boundary new, over `historyDirectory` when one is given.
 */
export const agentSigning = (signer, { historyDirectory = null } = {}) => ({ effectSigner: signer, integritySigner: integrityRoleOf(signer),
  readOnlyAnswerSigner: readOnlyRoleOf(signer), effectBoundary: testEffectBoundary({ dataDirectory: historyDirectory }).effectBoundary });
