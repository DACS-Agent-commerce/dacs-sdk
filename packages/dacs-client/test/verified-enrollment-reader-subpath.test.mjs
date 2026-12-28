// The client's verified enrollment reader subpath: it loads without the seller package or a native module, and the seller's
// entry points hand out the very same functions, so there is one implementation of the reader and its proof check.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { OperationError } from '@kynesyslabs/dacs-client';
import * as subpath from '@kynesyslabs/dacs-client/host/verified-enrollment-reader';
import { openVerifiedEnrollmentReader as fromSellerRoot } from '@kynesyslabs/dacs-seller';
import { openVerifiedEnrollmentReader as fromSellerReader } from '../../dacs-seller/src/devnet-demo/seller-enrollment-reader.mjs';
import * as sellerProof from '../../dacs-seller/src/dacs/enrollment-proof.mjs';

const SUBPATH = '@kynesyslabs/dacs-client/host/verified-enrollment-reader';
const READER_MODULE = './src/host/verified-enrollment-reader.mjs';
const PROOF_MODULE = './src/host/enrollment-proof.mjs';
const EXPORT_NAMES = ['openVerifiedEnrollmentReader', 'parseTrustedNodePin', 'verifyEnrollmentAnswer'];
const packageDir = fileURLToPath(new URL('..', import.meta.url));
const LISTING_PIN = Object.freeze({ listingId: 'TEST-listing', version: 1, contentHash: 'a'.repeat(64) });

// Runs in a fresh child: refuses any seller or native module the subpath would load, records every resolved URL, then
// imports the subpath and prints its export names, their types and the recorded URLs.
const CHILD_SCRIPT = `
import { registerHooks } from 'node:module';
const resolved = [];
const forbidden = (text) => /better-sqlite3|@kynesyslabs\\/dacs-seller|\\/packages\\/dacs-seller\\//.test(text) || text.endsWith('.node');
registerHooks({ resolve(specifier, context, next) {
  if (forbidden(specifier)) throw new Error('the subpath loads ' + specifier);
  const result = next(specifier, context);
  if (forbidden(result.url)) throw new Error('the subpath loads ' + result.url);
  resolved.push(result.url);
  return result;
} });
const loaded = await import(${JSON.stringify(SUBPATH)});
const names = Object.keys(loaded).sort();
process.stdout.write(JSON.stringify({ names, types: names.map((name) => typeof loaded[name]), resolved }));
`;

test('the verified enrollment reader subpath loads without native modules', () => {
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', CHILD_SCRIPT], { cwd: packageDir, encoding: 'utf8', timeout: 60_000 });
  assert.equal(child.status, 0, child.stderr);
  const { names, types, resolved } = JSON.parse(child.stdout);
  assert.deepEqual(names, EXPORT_NAMES);
  assert.deepEqual(types, EXPORT_NAMES.map(() => 'function'));
  assert.ok(resolved.some((url) => url.endsWith('/packages/dacs-client/src/host/verified-enrollment-reader.mjs')), 'the hook saw the subpath load');
  for (const url of resolved) {
    assert.doesNotMatch(url, /\/packages\/dacs-seller\//, url);
    assert.ok(!url.endsWith('.node'), url);
  }
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.exports['./host/verified-enrollment-reader'], READER_MODULE);
  for (const path of [READER_MODULE, PROOF_MODULE]) assert.ok(manifest.files.includes(path.slice(2)), `${path} ships`);
});

test('the subpath and the seller entry give the same enrollment reader', () => {
  assert.equal(fromSellerRoot, subpath.openVerifiedEnrollmentReader, 'the seller root');
  assert.equal(fromSellerReader, subpath.openVerifiedEnrollmentReader, 'the seller reader module');
  assert.equal(sellerProof.parseTrustedNodePin, subpath.parseTrustedNodePin, 'the seller proof module pin parser');
  assert.equal(sellerProof.verifyEnrollmentAnswer, subpath.verifyEnrollmentAnswer, 'the seller proof module verifier');
  let fetches = 0;
  const fetchImpl = () => { fetches += 1; throw new Error('no read is expected'); };
  assert.throws(() => subpath.openVerifiedEnrollmentReader({ endpoint: 'https://rpc.example.invalid/', transportAuthority: 'TEST-enrollment', fetchImpl,
    claim: 'TEST-seller-claim', listingPin: LISTING_PIN, trustedNode: undefined }),
  (error) => error instanceof OperationError && error.code === 'enrollment_invalid');
  assert.equal(fetches, 0, 'the reader refuses before any read');
});
