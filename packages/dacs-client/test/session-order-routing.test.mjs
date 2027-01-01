import test from 'node:test';
import assert from 'node:assert/strict';
import '../../../test/wire/privateProfile.mjs';

const { accountId, buyer, now, reopen, world } = await import('./helpers/unpaid-world.mjs');
const { job, second, seller, profile, join } = await import('./helpers/two-sided-orders.mjs');
const { registerWalletBinding } = await import('../src/wallet/journal-identity.mjs');
const { sessionSignatureCheck } = await import('../src/wallet/purchase-peers.mjs');
const { claimForAddress } = await import('../src/signatures.mjs');
const { canonicalize } = await import('@kynesyslabs/dacs/canonical');
const begin = 'dacs-session-begin:v1:', delegate = 'dacs-seller-http:v1:delegation:';
const claim = claimForAddress(buyer);

function wallet(journal) {
  const binding = { profile };
  registerWalletBinding(binding, journal, claim);
  return { binding, journal, pins: profile };
}

function restart(t, state) {
  state.db.close();
  const next = reopen(state.dir);
  t.after(() => { if (next.db.isOpen) next.db.close(); next.journal.close(); });
  return next;
}

async function service(state, key, options) {
  const joined = await join({ ...state, journal: key.journal }, { binding: key.binding, ...options });
  joined.list.add(seller, now());
  return joined;
}

function messages(jobId) {
  const proof = { jobId, seller, buyer: claim, expiresAt: now() + 60000 };
  return [begin + canonicalize(proof), delegate + canonicalize({ ...proof, profile })];
}

// Exercise both synchronous boundaries the wallet uses before calling the key.
function atKey(key, message) {
  sessionSignatureCheck(key, message)?.(Buffer.from(message));
}

function presentation(id) {
  return 'dacs-bundle-presentation:v1:' + (id === job ? 'a' : 'b').repeat(64);
}

async function prepare(state, current, id) {
  const op = await current.prepare(id);
  const protocol = { ...op.state.protocol, identity: { message: presentation(id) } };
  state.ops.transition(op.id, op.status, op.status, { state: { protocol } });
}

test('two stores on one wallet retain their own orders and seller checks across a reopen', async t => {
  let a = world(t), b = world(t);
  const key = wallet(a.journal);
  for (const repeat of [false, true]) {
    const first = await service(a, key);
    if (!repeat) await prepare(a, first, job);
    const other = await service(b, key);
    if (!repeat) await prepare(b, other, second);
    for (const [id, current, next] of [[job, first, second], [second, other, job]]) {
      current.list.remove(seller);
      for (const message of [...messages(id), presentation(id)]) {
        for (let i = 0; i < 2; i++) assert.throws(() => atKey(key, message), { code: 'admission_ended' });
      }
      for (const message of messages(next)) atKey(key, message);
      current.list.add(seller, now());
      for (const message of [...messages(id), presentation(id)]) atKey(key, message);
    }
    if (!repeat) { a = restart(t, a); b = restart(t, b); }
  }
});

test('a different account or an absent owner cannot authorize the saved account', async t => {
  let state = world(t);
  for (const [id, listOwner] of [[job, { accountId: 'other' }], [second, {}]]) {
    const key = wallet(state.journal);
    const wrong = await service(state, key, { listOwner });
    await prepare(state, wrong, id);
    for (const message of [...messages(id), presentation(id)]) {
      for (let i = 0; i < 2; i++) assert.throws(() => atKey(key, message), /Purchase session message mismatch/);
    }
    await service(state, key);
    for (const message of [...messages(id), presentation(id)]) atKey(key, message);
    state = restart(t, state);
  }
});

test('all JSON escapes identify saved jobs even in duplicate fields before and after restart', async t => {
  let state = world(t);
  const key = wallet(state.journal);
  const ids = ['a/b', 'a\\b', 'a"b', 'a\nb', 'a\rb', 'a\tb', 'a\bb', 'a\fb', 'a/😀\\b'];
  const first = await service(state, key);
  for (const id of ids) await first.prepare(id);
  for (const repeat of [false, true]) {
    if (repeat) {
      state = restart(t, state);
      await service(state, key);
    }
    for (const id of ids) for (const prefix of [begin, delegate]) {
      const encoded = JSON.stringify(id).replace('/', '\\/').replace('😀', '\\ud83d\\ude00');
      for (const extra of ['', ',"jobId":"other"']) {
        const text = prefix + `{ "job\\u0049d":${encoded}${extra} }`;
        assert.throws(() => atKey(key, text), /Purchase session message mismatch/);
      }
    }
  }
  await (await service(state, key)).prepare(second);
  for (const message of messages(second)) atKey(key, message);
});

test('undecodable begin and delegation are held only while this wallet has an open two-sided order', async t => {
  const { other } = await import('./helpers/unpaid-world.mjs');
  const { closeUnpaid } = await import('../src/dacs/unpaid-closing.mjs');
  let state = world(t);
  const key = wallet(state.journal);
  const first = await service(state, key);
  await first.prepare(job, other);
  const malformed = [begin + '{"jobId":"unterminated', delegate + '{"jobId":"bad\\q"}'];
  for (const text of malformed) atKey(key, text);
  const row = await first.prepare(second);
  for (const repeat of [false, true]) {
    if (repeat) {
      state = restart(t, state);
      await service(state, key);
    }
    for (const text of malformed) {
      for (let i = 0; i < 2; i++) assert.throws(() => atKey(key, text), /Purchase session message mismatch/);
    }
    atKey(key, 'unrelated bytes');
  }
  assert.equal(closeUnpaid(state, { ...state, id: row.id, accountId, why: 'program-updated', holds: () => true }).closed, true);
  for (const text of malformed) atKey(key, text);
  const next = await (await service(state, key)).prepare('next');
  for (const message of messages(next.terms.protocol.jobId)) atKey(key, message);
  for (const text of malformed) assert.throws(() => atKey(key, text), /Purchase session message mismatch/);
});

test('non-canonical ordinary proofs use the complete job field beside a shorter two-sided job', async t => {
  let state = world(t);
  const key = wallet(state.journal);
  const first = await service(state, key);
  await first.prepare('job-1');
  first.list.remove(seller);
  for (const id of ['job-10', 'next-job-1']) {
    const terms = { buyer: { wallet: buyer }, seller: { claim: seller }, protocol: { jobId: id } };
    state.ops.createIdempotent({ accountId, kind: 'purchase', status: 'agreement_pending', idempotencyKey: id,
      request: { id }, terms, termsHash: 'ordinary', jobId: id, expiresAt: new Date(now() + 60000).toISOString() });
    for (const prefix of [begin, delegate]) {
      const text = prefix + `{ "note":"job-1", "meta":{"jobId":"job-1"}, "job\\u0049d":"${id}" }`;
      for (let i = 0; i < 2; i++) atKey(key, text);
      atKey(key, prefix + `{ "jobId":"${id}" }`);
      assert.throws(() => atKey(key, prefix + `{ "jobId":"job-1","jobId":"${id}" }`), /Purchase session message mismatch/);
    }
    state = restart(t, state);
    await service(state, key, { start: false });
    for (const prefix of [begin, delegate]) atKey(key, prefix + `{ "jobId":"${id}" }`);
  }
});

test('null and absent approval limits agree while order and explicit deadlines still bind', async t => {
  const { contentHash } = await import('@kynesyslabs/dacs');
  let state = world(t);
  const key = wallet(state.journal);
  for (const id of [job, second]) {
    const row = await (await service(state, key)).prepare(id);
    function save(approvalExpiresAt) {
      const terms = { ...row.terms, approvalExpiresAt };
      state.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?')
        .run(JSON.stringify(terms), contentHash(terms), row.id);
    }
    for (const message of messages(id)) atKey(key, message);
    save(null);
    for (const repeat of [false, true]) {
      if (repeat) {
        state = restart(t, state);
        await service(state, key);
      }
      for (const message of messages(id)) {
        for (let i = 0; i < 2; i++) atKey(key, message);
        const tooLate = message.replace(String(now() + 60000), String(Date.parse(row.expiresAt) + 1));
        assert.throws(() => atKey(key, tooLate), { code: 'purchase_not_open' });
      }
    }
    for (const limit of ['invalid', new Date(now() + 59999).toISOString()]) {
      save(limit);
      for (const message of messages(id)) assert.throws(() => atKey(key, message), { code: 'purchase_not_open' });
    }
    save(new Date(now() + 60000).toISOString());
    for (const message of messages(id)) atKey(key, message);
  }
});

test('readable JSON without a top-level string job ID uses the same wallet check as undecodable text', async t => {
  const state = world(t), key = wallet(state.journal);
  const current = await service(state, key);
  const messages = [begin, delegate].flatMap(prefix =>
    [null, [{ jobId: job }], {}, { meta: { jobId: job } }, { jobId: false }].map(value => prefix + JSON.stringify(value)));
  for (const text of messages) atKey(key, text);
  await current.prepare(job);
  for (const text of messages) assert.throws(() => atKey(key, text), /Purchase session message mismatch/);
});

test('one reader keeps independent account checks when two services share a handle and the file reopens', async t => {
  const state = world(t);
  const key = wallet(state.journal);
  state.db.exec("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('second','issuer','second','today')");
  const first = await service(state, key);
  await prepare(state, first, job);
  const other = await service(state, key, { account: 'second' });
  await prepare(state, other, second);
  await service(state, key, { account: 'second' });
  first.list.remove(seller);
  assert.throws(() => atKey(key, presentation(job)), { code: 'admission_ended' });
  atKey(key, presentation(second));
  first.list.add(seller, now());
  atKey(key, presentation(job));

  const next = reopen(state.dir);
  t.after(() => { next.db.close(); next.journal.close(); });
  await service(next, key, { account: 'second' });
  let reads = 0, checks = 0;
  for (const { db } of [state, next]) {
    const { prepare } = db;
    t.mock.method(db, 'prepare', function (sql) {
      if (sql.startsWith('SELECT id, account_id FROM operations')) reads++;
      if (sql.startsWith('SELECT id, account_id, withdrawn_at FROM operations')) checks++;
      return prepare.call(this, sql);
    });
  }
  for (const id of [job, second]) for (const message of [...messages(id), presentation(id)]) {
    reads = checks = 0;
    atKey(key, message);
    assert.equal(reads, 2);
    assert.equal(checks, 1);
  }
  state.db.close();
  assert.throws(() => atKey(key, presentation(job)), /Purchase session message mismatch/);
  atKey(key, presentation(second));
  await service(next, key);
  atKey(key, presentation(job));
});
