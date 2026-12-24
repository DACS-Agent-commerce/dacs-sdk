// What a restarted buyer program must find unchanged before it goes on with a purchase that is not paid yet, and which of several
// programs may go on. A refusal signs nothing, sends the seller nothing and leaves the saved purchase as it was.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { contentHash } from '@kynesyslabs/dacs';
import { deriveWalletIdentity } from '../../packages/dacs-seller/src/cli/node-identity.mjs';
import { createProtocolPurchases } from '../../packages/dacs-client/src/index.mjs';
import { OS_IDENTITY } from '../../packages/dacs-client/src/wallet/holder-incarnation.mjs';
import { NOW, prepareCompletedPurchase, savedOperation, sellerRequestsOf, sellerRoutesOf, signAsBuyer, submitCompletedAgreement } from './client-purchase.mjs';
import { STEPS, complete, editSaved, finishAgreement, firstProgram, heldBeforeReboot, journalProcess, openProgram, payAndFinish, requestOf, run, snapshotOf, writesOf } from './restart-steps.mjs';

const SCOPE = 'approval_scope_changed', DEADLINE = 'approval_deadline_changed', REVISION = 'approval_revision_changed', RENEWAL = 'approval_renewal_required';
const HALFWAY = 'delegation signed', NEXT = 'identity signed';
const OTHER = 'f'.repeat(64);
const delegatedAsks = (world) => sellerRoutesOf(sellerRequestsOf(world)).filter((route) => route !== 'begin');

/** A purchase whose delegation is signed and whose program was closed. */
async function halfway(t) {
  const setup = await firstProgram(t), purchase = await prepareCompletedPurchase(setup.world);
  await run(setup.world, purchase, { to: HALFWAY });
  const presentationSignature = signAsBuyer(setup.world, purchase.presentation);
  await setup.world.close();
  return { setup, purchase, presentationSignature };
}

/** Throws unless the next seller step in `world` is refused with `code`, with nothing signed, sent or saved. Returns the caught error. */
async function assertRefused({ setup: { node }, purchase }, world, code) {
  const before = savedOperation(world, purchase.operationId), sent = node.broadcasts.length;
  let caught;
  await assert.rejects(STEPS[NEXT](world, purchase), (error) => { caught = error; return error?.code === code; });
  assert.deepEqual(delegatedAsks(world), [], 'the seller was asked for nothing');
  assert.deepEqual([world.approver.seen.length, node.broadcasts.length], [0, sent], 'nothing was signed or sent on the chain');
  assert.deepEqual(snapshotOf(world, purchase), before.state.protocol.sessionBegin.approvalSnapshot, 'the saved approval is unchanged');
  return caught;
}

// Changes saved terms the way a consistent row has them: with their own hash.
const terms = (change) => ({ terms: saved, row }) => { change(saved); row.terms_hash = contentHash(saved); };
const APPROVED_VALUES = {
  purchase: [({ snapshot }) => { snapshot.purchaseId = 'op_another'; }, SCOPE],
  'seller session': [({ state }) => { state.protocol.sessionDelegation.payload.sessionPublicKey = OTHER; }, REVISION],
  recipient: [terms((saved) => { saved.seller.payee = `0x${OTHER}`; }), SCOPE],
  amount: [terms((saved) => { saved.price.amountOs = String(BigInt(saved.price.amountOs) + 1n); }), SCOPE],
  network: [terms((saved) => { saved.domain.chainIdentity = OTHER; }), 'network_identity_mismatch'],
  rail: [terms((saved) => { saved.rail = 'another'; }), SCOPE],
  seller: [terms((saved) => { saved.seller.claim = `${saved.seller.claim.slice(0, -64)}${OTHER}`; }), SCOPE],
  'other terms': [terms((saved) => { saved.preparedAt = new Date(0).toISOString(); }), SCOPE],
  'terms hash': [({ row }) => { row.terms_hash = OTHER; }, SCOPE],
  'original deadline': [terms((saved) => { saved.approvalExpiresAt = new Date(Date.parse(saved.approvalExpiresAt) + 1000).toISOString(); }), DEADLINE],
  'current deadline': [({ row }) => { row.expires_at = new Date(Date.parse(row.expires_at) + 1000).toISOString(); }, DEADLINE],
  'session end': [({ snapshot }) => { snapshot.expiresAt += 1000; }, DEADLINE],
};
const FEE_LIMITS = {
  'write fee': (options) => ({ feeCeilingOs: String(BigInt(options.feeCeilingOs) + 1n) }),
  'receipt fees': ({ receiptFeeCeilings }) => ({ receiptFeeCeilings: { ...receiptFeeCeilings, payFeeCeilingOs: String(BigInt(receiptFeeCeilings.payFeeCeilingOs) + 1n) } }),
  'mandate cap': ({ buyerMandateCapOs }) => ({ buyerMandateCapOs: String(BigInt(buyerMandateCapOs) + 1n) }),
};

/** Sends this process's own fetch for `endpoint` to the shared node, so a program reads the same chain at another address. */
function serveAt(t, node, endpoint) {
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (!String(url).startsWith(endpoint)) throw new TypeError('TEST fetch outside the fixture node');
    return node.fetch(node.endpoint + String(url).slice(endpoint.length), init);
  });
}

test('a restart refuses each approved value that differs, another wallet, another journal and another network, and goes on once they match', async (t) => {
  const run = await halfway(t), { setup, purchase, presentationSignature } = run, { fixture, paths } = setup;
  const refusedWith = async (t, code, changes, files = setup) => { const world = await openProgram(t, files, changes); const error = await assertRefused(run, world, code); await world.close(); return error; };
  for (const [name, [edit, code]] of Object.entries(APPROVED_VALUES)) {
    await t.test(name, async (t) => { const restore = editSaved(setup, purchase, edit); try { await refusedWith(t, code); } finally { restore(); } });
  }
  for (const [name, change] of Object.entries(FEE_LIMITS)) {
    await t.test(`fees: ${name}`, (t) => refusedWith(t, SCOPE, { protocolFor: (options) => createProtocolPurchases({ ...options, ...change(options) }) }));
  }
  for (const field of ['valuesDigest', 'holder', 'recoveryDigest']) {
    await t.test(`a purchase saved without ${field}`, async (t) => {
      const restore = editSaved(setup, purchase, ({ snapshot }) => { delete snapshot[field]; });
      try {
        const error = await refusedWith(t, SCOPE);
        if (field !== 'recoveryDigest') {
          assert.match(error.message, /cannot go on after a restart/i);
          assert.match(error.message, /nothing was sent by this request/i);
          assert.doesNotMatch(error.message, /paid|payment/i);
        }
      } finally { restore(); }
    });
  }
  await t.test('another wallet', async (t) => {
    const phrase = entropyToMnemonic(new Uint8Array(32).fill(5), wordlist), { claim } = await deriveWalletIdentity(phrase);
    const other = { ...fixture, buyerClaim: claim, buyerFixtureIdentity: { mnemonic: new TextEncoder().encode(phrase) } };
    const world = await openProgram(t, setup, { fixture: other }), sent = setup.node.broadcasts.length;
    const codes = [];
    for (const signature of [signAsBuyer(world, purchase.presentation), presentationSignature]) {
      await world.service.agreementIdentityAccept({ ...requestOf(purchase), presentationSignature: signature }).then(() => codes.push('accepted'), ({ code }) => codes.push(code));
    }
    assert.deepEqual(codes, ['bad_signature', SCOPE], 'neither its own signature nor the buyer\'s takes it further');
    assert.deepEqual([delegatedAsks(world), world.approver.seen.length, setup.node.broadcasts.length], [[], 0, sent]);
    await world.close();
  });
  await t.test('another wallet journal', (t) => refusedWith(t, SCOPE, { journalPath: join(paths.directory, 'another.sqlite') }));
  await t.test('a copy of the wallet journal', async (t) => {
    const directory = join(paths.directory, 'copy'), journalPath = join(directory, 'wallet.sqlite');
    mkdirSync(directory, { mode: 0o700 });
    copyFileSync(paths.journalPath, journalPath);
    await refusedWith(t, SCOPE, { journalPath });
  });
  await t.test('another network node', async (t) => {
    const endpoint = 'https://another-node.example.invalid/';
    serveAt(t, setup.node, endpoint);
    await refusedWith(t, SCOPE, { buyerRpcEndpoint: endpoint });
  });
  await t.test('another transport authority', (t) => refusedWith(t, SCOPE, { transportAuthority: 'TEST-another-buyer-owner' }));
  await t.test('everything as approved', async (t) => { await STEPS[NEXT](await openProgram(t, setup), purchase); });
});

test('of two programs on one wallet folder only the one that holds the purchase goes on, and the other may once it has ended', async (t) => {
  const setup = await firstProgram(t), purchase = await prepareCompletedPurchase(setup.world), run_ = { setup, purchase };
  await run(setup.world, purchase, { to: HALFWAY });
  const second = await openProgram(t, setup), third = await openProgram(t, setup);
  await assertRefused(run_, second, SCOPE);
  await assertRefused(run_, third, SCOPE);
  await assert.rejects(second.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address }), { code: 'invalid_state' }, 'no fresh approval while the holder may run');
  await STEPS[NEXT](setup.world, purchase);
  await setup.world.close();
  await STEPS['context accepted'](second, purchase);
  await assert.rejects(STEPS['context accepted'](third, purchase).then(() => STEPS['Agreement planned'](third, purchase)).then(() => submitCompletedAgreement(third, purchase))
    .then(({ operation }) => { assert.equal(operation.status, 'agreement_pending'); throw new Error(operation.state.protocol.attempts.at(-1).reason); }), /does not authorize this seller request/);
  assert.deepEqual(writesOf(setup.node), { agreements: 0, payments: 0 });
  assert.notEqual(snapshotOf(second, purchase).holder.instance, third.journal.instance);
  assert.equal(snapshotOf(second, purchase).holder.instance, second.journal.instance);
  await complete(second, purchase, setup.node, 'context accepted');
});

test('a purchase held by another process goes on once that process was killed', async (t) => {
  const run = await halfway(t), { setup, purchase } = run, other = await journalProcess(t, setup);
  editSaved(setup, purchase, ({ snapshot }) => { snapshot.holder = other.holder; });
  const world = await openProgram(t, setup);
  await assertRefused(run, world, SCOPE);
  await other.kill();
  await STEPS[NEXT](world, purchase);
  assert.equal(snapshotOf(world, purchase).holder.instance, world.journal.instance, 'this program holds the purchase now');
});

test('when nothing proves the earlier program ended, the buyer approves the same payment again and the purchase completes', async (t) => {
  const run = await halfway(t), { setup, purchase } = run, { node } = setup;
  await heldBeforeReboot(t, setup, purchase);
  const world = await openProgram(t, setup), rival = await openProgram(t, setup), before = snapshotOf(world, purchase);
  await assertRefused(run, world, RENEWAL);
  const ask = (program) => program.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address });
  const answer = (program, { challengeId, message }) => program.service.approve({ ...requestOf(purchase), challengeId, signature: signAsBuyer(program, message) });
  const challenge = await ask(world), late = await ask(rival), { terms: approved } = savedOperation(world, purchase.operationId);
  for (const line of [`amount-os: ${approved.price.amountOs}`, `payee: ${approved.seller.payee}`, `operation: ${purchase.operationId}`]) assert.ok(challenge.message.split('\n').includes(line), line);
  await assert.rejects(answer(rival, challenge), { code: 'binding_mismatch' }, 'an approval names the program it is for');
  const renewed = await answer(world, challenge);
  assert.deepEqual([renewed.payload, renewed.operation.status], [null, 'agreement_pending'], 'the fresh approval opens no payment');
  const after = snapshotOf(world, purchase), { holder, bindingDigest } = before;
  assert.deepEqual({ ...after, holder, bindingDigest }, before, 'the deadlines and every approved value stay as saved');
  assert.equal(after.holder.instance, world.journal.instance);
  assert.notEqual(after.bindingDigest, bindingDigest);
  await assert.rejects(answer(rival, late), { code: 'invalid_state' }, 'only one program gets the purchase');
  await assertRefused(run, rival, SCOPE);
  assert.equal(world.service.status(purchase.accountId, purchase.operationId, purchase.token).approval, null, 'the payment itself is not approved yet');
  await complete(world, purchase, node, HALFWAY);
});

test('a program that needs a fresh approval at agreement-signing receives approval_renewal_required from agreementSubmit and protocolRecheck', async (t) => {
  const setup = await firstProgram(t), { node } = setup, purchase = await prepareCompletedPurchase(setup.world);
  await run(setup.world, purchase);
  const agreementSignature = signAsBuyer(setup.world, purchase.planned.request.agreementMessage);
  await setup.world.close();
  await heldBeforeReboot(t, setup, purchase);
  const world = await openProgram(t, setup), sent = node.broadcasts.length;
  await assert.rejects(world.service.agreementSubmit({ ...requestOf(purchase), agreementSignature }), { code: RENEWAL });
  await assert.rejects(world.service.protocolRecheck(requestOf(purchase)), { code: RENEWAL });
  assert.deepEqual(sellerRequestsOf(world), [], 'the seller was asked for nothing');
  assert.deepEqual([world.approver.seen.length, node.broadcasts.length], [0, sent], 'nothing was signed or sent on the chain');
  const { status, state: { protocol } } = savedOperation(world, purchase.operationId);
  assert.deepEqual([status, protocol.stage], ['agreement_pending', 'agreement-signing']);
  const { challengeId, message } = await world.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address });
  await world.service.approve({ ...requestOf(purchase), challengeId, signature: signAsBuyer(world, message) });
  await submitCompletedAgreement(world, purchase);
  await payAndFinish(world, purchase, node);
});

test('a program that needs a fresh approval keeps an Agreement the seller committed to payable', async (t) => {
  const setup = await firstProgram(t), { node, fixture } = setup, purchase = await prepareCompletedPurchase(setup.world);
  await setup.world.close();
  const losing = { ...fixture, fetchAsHost: (options) => {
    const send = fixture.fetchAsHost(options);
    return async (url, init) => { const reply = await send(url, init); if (sellerRoutesOf([{ url, init }])[0].endsWith('/commitments')) throw new TypeError('TEST the answer was lost'); return reply; };
  } };
  const first = await openProgram(t, setup, { fixture: losing });
  await run(first, purchase);
  await submitCompletedAgreement(first, purchase);
  await first.close();
  await heldBeforeReboot(t, setup, purchase);
  const world = await openProgram(t, setup), sent = node.broadcasts.length;
  await assert.rejects(world.service.agreementSubmit(requestOf(purchase)), { code: RENEWAL });
  await assert.rejects(world.service.protocolRecheck(requestOf(purchase)), { code: RENEWAL });
  assert.deepEqual(sellerRequestsOf(world), [], 'the seller was asked for nothing');
  assert.deepEqual([world.approver.seen.length, node.broadcasts.length], [0, sent], 'nothing was signed or sent on the chain');
  const { status, state: { protocol } } = savedOperation(world, purchase.operationId);
  assert.deepEqual([status, protocol.stage, protocol.sellerReceipt], ['agreement_pending', 'agreement-anchored', undefined], 'the commitment is not saved without its receipt');
  const { challengeId, message } = await world.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address });
  await world.service.approve({ ...requestOf(purchase), challengeId, signature: signAsBuyer(world, message) });
  await finishAgreement(world, purchase);
  await payAndFinish(world, purchase, node);
});

const challengeRow = ({ paths }, challengeId) => {
  const db = new DatabaseSync(paths.dbPath);
  try { return db.prepare('SELECT consumed_at FROM challenges WHERE id = ?').get(challengeId); } finally { db.close(); }
};
const challengeCount = ({ paths }) => {
  const db = new DatabaseSync(paths.dbPath);
  try { return db.prepare('SELECT count(*) AS n FROM challenges').get().n; } finally { db.close(); }
};

test('another process namespace and a clock behind the saved time both require approval renewal', async (t) => {
  const run = await halfway(t), { setup, purchase } = run;
  for (const kind of ['other-namespace', 'clock-behind']) {
    await t.test(kind, async (t) => {
      const { holder, kill } = await journalProcess(t, setup);
      await kill();
      const edited = kind === 'other-namespace'
        ? { ...holder, instance: holder.instance.replace(/:(\d+)\.([^.]+)\.(\d+)$/, (_, ns, boot, start) => `:${BigInt(ns) + 1n}.${boot}.${start}`) }
        : { ...holder, acquiredAt: new Date(Date.now() + 60_000).toISOString() };
      if (kind === 'other-namespace') assert.notEqual(edited.instance, holder.instance);
      const restore = editSaved(setup, purchase, ({ snapshot }) => { snapshot.holder = edited; });
      try {
        const world = await openProgram(t, setup);
        await assertRefused(run, world, RENEWAL);
        await world.close();
      } finally { restore(); }
    });
  }
});

test('approve refuses without consuming the renewal challenge when nothing needs renewal inside the transaction', async (t) => {
  const run = await halfway(t), { setup, purchase } = run;
  const { holder, kill } = await journalProcess(t, setup);
  await kill();
  const acquiredAt = new Date(NOW + 10_000).toISOString();
  editSaved(setup, purchase, ({ snapshot }) => { snapshot.holder = { ...holder, acquiredAt }; });
  let reads = 0, advanceOnSecond = false;
  const journalIdentity = { ...OS_IDENTITY, now: () => (advanceOnSecond && ++reads >= 2 ? NOW + 20_000 : NOW) };
  const world = await openProgram(t, setup, { journalIdentity });
  const before = snapshotOf(world, purchase);
  const { challengeId, message } = await world.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address });
  const signature = signAsBuyer(world, message);
  advanceOnSecond = true;
  await assert.rejects(world.service.approve({ ...requestOf(purchase), challengeId, signature }), { code: 'invalid_state' });
  assert.equal(challengeRow(setup, challengeId).consumed_at, null, 'the renewal challenge was not consumed');
  assert.deepEqual(snapshotOf(world, purchase), before, 'the saved holder did not change');
  advanceOnSecond = false;
  const renewed = await world.service.approve({ ...requestOf(purchase), challengeId, signature });
  assert.deepEqual([renewed.payload, renewed.operation.status], [null, 'agreement_pending']);
  assert.notEqual(challengeRow(setup, challengeId).consumed_at, null);
});

test('issueApprovalChallenge and approve refuse renewal when the seller session ended or saved deadlines or purchase id mismatch', async (t) => {
  const run = await halfway(t), { setup, purchase } = run;
  await heldBeforeReboot(t, setup, purchase);
  const shortSession = NOW + 60_000;
  const ask = (world) => world.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address });
  const answer = (world, challenge) => world.service.approve({ ...requestOf(purchase), challengeId: challenge.challengeId, signature: signAsBuyer(world, challenge.message) });

  await t.test('expired seller session when challenge is made and when approval is stored', async (t) => {
    const restore = editSaved(setup, purchase, ({ state, snapshot }) => { state.protocol.sessionBegin.scope.expiresAt = shortSession; snapshot.expiresAt = shortSession; });
    let clock = NOW;
    const world = await openProgram(t, setup, { now: () => clock });
    try {
      const challenge = await ask(world);
      clock = shortSession;
      await assert.rejects(ask(world), { code: 'session_key_expired' });
      await assert.rejects(answer(world, challenge), { code: 'session_key_expired' });
      assert.equal(challengeRow(setup, challenge.challengeId).consumed_at, null);
    } finally { await world.close(); restore(); }
  });

  await t.test('seller session expires during issueApprovalChallenge await', async (t) => {
    const restore = editSaved(setup, purchase, ({ state, snapshot }) => { state.protocol.sessionBegin.scope.expiresAt = shortSession; snapshot.expiresAt = shortSession; });
    let clock = NOW;
    const world = await openProgram(t, setup, {
      now: () => clock,
      chainFor: (composition) => {
        const chain = composition.transport.chainReader();
        return { ...chain, networkIdentity: async (...args) => { const result = await chain.networkIdentity(...args); clock = shortSession; return result; } };
      },
    });
    try {
      const before = challengeCount(setup);
      await assert.rejects(ask(world), { code: 'session_key_expired' });
      assert.equal(challengeCount(setup), before, 'no challenge was stored');
    } finally { await world.close(); restore(); }
  });

  for (const [name, [edit, code]] of [
    ['current deadline', APPROVED_VALUES['current deadline']],
    ['original deadline', APPROVED_VALUES['original deadline']],
    ['session end', APPROVED_VALUES['session end']],
    ['purchase', APPROVED_VALUES.purchase],
  ]) {
    await t.test(`mismatched ${name}`, async (t) => {
      const world = await openProgram(t, setup);
      const challenge = await ask(world);
      const restore = editSaved(setup, purchase, edit);
      try {
        await assert.rejects(ask(world), { code });
        await assert.rejects(answer(world, challenge), { code });
        assert.equal(challengeRow(setup, challenge.challengeId).consumed_at, null);
      } finally { restore(); await world.close(); }
    });
  }
});

test('agreementBeginAccept checks the holder and binding before the first seller request', async (t) => {
  await t.test('first begin of a new purchase with no delegation or payment approval yet works as before', async (t) => {
    const setup = await firstProgram(t), purchase = await prepareCompletedPurchase(setup.world);
    await STEPS['begin proof asked'](setup.world, purchase);
    assert.equal(snapshotOf(setup.world, purchase).signedRev, null);
    assert.equal(setup.world.service.status(purchase.accountId, purchase.operationId, purchase.token).approval, null);
    await STEPS['seller session begun'](setup.world, purchase);
    assert.ok(savedOperation(setup.world, purchase.operationId).state.protocol.sessionBegin.claim);
    assert.deepEqual(sellerRoutesOf(sellerRequestsOf(setup.world)), ['begin']);
  });

  await t.test('begin with no saved approval snapshot refuses approval_missing as before', async (t) => {
    const setup = await firstProgram(t), purchase = await prepareCompletedPurchase(setup.world);
    await STEPS['begin proof asked'](setup.world, purchase);
    editSaved(setup, purchase, ({ state }) => { delete state.protocol.sessionBegin.approvalSnapshot; });
    await assert.rejects(STEPS['seller session begun'](setup.world, purchase), { code: 'approval_missing' });
    assert.deepEqual(sellerRequestsOf(setup.world), []);
  });

  await t.test('while an earlier program may still run, a second one sends nothing at begin', async (t) => {
    const setup = await firstProgram(t), purchase = await prepareCompletedPurchase(setup.world);
    await STEPS['begin proof asked'](setup.world, purchase);
    const before = snapshotOf(setup.world, purchase);
    const second = await openProgram(t, setup);
    await assert.rejects(STEPS['seller session begun'](second, purchase), { code: SCOPE });
    assert.deepEqual(sellerRequestsOf(second), [], 'the second program sent nothing to the seller');
    assert.equal(savedOperation(second, purchase.operationId).state.protocol.sessionBegin.claim, undefined);
    assert.deepEqual(snapshotOf(second, purchase), before);
    await STEPS['seller session begun'](setup.world, purchase);
    assert.ok(savedOperation(setup.world, purchase.operationId).state.protocol.sessionBegin.claim);
  });

  await t.test('unproven holder at begin requires renewal, then proceeds', async (t) => {
    const setup = await firstProgram(t), purchase = await prepareCompletedPurchase(setup.world);
    await STEPS['begin proof asked'](setup.world, purchase);
    await setup.world.close();
    await heldBeforeReboot(t, setup, purchase);
    const second = await openProgram(t, setup);
    await assert.rejects(STEPS['seller session begun'](second, purchase), { code: RENEWAL });
    assert.deepEqual(sellerRequestsOf(second), [], 'nothing sent before renewal');
    const { challengeId, message } = await second.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address });
    await second.service.approve({ ...requestOf(purchase), challengeId, signature: signAsBuyer(second, message) });
    await STEPS['seller session begun'](second, purchase);
    assert.ok(savedOperation(second, purchase.operationId).state.protocol.sessionBegin.claim);
  });
});
