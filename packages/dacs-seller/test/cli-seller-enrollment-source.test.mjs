// The production enrollment source of `start`, run over the verified enrollment reader and the CLI fixture node. The node signs
// each enrollment answer for the live request with the published test-only key, so the reader's own verifier decides.
import test from 'node:test';
import assert from 'node:assert/strict';
import { recordCalls } from './helpers/cli-start-hooks.mjs';

const readerCalls = recordCalls({ from: '/src/cli/seller-enrollment-source.mjs', target: '/src/devnet-demo/seller-enrollment-reader.mjs', name: 'openVerifiedEnrollmentReader' });
const { createSellerEnrollmentSource } = await import('../src/cli/seller-enrollment-source.mjs');
const { currentEnrollment } = await import('../src/dacs/authority-reader.mjs');
const { OperationError } = await import('@kynesyslabs/dacs-client');
const { startCliFixtureNode } = await import('./helpers/cli-fixture-node.mjs');
const { TEST_ENROLLMENT_KEY, answerEnrollmentProofs, signedEnrollmentAnswer } = await import('./helpers/cli-start-world.mjs');
const { enrollmentScenario, entryFor, testOnlyNodeKey } = await import('./helpers/enrollment-signing.mjs');
const { T0 } = await import('../../dacs-client/test/helpers/tp1-node-fixture.mjs');

const OPTION_NAMES = ['claim', 'clock', 'endpoint', 'fetchImpl', 'listingPin', 'transportAuthority', 'trustedNode'];
const READ_DEADLINE_MS = 10_000;
const MIB = 1024 * 1024;
const { request } = enrollmentScenario();
const SELLER = request.sellerClaim, BUYER = request.participantClaim;
const json = (text) => new Response(text, { headers: { 'content-type': 'application/json' } });
const revoked = (claim) => ({ ...entryFor(claim, 'registry row 41 revoked at block 120310'), revoked: true });

// The source over a fresh CLI fixture node that answers enrollment proofs; `entries(claim)` is what the node signs.
function sourceWorld(t, { entries } = {}) {
  const { endpoint, node } = startCliFixtureNode(t);
  const enrollment = answerEnrollmentProofs(node, entries ? { entries } : {});
  const clockReads = { count: 0 };
  const options = { endpoint, fetchImpl: node.fetch, transportAuthority: 'TEST-enrollment', claim: SELLER, listingPin: { ...request.listingPin },
    trustedNode: TEST_ENROLLMENT_KEY.trustedNode, clock: { now: () => { clockReads.count += 1; return T0; } } };
  const source = createSellerEnrollmentSource(options);
  t.after(() => source.close());
  return { node, enrollment, options, source, clockReads };
}

async function assertRefused(work, code, label) {
  await assert.rejects(work, (error) => {
    assert.ok(error instanceof OperationError, `${label}: ${error}`);
    assert.equal(error.code, code, `${label}: ${error.message}`);
    return true;
  }, label);
}

test('the production `createSellerEnrollmentSource` hands the operator pin to the verified enrollment reader and returns its complete signed set unchanged: a valid current entry is selected, a revoked or ambiguous set is returned whole and selects nobody, a signed empty set answers an empty array, and forged, wrong-pin, oversized and late replies reject', async (t) => {
  await t.test('the reader receives exactly the seven options and its own result is returned', async (t) => {
    const before = readerCalls.length;
    const { options, source, enrollment, clockReads } = sourceWorld(t);
    assert.equal(readerCalls.length, before + 1, 'the source opens one reader');
    const [{ args, result }] = readerCalls.slice(before);
    assert.equal(args.length, 1);
    assert.deepEqual(Object.keys(args[0]).sort(), OPTION_NAMES);
    for (const name of OPTION_NAMES) assert.equal(args[0][name], options[name], `${name} is passed as it was given`);
    assert.equal(source, result, 'the reader\'s own object is returned');
    assert.ok(Object.isFrozen(source));
    assert.deepEqual(await source.entriesFor(BUYER), [entryFor(BUYER)]);
    assert.deepEqual(await currentEnrollment(source, BUYER), { claim: BUYER, profile: entryFor(BUYER).profile, modules: entryFor(BUYER).modules });
    assert.equal(enrollment.requests.at(-1).sellerClaim, SELLER);
    assert.deepEqual(enrollment.requests.at(-1).listingPin, request.listingPin);
    assert.ok(clockReads.count > 0, 'the reader reads the given clock');
  });
  await t.test('without the operator pin the reader refuses at open', (t) => {
    const { endpoint, node } = startCliFixtureNode(t);
    assert.throws(() => createSellerEnrollmentSource({ endpoint, fetchImpl: node.fetch, transportAuthority: 'TEST-enrollment', claim: SELLER,
      listingPin: { ...request.listingPin }, trustedNode: undefined, clock: { now: () => T0 } }), (error) => error instanceof OperationError && error.code === 'enrollment_invalid');
  });
  await t.test('revoked and ambiguous signed sets come back whole, in order, and select nobody', async (t) => {
    for (const [label, entries] of [['a revoked entry', [revoked(BUYER)]], ['a revoked and a current entry', [revoked(BUYER), entryFor(BUYER)]],
      ['two current entries', [entryFor(BUYER), entryFor(BUYER, 'registry row 42 at block 120301')]]]) {
      const { source } = sourceWorld(t, { entries: () => entries });
      assert.deepEqual(await source.entriesFor(BUYER), entries, label);
      assert.equal(await currentEnrollment(source, BUYER), null, label);
    }
  });
  await t.test('a signed complete empty set answers an empty array', async (t) => {
    const { source } = sourceWorld(t, { entries: () => [] });
    assert.deepEqual(await source.entriesFor(BUYER), []);
    assert.equal(await currentEnrollment(source, BUYER), null);
  });
  await t.test('forged, wrong-key, two-member and oversized replies reject with the reader\'s own code and admit nobody', async (t) => {
    const forged = (data) => { const answer = signedEnrollmentAnswer(data, [revoked(BUYER)]); answer.response.entries = [entryFor(BUYER)]; return json(JSON.stringify(answer)); };
    const oversized = (data) => { const text = JSON.stringify(signedEnrollmentAnswer(data, [entryFor(BUYER)])); return json(' '.repeat(MIB + 1 - Buffer.byteLength(text)) + text); };
    for (const [label, reply, code] of [
      ['a forged proof', forged, 'enrollment_unverified'],
      ['a reply signed by a key other than the pin', (data) => json(JSON.stringify(signedEnrollmentAnswer(data, [entryFor(BUYER)], testOnlyNodeKey('another node key')))), 'enrollment_unverified'],
      ['a two-member reply', (data) => { const { result, response } = signedEnrollmentAnswer(data, [entryFor(BUYER)]); return json(JSON.stringify({ result, response })); }, 'enrollment_invalid'],
      ['a reply over the byte bound', oversized, 'enrollment_too_large']]) {
      const { source, enrollment } = sourceWorld(t);
      enrollment.reply = reply;
      await assertRefused(source.entriesFor(BUYER), code, label);
      await assertRefused(currentEnrollment(source, BUYER), code, `${label}, through the enrollment rule`);
    }
  });
  await t.test('a reply after the read deadline rejects with enrollment_timeout and admits nobody', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { source, enrollment } = sourceWorld(t);
    let entered, late;
    const waiting = new Promise((resolve) => { entered = resolve; }), release = new Promise((resolve) => { late = resolve; });
    enrollment.reply = (data) => { entered(); return release.then(() => json(JSON.stringify(signedEnrollmentAnswer(data, [entryFor(BUYER)])))); };
    const pending = source.entriesFor(BUYER);
    await waiting;
    t.mock.timers.tick(READ_DEADLINE_MS);
    await assertRefused(pending, 'enrollment_timeout', 'the late reply');
    late();
  });
});
