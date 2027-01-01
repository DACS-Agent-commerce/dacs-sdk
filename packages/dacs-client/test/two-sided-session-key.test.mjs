import test from 'node:test';
import assert from 'node:assert/strict';
import '../../../test/wire/privateProfile.mjs';

const { finalizedWorld } = await import('./helpers/finalized-node-world.mjs');
const { claimForAddress } = await import('../src/signatures.mjs');
const { sellerSessionDelegationSigningBytes } = await import('@kynesyslabs/dacs/wire');
const { Demos } = await (await import('../src/wallet/node-demos-loading.mjs')).loadNodeDemos();
const job = '01M5YKPJG0248H248H248H248H', seller = 'did:demos:agent:' + '4'.repeat(64);

async function wallet(t, path) {
  const reads = { orders: 0, enrollment: 0, listings: 0 };
  const host = { signs: 0, reads };
  const connect = Demos.prototype.connectWallet;
  t.mock.method(Demos.prototype, 'connectWallet', function (...args) {
    host.sdk = this;
    return Reflect.apply(connect, this, args);
  });
  const w = await finalizedWorld(t, { path, input: {
    purchases: { findByJobId(id) { reads.orders++; return host.read(id); } },
    listings: { isRegistered() { reads.listings++; return false; } },
    participantImplementations: { entriesFor(claim) {
      reads.enrollment++;
      const { modules, ...profile } = host.binding.profile;
      return [{ claim, modules, profile, evidence: 'fixture', revoked: false }];
    } },
  } });
  const { binding, wallet } = await w.build();
  const address = wallet.getPublicAccount().address;
  const proto = Object.getPrototypeOf(host.sdk.crypto), { sign, getIdentity } = proto;
  t.mock.method(proto, 'sign', function (...args) {
    host.signs++;
    return Reflect.apply(sign, this, args);
  });
  t.mock.method(proto, 'getIdentity', async function (...args) {
    const key = await Reflect.apply(getIdentity, this, args);
    if (host.duringWait) { const change = host.duringWait; host.duringWait = null; change(); }
    return key;
  });
  const message = async (jobId = job) => Buffer.from(await sellerSessionDelegationSigningBytes({
    version: '1', kind: 'seller-session-delegation', buyer: claimForAddress(address), seller, jobId,
    sessionPublicKey: '9'.repeat(64), listingPin: { listingId: 'TEST-listing', version: 1, contentHash: 'c'.repeat(64) },
    notBefore: 1000, expiresAt: 61000, profile: binding.profile,
  }, binding, w.owner.currentLocal())).toString();
  async function check(label, text, count, change) {
    const before = host.signs;
    host.duringWait = change;
    const reply = await wallet.request({ method: 'sign', params: [text] }).catch(error => ({ error }));
    assert.ok(!host.duringWait, label + ' must reach the SDK wait');
    t.diagnostic(label + ' signatures=' + (host.signs - before));
    assert.equal(host.signs - before, count, label + ' ' + reply.error?.code);
    assert.equal(reply.success === true, count === 1, label);
    return reply;
  }
  return Object.assign(host, { address, binding, check, message, journal: w.journal, close: w.close, path: w.path });
}

test('ordinary and paid controls keep the same reader and key counts', async t => {
  const w = await wallet(t);
  for (const status of ['agreement_pending', 'payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified']) {
    const ordinary = status === 'agreement_pending';
    w.read = jobId => ({ status, terms: { buyer: { wallet: w.address }, seller: { claim: seller },
      protocol: { jobId, ...(!ordinary && { partyCheck: 'two-sided' }) } },
      state: { protocol: { listing: { seller: { identity: { presentedBy: seller } } } } } });
    const before = { ...w.reads };
    await w.check(status, await w.message(), 1);
    const counts = Object.fromEntries(Object.keys(before).map(name => [name, w.reads[name] - before[name]]));
    t.diagnostic(status + ' ' + JSON.stringify(counts));
    assert.deepEqual(counts, { orders: 1, enrollment: ordinary ? 1 : 0, listings: 0 });
  }
});

const { world, accountId, now, reopen } = await import('./helpers/unpaid-world.mjs');
const { join, second, profile, pin } = await import('./helpers/two-sided-orders.mjs');

const { closeUnpaid } = await import('../src/dacs/unpaid-closing.mjs');
const { canonicalize } = await import('@kynesyslabs/dacs/canonical');
const { createOwnListStore } = await import('../src/host/own-list-store.mjs');

async function order(state, w, jobId, account = accountId) {
  const { list, prepare } = await join(state, { account, binding: w.binding, listOwner: w.listOwner });
  list.add(seller, now());
  const op = await prepare(jobId, w.address);
  const scope = { jobId, buyer: claimForAddress(w.address), seller, expiresAt: now() + 60000 };
  const begin = 'dacs-session-begin:v1:' + canonicalize(scope);
  const delegation = 'dacs-seller-http:v1:delegation:' + canonicalize({ ...scope, profile });
  const presentation = 'dacs-bundle-presentation:v1:' + (jobId === job ? 'a' : 'b').repeat(64);
  const protocol = { ...op.state.protocol, sessionBegin: { scope, buyerProofMessage: begin },
    delegationMessage: delegation, identity: { message: presentation } };
  state.ops.transition(op.id, op.status, op.status, { state: { protocol } });
  return { ...op, list, begin, delegation, presentation, protocol };
}

function restart(t, state) {
  state.db.close();
  state.journal.close();
  const next = reopen(state.dir);
  t.after(() => { next.db.close(); next.journal.close(); });
  return next;
}

test('every session key checks the open unpaid order, release and account list after the SDK wait', async t => {
  assert.equal(profile.recordWrites, 'before-agreement/v1');
  assert.equal(Object.hasOwn(pin, 'recordWrites'), false);
  let w = await wallet(t);
  let state = world(t);
  state.db.exec("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('second','issuer','second','today')");
  const a = await order(state, w, job);
  const b = await order(state, w, second, 'second');
  state = restart(t, state);
  const old = w;
  await old.close();
  w = await wallet(t, old.path);
  assert.notEqual(w.binding, old.binding);
  assert.equal(w.address, old.address);
  const { db } = state;
  const { list } = await join({ ...state, journal: w.journal }, w);
  const change = patch => db.prepare('UPDATE operations SET state = ? WHERE id = ?')
    .run(JSON.stringify({ protocol: { ...a.protocol, ...patch } }), a.id);
  for (const kind of ['begin', 'delegation', 'presentation']) {
    await w.check(kind, a[kind], 1);
    await w.check(kind + ' removed in SDK', a[kind], 0, () => list.remove(seller));
    await w.check(kind + ' repeat while absent', a[kind], 0);
    list.add(seller, now() + 1);
    await w.check(kind + ' same pin restored', a[kind], 1);
  }
  const different = { ...pin, modules: { ...pin.modules, CORE: '7.1' } };
  await w.check('different pin', a.begin, 0, () => db.prepare('UPDATE own_list SET pin=? WHERE account_id=?')
    .run(canonicalize(different), accountId));
  list.add(seller, now() + 2);
  for (const [label, patch] of [
    ['wrong chain', { sellerProfile: { ...profile, chainIdentity: 'a'.repeat(64) } }],
    ['wrong network pin', { sellerProfile: { ...profile, pinVersion: 'other' } }],
    ['missing profile', { sellerProfile: undefined }],
    ['other seller', { versionAdmission: { ...a.protocol.versionAdmission, party: claimForAddress(w.address) } }],
    ['payment handed out', { paymentRequest: 'handed to the wallet' }],
    ['message replaced', { delegationMessage: 'other' }],
    ['session ended', { session: 'vet-failed' }],
  ]) {
    await w.check(label, a.delegation, 0, () => change(patch));
    change({});
  }
  await w.check('order missing', a.begin, 0, () => db.prepare('UPDATE operations SET job_id=NULL WHERE id=?').run(a.id));
  db.prepare('UPDATE operations SET job_id=? WHERE id=?').run(job, a.id);
  await w.check('order expired', a.begin, 0, () => db.prepare('UPDATE operations SET expires_at=? WHERE id=?')
    .run(new Date(now() - 1).toISOString(), a.id));
  db.prepare('UPDATE operations SET expires_at=? WHERE id=?').run(a.expiresAt, a.id);
  await w.check('withdrawn', a.begin, 0, () => db.prepare("UPDATE operations SET withdrawn_at='today' WHERE id=?").run(a.id));
  db.prepare('UPDATE operations SET withdrawn_at=NULL WHERE id=?').run(a.id);
  // A second account cannot borrow the first one's list, even for the same wallet and seller.
  const other = createOwnListStore({ db, accountId: 'second' });
  other.remove(seller);
  await w.check('second account unlisted', b.begin, 0);
  other.add(seller, now() + 3);
  await join({ ...state, journal: w.journal }, { ...w, account: 'second' });
  list.remove(seller);
  await w.check('second account listed', b.begin, 1);
  await w.check('first account still unlisted', a.begin, 0);
  list.add(seller, now() + 4);
  await w.check('first account restored', a.begin, 1);
  await w.check('cancelled', a.begin, 0, () => state.ops.transition(a.id, a.status, 'cancelled'));
  await w.check('cancelled repeat', a.begin, 0);
  await w.check('other order still open', b.begin, 1);
});

test('a release without the saved profile refuses after restart, then cancellation permits a new purchase', async t => {
  const old = await wallet(t);
  const original = world(t);
  const a = await order(original, old, job);
  await old.close();
  const w = await wallet(t, old.path);
  assert.notEqual(w.binding, old.binding);
  const state = restart(t, original);
  const current = { ...state, journal: w.journal };
  await join(current, { ...w, releaseProfiles: [] });
  await w.check('upgrade', a.presentation, 0);
  await w.check('upgrade repeat', a.presentation, 0);
  assert.equal(closeUnpaid(current, { ...current, id: a.id, accountId, why: 'program-updated', holds: () => true }).closed, true);
  assert.equal(state.ops.get(accountId, a.id).status, 'cancelled');
  await w.check('upgrade cancelled', a.presentation, 0);
  const b = await order(current, w, second);
  await join(current, w);
  await w.check('next purchase', b.presentation, 1);
  await w.check('previous stays cancelled', a.presentation, 0);
});

test('an unpaid two-sided seller reaches the wire with its saved profile and no enrollment', async t => {
  const w = await wallet(t);
  const state = world(t);
  const { list, prepare } = await join(state, w);
  list.add(seller, now());
  for (const id of [job, job, second]) {
    const row = await prepare(id, w.address);
    w.read = () => state.ops.get(accountId, row.id);
    const message = await w.message(id);
    state.ops.transition(row.id, row.status, row.status, { state: { protocol: { ...row.state.protocol, delegationMessage: message } } });
    await join({ ...state, journal: w.journal }, w);
    await w.check('listed ' + id, message, 1);
    await w.check('removed after authority ' + id, message, 0, () => list.remove(seller));
    list.add(seller, now());
    for (const bad of [
      p => delete p.sellerProfile,
      p => { p.sellerProfile.chainIdentity = 'a'.repeat(64); },
      p => { p.sellerProfile.pinVersion = 'other'; },
      p => { p.versionAdmission.party = claimForAddress(w.address); },
      p => { p.versionAdmission.pin.modules.CORE = '1.7'; },
      p => { p.versionAdmission.jobId = 'other'; },
      p => { p.versionAdmission.pin.id = profile.id; },
    ]) {
      w.read = () => { const copy = structuredClone(row); bad(copy.state.protocol); return copy; };
      const count = w.signs;
      await assert.rejects(w.message(id), { code: 'tp1_participant_profile_mismatch' });
      assert.equal(w.signs, count);
    }
  }
  assert.equal(w.reads.enrollment, 0);
});

test('a wire delegation requested directly after prepare still needs the live seller at the key', async t => {
  const w = await wallet(t);
  const state = world(t);
  const { list, prepare } = await join({ ...state, journal: w.journal }, w);
  list.add(seller, now());
  for (const id of [job, job, second]) {
    const row = await prepare(id, w.address);
    w.read = () => state.ops.get(accountId, row.id);
    const message = await w.message(id);
    await w.check('direct removed ' + id, message, 0, () => list.remove(seller));
    list.add(seller, now());
    await w.check('direct restored ' + id, message, 1);
  }
});

test('a handoff during the SDK wait stops the unpaid call, then paid requests keep the original reads', async t => {
  const w = await wallet(t);
  const state = world(t);
  const { list, prepare } = await join({ ...state, journal: w.journal }, w);
  list.add(seller, now());
  const op = await prepare(job, w.address);
  w.read = () => state.ops.get(accountId, op.id);
  const message = await w.message();
  await w.check('new handoff', message, 0, () => state.ops.transition(op.id, op.status, 'payment_handoff'));
  list.remove(seller);
  const before = { ...w.reads };
  await w.check('already paid', await w.message(), 1);
  assert.deepEqual(w.reads, { ...before, orders: before.orders + 1 });
});

const listingPin = { listingId: 'TEST-listing', version: 1, contentHash: 'c'.repeat(64) };
const beginDomain = 'dacs-session-begin:v1:', delegateDomain = 'dacs-seller-http:v1:delegation:';

test('before retention each proof respects the pinned order, then only its saved bytes sign', async t => {
  const w = await wallet(t);
  let state = world(t);
  const connect = () => join({ ...state, journal: w.journal }, w);
  const { list } = await connect();
  list.add(seller, now());
  for (const id of [job, second]) {
    const row = await (await connect()).prepare(id, w.address, { ...listingPin, title: 'Pinned' });
    const expiresAt = Date.parse(row.expiresAt);
    const common = { buyer: claimForAddress(w.address), seller, jobId: id, listingPin, expiresAt };
    const begin = { ...common, scopeHash: 'a'.repeat(64), requestId: 'first' };
    const delegation = { ...common, profile, kind: 'seller-session-delegation', version: '1',
      sessionPublicKey: '9'.repeat(64), notBefore: now() };
    const checks = async () => {
      for (const [prefix, proof] of [[beginDomain, begin], [delegateDomain, delegation]]) {
        await w.check('matching unsaved proof', prefix + canonicalize(proof), 1);
        for (const patch of [
          { expiresAt: expiresAt + 1 }, { expiresAt: null },
          { listingPin: { ...listingPin, version: 2 } }, { listingPin: { ...listingPin, contentHash: 'd'.repeat(64) } },
          { buyer: seller }, { seller: common.buyer },
          { profile: { ...profile, chainIdentity: 'a'.repeat(64) } }, { profile: { ...profile, pinVersion: 'other' } },
          { profile: { ...profile, modules: { ...profile.modules, CORE: '7.1' } } },
        ]) await w.check(prefix + Object.keys(patch)[0], prefix + canonicalize({ ...proof, ...patch }), 0);
        const withoutPin = { ...proof };
        delete withoutPin.listingPin;
        await w.check('missing listing pin', prefix + canonicalize(withoutPin), 0);
      }
    };
    await checks();
    if (id === job) state = restart(t, state);
    await connect();
    await checks();
    const save = patch => state.ops.transition(row.id, row.status, row.status,
      { state: { protocol: { ...row.state.protocol, ...patch } } });
    const sessionBegin = { buyerProofMessage: beginDomain + canonicalize(begin),
      scope: { expiresAt }, claim: 'did:demos:agent:' + delegation.sessionPublicKey };
    save({ sessionBegin });
    await w.check('different begin', beginDomain + canonicalize({ ...begin, requestId: 'other' }), 0);
    await w.check('other session key', delegateDomain + canonicalize({ ...delegation, sessionPublicKey: '8'.repeat(64) }), 0);
    save({ sessionBegin, sessionDelegation: { payload: delegation } });
    const other = delegateDomain + canonicalize({ ...delegation, notBefore: now() - 1 });
    await w.check('payload fixed before message', other, 0);
    const delegationMessage = delegateDomain + canonicalize(delegation);
    save({ sessionBegin, sessionDelegation: { payload: delegation }, delegationMessage });
    await w.check('different delegation', other, 0);
    await w.check('saved begin', sessionBegin.buyerProofMessage, 1);
    await w.check('saved delegation', delegationMessage, 1);
  }
});

test('ambiguous and truncated proofs cannot hide a retained job, unrelated bytes still sign', async t => {
  const w = await wallet(t);
  let state = world(t);
  for (const id of [job, second]) {
    const row = await order({ ...state, journal: w.journal }, w, id);
    row.list.remove(seller);
    for (const repeat of [false, true]) {
      if (repeat && id === job) {
        // The check ends an open order at its start when the seller is off the list, so the seller leaves it afterwards.
        row.list.add(seller, now() + 1);
        state = restart(t, state);
        (await join({ ...state, journal: w.journal }, w)).list.remove(seller);
      }
      for (const prefix of [beginDomain, delegateDomain]) {
        await w.check('duplicate job', prefix + `{"jobId":"${id}","jobId":"other"}`, 0);
        await w.check('escaped duplicate job', prefix + `{"job\\u0049d":"${id}","jobId":"other"}`, 0);
        await w.check('truncated job', prefix + `{"jobId":"${id}",`, 0);
        await w.check('unrelated truncated job', prefix + '{"jobId":"other",', 0);
        await w.check('unrelated duplicate', prefix + '{"jobId":"else","jobId":"other"}', 1);
      }
    }
    createOwnListStore({ db: state.db, accountId }).add(seller, now());
  }
});

const { DatabaseSync } = await import('node:sqlite');
const { createPurchaseOperations } = await import('../src/host/purchase-ops.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const kinds = ['begin', 'delegation', 'presentation'];
const RETRY = 'session_check_unavailable';

function refusedForNow(reply) {
  assert.equal(reply.error?.code, RETRY);
  assert.match(reply.error.message, /nothing was signed\. Try again\.$/);
}

test('after a reopen no saved order is signed for before the check has started, nor unchecked after a failed start', async t => {
  const old = await wallet(t);
  const original = world(t);
  const saved = [await order({ ...original, journal: old.journal }, old, job), await order({ ...original, journal: old.journal }, old, second)];
  await old.close();
  const w = await wallet(t, old.path);
  const state = { ...restart(t, original), journal: w.journal };
  let failing = true;
  const ops = { ...state.ops, joinTransition(step) { if (failing) throw new Error('start failed'); return state.ops.joinTransition(step); } };
  const { list, joined } = await join({ ...state, ops }, { ...w, start: false });
  for (const row of saved) for (const kind of kinds) for (const label of [' before start', ' repeat']) refusedForNow(await w.check(kind + label, row[kind], 0));
  await w.check('no saved order', beginDomain + canonicalize({ jobId: 'other' }), 1);
  await w.check('no saved presentation', 'dacs-bundle-presentation:v1:' + 'f'.repeat(64), 1);
  list.remove(seller);
  await assert.rejects(joined.usePaymentClock(now), { message: 'start failed' });
  for (const kind of kinds) await w.check(kind + ' unlisted after a failed start', saved[0][kind], 0);
  list.add(seller, now() + 1);
  for (const kind of kinds) await w.check(kind + ' listed after a failed start', saved[0][kind], 1);
  // The hold ends with the next start, for this order and the next one.
  failing = false;
  await joined.open();
  for (const row of saved) for (const kind of kinds) await w.check(kind + ' started', row[kind], 1);
  list.remove(seller);
  for (const row of saved) for (const kind of kinds) await w.check(kind + ' unlisted', row[kind], 0);
});

test('an order that another process saved after the start is checked like an own one', async t => {
  const w = await wallet(t);
  const state = { ...world(t), journal: w.journal };
  const { list } = await join(state, w);
  const db = new DatabaseSync(state.path);
  t.after(() => db.close());
  db.exec('PRAGMA busy_timeout = 5000');
  const ops = createPurchaseOperations({ db, store: createSqlitePurchaseStore(), now, handoffSecret: 'fixture'.repeat(6), handoffTtlMs: 60000 });
  const elsewhere = { address: w.address, binding: { profile: w.binding.profile } };
  for (const id of [job, second]) {
    const row = await order({ ...state, db, ops }, elsewhere, id);
    for (const kind of kinds) {
      await w.check(kind + ' listed', row[kind], 1);
      list.remove(seller);
      await w.check(kind + ' unlisted', row[kind], 0);
      await w.check(kind + ' repeat', row[kind], 0);
      list.add(seller, now() + 1);
    }
    ops.transition(row.id, row.status, 'cancelled');
    for (const kind of kinds) await w.check(kind + ' cancelled elsewhere', row[kind], 0);
  }
});

test('orders that cannot be read refuse with a reason to try again, and the next try signs', async t => {
  const w = await wallet(t);
  const state = { ...world(t), journal: w.journal };
  const row = await order(state, w, job);
  const { db } = state, { prepare } = db;
  for (const kind of kinds) {
    db.prepare = sql => { if (sql.startsWith('SELECT id, account_id')) throw new Error('disk I/O error'); return Reflect.apply(prepare, db, [sql]); };
    refusedForNow(await w.check(kind + ' unreadable', row[kind], 0));
    delete db.prepare;
    await w.check(kind + ' readable again', row[kind], 1);
  }
  const writer = new DatabaseSync(state.path);
  t.after(() => writer.close());
  db.exec('PRAGMA busy_timeout = 0');
  writer.exec('BEGIN IMMEDIATE');
  for (const kind of kinds) refusedForNow(await w.check(kind + ' store busy', row[kind], 0));
  writer.exec('ROLLBACK');
  for (const kind of kinds) await w.check(kind + ' store free', row[kind], 1);
});

test('an ordinary order beside two-sided ones signs once with no enrollment, listing or lock of its own', async t => {
  const w = await wallet(t);
  const state = { ...world(t), journal: w.journal };
  const { list } = await order(state, w, job);
  list.remove(seller);
  const terms = { buyer: { wallet: w.address }, seller: { claim: seller }, protocol: { jobId: second } };
  const identity = { message: 'dacs-bundle-presentation:v1:' + 'e'.repeat(64) };
  state.ops.createIdempotent({ accountId, kind: 'purchase', status: 'agreement_pending', idempotencyKey: second, request: { second },
    terms, termsHash: 'ordinary', jobId: second, expiresAt: new Date(now() - 1).toISOString(), state: { protocol: { identity } } });
  const writer = new DatabaseSync(state.path);
  t.after(() => writer.close());
  state.db.exec('PRAGMA busy_timeout = 0');
  writer.exec('BEGIN IMMEDIATE');
  const before = { ...w.reads };
  for (const label of ['first', 'repeat']) {
    await w.check('begin ' + label, beginDomain + canonicalize({ jobId: second }), 1);
    await w.check('delegation ' + label, delegateDomain + canonicalize({ jobId: second, seller: 'any' }), 1);
    await w.check('presentation ' + label, identity.message, 1);
    await w.check('duplicate ' + label, beginDomain + `{"jobId":"${second}","jobId":"other"}`, 1);
  }
  writer.exec('ROLLBACK');
  assert.deepEqual(w.reads, before);
});

test('a service without an account id still ties a presentation to its order', async t => {
  const w = await wallet(t);
  const state = { ...world(t), journal: w.journal };
  for (const id of [job, second]) {
    const row = await order(state, { ...w, listOwner: {} }, id);
    await w.check('listed', row.presentation, 0);
    row.list.remove(seller);
    await w.check('unlisted', row.presentation, 0);
    await w.check('repeat', row.presentation, 0);
  }
});

test('a payment handout that is rolled back leaves the order checked', async t => {
  const w = await wallet(t);
  const state = { ...world(t), journal: w.journal };
  for (const id of [job, second]) {
    const row = await order(state, w, id);
    assert.throws(() => state.transaction(state.db, () => {
      state.ops.transition(row.id, row.status, 'payment_handoff');
      throw new Error('rolled back');
    }), { message: 'rolled back' });
    for (const kind of kinds) await w.check(kind + ' still listed', row[kind], 1);
    row.list.remove(seller);
    for (const kind of kinds) await w.check(kind + ' unlisted', row[kind], 0);
  }
});

test('overlapping handles to one file check the order once, even on retry and reopen', async t => {
  const w = await wallet(t);
  const first = world(t);
  const row = await order({ ...first, journal: w.journal }, w, job);
  const other = reopen(first.dir);
  t.after(() => { if (other.db.isOpen) other.db.close(); other.journal.close(); });
  await join({ ...other, journal: w.journal }, w);
  let checks = 0;
  for (const db of [first.db, other.db]) {
    const { prepare } = db;
    t.mock.method(db, 'prepare', function (sql) {
      // The write lease and transaction each issue BEGIN. Count the order recheck itself.
      if (sql.startsWith('SELECT id, account_id, withdrawn_at FROM operations')) checks++;
      return prepare.call(this, sql);
    });
  }
  for (const kind of kinds) {
    for (let i = 0; i < 2; i++) {
      const before = checks;
      await w.check(kind, row[kind], 1);
      assert.equal(checks - before, 1);
    }
  }
  first.db.close();
  for (const kind of kinds) await w.check(kind + ' after close', row[kind], 1);
  createOwnListStore({ db: other.db, accountId }).remove(seller);
  for (const kind of kinds) await w.check(kind + ' unlisted', row[kind], 0);
  const next = { ...restart(t, other), journal: w.journal };
  const purchase = await order(next, w, second);
  for (const kind of kinds) await w.check(kind + ' next', purchase[kind], 1);
});

test('closed handles with a known, empty or unknown path leave ordinary session signatures alone', async t => {
  const w = await wallet(t);
  const live = world(t);
  const current = { ...live, journal: w.journal };
  const row = await order(current, w, job);
  row.list.remove(seller);
  const terms = { buyer: { wallet: w.address }, seller: { claim: seller }, protocol: { jobId: second } };
  const identity = { message: 'dacs-bundle-presentation:v1:' + 'e'.repeat(64) };
  live.ops.createIdempotent({ accountId, kind: 'purchase', status: 'agreement_pending', idempotencyKey: second, request: { second },
    terms, termsHash: 'ordinary', jobId: second, expiresAt: new Date(now() + 60000).toISOString(), state: { protocol: { identity } } });
  for (const location of [null, () => '', undefined]) {
    const stale = reopen(live.dir);
    if (location !== null) stale.db.location = location;
    try { await join({ ...stale, journal: w.journal }, w); }
    finally { stale.db.close(); stale.journal.close(); }
    for (let i = 0; i < 2; i++) {
      await w.check('ordinary begin', beginDomain + canonicalize({ jobId: second }), 1);
      await w.check('ordinary delegation', delegateDomain + canonicalize({ jobId: second }), 1);
      await w.check('ordinary presentation', identity.message, 1);
      await w.check('still unlisted', row.presentation, 0);
    }
  }
});

test('readable proofs missing a top-level text jobId follow the open wallet order through cancellation', async t => {
  const w = await wallet(t);
  let state = world(t);
  const missing = async count => {
    for (const prefix of [beginDomain, delegateDomain]) {
      for (const json of [{}, { meta: { jobId: job } }, { jobId: [job] }, { jobId: { jobId: job } }, { jobId: 7 }]) {
        await w.check('missing text jobId', prefix + JSON.stringify(json), count);
      }
    }
  };
  await join({ ...state, journal: w.journal }, w);
  await missing(1);
  const row = await order({ ...state, journal: w.journal }, w, job);
  await missing(0);
  state = restart(t, state);
  const current = { ...state, journal: w.journal };
  await join(current, w);
  await missing(0);
  for (const prefix of [beginDomain, delegateDomain]) await w.check('unrelated truncated job', prefix + '{"jobId":"other",', 0);
  assert.equal(closeUnpaid(current, { ...current, id: row.id, accountId, why: 'program-updated', holds: () => true }).closed, true);
  await missing(1);
  const next = await order(current, w, second);
  await missing(0);
  for (const kind of kinds) await w.check(kind + ' next', next[kind], 1);
});

test('rejoining a live handle replaces its reader and never borrows the previous owner', async t => {
  const w = await wallet(t);
  let state = world(t);
  for (const id of [job, second]) {
    const current = { ...state, journal: w.journal };
    const row = await order(current, w, id);
    for (let i = 0; i < 2; i++) await join(current, w);
    const { db } = state, { prepare } = db;
    let reads = 0;
    t.mock.method(db, 'prepare', function (sql) {
      if (sql.startsWith('SELECT id, account_id FROM operations')) reads++;
      return prepare.call(this, sql);
    });
    for (const kind of kinds) {
      const before = reads;
      await w.check(kind, row[kind], 1);
      assert.equal(reads - before, 1);
    }
    await join(current, { ...w, listOwner: {} });
    for (let i = 0; i < 2; i++) await w.check('no owner', row.presentation, 0);
    await join(current, w);
    await w.check('owner restored', row.presentation, 1);
    if (id === job) state = restart(t, state);
  }
});
