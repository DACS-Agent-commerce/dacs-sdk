import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalize, contentHash, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { checkSellerStart } from '../../packages/dacs-seller/src/dacs/seller-start.mjs';
import { createSellerDurableState } from '../../packages/dacs-seller/src/dacs/seller-durable-state.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../../packages/dacs-seller/src/dacs/seller-transport-auth.mjs';
import { finish } from '../../packages/dacs-client/test/helpers/purchase-start-delivery.mjs';
import { saveBuyer } from '../../packages/dacs-client/test/helpers/purchase-start-buyer.mjs';
import { digest, directory, edit, paths as startPaths, refusal, transport as sellerTransport } from '../../packages/dacs-client/test/helpers/purchase-start-files.mjs';
import { seller as fixtureSeller } from '../../packages/dacs-seller/test/helpers/protocol-fixture.mjs';
import { FIXTURE_PROFILE } from '../../packages/dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { writeFiles, writeRows } from './released-purchase.mjs';
import { readFileSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';
import { checkBuyerFiles } from '../../packages/dacs-client/src/dacs/buyer-start.mjs';
import { advancePastRetry, holdInclusions } from './restart-steps.mjs';
import { FIXTURE } from './released-purchase.mjs';
// A purchase saved by 0.1.0-alpha.2 has no digest of the terms and fee limits. After the transfer reads back, a new
// report needs the approved wallet journal, buyer, network and node connection. A saved answer needs no new report.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { routeEntries, savedAnswer } from '../../packages/dacs-client/src/dacs/delegated-commands.mjs';
import { sessionRequestKey } from '../../packages/dacs-client/src/dacs/seller-session-records.mjs';
import { deriveWalletIdentity } from '../../packages/dacs-seller/src/cli/node-identity.mjs';
import { nodeInclusionForms } from '../helpers/node-transaction-answer.mjs';
import { mnemonicSigner } from '../../packages/dacs-seller/test/helpers/seller-wallet-session-world.mjs';
import { resignedAnswer } from '../../packages/dacs-client/test/helpers/resigned-answer.mjs';
import { NOW, payCompletedPurchase, prepareCompletedPurchase, savedOperation, sellerRequestsOf, sellerRoutesOf, submitCompletedAgreement, worldWireContext } from './client-purchase.mjs';
import { FEE_LIMITS, OTHER_HASH, askedOf, changedProgram, copyFiles, editSaved, firstProgram, loseAnswers, openProgram, refuses, requestOf, restart, run, snapshotOf, writesOf } from './restart-steps.mjs';
import { releasedPurchase } from './released-purchase.mjs';

const { payments } = DACS_SELLER_HTTP_PATHS, HELD = /^paid, delivery not confirmed yet; do not pay again \(held: .*approval/;
const NOT_READ_BACK = /^paid, .*do not pay again \(held: the payment does not read back as the approved one with the result of its block recorded/;
const ALPHA2_FIELDS = ['approved', 'bindingDigest', 'buyer', 'currentDeadline', 'expiresAt', 'originalDeadline', 'purchaseId', 'recoveryDigest', 'signedRev'];
// The fields of the released client's saved requests, and the sending time that this client adds to the payment report.
const REPORTED_FIELDS = ['answer', 'attemptId', 'attempts', 'bodyB64', 'bodyHash', 'clearAttempts', 'lastClass', 'path', 'sentAt', 'stage'];
const NOTHING = { signatures: 0, routes: [], sends: 0, seller: [] };
const stateOf = (world, purchase) => { const { status, state } = savedOperation(world, purchase.operationId); return [status, state.protocol.stage]; };
const kindsOf = (node) => node.snapshot().creates.map(({ artifactKind }) => artifactKind).sort();
const beginRecord = (state) => state.protocol.sellerRequests[Object.keys(state.protocol.sellerRequests).find((key) => key.endsWith(state.protocol.sessionBegin.requestId))];
// The first request the purchase saved at `stage`.
const recordMadeAt = (state, stage) => Object.values(state.protocol.sellerRequests).find((request) => request.stage === stage);
/** The saved approval in the closed files of `setup`, whatever wallet the next program has. */
function snapshotIn(setup, purchase) {
  let saved;
  editSaved(setup, purchase, ({ snapshot }) => { saved = structuredClone(snapshot); });
  return saved;
}

/** The fixture members of a second test wallet. */
async function anotherBuyer() {
  const phrase = entropyToMnemonic(new Uint8Array(32).fill(5), wordlist), { claim } = await deriveWalletIdentity(phrase);
  return { buyerFixtureIdentity: { mnemonic: new TextEncoder().encode(phrase) }, buyerClaim: claim };
}

test('paid: a new program gets the one delivery, and signs and sends nothing', async (t) => {
  const setup = await releasedPurchase(t, 'paid'), { node, purchase } = setup, kinds = kindsOf(node);
  const world = await openProgram(t, setup), saved = snapshotOf(world, purchase), payment = world.coordinates.get(purchase.operationId);
  assert.deepEqual([Object.keys(saved).sort(), stateOf(world, purchase)], [ALPHA2_FIELDS, ['settled_verified', 'payment-observed']]);
  await world.service.protocolRecheck(requestOf(purchase));
  assert.deepEqual([stateOf(world, purchase), askedOf(world, setup, purchase)], [['settled_verified', 'delivery-ready'], { ...NOTHING, routes: [payments] }]);
  assert.deepEqual([writesOf(node), kindsOf(node)], [{ agreements: 1, payments: 1 }, kinds], 'the seller delivers once');
  assert.deepEqual([snapshotOf(world, purchase), world.coordinates.get(purchase.operationId)], [saved, payment], 'the saved approval and the payment are as they were');
  await assert.rejects(world.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address }), { code: 'invalid_state' });
  await assert.rejects(payCompletedPurchase(world, purchase), { code: 'invalid_state' });
  await assert.rejects(world.service.cancel({ accountId: purchase.accountId, operationId: purchase.operationId }), { code: 'invalid_state' });
  const again = await restart(t, setup, world);
  await again.service.protocolRecheck(requestOf(purchase));
  assert.deepEqual([stateOf(again, purchase), askedOf(again, setup, purchase)], [['settled_verified', 'delivery-ready'], NOTHING]);
});

test('paid: a saved answer verifies delivery after transfer readback without another report', async (t) => {
  const setup = await releasedPurchase(t, 'paid'), { node, purchase } = setup, kinds = kindsOf(node);
  // Take just the answered command and request records from a copy. The purchase still awaits delivery verification.
  const first = await openProgram(t, copyFiles(setup, 'answered'));
  await first.service.protocolRecheck(requestOf(purchase));
  const protocol = savedOperation(first, purchase.operationId).state.protocol, [[, report]] = routeEntries(protocol, payments);
  assert.equal(report.stage, 'answered');
  assert.ok(['delivery-ready', 'delivered'].includes(savedAnswer(report).delivery.status));
  await first.close();

  for (const name of ['no recovery digest', 'another node address']) {
    for (const answered of [false, true]) {
      await t.test(`${name}, ${answered ? 'saved answer' : 'awaiting an answer'}`, async (t) => {
        const files = copyFiles(setup, t.name), anotherNode = name === 'another node address';
        editSaved(files, purchase, ({ state, snapshot }) => {
          if (!anotherNode) snapshot.recoveryDigest = null;
          if (answered) {
            state.protocol.delegatedCommandHandoffs = protocol.delegatedCommandHandoffs;
            state.protocol.sellerRequests = protocol.sellerRequests;
          }
        });
        // A fresh journal reads this transfer from the chain at the new address.
        if (anotherNode) files.options = { journalPath: `${files.paths.directory}/fresh.sqlite` };
        const world = anotherNode ? (await changedProgram(t, files, purchase, 'network node')).world : await openProgram(t, files);
        const approval = snapshotOf(world, purchase);
        assert.deepEqual(stateOf(world, purchase), ['settled_verified', 'payment-observed']);
        if (answered) {
          node.holdInclusion(protocol.transfer.txHash);
          try { await refuses(world, files, purchase, HELD); } finally { node.releaseInclusion(protocol.transfer.txHash); }
          await world.service.protocolRecheck(requestOf(purchase));
          assert.deepEqual(stateOf(world, purchase), ['settled_verified', 'delivery-ready']);
        } else await refuses(world, files, purchase, HELD);
        assert.deepEqual(askedOf(world, files, purchase), NOTHING);
        assert.deepEqual([snapshotOf(world, purchase), writesOf(node), kindsOf(node)], [approval, { agreements: 1, payments: 1 }, kinds]);
      });
    }
  }
});

test('paid: a program with other fee limits gets the delivery too, since the report and the reads cost nothing', async (t) => {
  const setup = await releasedPurchase(t, 'paid'), { node, purchase } = setup, kinds = kindsOf(node);
  for (const name of Object.keys(FEE_LIMITS)) {
    await t.test(name, async (t) => {
      const files = copyFiles(setup, name), { world } = await changedProgram(t, files, purchase, name);
      await world.service.protocolRecheck(requestOf(purchase));
      assert.deepEqual([stateOf(world, purchase), askedOf(world, setup, purchase)], [['settled_verified', 'delivery-ready'], { ...NOTHING, routes: [payments] }]);
      assert.deepEqual([writesOf(node), kindsOf(node)], [{ agreements: 1, payments: 1 }, kinds]);
      await world.close();
    });
  }
});

test('paid: held while a value of the approval differs or a saved field is not as the released client writes it', async (t) => {
  const setup = await releasedPurchase(t, 'paid'), { purchase } = setup;
  const changes = { 'wallet journal': HELD, network: HELD, 'network node': HELD, 'transport authority': HELD, amount: NOT_READ_BACK, payee: NOT_READ_BACK };
  for (const [name, reason] of Object.entries(changes)) {
    await t.test(`another ${name}`, async (t) => {
      const files = copyFiles(setup, name), { world } = await changedProgram(t, files, purchase, name);
      try { await refuses(world, files, purchase, reason); } finally { await world.close(); }
    });
  }
  await t.test('another wallet', async (t) => {
    const files = copyFiles(setup, 'another wallet'), approval = snapshotIn(files, purchase);
    const world = await openProgram(t, { ...files, fixture: { ...files.fixture, ...await anotherBuyer() } });
    const { operation } = await world.service.protocolRecheck(requestOf(purchase));
    assert.match(operation.state.protocol.attempts.at(-1).reason, HELD);
    assert.deepEqual(askedOf(world, setup, purchase), NOTHING);
    await world.close();
    assert.deepEqual(snapshotIn(files, purchase), approval);
  });

  // The row as saved, but for one field: another buyer, or a field whose value or presence is not the released client's.
  const edits = {
    'another buyer': ({ snapshot }) => { snapshot.buyer = `did:demos:agent:${OTHER_HASH}`; },
    'another recovery digest': ({ snapshot }) => { snapshot.recoveryDigest = OTHER_HASH; },
    'no recovery digest': ({ snapshot }) => { snapshot.recoveryDigest = null; },
    'the digest of the terms and fee limits there and null': ({ snapshot }) => { snapshot.valuesDigest = null; },
    'the digest there and empty': ({ snapshot }) => { snapshot.valuesDigest = ''; },
    'the digest there and unreadable': ({ snapshot }) => { snapshot.valuesDigest = { digest: OTHER_HASH }; },
    'the digest there and different': ({ snapshot }) => { snapshot.valuesDigest = OTHER_HASH; },
    'a holder there and null': ({ snapshot }) => { snapshot.holder = null; },
    'a field of the snapshot missing': ({ snapshot }) => { delete snapshot.approved; },
    'a sending time on the begin request': ({ state }) => { beginRecord(state).sentAt = 1; },
    'a sending time on a request of the Agreement': ({ state }) => { recordMadeAt(state, 'agreement-signing').sentAt = 1; },
    'a sending time on the commitment request': ({ state }) => { recordMadeAt(state, 'agreement-anchored').sentAt = 1; },
    'an unknown time on the payment report': ({ state }) => { recordMadeAt(state, 'payment-observed').TESTreportedAt = 1; },
    'an unknown time on a saved command': ({ state }) => { Object.values(state.protocol.delegatedCommandHandoffs).at(-1).TESTanswerDeadline = 1; },
    'an unknown time beside the payment': ({ state }) => { state.protocol.transfer.TESTseenAt = 1; },
    'an unknown time on the purchase': ({ state }) => { state.protocol.TESTreportedAt = 1; },
    'no begin request': ({ state }) => { const { sellerRequests, sessionBegin } = state.protocol; for (const key of Object.keys(sellerRequests)) if (key.endsWith(sessionBegin.requestId)) delete sellerRequests[key]; },
  };
  for (const [name, edit] of Object.entries(edits)) {
    await t.test(name, async (t) => {
      const restore = editSaved(setup, purchase, edit), world = await openProgram(t, setup);
      try { await refuses(world, setup, purchase, HELD); } finally { await world.close(); restore(); }
    });
  }

});

test('paid: held while its payment does not read back as paid, and goes on when it does', async (t) => {
  const setup = await releasedPurchase(t, 'paid'), { node, purchase } = setup, [payment] = node.snapshot().payments, { pending } = nodeInclusionForms(1), answers = {
    'the result of its block not recorded yet': ['getTransactionStatus', () => pending],
    'its transaction unknown to the node': ['getTransactionStatus', () => ({ state: 'unknown' })],
    'its transaction in another block': ['getTransactionStatus', () => ({ state: 'included', blockNumber: 2 })],
    'no answer about its transaction': ['getTransactionStatus', () => { throw new Error('TEST the node does not answer'); }],
  };
  // A report that left the program would be recorded and end here, before the seller asks the same node.
  const { fetchAsHost } = setup.fixture;
  setup.fixture.fetchAsHost = (options) => async (url, init) => {
    if (sellerRoutesOf([{ url, init }])[0] === payments) throw new TypeError('TEST no report reaches the seller');
    return fetchAsHost(options)(url, init);
  };
  for (const [name, [read, answer]] of Object.entries(answers)) {
    await t.test(name, async (t) => {
      const world = await openProgram(t, setup);
      node.reply = ({ body }) => { const { message, data } = body?.params?.[0] ?? {}; return message === read && data.hash === payment ? Response.json({ result: 200, response: answer(), require_reply: false, extra: null }) : undefined; };
      try { await refuses(world, setup, purchase, NOT_READ_BACK); } finally { node.reply = null; await world.close(); }
    });
  }
  setup.fixture.fetchAsHost = fetchAsHost;
  const world = await openProgram(t, setup);
  await world.service.protocolRecheck(requestOf(purchase));
  assert.deepEqual([stateOf(world, purchase), writesOf(node)], [['settled_verified', 'delivery-ready'], { agreements: 1, payments: 1 }], 'the unchanged purchase goes on');
});

test('not yet paid: no approval is asked for and no payment handed out, and the purchase can be cancelled', async (t) => {
  const setup = await releasedPurchase(t, 'awaiting approval'), { purchase, node } = setup, world = await openProgram(t, setup), saved = snapshotOf(world, purchase);
  await assert.rejects(world.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address }), { code: 'approval_scope_changed' });
  await assert.rejects(world.service.prepareHandoff(requestOf(purchase)), { code: 'invalid_state' });
  assert.deepEqual([stateOf(world, purchase)[0], snapshotOf(world, purchase), world.coordinates.get(purchase.operationId)], ['awaiting_approval', saved, null]);
  assert.deepEqual([askedOf(world, setup, purchase), writesOf(node)], [NOTHING, { agreements: 1, payments: 0 }]);
  assert.equal((await world.service.cancel({ accountId: purchase.accountId, operationId: purchase.operationId })).cancelled, true);
});

test('handed out: held until its payment reads back, over every restart, and then only the report leaves', async (t) => {
  const setup = await releasedPurchase(t, 'handed out'), { purchase, node } = setup, [payment] = node.snapshot().payments, { pending } = nodeInclusionForms(1);
  let world = await openProgram(t, setup);
  const saved = snapshotOf(world, purchase), kept = world.coordinates.get(purchase.operationId);
  const held = async (report) => {
    await report().catch(({ code }) => code);
    assert.notEqual(stateOf(world, purchase)[0], 'settled_verified');
    assert.deepEqual([askedOf(world, setup, purchase), snapshotOf(world, purchase), writesOf(node)], [NOTHING, saved, { agreements: 1, payments: 1 }]);
    const { nonce, amountOs } = world.coordinates.get(purchase.operationId);
    assert.deepEqual([nonce, amountOs], [kept.nonce, kept.amountOs], 'the payment number and amount stay reserved');
    await assert.rejects(world.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address }), { code: 'invalid_state' });
  };
  node.holdInclusion(payment);
  await held(() => world.service.protocolRecheck(requestOf(purchase)));
  await held(() => world.service.reportWalletResult({ ...requestOf(purchase), txHash: payment }));
  world = await restart(t, setup, world);
  node.releaseInclusion(payment);
  node.reply = ({ body }) => { const { message, data } = body?.params?.[0] ?? {}; return message === 'getTransactionStatus' && data.hash === payment ? Response.json({ result: 200, response: pending, require_reply: false, extra: null }) : undefined; };
  await held(() => world.service.reportWalletResult({ ...requestOf(purchase), txHash: payment }));
  world = await restart(t, setup, world);
  node.reply = null;
  await world.service.reportWalletResult({ ...requestOf(purchase), txHash: payment });
  assert.deepEqual([stateOf(world, purchase), askedOf(world, setup, purchase)], [['settled_verified', 'payment-observed'], { ...NOTHING, routes: [payments] }]);
  const { approved, ...others } = snapshotOf(world, purchase);
  assert.deepEqual([{ ...others, approved: null }, approved.approvedAmountOs, writesOf(node)], [saved, kept.amountOs, { agreements: 1, payments: 1 }], 'the first report keeps what the buyer approved, and no other field');
  // The row now has fields that only this client writes: when its payment was included and when its report was sent.
  const { transfer, sellerRequests } = savedOperation(world, purchase.operationId).state.protocol;
  assert.ok(Number.isSafeInteger(transfer.includedAt) && Object.values(sellerRequests).some((request) => Object.hasOwn(request, 'sentAt')));
  world = await restart(t, setup, world);
  await world.service.protocolRecheck(requestOf(purchase));
  assert.deepEqual([askedOf(world, setup, purchase), writesOf(node)], [{ ...NOTHING, routes: [payments] }, { agreements: 1, payments: 1 }], 'they do not hold it');
});

function releasedReport(world, purchase) {
  const { protocol } = savedOperation(world, purchase.operationId).state;
  const [[requestId]] = routeEntries(protocol, payments), key = sessionRequestKey(requestId);
  return { requestId, key, record: protocol.sellerRequests[key] };
}

function assertPaymentPosts(requests, { requestId, record }, replayHeaders) {
  const posts = requests.filter((request) => sellerRoutesOf([request])[0] === payments);
  assert.deepEqual(posts.map(({ init }) => new Headers(init.headers).get('x-dacs-replay-only')), replayHeaders);
  for (const { init } of posts) {
    assert.equal(init.method, 'POST');
    assert.equal(JSON.parse(init.body).requestId, requestId);
    assert.equal(sha256Hex(init.body), record.bodyHash);
    assert.ok(Buffer.from(init.body).equals(Buffer.from(record.bodyB64, 'base64url')), 'the original report bytes are reused');
  }
}

test('paid: a first report that lost its answer does not hold the purchase, and a sending time on an earlier request does', async (t) => {
  const setup = await releasedPurchase(t, 'paid'), { purchase, node } = setup, first = await openProgram(t, setup), lost = loseAnswers(setup.fixture, payments);
  const report = releasedReport(first, purchase);
  assert.equal(Object.hasOwn(report.record, 'sentAt'), false);
  await first.service.protocolRecheck(requestOf(purchase));
  lost.stop();
  const { transfer, sellerRequests } = savedOperation(first, purchase.operationId).state.protocol, saved = sellerRequests[report.key];
  assertPaymentPosts(sellerRequestsOf(first), report, ['1']);
  assert.deepEqual([stateOf(first, purchase), lost.count, saved.stage], [['settled_verified', 'payment-observed'], 1, 'payment-observed'], 'the one lookup lost its answer');
  assert.deepEqual([saved.attempts, saved.clearAttempts, saved.attemptId], [report.record.attempts, report.record.clearAttempts, report.record.attemptId]);
  assert.equal(Object.hasOwn(saved, 'sentAt'), false, 'a lookup does not stamp the report');
  assert.deepEqual([Object.keys(transfer).sort(), writesOf(node)], [['blockNumber', 'txHash'], { agreements: 1, payments: 1 }]);
  await first.close();
  for (const [name, edit] of Object.entries({
    'with a sending time on the commitment request': ({ state }) => { recordMadeAt(state, 'agreement-anchored').sentAt = 1; },
    'with an unknown time on the report': ({ state }) => { state.protocol.sellerRequests[report.key].TESTanswerDeadline = 1; },
  })) {
    await t.test(name, async (t) => {
      const restore = editSaved(setup, purchase, edit), world = await openProgram(t, setup);
      try { await refuses(world, setup, purchase, /^paid, delivery not confirmed yet; do not pay again \(held: .*approval/); } finally { await world.close(); restore(); }
    });
  }
  const again = await openProgram(t, setup);
  await again.service.protocolRecheck(requestOf(purchase));
  assertPaymentPosts(sellerRequestsOf(again), report, ['1']);
  assert.deepEqual([stateOf(again, purchase), askedOf(again, setup, purchase).signatures, writesOf(node)], [['settled_verified', 'delivery-ready'], 0, { agreements: 1, payments: 1 }], 'the row as saved goes on and is delivered once');
});

test('paid: after an undecided answer to its report the purchase keeps the form the released client saved, over a restart too, and gets its one delivery', async (t) => {
  const setup = await releasedPurchase(t, 'paid'), { purchase, node } = setup, kinds = kindsOf(node), { fetchAsHost } = setup.fixture;
  setup.fixture.fetchAsHost = (options) => async (url, init) => {
    if (sellerRoutesOf([{ url, init }])[0] !== payments) return fetchAsHost(options)(url, init);
    return Response.json({ error: 'operation_uncertain' }, { status: 503 });
  };
  const first = await openProgram(t, setup), report = releasedReport(first, purchase);
  const asked = async (world, replayHeaders) => {
    const requests = sellerRequestsOf(world), before = requests.length;
    await world.service.protocolRecheck(requestOf(purchase));
    const { status, state: { protocol } } = savedOperation(world, purchase.operationId);
    assertPaymentPosts(requests.slice(before), report, replayHeaders);
    const { sentAt } = protocol.sellerRequests[report.key];
    assert.ok(Number.isSafeInteger(sentAt) && sentAt > 0, 'the report resend saved a positive sending time');
    assert.deepEqual([status, protocol.stage, protocol.attempts.at(-1).reason.includes('held')], ['settled_verified', 'payment-observed', false], 'the undecided answer settles nothing');
    assert.deepEqual([askedOf(world, setup, purchase).signatures, writesOf(node), kindsOf(node)], [0, { agreements: 1, payments: 1 }, kinds]);
  };
  await asked(first, ['1', null]);
  // Six seconds later a lookup can lead to another report. An immediate check can only look up.
  const later = { now: () => NOW + 6_000 }, second = await restart(t, setup, first, later);
  await asked(second, ['1', null]);
  await asked(second, ['1']);
  const { sellerRequests, sessionBegin } = savedOperation(second, purchase.operationId).state.protocol;
  assert.deepEqual([Object.keys(sessionBegin.approvalSnapshot).sort(), [...new Set(Object.values(sellerRequests).flatMap(Object.keys))].sort()], [ALPHA2_FIELDS, REPORTED_FIELDS]);
  setup.fixture.fetchAsHost = fetchAsHost;
  const last = await restart(t, setup, second, { now: () => later.now() + 5_000 });
  await last.service.protocolRecheck(requestOf(purchase));
  assertPaymentPosts(sellerRequestsOf(last), report, ['1']);
  assert.deepEqual([stateOf(last, purchase), askedOf(last, setup, purchase)], [['settled_verified', 'delivery-ready'], { ...NOTHING, routes: [payments] }]);
  assert.deepEqual([writesOf(node), kindsOf(node)], [{ agreements: 1, payments: 1 }, kinds], 'the seller delivers once');
});

test('a released purchase keeps checking delivery evidence over linked reports and a new connection', async t => {
  const setup = await releasedPurchase(t, 'paid'), { purchase, node, fixture } = setup;
  const { fetchAsHost } = fixture, sellerKey = await mnemonicSigner();
  let time = NOW;
  const clock = { now: () => time }, world = await openProgram(t, setup, clock);
  const held = resignedAnswer({ ...worldWireContext(world), host: { native: { sellerKey } } }, answer => ({
    ...answer, delivery: { ...answer.delivery, evidencePublication: 'held-readback-only' },
  }));
  fixture.fetchAsHost = options => async (url, init) => {
    const response = await fetchAsHost(options)(url, init);
    if (sellerRoutesOf([{ url, init }])[0] !== payments) return response;
    const changed = await held({ headers: Object.fromEntries(response.headers), body: await response.arrayBuffer() });
    delete changed.headers['content-length'];
    return new Response(changed.body, { status: changed.status, headers: changed.headers });
  };
  const check = async () => {
    await world.service.protocolRecheck(requestOf(purchase));
    const { protocol } = savedOperation(world, purchase.operationId).state;
    assert.ok(protocol.delivery.evidenceHold);
    return Object.entries(protocol.delegatedCommandHandoffs).filter(([, entry]) => entry.route === payments);
  };
  const [[first]] = await check();
  time += 5_000;
  const linked = await check();
  const [prior] = linked.find(([, entry]) => entry.reaskOf === first);
  time += 5_000;
  const latest = await check();
  assert.equal(latest.length, 2);
  assert.ok(latest.some(([id, entry]) => id !== prior && entry.reaskOf === first));
  const { sellerRequests, delegatedCommandHandoffs } = savedOperation(world, purchase.operationId).state.protocol;
  assert.equal(delegatedCommandHandoffs[prior], undefined);
  assert.equal(sellerRequests[`session:${prior}`].sentAt, time - 5_000);
  assert.deepEqual(askedOf(world, setup, purchase), { ...NOTHING, routes: [payments, payments, payments] });
  const approval = snapshotOf(world, purchase);
  fixture.fetchAsHost = fetchAsHost;
  time += 5_000;
  const again = await restart(t, setup, world, clock);
  await again.service.protocolRecheck(requestOf(purchase));
  assert.deepEqual(askedOf(again, setup, purchase), { ...NOTHING, routes: [payments] });
  assert.deepEqual(snapshotOf(again, purchase), approval);
  assert.deepEqual(writesOf(node), { agreements: 1, payments: 1 });
});

test('a paid purchase of this client is held without its digest of the terms and fee limits', async (t) => {
  const setup = await firstProgram(t), { world } = setup, purchase = await prepareCompletedPurchase(world);
  await run(world, purchase);
  await submitCompletedAgreement(world, purchase);
  const lost = loseAnswers(setup.fixture, payments), { sent } = await payCompletedPurchase(world, purchase);
  await world.service.reportWalletResult({ ...requestOf(purchase), txHash: sent.data.hash });
  lost.stop();
  await world.close();
  const edits = { 'the digest removed': ['valuesDigest'], 'the digest and the holder removed': ['valuesDigest', 'holder'] };
  for (const [name, fields] of Object.entries(edits)) {
    await t.test(name, async (t) => {
      const restore = editSaved(setup, purchase, ({ snapshot }) => { for (const field of fields) { assert.ok(Object.hasOwn(snapshot, field)); delete snapshot[field]; } }), program = await openProgram(t, setup);
      try { await refuses(program, setup, purchase, HELD); } finally { await program.close(); restore(); }
    });
  }
  const again = await openProgram(t, setup);
  await again.service.protocolRecheck(requestOf(purchase));
  assert.deepEqual([stateOf(again, purchase), writesOf(setup.node)], [['settled_verified', 'delivery-ready'], { agreements: 1, payments: 1 }], 'the purchase as saved goes on');
});



async function waitForEvidence(node, timeoutMs = 15_000) {
  const until = performance.now() + timeoutMs;
  while (performance.now() < until) {
    const kinds = node.snapshot().creates.map(({ artifactKind }) => artifactKind);
    if (kinds.includes('SettlementEvidence') && kinds.includes('DeliveryEvidence')) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function recheckToReady(world, purchase, setup) {
  await world.service.protocolRecheck(requestOf(purchase));
  for (let turn = 0; turn < 12 && stateOf(world, purchase)[1] === 'delivered-evidence-pending'; turn++) {
    await waitForEvidence(setup.node);
    advancePastRetry(world, purchase);
    await world.service.protocolRecheck(requestOf(purchase));
  }
}

/** Builds a closed store of this client (TP-2 profile) at `state` for continuation tests. */
async function tp2Purchase(t, state) {
  const setup = await firstProgram(t), { world, fixture, node } = setup, purchase = await prepareCompletedPurchase(world);
  await run(world, purchase);
  await submitCompletedAgreement(world, purchase);
  if (state === 'handed out') {
    const release = holdInclusions(node);
    await payCompletedPurchase(world, purchase);
    release();
  } else if (state === 'paid') {
    const lost = loseAnswers(fixture, payments), { sent } = await payCompletedPurchase(world, purchase);
    await world.service.reportWalletResult({ ...requestOf(purchase), txHash: sent.data.hash });
    lost.stop();
  }
  await world.close();
  return { ...setup, purchase, setupBroadcasts: node.broadcasts.length };
}

function setSavedRevision(file, revision) {
  edit(file, (db) => {
    const row = db.prepare("SELECT id, terms FROM operations WHERE kind = 'purchase'").get();
    const terms = JSON.parse(row.terms);
    if (revision === null) delete terms.protocol.wireProfile.revision;
    else terms.protocol.wireProfile.revision = revision;
    db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), contentHash(terms), row.id);
  });
}

const releasedData = () => JSON.parse(brotliDecompressSync(readFileSync(FIXTURE)));
const checkBuyerDir = (dir) => {
  const [file, wallet] = startPaths(dir);
  return checkBuyerFiles(file, wallet, DatabaseSync, () => [], undefined, () => Date.now());
};


test('TP-1 paid: buyer and seller refuse start with the exact line and leave every byte unchanged', (t) => {
  const data = releasedData(), dir = directory(t), [file, wallet] = startPaths(dir), sellerDir = join(dir, 'seller');
  writeRows(file, data.states.paid.database);
  writeRows(wallet, data.states.paid.journal);
  writeFiles(sellerDir, data.seller.files);
  const before = digest(dir);
  assert.throws(() => checkBuyerDir(dir), refusal);
  assert.throws(() => checkSellerStart(sellerDir), refusal);
  assert.deepEqual(digest(dir), before);
});

for (const [label, key] of [['handed out', 'handed out'], ['unreadable alpha.2 awaiting approval', 'awaiting approval']]) {
  test(`TP-1 ${label}: buyer refuses start with the exact line and leaves every byte unchanged`, (t) => {
    const data = releasedData(), dir = directory(t), [file, wallet] = startPaths(dir);
    writeRows(file, data.states[key].database);
    writeRows(wallet, data.states[key].journal);
    const before = digest(dir);
    assert.throws(() => checkBuyerDir(dir), refusal);
    assert.deepEqual(digest(dir), before);
  });
}

test('TP-1 proven unpaid starts and stays readable; missing version is refused byte for byte', async (t) => {
  const dir = directory(t), [file] = startPaths(dir), sellerDir = join(dir, 'seller');
  await saveBuyer(dir, ['unpaid']);
  setSavedRevision(file, 'TP-1');
  const job = generateCanonicalJobId(), tp1Profile = { ...FIXTURE_PROFILE, revision: 'TP-1' };
  const durable = await createSellerDurableState({ dir: join(sellerDir, 'seller'),
    integritySigner: { claim: fixtureSeller.claim, sign: fixtureSeller.signBytes },
    listingPin: { contentHash: contentHash({ test: 'listing' }) } });
  durable.close();
  mkdirSync(join(sellerDir, 'transport'), { recursive: true, mode: 0o700 });
  const store = createSellerTransportStore({ path: sellerTransport(sellerDir) });
  const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
  transaction(() => keepPurchaseProfileWithin(job, tp1Profile));
  store.close();
  const before = digest(dir);
  checkBuyerDir(dir);
  checkSellerStart(sellerDir);
  assert.deepEqual(digest(dir), before);
  edit(file, (db) => {
    const row = db.prepare("SELECT terms FROM operations WHERE kind = 'purchase'").get();
    assert.equal(JSON.parse(row.terms).protocol.wireProfile.revision, 'TP-1');
  });
  edit(sellerTransport(sellerDir), (db) => {
    const row = db.prepare('SELECT profile FROM kit_purchase_profiles WHERE job = ?').get(job);
    assert.equal(JSON.parse(row.profile).revision, 'TP-1');
  });
  setSavedRevision(file, null);
  edit(sellerTransport(sellerDir), (db) => {
    const missing = structuredClone(tp1Profile);
    delete missing.revision;
    db.prepare('UPDATE kit_purchase_profiles SET profile = ? WHERE job = ?').run(canonicalize(missing), job);
  });
  const missingBefore = digest(dir);
  assert.throws(() => checkBuyerDir(dir), refusal);
  assert.throws(() => checkSellerStart(sellerDir), refusal);
  assert.deepEqual(digest(dir), missingBefore);
});

test('TP-1 finished starts and stays readable', async (t) => {
  const dir = directory(t), [file] = startPaths(dir), sellerDir = join(dir, 'seller');
  await saveBuyer(dir, ['finished']);
  setSavedRevision(file, 'TP-1');
  const job = generateCanonicalJobId();
  mkdirSync(join(sellerDir, 'transport'), { recursive: true, mode: 0o700 });
  const store = createSellerTransportStore({ path: sellerTransport(sellerDir) });
  store.close();
  const durable = await createSellerDurableState({ dir: join(sellerDir, 'seller'),
    integritySigner: { claim: fixtureSeller.claim, sign: fixtureSeller.signBytes },
    listingPin: { contentHash: contentHash({ test: 'listing' }) } });
  try {
    const bytes = Buffer.from('TEST-proposal-' + job), key = 'signature:' + sha256Hex(bytes);
    await durable.withJob(job, () => {
      durable.signOnce(key, bytes, fixtureSeller.signBytes);
      finish(sellerDir, durable, job, key, 'delivered');
    });
  } finally { durable.close(); }
  edit(sellerTransport(sellerDir), (db) => {
    db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)').run(job, canonicalize({ ...FIXTURE_PROFILE, revision: 'TP-1' }), Date.now());
  });
  const before = digest(dir);
  checkBuyerDir(dir);
  checkSellerStart(sellerDir);
  assert.deepEqual(digest(dir), before);
  edit(file, (db) => {
    const row = db.prepare("SELECT status, terms FROM operations WHERE kind = 'purchase'").get();
    assert.equal(row.status, 'settled_verified');
    assert.equal(JSON.parse(row.terms).protocol.wireProfile.revision, 'TP-1');
  });
  edit(sellerTransport(sellerDir), (db) => {
    const row = db.prepare('SELECT profile FROM kit_purchase_profiles WHERE job = ?').get(job);
    assert.equal(JSON.parse(row.profile).revision, 'TP-1');
  });
});

test('a changed fee limit holds a paid purchase until the approved values match', async (t) => {
  const setup = await tp2Purchase(t, 'paid'), { node, purchase } = setup, kinds = kindsOf(node);
  for (const name of Object.keys(FEE_LIMITS)) {
    await t.test(name, async (t) => {
      const files = copyFiles(setup, name), { world: changed } = await changedProgram(t, files, purchase, name);
      await refuses(changed, files, purchase, HELD);
      assert.deepEqual([stateOf(changed, purchase), writesOf(node)], [['settled_verified', 'payment-observed'], { agreements: 1, payments: 1 }]);
      const world = await restart(t, files, changed);
      await recheckToReady(world, purchase, files);
      const doneAsked = askedOf(world, setup, purchase);
      assert.deepEqual([stateOf(world, purchase), doneAsked.signatures, doneAsked.sends, doneAsked.routes.every((r) => r === payments), doneAsked.routes.length > 0],
        [['settled_verified', 'delivery-ready'], 0, 0, true, true]);
      assert.ok(doneAsked.seller.every((kind) => ['Deliverable', 'SettlementEvidence', 'DeliveryEvidence'].includes(kind)), JSON.stringify(doneAsked.seller));
      assert.deepEqual([writesOf(node), kindsOf(node).filter((kind) => !['SettlementEvidence', 'DeliveryEvidence'].includes(kind))], [{ agreements: 1, payments: 1 }, kinds.filter((kind) => !['SettlementEvidence', 'DeliveryEvidence'].includes(kind))]);
      assert.equal(kindsOf(node).filter((kind) => kind === 'Deliverable').length, 1);
      assert.ok(kindsOf(node).includes('SettlementEvidence'), 'payment evidence is recorded');
      await world.close();
    });
  }
});

test('paid: held while a value of the approval differs or a saved field is not as this client writes it', async (t) => {
  const setup = await tp2Purchase(t, 'paid'), { purchase } = setup;
  const changes = { 'wallet journal': HELD, network: HELD, 'network node': HELD, 'transport authority': HELD, amount: HELD, payee: HELD };
  for (const [name, reason] of Object.entries(changes)) {
    await t.test(`another ${name}`, async (t) => {
      const files = copyFiles(setup, name);
      if (name === 'network') {
        const { sellerClaim, listing } = files.fixture;
        const subject = `${sellerClaim}/${listing.listingId}/v${listing.listingVersion}`;
        await assert.rejects(() => changedProgram(t, files, purchase, name), { code: 'previous_purchase_open',
          message: `Open purchase ${purchase.operationId} (${subject}) must be finished or ended with the previous version first. Nothing was changed.` });
        return;
      }
      const { world } = await changedProgram(t, files, purchase, name);
      try { await refuses(world, files, purchase, reason); } finally { await world.close(); }
    });
  }
  await t.test('another wallet', async (t) => {
    const files = copyFiles(setup, 'another wallet'), approval = snapshotIn(files, purchase);
    const world = await openProgram(t, { ...files, fixture: { ...files.fixture, ...await anotherBuyer() } });
    const { operation } = await world.service.protocolRecheck(requestOf(purchase));
    assert.match(operation.state.protocol.attempts.at(-1).reason, HELD);
    assert.deepEqual(askedOf(world, setup, purchase), NOTHING);
    await world.close();
    assert.deepEqual(snapshotIn(files, purchase), approval);
  });

  // The row as saved, but for one field: another buyer, or a missing or altered approval field.
  const edits = {
    'another buyer': ({ snapshot }) => { snapshot.buyer = `did:demos:agent:${OTHER_HASH}`; },
    'another recovery digest': ({ snapshot }) => { snapshot.recoveryDigest = OTHER_HASH; },
    'no recovery digest': ({ snapshot }) => { snapshot.recoveryDigest = null; },
    'the digest of the terms and fee limits there and null': ({ snapshot }) => { snapshot.valuesDigest = null; },
    'the digest there and empty': ({ snapshot }) => { snapshot.valuesDigest = ''; },
    'the digest there and unreadable': ({ snapshot }) => { snapshot.valuesDigest = { digest: OTHER_HASH }; },
    'the digest there and different': ({ snapshot }) => { snapshot.valuesDigest = OTHER_HASH; },
    'a field of the snapshot missing': ({ snapshot }) => { delete snapshot.approved; },
    'no begin request': ({ state }) => { const { sellerRequests, sessionBegin } = state.protocol; for (const key of Object.keys(sellerRequests)) if (key.endsWith(sessionBegin.requestId)) delete sellerRequests[key]; },
  };
  for (const [name, edit] of Object.entries(edits)) {
    await t.test(name, async (t) => {
      const restore = editSaved(setup, purchase, edit), world = await openProgram(t, setup);
      try { await refuses(world, setup, purchase, HELD); } finally { await world.close(); restore(); }
    });
  }

});

test('paid: same revision reopening sends the report once without a new chain status read', async (t) => {
  const setup = await tp2Purchase(t, 'paid'), { node, purchase } = setup, [payment] = node.snapshot().payments;
  let buyerReadsBeforeReport = 0, reportSeen = false;
  const { fetchAsHost } = setup.fixture;
  setup.fixture.fetchAsHost = (options) => async (url, init) => {
    if (sellerRoutesOf([{ url, init }])[0] === payments) reportSeen = true;
    return fetchAsHost(options)(url, init);
  };
  node.reply = ({ body }) => {
    const { message, data } = body?.params?.[0] ?? {};
    if (!reportSeen && message === 'getTransactionStatus' && data.hash === payment) buyerReadsBeforeReport++;
    return undefined;
  };
  const world = await openProgram(t, setup);
  try {
    await world.service.protocolRecheck(requestOf(purchase));
    assert.deepEqual([buyerReadsBeforeReport, askedOf(world, setup, purchase).routes, writesOf(node).payments], [0, [payments], 1]);
  } finally { node.reply = null; setup.fixture.fetchAsHost = fetchAsHost; await world.close(); }
});

test('not yet paid: missing begin request is refused at approval and handoff with nothing signed or sent', async (t) => {
  const setup = await tp2Purchase(t, 'awaiting approval'), { purchase, node } = setup;
  editSaved(setup, purchase, ({ state }) => {
    const { sellerRequests, sessionBegin } = state.protocol;
    for (const key of Object.keys(sellerRequests)) if (key.endsWith(sessionBegin.requestId)) delete sellerRequests[key];
  });
  const world = await openProgram(t, setup), saved = snapshotOf(world, purchase);
  await assert.rejects(world.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address }), (error) => error?.code === 'approval_scope_changed' && /saved begin request.*missing/.test(error.message));
  const db = new DatabaseSync(setup.paths.dbPath);
  try { db.prepare("UPDATE operations SET status = 'approved' WHERE id = ?").run(purchase.operationId); } finally { db.close(); }
  const handoff = await world.service.prepareHandoff(requestOf(purchase));
  assert.equal(handoff.payload, null);
  assert.equal(handoff.refused, 'approval_scope_changed');
  assert.match(handoff.refusal, /saved begin request.*missing/);
  assert.deepEqual([snapshotOf(world, purchase), world.coordinates.get(purchase.operationId)], [saved, null]);
  assert.deepEqual([askedOf(world, setup, purchase), writesOf(node)], [NOTHING, { agreements: 1, payments: 0 }]);
  await world.close();
});

test('paid: a first report that lost its answer does not hold the purchase, and a missing approval digest does', async (t) => {
  const setup = await tp2Purchase(t, 'paid'), { purchase, node } = setup, first = await openProgram(t, setup), lost = loseAnswers(setup.fixture, payments);
  await first.service.protocolRecheck(requestOf(purchase));
  lost.stop();
  const { transfer, sellerRequests, delegatedCommandHandoffs = {} } = savedOperation(first, purchase.operationId).state.protocol;
  const paymentKeys = new Set(Object.entries(delegatedCommandHandoffs).filter(([, entry]) => entry.route === payments).map(([requestId]) => sessionRequestKey(requestId)));
  const reports = Object.entries(sellerRequests).filter(([key, request]) => paymentKeys.has(key) && Object.hasOwn(request, 'sentAt')).map(([, request]) => request);
  assert.deepEqual([stateOf(first, purchase), lost.count > 0, reports.length > 0, reports.every(({ stage }) => stage === 'payment-observed')], [['settled_verified', 'payment-observed'], true, true, true], 'a report left and its answer was lost');
  assert.deepEqual([Object.keys(transfer).sort(), writesOf(node)], [['blockNumber', 'includedAt', 'txHash'], { agreements: 1, payments: 1 }]);
  await first.close();
  for (const [name, edit] of Object.entries({
    'with a missing approval digest': ({ snapshot }) => { delete snapshot.valuesDigest; },
    'with a changed recovery digest': ({ snapshot }) => { snapshot.recoveryDigest = OTHER_HASH; },
  })) {
    await t.test(name, async (t) => {
      const restore = editSaved(setup, purchase, edit), world = await openProgram(t, setup);
      try { await refuses(world, setup, purchase, HELD); } finally { await world.close(); restore(); }
    });
  }
  const again = await openProgram(t, setup);
  await recheckToReady(again, purchase, setup);
  assert.deepEqual([stateOf(again, purchase), askedOf(again, setup, purchase).signatures, writesOf(node)], [['settled_verified', 'delivery-ready'], 0, { agreements: 1, payments: 1 }], 'the row as saved goes on and is delivered once');
});
