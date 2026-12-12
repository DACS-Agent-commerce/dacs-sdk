// Unshipped test helper: a deployment record for the HTTPS fixture node, signed at test time by a fixture key that is never a
// shipped deployer. Its payload is the reviewed testnet build's evidence for the fixture's own `rpcUrl`, so an installed `start`
// child whose qualification module is pinned to this record (cli-fixture-loader-hook.mjs) loads it, while the shipped pins refuse it.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { testWallet } from './protocol-fixture.mjs';
import { shippedBuildEvidence } from './shipped-build-evidence.mjs';

const { verifyDeploymentRecord } = await import('../../src/devnet-demo/deployment-record-verifier.mjs');

// The fixture signer's tag, used by no other test wallet.
const DEPLOYMENT_SIGNER_TAG = 211;
const DEPLOYMENT_EVIDENCE_MAX_AGE_MS = 2_592_000_000;
const RECORD_SCHEMA = 'dacs-testnet-deployment/v1';
const SIGNED_PREFIX = 'dacs-testnet-deployment:v1\n';
// The fixed file names the qualification module reads, here under the caller's directory.
const RECORD_FILES = Object.freeze({ record: 'deployment-record.json', digest: 'deployment.sha256', key: 'deployer-public-key.json' });

/**
 * Signs the reviewed build's evidence for `rpcUrl` observed at `now` with the fixture deployer key and writes the three record
 * files, mode 0600, into `directory` (made private when absent), in the packaged forms: the canonical envelope bytes with no
 * trailing newline, their lowercase SHA-256 hex, and the raw public key's lowercase hex as a JSON string. The observation is
 * stamped on the whole second `now` falls in, the resolution of the seller clock that verifies the record: a stamp inside the
 * current second can read as later than that clock in the same second and be refused as from the future. Checks the bytes with
 * the real verifier first. Returns `{ recordBytes, digest, publicKeyHex, paths: { record, digest, key } }`. Throws the verifier's
 * refusal, or `TEST-fixture-deployment-record:endpoint` when the verified endpoint is not `rpcUrl`.
 */
export function makeFixtureDeploymentRecord({ rpcUrl, now, directory }) {
  const signer = testWallet(DEPLOYMENT_SIGNER_TAG), publicKeyHex = signer.address.slice(2);
  const observedAt = Math.floor(now / 1000) * 1000;
  const payload = shippedBuildEvidence({ endpoint: rpcUrl, observedAt });
  const value = signer.signBytes(Buffer.from(SIGNED_PREFIX + canonicalize(payload))).toString('base64url');
  const recordBytes = Buffer.from(canonicalize({ schema: RECORD_SCHEMA, payload, signature: { algorithm: 'ed25519', value } }));
  const digest = sha256Hex(recordBytes);
  const verified = verifyDeploymentRecord(recordBytes, { digest, publicKey: publicKeyHex, clock: { now: () => observedAt }, maxAgeMs: DEPLOYMENT_EVIDENCE_MAX_AGE_MS, testnetOnly: true });
  if (verified.endpoint !== rpcUrl) throw new Error('TEST-fixture-deployment-record:endpoint');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const paths = Object.fromEntries(Object.entries(RECORD_FILES).map(([name, file]) => [name, join(directory, file)]));
  const contents = { record: recordBytes, digest, key: JSON.stringify(publicKeyHex) };
  for (const name of Object.keys(RECORD_FILES)) writeFileSync(paths[name], contents[name], { mode: 0o600, flag: 'wx' });
  return { recordBytes: new Uint8Array(recordBytes), digest, publicKeyHex, paths };
}
