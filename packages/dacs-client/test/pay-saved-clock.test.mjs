import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';

const privateBuild = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateBuild);
const { contentHash } = await import('@kynesyslabs/dacs');
const { api, at, world } = await import('./helpers/two-sided-service.mjs');

const { AGREEMENT_CONTEXT_SOURCE } = await import('../src/dacs/agreement-context-consumer.mjs');
const { driveCompletedPublicPurchase } = await import('../src/drive-completed-public-purchase.mjs');
const file = t => {
  const dir = mkdtempSync(join(tmpdir(), 'pay-clock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'purchase.sqlite');
};
const count = w => w.db.prepare('SELECT count(*) n FROM write_coordinates').get().n;
const approval = w => w.db.prepare('SELECT approved_at FROM approvals WHERE operation_id=?').get(w.request.operationId)?.approved_at;

test('an approval given after the clock was set back still counts 15 minutes', async t => {
  let tick = 0;
  t.mock.method(performance, 'now', () => tick);
  const w = world(t, file(t));
  w.seed('awaiting_approval');
  const challengeId = await w.issue();
  w.time = at - 10000;
  tick = 5000;
  w.admission = 'unknown';
  const signed = { ...w.request, challengeId, signature: 'test' };
  const result = await w.service.approve(signed);
  assert.equal(result.refused, 'admission_unknown');
  assert.equal(Date.parse(approval(w)), at + 5000);
  tick += 899999;
  assert.equal(w.status().operation.status, 'approved');
  await assert.rejects(w.service.approve(signed), { code: 'invalid_state' });
  assert.equal(Date.parse(approval(w)), at + 5000);
  tick++;
  assert.equal(w.status().operation.status, 'expired');
  assert.equal(count(w), 0);
});

test('missing or unreadable approval stays held, and the same purchase can proceed when restored', async t => {
  for (const bad of [null, 'unreadable']) {
    const w = world(t, file(t));
    w.seed();
    const record = w.db.prepare('SELECT * FROM approvals').get();
    if (bad) w.db.prepare('UPDATE approvals SET approved_at=?').run(bad);
    else w.db.exec('DELETE FROM approvals');
    const result = await w.handout();
    assert.equal(result.payload, null);
    assert.equal(result.refused, 'payment_state_unknown');
    assert.equal(w.get().status, 'approved');
    assert.equal(count(w), 0);
    if (bad) w.db.prepare('UPDATE approvals SET approved_at=?').run(record.approved_at);
    else w.db.prepare('INSERT INTO approvals VALUES (?,?,?,?,?,?,?)').run(...Object.values(record));
    assert.ok((await w.handout()).payload);
  }
});

test('a payment starts only with 7 minutes left and a measured inclusion margin', async t => {
  t.mock.method(performance, 'now', () => 0);
  for (const left of [420000, 419999]) {
    const w = world(t, file(t));
    w.seed('approved', { end: at + left });
    const answer = await w.handout();
    if (left === 420000) {
      assert.ok(answer.payload);
      assert.equal(answer.payLeftMs, 240000);
    } else {
      assert.equal(answer.refused, 'payment_time_too_short');
      assert.equal(count(w), 0);
    }
  }
  const w = world(t, file(t));
  const service = api.createPurchaseService({ ...w.options, paymentInclusionMarginMs: undefined });
  w.seed();
  await assert.rejects(service.prepareHandoff(w.request), { code: 'payment_margin_unmeasured' });
  assert.equal(count(w), 0);
});

test('closing frees the unpaid places and the wallet in the same step, also when the process stops right after or right before it', async t => {
  const worker = fileURLToPath(new URL('./fixtures/pay-close-cut.mjs', import.meta.url));
  for (const point of ['before', 'after']) {
    const path = file(t), w = world(null, path);
    const { id } = w.seed();
    w.db.close();
    const child = spawnSync(process.execPath, ['--import', privateBuild, worker, path, id, point], { encoding: 'utf8' });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    const next = world(t, path, { reopen: true });
    next.request = next.requestFor(id);
    assert.equal(next.get().status, point === 'before' ? 'approved' : 'cancelled');
    if (point === 'before') {
      await assert.rejects(next.prepare(), { code: 'unpaid_purchase_account_limit' });
      await assert.rejects(next.prepare({ accountId: 'second' }), { code: 'unpaid_purchase_wallet_limit' });
    }
    assert.deepEqual(await next.service.closeBeforePayment(next.request), { closed: true });
    assert.equal(next.ops.history(id).filter(e => e.type === 'cancelled').length, 1);
    assert.equal(count(next), 0);
    assert.ok((await next.prepare()).created);
  }
});

test('a driver that comes back after the 15 minutes asks for no payment', async t => {
  for (const during of [false, true]) {
    const w = world(t, file(t)), row = w.seed(), { terms } = row;
    terms.protocol.agreementContext = AGREEMENT_CONTEXT_SOURCE;
    const digest = contentHash(terms);
    w.db.prepare('UPDATE operations SET terms=?, terms_hash=?').run(JSON.stringify(terms), digest);
    w.db.prepare('UPDATE approvals SET terms_hash=?').run(digest);
    const sellerOrigin = 'https://seller.example.org', calls = [];
    const purchaseService = { ...w.service, prepare: async () => ({ operation: w.get() }),
      protocolRecheck: () => assert.fail('unexpected recheck') };
    const input = { sellerOrigin, accountId: row.accountId, handoffTokenFor: () => w.request.token, purchaseService,
      protocolPurchases: { agreementContextCapabilityAvailable: true, observeReportedPayment: assert.fail },
      listing: { ...terms.listing, seller: terms.seller.claim, endpoint: sellerOrigin, provenance: { source: 'TEST' } },
      chain: { network: terms.network, pinnedIdentity: terms.domain.chainIdentity },
      wallet: { getPublicAccount: () => ({ address: w.wallet }), request: () => calls.push('wallet') },
      authorizePaidSend: () => calls.push('permit') };
    if (during) w.verify = () => { w.time = at + 900000; };
    else w.time = at + 900000;
    await assert.rejects(driveCompletedPublicPurchase(input), { code: during ? 'pay_time_over' : 'invalid_state' });
    assert.equal(w.get().status, 'expired');
    assert.deepEqual(calls, []);
    assert.equal(count(w), 0);
  }
});
