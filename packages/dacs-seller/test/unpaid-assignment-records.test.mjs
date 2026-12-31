import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentAssignments } from '../src/devnet-demo/unpaid-commitment.mjs';

const tx = 'a'.repeat(64), claim = { jobId: '01J8N4YV7YVYQ4DB7M8T000001', operationId: 'b'.repeat(64) };
const entry = [tx, claim];

function checker() {
  const agent = { settlementJob: () => claim.jobId };
  const db = { prepare: () => ({ get: hash => hash === tx ? claim : undefined }) };
  return { agent, ...paymentAssignments({ agent, db }) };
}

test('saved assignments have the exact unique pairs produced by the live map', () => {
  const { assignmentsKept } = checker();
  assert.ok(assignmentsKept(new Map([entry])));
  assert.ok(assignmentsKept([entry]));
  for (const saved of [[entry, entry], [[...entry, 'extra']], [[tx, { ...claim, settledJob: null }]], [[tx, null]], [null], {}]) {
    assert.equal(assignmentsKept(saved), false);
  }
});

test('the same assignment is checked against the current settlement every time', () => {
  const { agent, assignmentsKept } = checker();
  const live = new Map([entry]);
  assert.ok(assignmentsKept(live));
  agent.settlementJob = () => '01J8N4YV7YVYQ4DB7M8T000002';
  assert.equal(assignmentsKept([...live]), false);
});
