// Unshipped test world for `dacs-seller doctor`: a data directory made by `runInit` with the identity double and a complete
// seller.json, a scripted TP-1 node that also answers the balance and node build reads, and a run of the real runDoctor with
// that node as the process fetch behind the no-network trap. Certificates and keys are made at test time with openssl.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { jsonResponse, scriptedNode } from './kit-wallet-session.mjs';
import { installNoNetworkTrap } from './no-network-trap.mjs';
import { completeConfig, sellerDataDirectory, writeConfig } from './listing-publish-world.mjs';

/** The balance the default node answers: exactly the default per-write ceiling, in OS. */
export const CEILING_OS = '50000000000';
/** The reviewed node version the packaged deployment record names. */
export const REVIEWED_VERSION = '0.9.9 RC';
/** The endpoint the packaged deployment record names, served here by the scripted node only. */
export const RECORD_ENDPOINT = 'https://demosnode.discus.sh/';
/** An instant one hour after the packaged deployment record's observation, inside its 30-day bound. */
export const RECORD_NOW_MS = 1795759768000 + 3_600_000;

/** A node answer with `response`, in the node's own envelope. */
export const nodeAnswer = (response) => jsonResponse(JSON.stringify({ result: 200, response, require_reply: false, extra: null }));

/**
 * A scripted TP-1 node for the doctor: identity reads from scriptedNode, `getAddressInfo` from `balance(call)` and `getNetworkInfo`
 * from `version`. `faults[message]` (a function of the call) answers instead when set. `calls` lists every message sent.
 */
export function doctorNode({ balance = () => ({ balance: CEILING_OS }), version = REVIEWED_VERSION, faults = {} } = {}) {
  const node = scriptedNode();
  node.intercept = async ({ call, init }) => {
    if (faults[call.message]) return faults[call.message]({ call, init });
    if (call.message === 'getAddressInfo') {
      const answer = await balance(call);
      return answer instanceof Response ? answer : nodeAnswer(answer);
    }
    if (call.message === 'getNetworkInfo') return nodeAnswer({ nodeVersion: { name: 'TEST-node', version, commit: 'c'.repeat(40), dirty: true } });
    return undefined;
  };
  return node;
}

/** The two start-required seller.json fields `completeConfig` leaves out: the enrollment attestation key and both receipt fee ceilings. */
export const START_FIELDS = Object.freeze({
  enrollmentAttestationKey: JSON.parse(readFileSync(new URL('../vectors/enrollment/test-public-key.json', import.meta.url), 'utf8')).trustedNode.publicKey,
  receiptFeeCeilings: Object.freeze({ payFeeCeilingOs: '2000000000', anchorFeeCeilingOs: '3000000000' }),
});

/** A data directory with a complete seller.json, `patch` merged into it; returns `{ parent, dataDirectory, identity, config }`. */
export async function doctorWorld(t, patch = {}) {
  const world = await sellerDataDirectory(t);
  const config = { ...completeConfig(world.dataDirectory), ...START_FIELDS, ...patch };
  writeConfig(world.dataDirectory, config);
  return { ...world, config };
}

/**
 * Runs runDoctor for `dataDirectory` with `node` answering every fetch, every other connection refused, and Date.now pinned to `nowMs`
 * when given. Returns `{ passed, context, output, check(name), trapped }`; `trapped` lists the refused connections.
 */
export async function runDoctorWith({ dataDirectory, identity, node = doctorNode(), nowMs, runDoctor }) {
  const trap = installNoNetworkTrap(), realNow = Date.now;
  globalThis.fetch = node.fetch;
  if (nowMs !== undefined) Date.now = () => nowMs;
  let output = '';
  try {
    const { passed, context } = await runDoctor({ dataDirectory, identity, stdout: { write: (text) => { output += text; } } });
    return { passed, context, output, check: (name) => context.checks.find((entry) => entry.name === name), trapped: trap.calls };
  } finally {
    Date.now = realNow;
    trap.restore();
  }
}

/** Runs `run` counting every node:crypto signature made meanwhile; resolves `{ result, signatures() }`. */
export async function countingSignatures(run) {
  const original = { sign: crypto.sign, createSign: crypto.createSign };
  let signatures = 0;
  crypto.sign = (...args) => { signatures += 1; return original.sign(...args); };
  crypto.createSign = (...args) => { signatures += 1; return original.createSign(...args); };
  syncBuiltinESMExports();
  try { return { result: await run(), signatures: () => signatures }; } finally {
    Object.assign(crypto, original);
    syncBuiltinESMExports();
  }
}

/**
 * Makes a certificate for `host` valid `days` days and its unencrypted PKCS#8 EC key in `directory` with openssl. Returns
 * `{ certificatePath, privateKeyPath }`; `name` prefixes the file names.
 */
export function makeCertificate(directory, { host = 'seller.example.invalid', days = 365, name = 'tls' } = {}) {
  const certificatePath = join(directory, `${name}-cert.pem`), privateKeyPath = join(directory, `${name}-key.pem`);
  openssl(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', String(days), '-subj', `/CN=${host}`,
    '-addext', `subjectAltName=DNS:${host}`, '-keyout', privateKeyPath, '-out', certificatePath]);
  return { certificatePath, privateKeyPath };
}

/** Makes an EC private key at `path` with openssl; `passphrase` encrypts it as PKCS#8. */
export function makePrivateKey(path, { passphrase } = {}) {
  openssl(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', ...(passphrase ? ['-aes-256-cbc', '-pass', `pass:${passphrase}`] : []), '-out', path]);
}

function openssl(args) {
  const made = spawnSync('/usr/bin/openssl', args, { encoding: 'utf8' });
  if (made.status !== 0) throw new Error(`TEST openssl failed: ${made.stderr}`);
}
