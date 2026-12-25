// Seller Directory hint answer checks for shared raw-byte and row examples,
// trust-source member refusal, and consistency of the shared authority-names
// table with the built contract module.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { example as sharedExample, examples as sharedExamples, manifest as sharedManifest } from '../../../test/ingress/cases/v1/stand-in.mjs';
import { RESULT_FILE_VERSION, checkResultRows, exampleHash, resultRun, writeResultFile } from '../../../test/ingress/result-rows.mjs';
import { harnessTlsPair } from './helpers/doctor-running-world.mjs';
import { DIRECTORY_ANSWERS, DIRECTORY_ORIGIN, answerJson, startHttpsHarness } from './helpers/public-tls-harness.mjs';

const PRODUCER = 'directory-hint';
const run = resultRun(PRODUCER);
const source = (path) => import(new URL(`src/${path}`, run?.packageRoot ?? new URL('../', import.meta.url)).href);

const { postDirectoryHint } = await source('cli/directory-hint.mjs');
const { AUTHORITY_MEMBER_NAMES } = await import('../../../dist/ingress/v1/contract/types.js');

const names = JSON.parse(readFileSync(new URL('../../../test/fixtures/directory-authority-names.json', import.meta.url))).cases;

const CLAIM = `did:demos:agent:${'a1'.repeat(32)}`;
const ANCHOR = `stor-${'b2'.repeat(20)}`;
const HINT = Object.freeze({ primaryClaim: CLAIM, displayName: 'TEST seller', listingAnchors: [ANCHOR] });
const ALREADY_REGISTERED = DIRECTORY_ANSWERS.alreadyRegistered.body;
const HINT_MAX_BYTES = 16_384;
const plainName = (name) => name.replace(/[-_]/g, '').toLowerCase();
const rawBytesOf = (item) => (
  item.input.rawUtf8Text !== undefined
    ? Buffer.from(item.input.rawUtf8Text, 'utf8')
    : Buffer.from(item.input.rawHex, 'hex')
);
const resultRow = (item, outcome, { cause = null, canonicalSha256 = null } = {}) => ({
  consumer: PRODUCER,
  caseId: item.id,
  exampleSha256: exampleHash(item),
  outcome,
  cause,
  canonicalSha256,
  calls: [],
});

function collectFoldedKeys(value) {
  const keys = new Set();
  const stack = [value];
  while (stack.length > 0) {
    const next = stack.pop();
    if (next === null || typeof next !== 'object') continue;
    for (const [key, member] of Object.entries(next)) {
      keys.add(plainName(key));
      stack.push(member);
    }
  }
  return keys;
}

const refusal = (promise) => promise.then(() => assert.fail('expected a refusal'), (error) => error);

const byteRows = [];
const rowExampleRows = [];
let passedByteExamples = false;
let passedRowExamples = false;

after(() => {
  if (!passedByteExamples || !passedRowExamples) return;
  const rows = [...byteRows, ...rowExampleRows];
  checkResultRows(PRODUCER, rows);
  if (run !== null) {
    writeResultFile({
      formatVersion: RESULT_FILE_VERSION,
      producer: PRODUCER,
      group: 'directory',
      source: 'installed-package',
      manifestSha256: sharedManifest().examplesSha256,
      contractSha256: run.contractSha256,
      artifacts: run.artifacts,
      rows,
    });
  }
});

test('every shared byte example gets its agreed answer as the Directory hint answer', async (t) => {
  const candidates = sharedExamples('bytes.raw').filter(
    (item) => item.input.nonBytesKind === undefined && item.input.options === undefined,
  );
  let nextBytes = Buffer.alloc(0);
  const harness = await startHttpsHarness(t, {
    respond: (_request, response) => {
      response.on('error', () => {});
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': nextBytes.byteLength });
      response.end(nextBytes);
    },
  });
  const pair = harnessTlsPair(harness);

  for (const item of candidates) {
    const bytes = rawBytesOf(item);
    nextBytes = bytes;
    const err = await refusal(postDirectoryHint({ directoryOrigin: DIRECTORY_ORIGIN, hint: HINT }, pair.dependencies));
    assert.equal(err.code, 'directory_hint_failed', item.id);
    if (item.expected === 'refused') {
      const expectedCause = bytes.byteLength > HINT_MAX_BYTES ? 'response-too-large' : 'response-not-json';
      assert.equal(err.cause, expectedCause, item.id);
      byteRows.push(resultRow(item, 'refused', { cause: 'invalid' }));
    } else {
      const expectedCause = bytes.byteLength > HINT_MAX_BYTES ? 'response-too-large' : 'response-shape';
      assert.equal(err.cause, expectedCause, item.id);
    }
  }

  checkResultRows(PRODUCER, byteRows);
  passedByteExamples = true;
});

test('a hint answer that names a source of trust does not count as registered', async (t) => {
  let nextAnswer = { status: 200, body: { ok: true, agent: 'TEST' } };
  const harness = await startHttpsHarness(t, { respond: (_request, response) => answerJson(response, nextAnswer.status, nextAnswer.body) });
  const pair = harnessTlsPair(harness);
  const send = (status, body) => {
    nextAnswer = { status, body };
    return postDirectoryHint({ directoryOrigin: DIRECTORY_ORIGIN, hint: HINT }, pair.dependencies);
  };

  assert.deepEqual(await send(200, { ok: true, agent: 'TEST' }), { outcome: 'registered', status: 200 });
  assert.deepEqual(await send(403, ALREADY_REGISTERED), { outcome: 'already-registered', status: 403 });

  for (const item of names) {
    const okAnswer = { ok: true, agent: 'TEST', ...item.members };
    const conflictAnswer = { ...ALREADY_REGISTERED, ...item.members };
    if (item.found === null) {
      assert.deepEqual(await send(200, okAnswer), { outcome: 'registered', status: 200 }, `200/${item.title}`);
      assert.deepEqual(await send(403, conflictAnswer), { outcome: 'already-registered', status: 403 }, `403/${item.title}`);
    } else {
      const err200 = await refusal(send(200, okAnswer));
      assert.deepEqual({ code: err200?.code, cause: err200?.cause, status: err200?.status }, { code: 'directory_hint_failed', cause: 'response-shape', status: 200 }, `200/${item.title}`);
      assert.equal(err200.message.includes(item.found), false, `200/${item.title}: refused name must not appear`);

      const err403 = await refusal(send(403, conflictAnswer));
      assert.deepEqual({ code: err403?.code, cause: err403?.cause, status: err403?.status }, { code: 'directory_hint_failed', cause: 'response-shape', status: 403 }, `403/${item.title}`);
      assert.equal(err403.message.includes(item.found), false, `403/${item.title}: refused name must not appear`);
    }
  }

  const activeExample = sharedExample('directory.row/active-valid');
  const rejectedExample = sharedExample('directory.row/authority-member-rejected');
  assert.equal(activeExample.expected, 'accepted');
  assert.deepEqual(await send(200, { ok: true, ...activeExample.input.row }), { outcome: 'registered', status: 200 });
  rowExampleRows.push(resultRow(activeExample, 'accepted'));

  assert.equal(rejectedExample.expected, 'refused');
  const rowErr = await refusal(send(200, { ok: true, ...rejectedExample.input.row }));
  assert.deepEqual(
    { code: rowErr?.code, cause: rowErr?.cause, status: rowErr?.status },
    { code: 'directory_hint_failed', cause: 'response-shape', status: 200 },
    '200/directory.row/authority-member-rejected',
  );
  rowExampleRows.push(resultRow(rejectedExample, 'refused', { cause: 'invalid' }));

  checkResultRows(PRODUCER, rowExampleRows);
  passedRowExamples = true;
});

test('the table has a case for every name on the contract list, and for no other name', () => {
  assert.ok(Array.isArray(AUTHORITY_MEMBER_NAMES) && AUTHORITY_MEMBER_NAMES.length > 0, 'AUTHORITY_MEMBER_NAMES must be a non-empty array');
  const tableFound = names.map((item) => item.found).filter((name) => name !== null);

  for (const name of AUTHORITY_MEMBER_NAMES) {
    assert.equal(tableFound.includes(name), true, `missing exact table case for contract name: ${name}`);
  }
  const plainContract = new Set(AUTHORITY_MEMBER_NAMES.map(plainName));
  for (const found of tableFound) {
    assert.equal(plainContract.has(plainName(found)), true, `extra table found name not in contract: ${found}`);
  }

  const rejectedExample = sharedExample('directory.row/authority-member-rejected');
  assert.equal(rejectedExample.expected, 'refused');
  const rowKeys = collectFoldedKeys(rejectedExample.input.row);
  assert.equal(
    AUTHORITY_MEMBER_NAMES.some((name) => rowKeys.has(plainName(name))),
    true,
    'directory.row/authority-member-rejected must contain at least one contract name',
  );
});
