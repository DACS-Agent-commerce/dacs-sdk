// Seller Directory hint answer checks for trust-source member refusal and
// consistency of the shared authority-names table with the contract source.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harnessTlsPair } from './helpers/doctor-running-world.mjs';
import { DIRECTORY_ANSWERS, DIRECTORY_ORIGIN, answerJson, startHttpsHarness } from './helpers/public-tls-harness.mjs';

const { postDirectoryHint } = await import('../src/cli/directory-hint.mjs');

const names = JSON.parse(readFileSync(new URL('../../../test/fixtures/directory-authority-names.json', import.meta.url))).cases;
const contractSource = readFileSync(new URL('../../../src/ingress/v1/contract/types.ts', import.meta.url), 'utf8');

const CLAIM = `did:demos:agent:${'a1'.repeat(32)}`;
const ANCHOR = `stor-${'b2'.repeat(20)}`;
const HINT = Object.freeze({ primaryClaim: CLAIM, displayName: 'TEST seller', listingAnchors: [ANCHOR] });
const ALREADY_REGISTERED = DIRECTORY_ANSWERS.alreadyRegistered.body;
const plainName = (name) => name.replace(/[-_]/g, '').toLowerCase();

function loadContractAuthorityNames() {
  const match = /export const AUTHORITY_MEMBER_NAMES\s*:\s*readonly string\[\]\s*=\s*Object\.freeze\((\[[\s\S]*?\])\);/.exec(contractSource);
  assert.ok(match, 'AUTHORITY_MEMBER_NAMES declaration must exist in src/ingress/v1/contract/types.ts');
  const parsed = JSON.parse(match[1].replace(/,\s*\]/, ']'));
  assert.ok(Array.isArray(parsed) && parsed.length > 0, 'AUTHORITY_MEMBER_NAMES must be a non-empty array');
  return parsed;
}

const refusal = (promise) => promise.then(() => assert.fail('expected a refusal'), (error) => error);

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
});

test('the table has a case for every name on the contract list, and for no other name', () => {
  const contractNames = loadContractAuthorityNames();
  const tableFound = names.map((item) => item.found).filter((name) => name !== null);

  for (const name of contractNames) {
    assert.equal(tableFound.includes(name), true, `missing exact table case for contract name: ${name}`);
  }
  const plainContract = new Set(contractNames.map(plainName));
  for (const found of tableFound) {
    assert.equal(plainContract.has(plainName(found)), true, `extra table found name not in contract: ${found}`);
  }
});
