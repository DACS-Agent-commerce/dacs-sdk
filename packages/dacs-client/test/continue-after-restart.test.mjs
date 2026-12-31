// A two-sided purchase goes on after a restart by a request of its own, which pays nothing. The purchase store, the wallet journal,
// the protocol, the challenges and the service are the real ones over real files; the node, the seller and the wallet's keys are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';

// Only this process reads the Phase 1 wire form. The shipped switch stays off.
await import('../../../test/wire/privateProfile.mjs');
const { canonicalize, contentHash, DACS_STANDARD_PIN, sha256Hex } = await import('@kynesyslabs/dacs');
const { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/ingress/v1');
const { agreementCreateWorld } = await import('./helpers/agreement-create-world.mjs');
const { world: serviceWorld } = await import('./helpers/two-sided-service.mjs');
const { createTwoSidedVet } = await import('../src/dacs/two-sided-vet.mjs');
const { journalHolders } = await import('../src/wallet/journal-identity.mjs');
const { formatHolderInstance, OS_IDENTITY } = await import('../src/wallet/holder-incarnation.mjs');
const { loadAdmissionDouble } = await import('./helpers/purchase-admission-hook.mjs');
const { approvalRenewalOf, continuationOf } = await import('../src/dacs/protocol-purchases.mjs?wallet-flow');
const { bindPublicService } = await import('../src/purchases.mjs?wallet-flow');
const { checkContinueText, CONTINUE_STATEMENT } = await import('../src/dacs/continue-request.mjs');
const unused = () => assert.fail('going on after a restart may not check, sign or write a record');
const digest = value => sha256Hex(canonicalize(value)), code = expected => error => error?.code === expected;
const MINUTE = 60_000;

function program(w, connection) {
  const twoSidedVet = createTwoSidedVet({ accountId: w.accountId, agreementStored: unused, ownList: { read: unused }, registry: unused, credentials: { read: unused },
    requirementFor: unused, write: unused, signatures: { verify: unused, resolvePublicKey: unused }, replies: unused, records: { fetch: unused },
    clock: () => ({ now: Date.now(), uncertainty: 0 }), currentProfile: { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS, recordWrites: 'before-agreement/v1' } });
  const purchaseChecks = { ...Object.fromEntries(['requiredCredentials', 'walletFactsSync', 'closeUnpaid', 'closingText', 'proofStart', 'provePayment'].map(name => [name, unused])),
    get currentProfile() { return w.profile; }, admission: () => ({ status: 'ok' }), credentialsOf: () => null,
    requirementOf: () => ({ requirementVersion: '1', required: [], preferredPresentation: 'any' }) };
  return { connection, twoSidedVet, purchaseChecks };
}

// The mark that a program of an earlier boot left in this journal: nothing can show that it ended.
const unproven = w => ({ instance: formatHolderInstance('0'.repeat(32), { pid: 4, process: '00000000-0000-4000-8000-000000000001',
  namespace: { ...OS_IDENTITY.self, boot: '00000000-0000-4000-8000-000000000002' } }), pid: 4, acquiredAt: '2026-01-01T00:00:00.000Z', file: journalHolders.get(w.journal).holder.file });
// The machine restarted. The files that are open now stand for the files of the program that was lost.
function lose(w) {
  const { state } = structuredClone(w.row(w.id));
  state.protocol.sessionBegin.approvalSnapshot.holder = unproven(w);
  w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), w.id);
  assert.equal(journalHolders.get(w.journal).holderState(w.snapshot().holder), 'unproven');
}
// Each program finishes its start before the next one opens the files.
const settled = () => new Promise(resolve => setTimeout(resolve, 20));
async function open(w, from, connection) {
  await settled();
  w.reopen(from, program(w, connection));
}

// The saved purchase of a program that nothing can show to have ended, and the next program over its files.
async function restarted(t, { partyCheck = 'two-sided' } = {}) {
  t.after(settled);
  const w = agreementCreateWorld(t, { twoSidedStore: true });
  await open(w, undefined, 'TEST-first');
  const save = id => {
    const { terms, state } = structuredClone(w.row(id)), { protocol } = state;
    if (partyCheck) terms.protocol.partyCheck = partyCheck;
    w.profile = terms.protocol.wireProfile;
    const termsHash = contentHash(terms), saved = protocol.sessionBegin.approvalSnapshot, { buyer } = saved;
    const { profile, recordDigest, local: { endpoint, transportAuthority } } = w.binding;
    const { feeCeilingOs } = w.options, feeLimits = { feeCeilingOs, receiptFeeCeilings: { payFeeCeilingOs: '1000', anchorFeeCeilingOs: '2000' }, buyerMandateCapOs: '100000000000' };
    Object.assign(saved, { approved: null, bindingDigest: digest(w.binding), valuesDigest: digest({ terms, termsHash, feeLimits }),
      recoveryDigest: digest({ journalId: w.journalId, buyer, profile, recordDigest, endpoint, transportAuthority }), holder: unproven(w) });
    const { base, revision } = w.profile;
    protocol.listing.title = 'Report';
    protocol.versionAdmission = { jobId: terms.protocol.jobId, role: 'seller', party: terms.seller.claim, pin: { base, revision } };
    w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ? WHERE id = ?').run(JSON.stringify(terms), termsHash, JSON.stringify(state), id);
  };
  const id = w.purchase();
  save(id);
  await open(w, w.image(), 'TEST-second');
  const request = (of = id) => ({ operationId: of, token: w.ops.handoffTokenFor(of) });
  Object.assign(w, { id, save, request,
    ask: (of = id) => w.service.issueContinueChallenge({ ...request(of), address: w.buyer.address }),
    answer: ({ challengeId, message }, of = id) => w.service.continuePurchase({ ...request(of), challengeId, signature: w.buyer.signHex(message) }),
    snapshot: (of = id) => w.row(of).state.protocol.sessionBegin.approvalSnapshot,
    renewals: (of = id) => w.events(of, 'protocol_seller_approval_renewed').length,
    challenge: ({ challengeId }) => w.db.prepare('SELECT purpose, consumed_by FROM challenges WHERE id = ?').get(challengeId),
    // Nothing was approved, handed out, signed for a payment or sent.
    unpaid: (of = id) => assert.deepEqual([w.db.prepare('SELECT count(*) AS n FROM approvals').get().n, w.coordinates.get(of), w.wallet.requests, w.node.broadcasts],
      [0, null, 0, 0]) });
  lose(w);
  return w;
}

test('a request of its own lets the purchase go on once, names no amount and no payee, and is no approval to pay', async t => {
  const w = await restarted(t), before = w.snapshot(), { terms, termsHash, expiresAt } = w.row(w.id);
  const asked = await w.ask(), connection = digest(w.binding);
  assert.equal(asked.message, ['portal.invalid requests a DACS wallet signature', '', CONTINUE_STATEMENT, '', 'origin: https://portal.invalid', 'purpose: continue-purchase',
    `address: ${w.buyer.address}`, `connection: ${connection}`, `dacs-job: ${terms.protocol.jobId}`, `operation: ${w.id}`, `seller: ${terms.seller.claim}`,
    `terms-hash: ${termsHash}`, `nonce: ${asked.nonce}`, `issued-at: ${asked.issuedAt}`, `expires-at: ${asked.expiresAt}`].join('\n'));
  for (const value of [terms.price.amountOs, `${terms.price.amount} DEM`, terms.seller.payee]) assert.ok(!asked.message.includes(value), value);
  assert.equal(w.challenge(asked).purpose, 'continue-purchase');
  await assert.rejects(w.service.issueApprovalChallenge({ ...w.request(), address: w.buyer.address }), code('invalid_state'));
  await assert.rejects(w.service.approve({ ...w.request(), challengeId: asked.challengeId, signature: w.buyer.signHex(asked.message) }), code('invalid_state'));

  const result = await w.answer(asked), after = w.snapshot();
  assert.deepEqual([result.payload, result.operation.status], [null, 'agreement_pending']);
  assert.deepEqual(after, { ...before, bindingDigest: connection, holder: journalHolders.get(w.journal).holder });
  assert.equal(w.row(w.id).expiresAt, expiresAt);
  assert.deepEqual([w.renewals(), w.challenge(asked).consumed_by], [1, w.id]);
  w.unpaid();

  await assert.rejects(w.answer(asked), code('invalid_state'), 'a repeat');
  lose(w);
  await assert.rejects(w.answer(asked), code('challenge_replayed'), 'a repeat while a new request is needed');
  assert.equal(w.renewals(), 1);

  // Pay asks for its own approval: the answer to this request does not stand for it.
  w.ops.transition(w.id, 'agreement_pending', 'awaiting_approval');
  assert.throws(() => w.options.challenges.verifyAndConsume({ challengeId: asked.challengeId, purpose: 'TEST-approve', expectedBinding: { operation: w.id },
    signature: w.buyer.signHex(asked.message), consumedBy: w.id }), code('purpose_mismatch'));
  w.unpaid();
});

test('an answer that came too late, for another purchase, for another connection or from another wallet changes nothing', async t => {
  const w = await restarted(t), before = w.snapshot(), other = w.purchase();
  w.save(other);
  const asked = await w.ask();
  await assert.rejects(w.answer(asked, other), code('binding_mismatch'));
  await assert.rejects(w.service.continuePurchase({ ...w.request(), challengeId: asked.challengeId, signature: w.seller.signHex(asked.message) }), code('bad_signature'));
  await assert.rejects(w.service.issueContinueChallenge({ ...w.request(), address: w.seller.address }), code('wrong_wallet'));
  w.clock.skewMs = 15 * MINUTE;
  await assert.rejects(w.answer(asked), code('challenge_expired'));
  w.clock.skewMs = 0;
  await open(w, undefined, 'TEST-third');
  await assert.rejects(w.answer(asked), code('binding_mismatch'));
  assert.equal(w.challenge(asked).consumed_by, null);
  assert.deepEqual([w.snapshot(), w.renewals(), w.renewals(other)], [before, 0, 0]);

  // A second request replaces the first one.
  const first = await w.ask(), second = await w.ask();
  await assert.rejects(w.answer(first), code('unknown_challenge'));
  await w.answer(second);
  assert.equal(w.renewals(), 1);
  w.unpaid();
});

test('the request ends with the purchase at the latest, and does not open a purchase whose time is over', async t => {
  const w = await restarted(t), end = w.snapshot().currentDeadline;
  w.clock.skewMs = end - Date.now() - 5 * MINUTE;
  const asked = await w.ask();
  assert.equal(Date.parse(asked.expiresAt), end);
  w.clock.skewMs = end - Date.now() + 1;
  await assert.rejects(w.answer(asked));
  await assert.rejects(w.ask());
  assert.deepEqual([w.renewals(), w.challenge(asked).consumed_by, w.row(w.id).status], [0, null, 'expired']);
  w.unpaid();
});

test('once the payment is approved, handed out or signed, the request is refused and stays unused', async t => {
  for (const status of ['awaiting_approval', 'approved', 'payment_handoff']) {
    const w = await restarted(t), asked = await w.ask(), before = w.snapshot();
    w.ops.transition(w.id, 'agreement_pending', status);
    await assert.rejects(w.answer(asked), code('invalid_state'), status);
    await assert.rejects(w.ask(), code('invalid_state'), status);
    assert.deepEqual([w.challenge(asked).consumed_by, w.snapshot(), w.renewals()], [null, before, 0], status);
  }
  // The row still waits for the seller, but the wallet's journal already holds a signed payment.
  const w = await restarted(t), asked = await w.ask(), hash = 'd'.repeat(64);
  await w.journal.put(`devnet/native-transfer/${hash}`, { stage: 'signed', hash, nonce: 1 });
  await assert.rejects(w.answer(asked), code('payment_state_unknown'));
  assert.deepEqual([w.challenge(asked).consumed_by, w.renewals()], [null, 0]);
});

test('a restart in the middle gives the same answer: before the save nothing changed, after it the purchase has its new holder', async t => {
  const w = await restarted(t), before = w.snapshot(), asked = await w.ask(), waiting = w.image();
  // Stopped between using the request and saving the new holder: neither is kept.
  w.db.exec(`CREATE TEMP TRIGGER stop BEFORE INSERT ON main.operation_events WHEN NEW.type = 'protocol_seller_approval_renewed' BEGIN SELECT RAISE(ABORT, 'TEST stop'); END`);
  await assert.rejects(w.answer(asked), /TEST stop/);
  assert.deepEqual([w.challenge(asked).consumed_by, w.snapshot(), w.renewals()], [null, before, 0]);
  w.db.exec('DROP TRIGGER stop');
  await w.answer(asked);
  const done = w.image(), holder = w.snapshot();

  // Killed while the buyer was asked: the next program has another connection and needs its own request.
  await open(w, waiting, 'TEST-third');
  lose(w);
  await assert.rejects(w.answer(asked), code('binding_mismatch'));
  assert.deepEqual({ ...w.snapshot(), holder: null }, { ...before, holder: null });
  await w.answer(await w.ask());
  assert.equal(w.renewals(), 1);

  // Killed right after the save: the answer is kept once, and it does not serve the next program.
  await open(w, done, 'TEST-fourth');
  assert.deepEqual([w.snapshot(), w.renewals()], [holder, 1]);
  lose(w);
  await assert.rejects(w.answer(asked), code('challenge_replayed'));
  await w.answer(await w.ask());
  assert.equal(w.renewals(), 2);
  w.unpaid();
});

test('a service whose own challenges have no such request refuses it and changes nothing', async t => {
  const w = await restarted(t);
  await settled();
  w.reopen(undefined, { ...program(w, 'TEST-third'), ownChallenges: ({ issue, verifyAndConsume }) => ({ issue, verifyAndConsume }) });
  lose(w);
  const before = w.snapshot();
  await assert.rejects(w.ask(), code('continue_request_unavailable'));
  assert.deepEqual([w.snapshot(), w.renewals()], [before, 0]);
  w.unpaid();
});

test('an ordinary purchase keeps its own approval text and knows no such request', async t => {
  const w = await restarted(t, { partyCheck: null });
  await assert.rejects(w.ask(), code('invalid_state'));
  assert.equal(continuationOf(w.protocol, w.row(w.id)), null);
  assert.deepEqual(approvalRenewalOf(w.protocol, w.row(w.id)), { 'seller-session': `continue on connection ${digest(w.binding)}` });
});

test('the display offers the third form, and the step asks the wallet for exactly that text and for no payment', async t => {
  const w = await restarted(t);
  bindPublicService(w.service, w.service);
  const show = () => w.service.status(w.accountId, w.id, undefined, 'display'), display = show();
  assert.deepEqual([display.actions, display.review?.step, display.next], [['review Continue'], 'Continue', 'Review Continue on the local page.']);
  const prompt = w.service.readApprovalPrompt(w.accountId, w.id), { terms } = w.row(w.id);
  assert.equal(prompt.hash, display.review.hash);
  assert.ok(prompt.text.includes(CONTINUE_STATEMENT));
  for (const value of [terms.price.amountOs, terms.seller.payee]) assert.ok(!JSON.stringify(prompt).includes(value), value);
  const step = { account: w.accountId, operationId: w.id, jobId: display.jobId, revision: display.revision, ...display.review };
  const signed = [], wallet = { async request({ method, params: [message] }) {
    signed.push([method, message]);
    return { success: true, data: { signature: w.buyer.signHex(message).slice(2) } };
  } };
  await w.service.sendApprovedStep(step, { wallet });
  assert.deepEqual(signed.map(([method]) => method), ['sign']);
  assert.equal(checkContinueText(signed[0][1], { operation: w.row(w.id), origin: 'https://portal.invalid', now: Date.now() }).connection, digest(w.binding));
  assert.equal(w.renewals(), 1);
  assert.notEqual(show().review?.step, 'Continue');
  await assert.rejects(w.service.sendApprovedStep(step, { wallet }), code('challenge_replayed'));
  assert.equal(signed.length, 1);
  w.unpaid();
});

test('the wallet is not asked when the text carries an amount, a payee, an unknown or an extra line, or another label', async t => {
  const w = await restarted(t), { message } = await w.ask(), operation = w.row(w.id), { price, seller } = operation.terms;
  const check = text => checkContinueText(text, { operation, origin: 'https://portal.invalid', now: Date.now() });
  assert.equal(check(message).connection, digest(w.binding));
  assert.throws(() => checkContinueText(message, { operation, now: Date.now() }), code('continue_request_refused'), 'no website to compare with');
  const add = line => message.replace('\nnonce: ', `\n${line}\nnonce: `), change = (name, value) => message.replace(new RegExp(`^${name}: .*$`, 'm'), `${name}: ${value}`);
  const payText = message.replace(CONTINUE_STATEMENT, 'Approve exactly this DEM testnet purchase. Your wallet will ask separately before any transaction is sent.');
  const texts = {
    'an amount': add(`amount: ${price.amount} DEM`), 'an amount in small units': add(`amount-os: ${price.amountOs}`), 'a payee': add(`payee: ${seller.payee}`),
    'an amount under another name': add(`note: ${price.amountOs}`), 'a payee under another name': add(`note: ${seller.payee}`),
    'an amount in place of a known value': change('connection', price.amountOs), 'a payee in place of a known value': change('connection', seller.payee.slice(2)),
    'an unknown name for a known line': message.replace('\nconnection: ', '\nsession: '), 'a line twice': add(`operation: ${operation.id}`),
    'a line too few': message.replace(/^seller: .*\n/m, ''), 'a line after the end': `${message}\namount: 1 DEM`, 'an empty line after the end': `${message}\n`,
    'a Pay statement': payText, 'a Pay text with this purpose': add(`amount: ${price.amount} DEM\npayee: ${seller.payee}`),
    'a second sentence': message.replace(CONTINUE_STATEMENT, `${CONTINUE_STATEMENT} Pay 1 DEM.`), 'a hidden character': change('seller', `${seller.claim}\u200b`),
    'another purpose': change('purpose', 'TEST-approve'), 'another website': message.replaceAll('portal.invalid', 'other.invalid'), 'another purchase': change('operation', 'op_other'),
    'another seller': change('seller', w.buyer.claim), 'other terms': change('terms-hash', 'e'.repeat(64)), 'another wallet': change('address', seller.payee),
    'a time that is over': change('expires-at', new Date(Date.now() - 1).toISOString()), 'a time after the purchase': change('expires-at', new Date(Date.now() + 120 * MINUTE).toISOString()),
  };
  const asks = [], wallet = { async request(request) { asks.push(request); return { success: false }; } };
  for (const [label, text] of Object.entries(texts)) {
    assert.notEqual(text, message, label);
    assert.throws(() => check(text), code('continue_request_refused'), label);
    // The same through the step, whose service answers with that text under the label of this form.
    bindPublicService(w.service, { ...w.service, issueContinueChallenge: async () => ({ challengeId: 'chl_other', message: text }) });
    const display = w.service.status(w.accountId, w.id, undefined, 'display');
    const step = { account: w.accountId, operationId: w.id, jobId: display.jobId, revision: display.revision, ...display.review };
    await assert.rejects(w.service.sendApprovedStep(step, { wallet }), code('continue_request_refused'), label);
  }
  assert.deepEqual([asks, w.renewals()], [[], 0]);
});

test('payment recovery needs the approved handoff for a confirmed transfer, for a two-sided and an ordinary purchase alike', async t => {
  (await loadAdmissionDouble()).setPurchaseAdmission('testnet-tp1');
  for (const single of [false, true]) {
    const w = serviceWorld(t, undefined, { single }), hash = 'c'.repeat(64);
    w.seed('approved');
    assert.ok((await w.handout()).payload);
    w.db.prepare('DELETE FROM approvals').run();
    w.issuedPayment = () => ({ status: 'issued', hash, journalStage: 'confirm-acknowledged' });
    await assert.rejects(w.service.protocolRecheck(w.request), error => error.code === 'payment_recovery_uncertain' && /needs its approved handoff/.test(error.message), String(single));
    assert.deepEqual([w.get().status, w.coordinates.get(w.request.operationId).reportedTxHash], ['payment_handoff', null]);
  }
});
