import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { at, world } from './helpers/two-sided-service.mjs';

function open(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ordinary-payment-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'orders.sqlite');
  const w = world(t, file, { single: true, released: true });
  const reopen = () => {
    const next = world(t, file, { single: true, released: true, reopen: true });
    next.request = next.requestFor(w.request.operationId);
    return next;
  };
  return { w, reopen };
}

test('the ordinary approval deadline follows the phase zero host clock even with a vet service', async t => {
  t.mock.method(performance, 'now', () => 0);
  const { w } = open(t);
  w.time = at + 100000;
  w.clock();
  w.time = at;
  const { operation } = await w.prepare();
  assert.equal(operation.terms.protocol.partyCheck, undefined);
  assert.equal(Date.parse(operation.expiresAt), at + 1800000);
  assert.equal(operation.expiresAt, operation.terms.approvalExpiresAt);
  assert.equal((await w.prepare()).operation.id, operation.id);
});

test('the ordinary one-time handoff saves only phase zero state and returns no private time', async t => {
  const { w, reopen } = open(t);
  const row = w.seed();
  w.time = at + 900000;
  const result = await w.handout();
  assert.ok(result.payload);
  assert.equal(Object.hasOwn(result, 'payLeftMs'), false);
  assert.deepEqual(w.get().state.protocol, row.state.protocol);
  for (const service of [w, reopen()]) {
    const repeated = await service.handout();
    assert.equal(repeated.payload, null);
    assert.equal(repeated.refused, 'native_payment_already_issued');
    assert.equal(service.ops.history(row.id).filter(e => e.type === 'payment_handoff').length, 1);
    assert.equal(service.coordinates.get(row.id).handoffs, 1);
  }
  const next = w.seed('awaiting_approval');
  assert.equal(w.coordinates.get(next.id), null);
});
