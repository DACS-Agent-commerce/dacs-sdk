// The approval reader over the real purchase store: each saved state and its one answer, the links behind a payment approval, and the
// delegated client that takes the answers. Every key is made at test time.
import { ordersForReview } from './helpers/order-review.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld, plannedPurchase } = await import('./helpers/delegated-buyer-world.mjs');
const { setPurchaseAdmission } = await import('./helpers/wire-client-fixture.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { openDatabase, transaction, isUniqueViolation } = await import('./helpers/purchase-integrity-database.mjs');
const { createCoordinateStore, createDelegatedPurchaseApprovalReader, createPurchaseChallenges, createPurchaseOperations, PURCHASE_STATE_SCHEMA } = await import('../src/index.mjs');
const { createPurchaseService, PURCHASE_TERMINAL_STATUSES } = await import('../src/purchases.mjs');
const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const { OFFLINE_AGREEMENT_PROFILE } = await import('../src/dacs/protocol-purchases.mjs');
const { NATIVE_AGREEMENT_PAYMENT } = await import('../src/dacs/native-agreement-payment-consumer.mjs');
const { SELLER_SR2_PUBLIC_PROJECTION } = await import('../src/dacs/seller-sr2-agreement-consumer.mjs');
const { bindHostStop } = await import('../src/host-stop.mjs');

const ACCOUNT = 'TEST-buyer', PURPOSE = 'TEST-approve', ORIGIN = 'https://portal.invalid', IDENTITY = 'f'.repeat(64), AMOUNT_OS = '1000000000';
const NO_PURCHASE = `pur_${'0'.repeat(16)}`, HOUR_MS = 3_600_000, HANDOFF_SECRET = 'TEST-approval-reader-secret-000000000000';
const DOMAIN = { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: IDENTITY };
const AGREEMENT_MODE = { profile: OFFLINE_AGREEMENT_PROFILE, nativePayment: NATIVE_AGREEMENT_PAYMENT, sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION };
const binding = Object.freeze({ profile: { chainIdentity: IDENTITY }, recordDigest: 'a'.repeat(64) });
const closed = (code) => ({ current: false, code });
const later = (ms) => new Date(Date.now() + ms).toISOString();

// A purchase store in one file with the real operations, challenges and service. `reopen()` closes and opens it again.
function store(t) {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-approval-reader-')), wallet = createEphemeralWallet(), adapter = { transaction, isUniqueViolation };
  setPurchaseAdmission('testnet-tp1');
  let db, ops, keys = 0;
  const open = () => {
    db = openDatabase(join(directory, 'state.sqlite'));
    ops = createPurchaseOperations({ db, store: adapter, handoffSecret: HANDOFF_SECRET, handoffTtlMs: 24 * HOUR_MS });
    db.prepare('INSERT OR IGNORE INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(ACCOUNT, 'TEST', ACCOUNT, later(0));
  };
  open();
  t.after(() => { setPurchaseAdmission('held'); db.close(); rmSync(directory, { recursive: true, force: true }); });
  const read = (id, inputs = {}) => createDelegatedPurchaseApprovalReader({ db, accountId: ACCOUNT, purchaseId: id, binding, ...inputs });
  return {
    wallet, read, get db() { return db; }, get ops() { return ops; }, another: () => openDatabase(join(directory, 'state.sqlite')),
    reopen: () => { db.close(); open(); },
    row: (id) => ops.get(ACCOUNT, id),
    set: (id, column, value) => { db.prepare(`UPDATE operations SET ${column} = ? WHERE id = ?`).run(value, id); },
    protocol: (id, change) => { db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify({ protocol: { ...ops.get(ACCOUNT, id).state.protocol, ...change } }), id); },
    answers: (id, inputs) => { const { readBeginState, read: current } = read(id, inputs); return [readBeginState(id), current(id)]; },
    // A purchase the wallet signed the session delegation of. Its window was moved once, so its two deadlines differ.
    purchase: () => {
      const terms = { approvalExpiresAt: later(HOUR_MS), buyer: { wallet: wallet.address }, seller: { claim: 'TEST-seller', payee: `0x${'b'.repeat(64)}` }, network: 'testnet', rail: 'demos-native:DEM', domain: DOMAIN,
        listing: { listingId: 'TEST-listing', version: 1, contentHash: 'c'.repeat(64) }, price: { amount: '1', amountOs: AMOUNT_OS }, protocol: AGREEMENT_MODE };
      const protocol = { stage: 'identity', sessionBegin: { approvalSnapshot: { purchaseId: 'TEST-first-comparison' } }, sessionDelegation: { payload: { sessionPublicKey: 'a'.repeat(64) }, message: 'TEST-message', signature: 'TEST-delegation' } };
      return ops.createIdempotent({ accountId: ACCOUNT, kind: 'purchase', idempotencyKey: `TEST-${keys++}`, request: {}, status: 'agreement_pending', terms, termsHash: contentHash(terms), state: { protocol }, expiresAt: later(2 * HOUR_MS) }).operation.id;
    },
    // The service records the wallet's approval; the payment lane it needs after that refuses, which leaves the purchase approved.
    approve: async (id, operationIds = []) => {
      ops.transition(id, 'agreement_pending', 'awaiting_approval');
      const { listing, price, seller } = ops.get(ACCOUNT, id).terms, token = ops.handoffTokenFor(id);
      const stopped = () => false, verifier = { verify: async () => ({ transactable: true, checks: [], contentHash: listing.contentHash, price, payee: seller.payee }) };
      const protocol = bindHostStop({ available: true, recheckCommitment: async () => {}, withNativePaymentLane: async () => { throw new Error('TEST the payment lane refuses'); } }, stopped);
      const service = createPurchaseService({ db, ops, protocol, store: adapter, coordinates: createCoordinateStore({ db }), verifier, challenges: createPurchaseChallenges({ db, store: adapter, origin: ORIGIN, purpose: PURPOSE, ttlMs: HOUR_MS }),
        accounts: { listWallets: () => [] }, purposes: { APPROVE_PURCHASE: PURPOSE }, config: { demAmountEncoding: 'os-string', publicOrigin: ORIGIN }, stopped,
        chain: { network: 'testnet', pinnedIdentity: IDENTITY, networkIdentity: async () => ({ identity: IDENTITY, mode: 'public-chain-read' }) } });
      if (operationIds.length) await service.acknowledgePaidOrders({ operationId: id, token, operationIds }, ordersForReview({ db, ops, accountId: ACCOUNT }, id));
      const challenge = await service.issueApprovalChallenge({ operationId: id, token, address: wallet.address });
      await assert.rejects(service.approve({ operationId: id, token, challengeId: challenge.challengeId, signature: wallet.signHex(challenge.message) }), /TEST the payment lane refuses/);
      assert.equal(ops.get(ACCOUNT, id).status, 'approved');
    },
  };
}

function expected(s, id, approved) {
  const { terms, expiresAt, state: { protocol: { sessionDelegation: { payload, signature } } } } = s.row(id), signedDelegation = { payload, signature };
  return { current: true, purchaseId: id, buyer: s.wallet.claim, binding, signedDelegation, rev: sha256Hex(canonicalize(signedDelegation)),
    originalDeadline: Date.parse(terms.approvalExpiresAt), currentDeadline: Date.parse(expiresAt),
    approvedAt: approved ? Date.parse(s.db.prepare('SELECT approved_at FROM approvals WHERE operation_id = ?').get(id).approved_at) : null, approvedAmountOs: approved ? AMOUNT_OS : null, terminal: false, withdrawn: false };
}

test('an open purchase answers exactly its twelve saved fields, before and after its payment approval and after a reopen', async t => {
  const s = store(t), id = s.purchase();
  const check = (begin, approved) => {
    const [first, answer] = s.answers(id);
    assert.deepEqual(first, begin);
    assert.deepEqual(answer, expected(s, id, approved));
    assert.equal(answer.binding, binding);
  };
  assert.notEqual(s.row(id).terms.approvalExpiresAt, s.row(id).expiresAt);
  check({ current: true }, false);
  s.reopen();
  check({ current: true }, false);
  const comparison = s.row(id).state.protocol.sessionBegin;
  await s.approve(id);
  check(closed('approval_unreadable'), true);
  s.reopen();
  check(closed('approval_unreadable'), true);
  assert.deepEqual(s.row(id).state.protocol.sessionBegin, comparison);
  // Awaiting the payment approval, a purchase has no approval to report.
  const waiting = s.purchase();
  s.ops.transition(waiting, 'agreement_pending', 'awaiting_approval');
  assert.deepEqual(s.answers(waiting), [closed('approval_unreadable'), expected(s, waiting, false)]);
});

test('after a restart the answer carries the new session\'s own binding object', t => {
  const s = store(t), id = s.purchase(), next = { ...binding };
  s.reopen();
  assert.equal(s.answers(id, { binding: next })[1].binding, next);
});

test('another purchase, another account or a missing row answers approval_missing', t => {
  const s = store(t), id = s.purchase(), other = s.purchase(), missing = closed('approval_missing');
  for (const method of ['readBeginState', 'read']) {
    for (const asked of [other, undefined, `${id} `]) assert.deepEqual(s.read(id)[method](asked), missing, `${method} ${asked}`);
    assert.deepEqual(s.read(id, { accountId: 'TEST-other' })[method](id), missing);
    assert.deepEqual(s.read(NO_PURCHASE)[method](NO_PURCHASE), missing);
  }
});

test('each closed status answers approval_terminal, and a paid purchase only once its delivery is final', async t => {
  const s = store(t), terminal = closed('approval_terminal');
  const openOrderIds = [];
  assert.equal(PURCHASE_TERMINAL_STATUSES.size, 8);
  for (const status of PURCHASE_TERMINAL_STATUSES) {
    if (status === 'settled_verified') continue;
    const id = s.purchase();
    s.ops.transition(id, 'agreement_pending', status);
    if (status === 'payment_mismatch') openOrderIds.push(id);
    assert.deepEqual(s.answers(id), [terminal, terminal], status);
  }
  const paid = s.purchase();
  await s.approve(paid, openOrderIds);
  s.ops.transition(paid, 'approved', 'settled_verified');
  for (const [change, final] of [[{ stage: 'awaiting-claim' }, false], [{ stage: 'delivery-ready', delivery: { evidenceHold: { reason: 'TEST' } } }, false], [{ stage: 'delivery-ready', delivery: {} }, true], [{ stage: 'delivered' }, true]]) {
    s.protocol(paid, change);
    assert.deepEqual(s.answers(paid), final ? [terminal, terminal] : [closed('approval_unreadable'), expected(s, paid, true)], JSON.stringify(change));
  }
});

test('a purchase without its begin, its first comparison or its signed delegation answers approval_missing', t => {
  const s = store(t), missing = closed('approval_missing'), id = s.purchase(), { sessionBegin, sessionDelegation } = s.row(id).state.protocol;
  for (const change of [{ sessionBegin: undefined }, { sessionBegin: null }, { sessionBegin: { scope: {} } }]) {
    s.protocol(id, change);
    assert.deepEqual(s.answers(id), [missing, missing], JSON.stringify(change));
  }
  for (const change of [{ sessionDelegation: undefined }, { sessionDelegation: { payload: sessionDelegation.payload, message: 'TEST-message' } }]) {
    s.protocol(id, { sessionBegin, ...change });
    assert.deepEqual(s.answers(id), [{ current: true }, missing], JSON.stringify(change));
  }
  s.set(id, 'state', '{}');
  assert.deepEqual(s.answers(id), [missing, missing]);
});

test('saved data that cannot be read answers approval_unreadable', t => {
  const s = store(t), unreadable = closed('approval_unreadable');
  const terms = (id, change) => s.set(id, 'terms', JSON.stringify({ ...s.row(id).terms, ...change }));
  const broken = {
    'an unknown status': (id) => s.set(id, 'status', 'TEST-unknown'),
    'a state that is not JSON': (id) => s.set(id, 'state', '{'),
    'a state that is a list': (id) => s.set(id, 'state', '[]'),
    'a state that is null': (id) => s.set(id, 'state', 'null'),
    'a protocol of another type': (id) => s.set(id, 'state', '{"protocol":"TEST"}'),
    'a begin of another type': (id) => s.protocol(id, { sessionBegin: 'TEST' }),
    'a first comparison of another type': (id) => s.protocol(id, { sessionBegin: { approvalSnapshot: true } }),
    'terms that are not JSON': (id) => s.set(id, 'terms', '{'),
    'a buyer wallet that is no address': (id) => terms(id, { buyer: { wallet: 'TEST' } }),
    'an amount of another type': (id) => terms(id, { price: { amount: '1', amountOs: 1 } }),
    'an original deadline that is no exact date': (id) => terms(id, { approvalExpiresAt: '2030-01-01' }),
    'a current deadline that is no date': (id) => s.set(id, 'expires_at', 'TEST'),
  };
  for (const [title, change] of Object.entries(broken)) {
    const id = s.purchase();
    change(id);
    assert.deepEqual(s.answers(id), [unreadable, unreadable], title);
  }
  for (const [title, sessionDelegation] of [['a delegation of another type', 'TEST'], ['a signature of another type', { payload: {}, signature: 1 }], ['a payload that is missing', { signature: 'TEST' }]]) {
    const id = s.purchase();
    s.protocol(id, { sessionDelegation });
    assert.deepEqual(s.answers(id), [{ current: true }, unreadable], title);
  }
});

test('after the payment approval, an unknown status or a broken approval, signer or used challenge answers approval_unreadable', async t => {
  const s = store(t), other = s.purchase();
  const approval = (id, column, value) => s.db.prepare(`UPDATE approvals SET ${column} = ? WHERE operation_id = ?`).run(value, id);
  const challenge = (id, column, value) => s.db.prepare(`UPDATE challenges SET ${column} = ? WHERE id = (SELECT challenge_id FROM approvals WHERE operation_id = ?)`).run(value, id);
  const text = (id) => s.db.prepare('SELECT c.message FROM challenges c JOIN approvals a ON a.challenge_id = c.id WHERE a.operation_id = ?').get(id).message;
  // The purchase wallet's own valid signature over another text, saved as this purchase's approval.
  const sign = (id, message) => { challenge(id, 'message', message); approval(id, 'signature', s.wallet.signHex(message)); };
  const signed = (id, name, value) => {
    const line = new RegExp(`^${name}: .*$`, 'm');
    assert.match(text(id), line, name);
    sign(id, text(id).replace(line, `${name}: ${value}`));
  };
  const signIn = `portal.invalid requests a DACS wallet signature\n\nSign in with this wallet. This does not move funds.\n\norigin: ${ORIGIN}\npurpose: account-login\naddress: ${s.wallet.address}\naccount: ${ACCOUNT}\nnonce: TEST`;
  const stranger = createEphemeralWallet().address;
  const broken = {
    'an unknown status': (id) => s.set(id, 'status', 'TEST-unknown'),
    'a status named like an object member': (id) => s.set(id, 'status', 'toString'),
    'no approval': (id) => s.db.prepare('DELETE FROM approvals WHERE operation_id = ?').run(id),
    'an approval of other terms': (id) => approval(id, 'terms_hash', 'd'.repeat(64)),
    'an approval by another wallet': (id) => approval(id, 'signer_address', stranger),
    'an approval time that is no exact date': (id) => approval(id, 'approved_at', '2026-01-01'),
    'a challenge that was not used': (id) => challenge(id, 'consumed_by', null),
    'a challenge without its use time': (id) => challenge(id, 'consumed_at', null),
    'a challenge another purchase used': (id) => challenge(id, 'consumed_by', other),
    'a challenge for another purpose': (id) => challenge(id, 'purpose', 'TEST-other'),
    'an approval signed for another purpose': (id) => signed(id, 'purpose', 'account-login'),
    'an approval signed under another wallet address': (id) => signed(id, 'address', stranger),
    'an approval signed for another purchase': (id) => signed(id, 'operation', other),
    'an approval signed for other terms': (id) => signed(id, 'terms-hash', 'd'.repeat(64)),
    'an approval signed for another amount': (id) => signed(id, 'amount-os', '2'),
    'a sign-in signature under the approval text': (id) => approval(id, 'signature', s.wallet.signHex(signIn)),
    'a signed sign-in in place of the approval': (id) => sign(id, signIn),
    'a signed sign-in with its own saved purpose': (id) => { sign(id, signIn); challenge(id, 'purpose', 'account-login'); },
    'an approval text changed after it was signed': (id) => challenge(id, 'message', `${text(id)} `),
    'a signature that cannot be decoded': (id) => approval(id, 'signature', 'TEST'),
  };
  for (const [title, change] of Object.entries(broken)) {
    const id = s.purchase();
    await s.approve(id);
    assert.deepEqual(s.answers(id)[1], expected(s, id, true), title);
    change(id);
    assert.deepEqual(s.answers(id)[1], closed('approval_unreadable'), title);
  }
});

test('a row with a withdrawal time answers approval_withdrawn first, before and after the approval, when cancelled later and after a reopen', async t => {
  const s = store(t), withdrawn = closed('approval_withdrawn'), before = s.purchase(), after = s.purchase(), cancelled = s.purchase(), damaged = s.purchase();
  await s.approve(after);
  for (const id of [before, after, cancelled, damaged]) s.set(id, 'withdrawn_at', later(0));
  s.ops.transition(cancelled, 'agreement_pending', 'cancelled');
  s.set(damaged, 'state', '{');
  for (const opened of ['first', 'again']) {
    for (const id of [before, after, cancelled, damaged]) assert.deepEqual(s.answers(id), [withdrawn, withdrawn], opened);
    s.reopen();
  }
  // Only NULL means that no withdrawal is saved.
  const empty = s.purchase();
  s.set(empty, 'withdrawn_at', '');
  assert.deepEqual(s.answers(empty), [withdrawn, withdrawn]);
});

test('each call is one synchronous SELECT that works detached and inside a transaction, sees the latest save and writes nothing', t => {
  const s = store(t), id = s.purchase(), statements = [], calls = [];
  const db = { prepare: (sql) => { const statement = s.db.prepare(sql); statements.push(sql); return { get: (...args) => { calls.push(args); return statement.get(...args); } }; } };
  const reader = createDelegatedPurchaseApprovalReader({ db, accountId: ACCOUNT, purchaseId: id, binding }), { readBeginState, read } = reader;
  assert.ok(Object.isFrozen(reader));
  assert.deepEqual(Object.keys(reader), ['readBeginState', 'read']);
  const written = () => s.db.prepare('SELECT total_changes() AS n').get().n, start = written();
  assert.deepEqual([readBeginState(id), read(id)], [{ current: true }, expected(s, id, false)]);
  assert.deepEqual([written(), calls.length, statements.length], [start, 2, 1]);
  assert.match(statements[0], /^SELECT /);
  // A save the open transaction holds, then one another connection commits.
  assert.throws(() => transaction(s.db, () => {
    s.set(id, 'withdrawn_at', later(0));
    assert.deepEqual(read(id), closed('approval_withdrawn'));
    throw new Error('TEST roll back');
  }), /TEST roll back/);
  assert.equal(read(id).current, true);
  const other = s.another();
  try { other.prepare('UPDATE operations SET withdrawn_at = ? WHERE id = ?').run(later(0), id); } finally { other.close(); }
  assert.deepEqual([readBeginState(id), read(id)], [closed('approval_withdrawn'), closed('approval_withdrawn')]);
});

test('a database that cannot answer throws from the call', t => {
  const s = store(t), id = s.purchase(), db = s.another(), { readBeginState, read } = s.read(id, { db });
  db.close();
  for (const call of [readBeginState, read]) assert.throws(() => call(id), { code: 'ERR_INVALID_STATE' });
});

test('a missing, extra or malformed input is refused at construction', t => {
  const s = store(t), id = s.purchase(), inputs = { db: s.db, accountId: ACCOUNT, purchaseId: id, binding }, invalid = { name: 'TypeError', message: 'approval_reader_invalid' };
  assert.ok(createDelegatedPurchaseApprovalReader(inputs));
  for (const name of Object.keys(inputs)) {
    const rest = Object.fromEntries(Object.entries(inputs).filter(([key]) => key !== name));
    for (const given of [rest, { ...inputs, [name]: undefined }, { ...inputs, [name]: null }, { ...inputs, [name]: 7 }, { ...inputs, [name]: '' }, { ...inputs, [name]: [] }]) assert.throws(() => createDelegatedPurchaseApprovalReader(given), invalid, name);
  }
  for (const given of [undefined, null, [], { ...inputs, now: Date.now }, { ...inputs, signer: s.wallet }, { ...inputs, purchaseId: 'TEST-id' }]) assert.throws(() => createDelegatedPurchaseApprovalReader(given), invalid);
});

test('a store without the withdrawal column builds no operations store, service or reader, also after the schema is applied again', t => {
  const db = openDatabase(':memory:'), adapter = { transaction, isUniqueViolation }, options = { db, store: adapter, handoffSecret: HANDOFF_SECRET, handoffTtlMs: HOUR_MS };
  t.after(() => db.close());
  const ops = createPurchaseOperations(options);
  const service = () => createPurchaseService({ db, ops, store: adapter, purposes: { APPROVE_PURCHASE: PURPOSE }, config: {}, stopped: () => false });
  assert.ok(service());
  db.exec('ALTER TABLE operations DROP COLUMN withdrawn_at');
  for (const applied of ['once', 'again']) {
    assert.throws(() => createPurchaseOperations(options), /no such column: withdrawn_at/, applied);
    assert.throws(service, { code: 'schema_migration_required', message: /withdrawn_at/ }, applied);
    assert.throws(() => createDelegatedPurchaseApprovalReader({ db, accountId: ACCOUNT, purchaseId: NO_PURCHASE, binding }), /no such column: o\.withdrawn_at/, applied);
    db.exec(PURCHASE_STATE_SCHEMA);
  }
});

// The delegated client over the shipped reader, made at every lookup as an installed host makes it.
async function delegatedClient(t) {
  const b = await delegatedBuyerWorld(t);
  b.setEndpoint((operation) => ({ endpoint: b.host.native.listing.seller.publicEndpoint,
    approval: createDelegatedPurchaseApprovalReader({ db: b.db, accountId: operation.accountId, purchaseId: operation.id, binding: b.admission.binding }) }));
  const p = b.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  const { message } = await p.call('agreementBeginRequest', { address: b.address });
  return { b, p, begin: () => p.call('agreementBeginAccept', { buyerProofSignature: b.walletSign(message) }) };
}
const { begin: BEGIN, bootstrap: BOOTSTRAP } = DACS_SELLER_SESSION_PATHS;

test('the delegated client takes the reader\'s answers from begin to a seller command, and again after a restart', async t => {
  const { b, p, begin } = await delegatedClient(t);
  await begin();
  const comparison = b.stored(p.id).state.protocol.sessionBegin.approvalSnapshot;
  b.restart();
  const { delegation } = await p.call('agreementIdentity', { address: b.address });
  const { message } = await p.call('agreementDelegation', { delegationSignature: b.walletSign(delegation.message) });
  await p.call('agreementIdentityAccept', { presentationSignature: b.walletSign(message) });
  await p.call('agreementContextAccept');
  assert.ok(b.commandSends().length > 0);
  const { signedRev, ...first } = b.stored(p.id).state.protocol.sessionBegin.approvalSnapshot;
  assert.deepEqual({ ...first, signedRev: comparison.signedRev }, comparison);
  assert.match(signedRev, /^[0-9a-f]{64}$/);
  // The fixture reader answered nothing.
  assert.equal(b.control.calls.length, 0);
});

test('the delegated client sends nothing once the row has a withdrawal time', async t => {
  const withdraw = (b, p) => b.writeStore('UPDATE operations SET withdrawn_at = ? WHERE id = ?', new Date(b.now()).toISOString(), p.id);
  const first = await delegatedClient(t);
  withdraw(first.b, first.p);
  await assert.rejects(first.begin(), { code: 'approval_withdrawn' });
  assert.equal(first.b.sent(BEGIN).length, 0);
  const { b, p, begin } = await delegatedClient(t);
  await begin();
  const { delegation } = await p.call('agreementIdentity', { address: b.address });
  withdraw(b, p);
  b.restart();
  await assert.rejects(p.call('agreementDelegation', { delegationSignature: b.walletSign(delegation.message) }), { code: 'approval_withdrawn' });
  assert.equal(b.sent(BOOTSTRAP).length, 0);
});

test('a purchase withdrawn before its CREATE is claimed sends its seller no Agreement, at the submission, at each re-check and after a restart', async t => {
  const b = await delegatedBuyerWorld(t, { paid: true });
  b.setEndpoint((operation) => ({ endpoint: b.host.native.listing.seller.publicEndpoint,
    approval: createDelegatedPurchaseApprovalReader({ db: b.db, accountId: operation.accountId, purchaseId: operation.id, binding: b.admission.binding }) }));
  const { p } = await plannedPurchase(b), protocol = () => b.stored(p.id).state.protocol, sent = b.commandSends().length;
  b.writeStore('UPDATE operations SET withdrawn_at = ? WHERE id = ?', new Date(b.now()).toISOString(), p.id);
  const unsent = (attempts) => {
    assert.equal(b.commandSends().length, sent, JSON.stringify(b.commandSends()));
    assert.deepEqual([b.stored(p.id).status, protocol().stage, protocol().walletAnchor, protocol().walletAnchorClaimed], ['agreement_pending', 'agreement-signing', undefined, undefined]);
    assert.equal(protocol().attempts.length, attempts);
    const { outcome, reason } = protocol().attempts.at(-1);
    assert.equal(outcome, 'indeterminate');
    assert.match(reason, /the current purchase approval does not authorize this seller request/);
  };
  const before = protocol().attempts?.length ?? 0;
  await p.call('agreementSubmit', { agreementSignature: b.walletSign(protocol().planned.agreementMessage) });
  unsent(before + 1);
  await p.call('protocolRecheck');
  unsent(before + 2);
  b.restart();
  await p.call('protocolRecheck');
  unsent(before + 3);
});
