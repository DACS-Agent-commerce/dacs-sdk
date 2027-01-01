import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Only this process reads the Phase 1 wire form. The shipped switch stays off.
await import('../../../test/wire/privateProfile.mjs');
const { BASE_REQUIREMENT, contentHash, requirementHash, sha256Hex, vetKey } = await import('@kynesyslabs/dacs');
const { api, world } = await import('./helpers/two-sided-service.mjs');
const { claimForAddress } = await import('../src/signatures.mjs');

const accountId = 'owner', secret = 'private-test-value';

// The real display, service, claim and handout. Only the wallet, its permit and the message signature are doubles.
function open(t, path, reopen = false) {
  const w = world(t, path, { reopen }), { party: seller, wallet, checks, protocol, options } = w, buyer = claimForAddress(wallet);
  Object.assign(checks, { requirementOf: () => BASE_REQUIREMENT, credentialsOf: () => ({ credentials: [], notGiven: [], judgedAt: w.time }) });
  const issue = options.challenges.issue;
  options.challenges.issue = input => ({ challengeId: issue(input), address: input.address, binding: input.binding, message: 'DACS Pay approval' });
  protocol.readNativePaymentLane = () => ({});
  api.bindPublicService(w.service, w.service);
  const sends = [], permits = [];
  const ports = {
    authorizePaidSend(request, limit) { permits.push({ request, limit }); return w.denied ? null : {}; },
    wallet: { async request(request) {
      if (request.method === 'sign') return { success: true, data: { signature: 'a'.repeat(128) } };
      sends.push({ request, status: w.get().status });
      throw new Error('connection lost');
    } },
  };
  function saveChecks({ id, terms: { protocol: { jobId, wireProfile } } }) {
    checks.currentProfile = wireProfile;
    const body = evaluatedParty => ({ jobId, evaluatedParty, overallDecision: 'pass', requirementHash: requirementHash(BASE_REQUIREMENT) });
    const keep = (key, value) => w.db.prepare('INSERT INTO directed_vet_rows VALUES (?, ?)').run(key, JSON.stringify(value));
    const own = body(seller), signature = { signer: buyer, value: secret };
    const operationId = 'vet-signature-' + sha256Hex('dacs-composite:v1:' + contentHash(own));
    keep(vetKey(buyer, jobId), { operationId, body: own, signature, receipt: { writer: buyer, contentHash: contentHash({ ...own, signature }) } });
    w.db.prepare('UPDATE operations SET vet_operation_id = ? WHERE id = ?').run(operationId, id);
    const copy = { ...body(buyer), signature: { signer: seller, value: secret } }, content = contentHash(copy), key = vetKey(seller, jobId) + '/copies', copyId = 'c'.repeat(64);
    keep(key, { proven: [{ id: copyId, content, receipt: { writer: seller, contentHash: content } }], unproven: [], notKept: [], leftOut: false });
    keep(key + '/' + copyId, copy);
  }
  function order() {
    const operation = w.seed('awaiting_approval');
    const listing = { title: 'Report', buyerRequirement: BASE_REQUIREMENT };
    w.ops.transition(operation.id, 'awaiting_approval', 'awaiting_approval', { event: 'saved', state: { protocol: { ...operation.state.protocol, listing } } });
    saveChecks(operation);
    return operation.id;
  }
  const show = id => w.service.status(accountId, id, undefined, 'display');
  const step = id => {
    const { operationId, jobId, step, revision, hash, expiresAt } = w.service.readApprovalPrompt(accountId, id);
    return { account: accountId, operationId, jobId, step, revision, hash, expiresAt };
  };
  return Object.assign(w, { sends, permits, order, show, step, saveChecks, send: input => w.service.sendApprovedStep(input, ports),
    events: (id, type) => w.ops.history(id).filter(e => e.type === type).length });
}

function file(t) {
  const path = mkdtempSync(join(tmpdir(), 'display-pay-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return join(path, 'purchase.sqlite');
}

test('one Pay from the real display is claimed, handed out and sent once, and a lost answer is never paid again', async t => {
  const path = file(t), w = open(t, path), id = w.order(), shown = w.show(id);
  assert.deepEqual([shown.versionMatch.state, shown.actions, shown.next], ['matched', ['review Pay'], 'Review Pay on the local page.']);
  assert.deepEqual([shown.buyerAboutSeller.result, shown.sellerAboutBuyer.result], ['passed', 'passed']);
  assert.equal(BigInt(shown.payment.principalOs) + BigInt(shown.payment.feeCapOs), BigInt(shown.payment.maximumDebitOs));
  const input = w.step(id);
  assert.deepEqual([input.step, input.hash], ['Pay', shown.review.hash]);
  await assert.rejects(w.send({ ...input, hash: 'd'.repeat(64) }), { code: 'binding_mismatch' });
  assert.equal(w.events(id, 'approval_step_claimed'), 0);

  await w.send(input);
  assert.equal(w.sends.length, 1);
  assert.equal(w.sends[0].status, 'payment_handoff');
  assert.deepEqual(w.permits.map(p => p.limit), [{ feeCeilingOs: shown.payment.feeCapOs }]);
  const [{ from, to, amount }] = w.sends[0].request.params.map(p => p.content);
  assert.deepEqual([from, to, amount], [shown.payment.payer, shown.payment.recipient, shown.payment.principalOs]);

  const again = open(t, path, true);
  again.checks.currentProfile = w.checks.currentProfile;
  again.request = w.request;
  for (const reader of [w, again]) {
    const after = reader.show(id);
    assert.deepEqual([after.payment.state, after.review, after.actions], ['possible', null, ['check status']]);
    assert.ok(after.next.includes(id));
    assert.match(after.next, /do not pay again/i);
    assert.equal(reader.service.readApprovalPrompt(accountId, id), null);
    await assert.rejects(reader.send(input), { code: 'challenge_replayed' });
    assert.equal(reader.events(id, 'approval_step_claimed'), 1);
    assert.equal(reader.events(id, 'payment_handoff'), 1);
  }
  assert.equal(w.sends.length + again.sends.length, 1);
});

test('a refused permit after the saved handout sends nothing and keeps the purchase held', async t => {
  const w = open(t, file(t)), id = w.order();
  w.denied = true;
  await assert.rejects(w.send(w.step(id)), { code: 'paid_send_not_authorized' });
  assert.equal(w.sends.length, 0);
  assert.equal(w.get().status, 'payment_handoff');
  const shown = w.show(id);
  assert.deepEqual([shown.payment.state, shown.actions], ['possible', ['check status']]);
  assert.ok(shown.next.includes(id));
});

test('Pay is not offered while one of the two checks has no pass with a receipt', async t => {
  const w = open(t, file(t)), id = w.order();
  w.db.prepare("DELETE FROM directed_vet_rows WHERE key LIKE '%/copies%'").run();
  const shown = w.show(id);
  assert.deepEqual([shown.review, shown.reason, shown.payment.state], [null, 'Vet pending', 'not started']);
  assert.equal(w.service.readApprovalPrompt(accountId, id), null);
});
