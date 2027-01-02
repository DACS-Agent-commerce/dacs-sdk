import test from 'node:test';
import assert from 'node:assert/strict';
import * as modules from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { register } = modules;
// Counts the full checks of a history. Without synchronous hooks (Node 20) only the answers are compared, not the count.
const counts = typeof modules.registerHooks === 'function' ? { history: 0 } : null;
globalThis.TEST_historyChecked = () => { counts.history++; };
if (counts) modules.registerHooks({ load(url, context, next) {
  const loaded = next(url, context), start = 'function durableRfqLifecycleRecordViolation(value) {';
  if (!url.endsWith('/dist/negotiate/durableRfqLifecycle.js')) return loaded;
  const source = Buffer.from(loaded.source).toString('utf8');
  assert.equal(source.split(start).length, 2);
  return { ...loaded, source: source.replace(start, start + ' globalThis.TEST_historyChecked();') };
} });
register('../../../test/kit-client/seller-release-fixture.mjs', import.meta.url, { data: {} });
const { RELEASE_BLOCKS: [block] } = await import('@kynesyslabs/dacs/evidence');
const { DACS_STANDARD_PIN, contentHash } = await import('@kynesyslabs/dacs');
const { expectParticipant, PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/ingress/v1');
const { account, jobId, savedJob } = await import('./helpers/negotiation-gate.mjs');
const { now, seller } = await import('./helpers/negotiation-limits.mjs');
const { TWO_SIDED_PURCHASE_SCHEMA } = await import('../src/purchase-state-schema.mjs');
const { createPurchaseOperations } = await import('../src/host/purchase-ops.mjs');
const { createOwnListStore } = await import('../src/host/own-list-store.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { buyerTalkService } = await import('../src/dacs/rfq-adoption.mjs');
const { preparedEnd, saveTalkEnd } = await import('../src/dacs/rfq-window.mjs');
// The talk is opened the way the buyer's host composition opens it, from the package's own entry.
const { composeBuyerTalk } = await import('@kynesyslabs/dacs-client/host/buyer-talk');
const { openBuyerTalkStore } = await import('../src/host/buyer-talk-store.mjs');
const { nodeTransactionAnswer, signedCreateContent, signedTransaction } = await import('../../../test/helpers/node-transaction-answer.mjs');
const { finalityCommitmentAddress } = await import('@kynesyslabs/dacs');
const { accountId, buyer } = account;
const wallet = '0x' + buyer.split(':').at(-1);
const pin = { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS };
const profile = { ...pin, chainIdentity: block.genesisHash };
const iso = value => new Date(value).toISOString();
const other = jobId.slice(0, -1) + '2';

async function setup(t) {
  const control = { now, stopped: false, balance: 12_000_000_000n, checked: [] }, screen = () => true;
  t.mock.method(Date, 'now', () => control.now);
  const { facts: { talk } } = await savedJob();
  const { listing, pin: listingPin } = talk.binding.authority.verifiedListing;
  const dir = mkdtempSync(join(tmpdir(), 'buyer-talk-')), file = join(dir, 'purchases.sqlite');
  const opened = new Set();
  t.after(() => {
    for (const db of opened) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function connect() {
    const db = new DatabaseSync(file);
    opened.add(db);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
    db.exec(TWO_SIDED_PURCHASE_SCHEMA);
    db.prepare('INSERT OR IGNORE INTO accounts(id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)')
      .run(accountId, 'test', accountId, iso(now));
    const store = createSqlitePurchaseStore();
    const ops = createPurchaseOperations({ db, store, handoffSecret: 'local-'.repeat(7), handoffTtlMs: 7_200_000 });
    const own = createOwnListStore({ db, accountId });
    const tables = () => db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'buyer_talks'").get().n;
    const existed = tables();
    const { buyerTalk, rfqPaymentScreen } = composeBuyerTalk({ db, ops, store, accountId, currentProfile: profile,
      paymentChain: { async getAddressBalance(address) { assert.equal(address, wallet); return control.balance; },
        async getTransaction(hash) { return control.transaction?.(hash) ?? null; } },
      priceTalk: { rfqPaymentScreen: screen, buyerAddress: wallet, rpcUrl: 'https://chain.example.invalid/', stopped: () => control.stopped,
        receiptFeeCeilings: { payFeeCeilingOs: '2', anchorFeeCeilingOs: '0' }, buyerMandateCapOs: '10000000000' } });
    assert.deepEqual([buyerTalk.accountId, buyerTalk.buyer, rfqPaymentScreen], [accountId, buyer, screen]);
    assert.equal(tables(), existed, 'composing opens nothing');
    const checks = { async session(row) { control.checked.push(['session', row.id]); },
      async step(row, use) { control.checked.push(['step', row.id]); return control.step?.(row, use) ?? null; } };
    const host = { ...account, ...buyerTalk.openStore({ checks, commands: control.commands }) };
    assert.equal(tables(), 1);
    function prepare(jobId) {
      const expected = expectParticipant(own.read(accountId), pin, { jobId, role: 'seller', party: seller });
      assert.equal(expected.ok, true);
      const expiresAt = iso(preparedEnd(listing, now));
      const terms = { listing: listingPin, preparedAt: iso(now), approvalExpiresAt: expiresAt, buyer: { accountId, wallet },
        seller: { claim: seller }, protocol: { jobId, partyCheck: 'two-sided', policyDigest: block.approvedPolicyDigest,
          substrate: 'source-pinned-native-rfq' } };
      const { operation, handoffToken } = ops.createIdempotent({ accountId, jobId, kind: 'purchase', request: { jobId },
        status: 'agreement_pending', idempotencyKey: jobId, terms, termsHash: contentHash(terms), expiresAt,
        state: { protocol: { listing, versionAdmission: expected.value } } });
      return { operationId: operation.id, token: handoffToken, jobId, limits: { ...talk.limits, jobId }, consent: talk.consent };
    }
    const rows = () => db.prepare('SELECT * FROM buyer_talks ORDER BY job_id').all();
    const service = buyerTalkService({ host, read: ops.getByHandoff,
      setTalkEnd(id, job, end) {
        const observer = new DatabaseSync(file, { readOnly: true });
        try {
          const saved = observer.prepare('SELECT talk FROM buyer_talks WHERE job_id = ?').get(job);
          assert.equal(JSON.parse(saved.talk).sessionEnd, end);
        } finally { observer.close(); }
        return saveTalkEnd({ db, ops, transaction: store.transaction, now: Date.now }, id, job, end);
      } });
    // The host keeps the write-once step to itself, so its tests open the store.
    const talks = openBuyerTalkStore({ db, store, accountId, buyer, stopped: () => control.stopped, checkStart: () => true });
    return { db, host, talks, store, own, service, ops, prepare, rows, close() { db.close(); opened.delete(db); } };
  }
  const first = connect();
  first.own.add(seller, now);
  return { ...first, control, connect, input: first.prepare(jobId), full: talk.binding };
}

test('consent is committed before the deadline update and restored after reopening', async t => {
  const w = await setup(t);
  const answer = await w.service.startTalk(w.input);
  assert.equal(answer.ok, true, answer.code);
  const [row] = w.rows();
  assert.equal(row.lifecycle, null);
  const saved = JSON.parse(row.talk);
  assert.deepEqual(saved.consent, w.input.consent);
  assert.deepEqual(saved.limits, w.input.limits);
  assert.equal(saved.sessionEnd, answer.value.expiresAt);
  w.close();
  const next = w.connect();
  const current = await next.host.readAdmission(jobId);
  assert.equal(current.ok, true);
  assert.deepEqual(current.value.binding, saved.binding);
  assert.deepEqual(current.value.limits, saved.limits);
  assert.equal(current.value.sessionAuthenticated, undefined);
  assert.deepEqual(await next.service.startTalk(w.input), answer);
  assert.equal(next.rows().length, 1);
  assert.equal(JSON.parse(next.rows()[0].talk).paused, true);
  assert.equal(next.ops.history(w.input.operationId).filter(x => x.type === 'purchase_talk_end').length, 1);
  next.own.remove(seller);
  assert.equal((await next.host.readAdmission(jobId)).ok, false);
});

test('the composed talk asks the purchase for both checks, saves nothing without them, and needs its local settings', async t => {
  const w = await setup(t);
  assert.equal((await w.host.saveChecks(jobId)).ok, false, 'no talk yet');
  assert.deepEqual(w.control.checked, []);
  assert.equal((await w.service.startTalk(w.input)).ok, true);
  const before = w.rows(), id = w.input.operationId;
  assert.deepEqual(await w.host.saveChecks(jobId), { ok: false, code: 'changed' });
  assert.deepEqual(w.control.checked, [['session', id], ['step', id]]);
  w.control.stopped = true;
  assert.deepEqual(await w.host.saveChecks(jobId), { ok: false, code: 'denied' });
  assert.equal(w.control.checked.length, 2, 'a stopped host asks for nothing');
  assert.deepEqual(w.rows().map(row => JSON.parse(row.talk).binding), before.map(row => JSON.parse(row.talk).binding));
  for (const priceTalk of [{ rpcUrl: 'https://chain.example.invalid/' }, { stopped: () => false }]) {
    assert.throws(() => composeBuyerTalk({ priceTalk: { buyerAddress: wallet, ...priceTalk } }), /Incomplete price talk settings/);
  }
});

test('a check that must be proven anew holds the step with its own sentence, and saves nothing', async t => {
  const w = await setup(t);
  assert.equal((await w.service.startTalk(w.input)).ok, true);
  const before = w.rows().map(row => JSON.parse(row.talk).binding);
  w.control.step = () => { throw Object.assign(new Error('TEST-far'), { code: 'recheck' }); };
  const { sentence, ...refusal } = await w.service.talkStep(w.input);
  assert.deepEqual(refusal, { ok: false, code: 'recheck' });
  assert.match(sentence, /read from the network again\. Nothing new was signed or paid\./);
  w.control.step = () => { throw new Error('TEST-other'); };
  assert.deepEqual(await w.service.talkStep(w.input), { ok: false, code: 'denied' });
  assert.deepEqual(w.rows().map(row => JSON.parse(row.talk).binding), before);
});

test('the last start time refuses a start only, and a talk without a purchase is readable until its end', async t => {
  const w = await setup(t);
  assert.equal((await w.service.startTalk(w.input)).ok, true);
  const later = w.prepare(other), before = w.rows();
  const { signBy, end } = JSON.parse(before[0].talk);
  const readable = async () => (await w.host.readAdmission(jobId)).ok;
  assert.ok(now < signBy && signBy < end);
  w.control.now = signBy + 1;
  assert.equal(await readable(), true);
  assert.deepEqual(await w.service.startTalk(later), { ok: false, code: 'denied' });
  assert.deepEqual(w.rows(), before);
  w.control.now = end;
  assert.equal(await readable(), true);
  w.control.now = end + 1;
  assert.equal(await readable(), false);
});

test('refuse missing consent, changed terms, a stop or low balance without saving', async t => {
  const w = await setup(t);
  const start = changes => w.service.startTalk({ ...w.input, ...changes });
  assert.equal((await start({ consent: undefined })).ok, false);
  assert.equal((await start({ consent: { ...w.input.consent, oneAgreement: false } })).ok, false);
  assert.equal((await start({ limits: { ...w.input.limits, item: 'other' } })).ok, false);
  w.control.stopped = true;
  assert.equal((await start({})).ok, false);
  w.control.stopped = false;
  w.control.balance = 1n;
  assert.equal((await start({})).code, 'budget');
  assert.deepEqual(w.rows(), []);
  assert.equal(w.ops.history(w.input.operationId).length, 1);
});

test('conflicting limits, a changed binding and a stale writer cannot replace the row', async t => {
  const w = await setup(t);
  const replay = { ...w.input, limits: { ...w.input.limits, topPrice: '9' } };
  const results = await Promise.all([w.service.startTalk(w.input), w.connect().service.startTalk(replay)]);
  assert.equal(results.filter(result => result.ok).length, 1);
  const original = w.rows();
  const talk = JSON.parse(original[0].talk);
  const otherInput = talk.limits.topPrice === '9' ? w.input : replay;
  assert.equal((await w.service.startTalk(otherInput)).ok, false);
  await w.host.withJobLock(jobId, ({ talk }) => {
    const next = { ...talk, revision: talk.revision + 1, binding: { ...talk.binding, capOs: '1' } };
    const swap = w.host.store.talk.compareAndSwap;
    assert.equal(swap('buyer', jobId, talk.revision, next).status, 'conflict');
    assert.equal(swap('buyer', jobId, next.revision, next).status, 'stale');
  });
  assert.deepEqual(w.rows(), original);
});

test('two connections serialize starts, count the saved place on restart and reuse it after cancellation', async t => {
  const w = await setup(t), second = w.connect(), inputs = [w.input, second.prepare(other)];
  const results = await Promise.all([w.service.startTalk(inputs[0]), second.service.startTalk(inputs[1])]);
  assert.deepEqual(results.map(r => r.code ?? 'ok').sort(), ['busy', 'ok']);
  const winner = results.findIndex(r => r.ok), loser = inputs[1 - winner];
  assert.equal(w.rows().length, 1);
  w.close();
  second.close();
  const next = w.connect();
  assert.equal((await next.service.startTalk(loser)).code, 'busy');
  next.db.prepare("UPDATE operations SET status = 'cancelled' WHERE job_id = ?").run(inputs[winner].jobId);
  assert.equal((await next.service.startTalk(loser)).ok, true);
  assert.equal(next.rows().length, 2);
});

test('job lock waits across connections and a failed insert cannot acknowledge consent', async t => {
  const w = await setup(t), otherHost = w.connect().host, order = [];
  const first = w.host.withJobLock(jobId, async () => {
    order.push('in');
    await new Promise(resolve => setImmediate(resolve));
    order.push('out');
  });
  await Promise.all([first, otherHost.withJobLock(jobId, () => order.push('next'))]);
  assert.deepEqual(order, ['in', 'out', 'next']);
  w.db.exec("CREATE TRIGGER refuse_talk BEFORE INSERT ON buyer_talks BEGIN SELECT RAISE(ABORT, 'no'); END");
  assert.equal((await w.service.startTalk(w.input)).code, 'store');
  assert.deepEqual(w.rows(), []);
  assert.equal(w.ops.history(w.input.operationId).length, 1);
});

const LATER = ['session', 'admission', 'versions', 'chain', 'relay', 'buyerReceipt', 'sellerReceipt', 'buyerRecord', 'sellerRecord',
  'localCheckEnd', 'reverseCheckEnd', 'approvalEnd', 'delegationEnd', 'commandKeyEnd'];

// The store keeps the facts it is given. Whether they are proved is decided by the check that calls it.
function laterFacts({ authority, ...full }) {
  const { verifiedListing, ...parties } = authority;
  assert.ok(verifiedListing);
  return { ...Object.fromEntries(LATER.map(name => [name, full[name] ?? { test: name }])), authority: parties };
}

test('the later facts are saved once, the same are accepted, others are refused, also after reopening', async t => {
  const w = await setup(t);
  assert.equal((await w.service.startTalk(w.input)).ok, true);
  const before = JSON.parse(w.rows()[0].talk), facts = laterFacts(w.full);
  for (const name of LATER) assert.equal(Object.hasOwn(before.binding, name), false, name);
  assert.throws(() => w.talks.saveChecks(jobId, facts), /talk store unavailable/, 'the job lock is required');
  const save = (talks, value) => talks.withJobLock(jobId, () => talks.saveChecks(jobId, value));

  assert.equal((await save(w.talks, facts)).status, 'written');
  const [row] = w.rows(), saved = JSON.parse(row.talk);
  assert.equal(saved.revision, before.revision + 1);
  for (const name of LATER) assert.deepEqual(saved.binding[name], facts[name], name);
  assert.deepEqual({ ...saved, binding: null, revision: 0 }, { ...before, binding: null, revision: 0 });
  assert.equal((await save(w.talks, facts)).status, 'existing');
  assert.equal((await save(w.talks, { ...facts, localCheckEnd: 1 })).status, 'conflict');
  assert.deepEqual(w.rows(), [row]);

  w.close();
  const next = w.connect();
  assert.equal((await save(next.talks, facts)).status, 'existing');
  assert.equal((await save(next.talks, { ...facts, chain: 'other' })).status, 'conflict');
  assert.deepEqual(next.rows(), [row]);
});

test('missing or unknown facts, a stopped purchase or a failed outer step save none of them', async t => {
  const w = await setup(t);
  assert.equal((await w.service.startTalk(w.input)).ok, true);
  const before = w.rows(), facts = laterFacts(w.full);
  const save = value => w.talks.withJobLock(jobId, () => w.talks.saveChecks(jobId, value));
  for (const name of LATER) await assert.rejects(save({ ...facts, [name]: undefined }), /Incomplete talk checks/, name);
  await assert.rejects(save({ ...facts, capOs: '1' }), /Unknown talk checks/);
  await assert.rejects(save({ ...facts, authority: { ...facts.authority, buyer: undefined } }), /Incomplete talk checks/);
  w.control.stopped = true;
  await assert.rejects(save(facts), /talk store unavailable/);
  w.control.stopped = false;
  // The check's own transaction holds the write, so a failure after it takes the write back.
  await assert.rejects(w.talks.withJobLock(jobId, () => w.store.transaction(w.db, () => {
    assert.equal(w.talks.saveChecks(jobId, facts).status, 'written');
    throw new Error('the check failed');
  })), /the check failed/);
  assert.deepEqual(w.rows(), before);
  assert.equal((await save(facts)).status, 'written');
});

// A talk with a saved history, read through the same open store.
async function withHistory(t) {
  const w = await setup(t), { facts: { lifecycle } } = await savedJob();
  assert.equal((await w.service.startTalk(w.input)).ok, true);
  assert.equal((await w.talks.withJobLock(jobId, () => w.talks.lifecycle.create(lifecycle))).status, 'created');
  const put = (field, text) => w.db.prepare(`UPDATE buyer_talks SET ${field} = ? WHERE job_id = ?`).run(text, jobId);
  return { ...w, put, row: () => w.rows()[0], refused: () => assert.throws(() => w.talks.savedJob(jobId), /talk store unavailable/) };
}
// Another digit at the end of the first number or hash after `name`: one byte, still JSON, still in canonical form.
const oneByte = (text, name) => {
  const changed = text.replace(new RegExp(`("${name}":"?[0-9a-f]*)([0-9a-f])(?=[",}])`), (_, head, last) => head + (last === '1' ? '2' : '1'));
  assert.equal(changed.length, text.length);
  assert.equal([...changed].filter((letter, i) => letter !== text[i]).length, 1);
  return changed;
};

test('the same saved bytes are checked once in an open store, and again after a restart', { skip: !counts }, async t => {
  const w = await withHistory(t), first = counts.history, answer = w.talks.savedJob(jobId);
  for (let i = 0; i < 20; i++) assert.deepEqual(w.talks.savedJob(jobId), answer);
  assert.equal((await w.talks.withJobLock(jobId, facts => facts)).lifecycle.revision, answer.lifecycle.revision);
  assert.equal(counts.history, first, 'no new check of the same bytes');
  const next = w.connect();
  assert.deepEqual(next.talks.savedJob(jobId), answer);
  assert.equal(counts.history, first + 1, 'a new store starts with an empty memory');
  t.diagnostic('20 reads and one lock of the same bytes: 0 new history checks; after a restart: 1');
});

for (const [field, name] of [['lifecycle', 'channelId'],['lifecycle', 'timeoutMs'], ['talk', 'end'], ['talk', 'signBy']]) {
  test(`one changed byte in the saved ${field} (${name}) is checked anew and refused, and the good text is found again`, async t => {
    const w = await withHistory(t), good = w.row()[field], answer = w.talks.savedJob(jobId);
    for (let i = 0; i < 2; i++) {
      w.put(field, oneByte(good, name));
      w.refused();
      w.refused();
      w.put(field, good);
      assert.deepEqual(w.talks.savedJob(jobId), answer);
    }
    w.put(field, good.replace(':', ': '));
    w.refused();
    w.put(field, good);
    assert.deepEqual(w.talks.savedJob(jobId), answer);
  });
}

test('a failed check is not remembered: a store that saw the bad text first finds the good one', async t => {
  const w = await withHistory(t), good = w.row();
  w.put('lifecycle', oneByte(good.lifecycle, 'timeoutMs'));
  const next = w.connect();
  assert.throws(() => next.talks.savedJob(jobId), /talk store unavailable/);
  w.put('lifecycle', good.lifecycle);
  assert.deepEqual(next.talks.savedJob(jobId).lifecycle, JSON.parse(good.lifecycle));
});

test('a reader that changes its copy changes no later answer', async t => {
  const w = await withHistory(t), first = w.talks.savedJob(jobId), before = structuredClone(first);
  first.talk.limits.topPrice = '999';
  first.talk.binding.buyer = 'changed';
  first.lifecycle.session.status = 'changed';
  first.lifecycle.outbox.length = 0;
  assert.deepEqual(w.talks.savedJob(jobId), before);
  await w.talks.withJobLock(jobId, facts => { facts.talk.end = 1; facts.lifecycle.jobId = 'changed'; });
  assert.deepEqual(w.talks.savedJob(jobId), before);
});

test('the columns of the row are compared every time, also beside the same text', async t => {
  const w = await withHistory(t), { account_id, buyer: owner } = w.row(), answer = w.talks.savedJob(jobId);
  for (const [field, value, saved] of [['account_id', 'other', account_id], ['buyer', seller, owner], ['operation_id', w.prepare(other).operationId, w.input.operationId]]) {
    w.put(field, value);
    w.refused();
    w.put(field, saved);
    assert.deepEqual(w.talks.savedJob(jobId), answer);
  }
});

test('the seller\'s commitment is read as it was signed from the form the node answers in', async t => {
  const w = await setup(t), pins = { network: 'testnet', chainIdentity: block.genesisHash }, logicalAddress = finalityCommitmentAddress(jobId);
  w.close();
  w.control.commands = { sourceCapability: { pins } };
  const { host } = w.connect(), from = '0x' + 'ab'.repeat(32);
  const signed = signedTransaction(signedCreateContent({ ...pins, type: 'storageProgram', from, to: 'stor-' + 'c'.repeat(40), nonce: 3, timestamp: now,
    data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', metadata: { logicalAddress } }] }, { referenceBlock: 7 }), () => '0x' + 'd'.repeat(128));
  const answer = nodeTransactionAnswer(signed), input = { logicalAddress, transactionHash: signed.hash };
  assert.notDeepEqual(answer.content, signed.content);
  for (const given of [answer, signed]) {
    w.control.transaction = hash => (hash === signed.hash ? given : null);
    assert.deepEqual(await host.readCommitmentCreate(jobId, input), signed);
  }
  // Content that does not give the asked hash, another address and an unknown hash give nothing.
  w.control.transaction = () => ({ ...answer, content: { ...answer.content, nonce: '4' } });
  assert.equal(await host.readCommitmentCreate(jobId, input), null);
  w.control.transaction = () => answer;
  assert.equal(await host.readCommitmentCreate(jobId, { ...input, logicalAddress: finalityCommitmentAddress(other) }), null);
  assert.equal(await host.readCommitmentCreate(jobId, { ...input, transactionHash: 'e'.repeat(64) }), null);
});
