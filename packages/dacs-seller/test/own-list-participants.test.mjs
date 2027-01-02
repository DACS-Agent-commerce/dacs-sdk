// Who a two-sided build takes as its buyer. The store file, the own list, the authority reader, the signed enrollment reader and the
// wire's participant check are the real ones. The node answers by the real node's rule. Only the agent's recorded payment is a stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
await import('../../../test/wire/privateProfile.mjs');
const { canonicalize, generateCanonicalJobId, sha256Hex } = await import('@kynesyslabs/dacs');
const { TP1_APPROVED_IDENTITY_RECORD, assertTp1Authority, bindTp1Profile } = await import('@kynesyslabs/dacs/wire');
const { enrollmentAnswer } = await import('../../../test/kit-client/own-network-world.mjs');
const { ENROLLMENT_BLOCK_HASH, ENROLLMENT_HEIGHT, TEST_ENROLLMENT_KEY, answerEnrollmentProofs } = await import('./helpers/cli-start-world.mjs');
const { enrollmentScenario, entryFor } = await import('./helpers/enrollment-signing.mjs');
const { createSellerTransportStore } = await import('./helpers/bound-transport-store.mjs');
const { saveTwoSidedAdmission, saveTwoSidedOrder } = await import('./helpers/saved-two-sided-order.mjs');
const { ENDPOINT, replayNode } = await import('./helpers/seller-node-wallet-world.mjs');
const { ORDINARY_PROFILE, TEST_CONNECTION } = await import('./helpers/wire-authority-fixture.mjs');
const { privateModule } = await import('./helpers/private-module.mjs');
const composition = new URL('../src/cli/seller-composition.mjs', import.meta.url);
const { ownListParticipants } = await privateModule(composition, ['ownListParticipants'],
  source => source.replace('import.meta.url', JSON.stringify(composition.href)));
const { createSellerEnrollmentSource } = await import('../src/cli/seller-enrollment-source.mjs');
const { createSellerAuthorityReader } = await import('../src/dacs/authority-reader.mjs');
const { OWN_LIST_TABLE, createOwnListStore } = await import('../src/dacs/own-list-store.mjs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');

const { sellerClaim: SELLER, participantClaim: BUYER, listingPin } = enrollmentScenario().request;
const OTHER = `did:demos:agent:${'d3'.repeat(32)}`;
const AT = 1_800_000_000_000;
const HELD = { code: 'PROFILE-JOB-HELD', status: 503 };
const NOT_ADMITTED = { code: 'tp1_participant_profile_mismatch' };
const ordinaryRow = claim => ({ ...entryFor(claim), profile: ORDINARY_PROFILE });

async function world(t, { bound = true } = {}) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-own-list-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'transport'), { mode: 0o700 });
  // The store of a two-sided host. No case here opens a context, so its own list checks are never called.
  const unused = () => assert.fail('no context is opened here');
  const store = createSellerTransportStore({ path: join(directory, 'transport', 'transport.sqlite'), now: () => AT, buyerAdmission: { expected: unused, admitted: unused } });
  t.after(() => store.close());
  const { db } = sellerStoreInternals(store);
  db.exec(OWN_LIST_TABLE);
  const list = createOwnListStore({ db }), node = replayNode(), control = answerEnrollmentProofs(node);
  const { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
  const w = { db, store, list, control, jobId: generateCanonicalJobId(), rows: [ordinaryRow(BUYER)], paid: () => false };
  control.reply = data => {
    const answer = enrollmentAnswer(w.rows, data, { chainIdentity, pinVersion, height: ENROLLMENT_HEIGHT, blockHash: ENROLLMENT_BLOCK_HASH });
    return Response.json(answer, { status: answer.result });
  };
  w.node = createSellerEnrollmentSource({ endpoint: ENDPOINT, fetchImpl: node.fetch, transportAuthority: 'TEST-own-list', claim: SELLER, listingPin,
    trustedNode: TEST_ENROLLMENT_KEY.trustedNode });
  t.after(() => w.node.close());
  w.source = ownListParticipants(w.node);
  // The reader the host's stages build over that source, and the wire's own check of a request of BUYER.
  w.readerOver = participantImplementations => createSellerAuthorityReader({ claim: SELLER, listingPin, identityRecord: TP1_APPROVED_IDENTITY_RECORD,
    connectionAuthority: ({ local }) => ({ local: { ...local }, chainIdentity, provenance: 'TEST-connection', sessionId: null, participants: [] }),
    bootstrap: { current: jobId => ({ jobId, buyer: w.buyer ?? BUYER, seller: SELLER, listingPin }) }, retainedJob: () => null,
    savedProfile: jobId => store.purchaseProfile(jobId), participantImplementations });
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: TEST_CONNECTION, readAuthority: w.readerOver(w.source) });
  w.binding = binding;
  if (bound) w.source.bindOwnList({ profile: binding.profile, savedProfile: jobId => store.purchaseProfile(jobId), ownList: list,
    holdsRecordedPayment: jobId => w.paid(jobId), readSavedRequest: jobId => store.readSavedRequest(jobId) });
  w.request = (buyer = BUYER, profile) => {
    w.buyer = buyer;
    return assertTp1Authority(binding, TEST_CONNECTION, [buyer, SELLER], w.jobId, profile);
  };
  w.asked = () => control.requests.length;
  return w;
}

const CHANGES = {
  'not listed': w => w.list.remove(BUYER),
  'listed twice': w => w.db.prepare("INSERT INTO own_list SELECT party || '?v=1', pin, added_at FROM own_list").run(),
  'listed with another revision': w => w.db.prepare("UPDATE own_list SET pin = json_set(pin, '$.revision', 'TEST-other')").run(),
  'listed with another module version': w => w.db.prepare("UPDATE own_list SET pin = json_set(pin, '$.modules.CORE', '9.9')").run(),
};
const UNREADABLE = {
  'a damaged row': w => w.db.prepare("UPDATE own_list SET pin = 'TEST-damaged'").run(),
  'no table': w => w.db.exec('DROP TABLE own_list'),
};

test('a listed buyer is admitted to a new order with this build\'s whole profile, and the node is not asked', async t => {
  const w = await world(t);
  w.list.add(BUYER, AT);
  await w.request();
  const [entry, ...more] = await w.source.entriesFor(BUYER, { sessionId: w.jobId });
  assert.deepEqual(more, []);
  const { participants: [buyer, seller] } = await w.readerOver(w.source)({ local: TEST_CONNECTION, sessionId: w.jobId, participants: [BUYER, SELLER] });
  assert.deepEqual({ ...buyer, claim: SELLER }, seller, 'the same members as the seller\'s own entry');
  assert.deepEqual(entry, { ...buyer, evidence: 'own-list', revoked: false });
  assert.equal(w.asked(), 0);
});

test('the same buyer is refused when the node is asked as before', async t => {
  const w = await world(t);
  w.list.add(BUYER, AT);
  for (const [rows, code] of [[[entryFor(BUYER)], 'enrollment_unavailable'], [[ordinaryRow(BUYER)], 'enrollment_invalid']]) {
    w.rows = rows;
    await assert.rejects(w.readerOver(w.node)({ local: TEST_CONNECTION, sessionId: w.jobId, participants: [BUYER, SELLER] }), { code });
  }
  assert.equal(w.asked(), 2);
});

for (const saved of [false, true]) {
  const order = saved ? 'a saved two-sided order' : 'a new order';
  for (const [name, change] of Object.entries(CHANGES)) {
    test(`${order}: ${name} is no entry, from the next call on, and the node is not asked`, async t => {
      const w = await world(t);
      if (saved) saveTwoSidedOrder(w.db, w.jobId, AT);
      w.list.add(BUYER, AT);
      await w.request();
      change(w);
      assert.deepEqual(await w.source.entriesFor(BUYER, { sessionId: w.jobId }), []);
      await assert.rejects(w.request(), NOT_ADMITTED);
      if (name === 'not listed') {
        w.list.add(BUYER, AT);
        await w.request();
      }
      assert.equal(w.asked(), 0);
    });
  }
  for (const [name, damage] of Object.entries(UNREADABLE)) {
    test(`${order}: an unreadable list (${name}) holds the order, and the node is not asked`, async t => {
      const w = await world(t);
      if (saved) saveTwoSidedOrder(w.db, w.jobId, AT);
      w.list.add(BUYER, AT);
      damage(w);
      await assert.rejects(w.request(), HELD);
      assert.equal(w.asked(), 0);
    });
  }
}

test('a saved ordinary order asks the node once per request and gets its answers and refusals unchanged', async t => {
  const w = await world(t);
  w.db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)').run(w.jobId, canonicalize(ORDINARY_PROFILE), AT);
  // The list knows this buyer, and it does not count here.
  w.list.add(BUYER, AT);
  for (const [rows, code] of [[[], null], [[entryFor(OTHER)], 'enrollment_unavailable'], [[ordinaryRow(BUYER)], 'enrollment_invalid']]) {
    w.rows = rows;
    const before = w.asked(), outcome = source => source.entriesFor(BUYER, { sessionId: w.jobId }).catch(error => error.code);
    const given = await outcome(w.source);
    assert.equal(w.asked(), before + 1);
    assert.deepEqual(given, await outcome(w.node));
    assert.deepEqual(given, code ?? []);
  }
  const caller = AbortSignal.abort(new Error('TEST the caller left'));
  await assert.rejects(w.source.entriesFor(BUYER, { sessionId: w.jobId, signal: caller }), { code: 'enrollment_unavailable' });
});

test('an order whose profile is damaged or lost is held and neither source is asked', async t => {
  for (const save of [
    w => w.db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)').run(w.jobId, '{"revision":"TP-1"}', AT),
    w => w.db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)').run(w.jobId, 'TEST-damaged', AT),
    w => w.db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(w.jobId, '{}'),
    w => saveTwoSidedAdmission(w.db, w.jobId, BUYER, AT),
  ]) {
    const w = await world(t);
    w.list.add(BUYER, AT);
    save(w);
    await assert.rejects(w.source.entriesFor(BUYER, { sessionId: w.jobId }), HELD);
    assert.equal(w.asked(), 0);
  }
});

test('before the host has opened its store every buyer is held', async t => {
  const w = await world(t, { bound: false });
  w.list.add(BUYER, AT);
  await assert.rejects(w.request(), HELD);
  assert.equal(w.asked(), 0);
});

async function paidOrder(t) {
  const w = await world(t);
  saveTwoSidedOrder(w.db, w.jobId, AT);
  saveTwoSidedAdmission(w.db, w.jobId, BUYER, AT);
  w.paid = jobId => jobId === w.jobId;
  return w;
}

test('a buyer removed after the recorded payment stays admitted to that order alone, also while the list is unreadable', async t => {
  const w = await paidOrder(t);
  await w.request();
  w.db.exec('DROP TABLE own_list');
  await w.request();
  await assert.rejects(w.request(OTHER), HELD);
  w.db.exec(OWN_LIST_TABLE);
  await assert.rejects(w.request(OTHER), NOT_ADMITTED);
  w.jobId = generateCanonicalJobId();
  await assert.rejects(w.request(), NOT_ADMITTED);
  assert.equal(w.asked(), 0);
});

test('a removed buyer is refused while no payment is recorded, and an unreadable payment record holds the order', async t => {
  const w = await paidOrder(t);
  w.paid = () => false;
  await assert.rejects(w.request(), NOT_ADMITTED);
  w.paid = () => { throw new Error('TEST the payment record cannot be read'); };
  await assert.rejects(w.request(), HELD);
  w.list.add(BUYER, AT);
  await assert.rejects(w.request(), HELD);
  assert.equal(w.asked(), 0);
});

test('after a payment only an exact saved admission of this buyer and this build replaces the list', async t => {
  const w = await paidOrder(t);
  const admission = JSON.parse(w.db.prepare('SELECT admission FROM kit_saved_requests').get().admission);
  for (const changed of [{ ...admission, party: OTHER }, { ...admission, jobId: generateCanonicalJobId() }, { ...admission, role: 'seller' },
    { ...admission, pin: { ...admission.pin, revision: 'TEST-other' } }, null]) {
    w.db.prepare('UPDATE kit_saved_requests SET admission = ?').run(changed && canonicalize(changed));
    await assert.rejects(w.request(), NOT_ADMITTED, JSON.stringify(changed));
  }
  w.db.prepare('UPDATE kit_saved_requests SET admission = ?, hash = ?').run('TEST-damaged', sha256Hex('TEST'));
  await assert.rejects(w.request(), NOT_ADMITTED);
  w.list.add(BUYER, AT);
  await w.request();
  assert.equal(w.asked(), 0);
});
