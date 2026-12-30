import assert from 'node:assert/strict';
import { readSellerSessionKey } from '../../packages/dacs-seller/src/cli/session-key.mjs';
import { sellerQuestion } from './whole-restart-context.mjs';

export async function reopen(world) {
  const { started, dataDirectory, config } = world;
  await started.close();
  const encryptionKey = await readSellerSessionKey({ dataDirectory, filePath: config.delegatedSessions.encryptionKeyPath });
  try {
    const next = await world.start({ delegatedSessions: { encryptionKey } });
    assert.ok(next.host.sessions);
    assert.notEqual(next.host, started.host);
    assert.notEqual(next.walletSession, started.walletSession);
    // paid-world's loopback transport keeps the original started object.
    // Keep the outside origin fixed while serving it from the fresh host.
    Object.assign(started, next);
  } finally { encryptionKey.fill(0); }
}

// Restart with the question outstanding. Deliver the actual buyer bytes to
// the new server before a context caller is listening, then restart again.
export async function restartSeller({ world, jobId, question, url, init, packet }) {
  // The simulator need not spend the answer window on CPU time opening the
  // host. Charge a tick per restart and check the original deadline throughout.
  const advance = world.clock.advance;
  world.clock.advance = () => {};
  try {
    await reopen(world);
    advance(10);
    assert.deepEqual(sellerQuestion(world, jobId), question);
    assert.ok(Date.now() < question.expiresAt);
    const response = await world.options.fetchImpl(url, { ...init, signal: new AbortController().signal });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { kind: 'none', jobId });
    const saved = sellerQuestion(world, jobId);
    assert.equal(saved.requestId, question.requestId);
    assert.deepEqual(saved.question, question.question);
    assert.equal(saved.expiresAt, question.expiresAt);
    assert.deepEqual(saved.answer, packet.answer);
    assert.equal(saved.taken, false);
    await reopen(world);
    advance(10);
    assert.deepEqual(sellerQuestion(world, jobId), saved);
  } finally { world.clock.advance = advance; }
}
