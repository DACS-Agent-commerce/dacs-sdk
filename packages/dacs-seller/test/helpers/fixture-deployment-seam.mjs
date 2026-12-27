// Only the wallet's and the seller factory's imports see the fixture route. The installed package has no admission switch.
import { realpathSync, statSync } from 'node:fs';
import { register } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { redirectImport } from './cli-start-hooks.mjs';

/** The sorted fields shared by a fixture launch and each of its evidence replies. */
export const FIXTURE_EVIDENCE_KEYS = Object.freeze(['authority', 'chainIdentity', 'endpoint', 'nodePublicKey', 'runId', 'tlsCertificateSha256']);

const admissions = new WeakMap();
let engaged = false;
let active = false;
const failure = (code, Kind = Error, cause) => Object.assign(new Kind(code, { cause }), { code });

function sellerModules(kit) {
  try {
    if (!isAbsolute(kit)) throw new TypeError('expected an absolute seller directory');
    const directory = join(realpathSync(kit), 'src');
    return ['devnet-demo/deployment-qualification.mjs', 'devnet-demo/seller-node-wallet.mjs', 'cli/seller-composition.mjs'].map(name => {
      const file = join(directory, name);
      if (!statSync(file).isFile()) throw new TypeError(file);
      return pathToFileURL(file).href;
    });
  } catch (cause) {
    throw failure('fixture_seam_input_invalid', TypeError, cause);
  }
}

/** Install the hook of both readers before the first import. Throws for an invalid kit or a second registration. */
export function engageFixtureDeploymentSeam({ kit } = {}) {
  const [target, ...readers] = sellerModules(kit);
  if (engaged) throw failure('fixture_seam_engaged');
  const served = target + '?fixture-deployment-seam';
  for (const from of readers) redirectImport({ target, from, replacement: served });
  register(new URL('./fixture-deployment-seam-hook.mjs', import.meta.url), { data: { served, seamUrl: import.meta.url } });
  engaged = true;
}

function hasFixtureFields(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(value).length === FIXTURE_EVIDENCE_KEYS.length
    && FIXTURE_EVIDENCE_KEYS.every(key => Object.hasOwn(value, key) && typeof value[key] === 'string');
}

function validLaunch(expected) {
  if (!hasFixtureFields(expected) || expected.authority !== 'fixture') return false;
  const port = /^https:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/$/.exec(expected.endpoint)?.[1];
  return Number(port) <= 65535 && /^[a-f0-9]{32}$/.test(expected.runId)
    && [expected.chainIdentity, expected.nodePublicKey, expected.tlsCertificateSha256].every(value => /^[a-f0-9]{64}$/.test(value));
}

/**
 * Return one admitted reader and its idempotent close. Throws before engagement, on malformed inputs or while occupied.
 * Close rejects outstanding reads with fixture_admission_closed without waiting for or disposing of the inner reader.
 */
export function openFixtureDeploymentAdmission({ expected, readDeploymentEvidence } = {}) {
  if (!engaged) throw failure('fixture_seam_not_engaged');
  if (!validLaunch(expected) || typeof readDeploymentEvidence !== 'function') throw failure('fixture_admission_input_invalid', TypeError);
  if (active) throw failure('fixture_admission_open');

  const controller = new AbortController();
  const closed = controller.signal;
  const pending = new Set();
  let closing;
  const read = ({ signal } = {}) => {
    if (closed.aborted) return Promise.reject(closed.reason);
    const linked = signal ? AbortSignal.any([signal, closed]) : closed;
    const { promise, resolve, reject } = Promise.withResolvers();
    const cancel = () => reject(closed.reason);
    closed.addEventListener('abort', cancel, { once: true });
    const result = promise.finally(() => {
      closed.removeEventListener('abort', cancel);
      pending.delete(result);
    });
    pending.add(result);
    Promise.resolve().then(() => {
      closed.throwIfAborted();
      return readDeploymentEvidence({ signal: linked });
    }).then(resolve, reject);
    return result;
  };
  const close = () => {
    if (!closing) {
      closing = Promise.allSettled(pending).then(() => {});
      active = false;
      controller.abort(failure('fixture_admission_closed'));
    }
    return closing;
  };
  admissions.set(read, { expected: Object.freeze({ ...expected }), closed });
  active = true;
  return Object.freeze({ readDeploymentEvidence: read, close });
}

/** Identify this module's readers, including closed ones that cannot return to the live route. */
export function fixtureRouteFor(reader) {
  return admissions.has(reader);
}

function refuse(refusal, details, code) {
  throw refusal(details, code, failure(code));
}

/** Throw the kit's unavailable refusal if the admission ended during qualification. */
export function assertFixtureAdmissionOpen(reader, refusal) {
  if (admissions.get(reader)?.closed.aborted !== false) refuse(refusal, 'node_build_unavailable', 'fixture_admission_closed');
}

// The launch the reader was admitted for. Refuses a closed admission and any evidence but that launch's own.
function admittedLaunch(reader, evidence, refusal) {
  assertFixtureAdmissionOpen(reader, refusal);
  const { expected } = admissions.get(reader);
  if (!hasFixtureFields(evidence) || !FIXTURE_EVIDENCE_KEYS.every(key => evidence[key] === expected[key])) {
    refuse(refusal, 'node_build_unverified', 'fixture_evidence_mismatch');
  }
  return expected;
}

/** Return no end for new orders, because fixture evidence names no reviewed build that ages. Refuses as fixtureBuildOf does. */
export function fixtureOrderEnd(reader, evidence, refusal) {
  admittedLaunch(reader, evidence, refusal);
  return undefined;
}

/** Return a fixture marker without build claims. Throws the kit's refusal for a closed or mismatched launch. */
export function fixtureBuildOf(reader, evidence, binding, refusal) {
  const expected = admittedLaunch(reader, evidence, refusal);
  if (expected.endpoint !== binding.local.endpoint || expected.chainIdentity !== binding.profile.chainIdentity) {
    refuse(refusal, 'node_build_unverified', 'fixture_binding_mismatch');
  }
  return Object.freeze({ fixture: true, commit: null, artifactSha256: null, dirty: null, reportedVersion: null,
    chainIdentity: expected.chainIdentity, qualifiedOperations: Object.freeze([]), evidenceMaxAgeMs: null });
}
