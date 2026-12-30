import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { DACS_SELLER_SESSION_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { reopen } from './whole-restart-seller.mjs';

// Keep the first poll off the wire. The seller can finish its own write, but
// there is no question in the replies store yet and no answer it could take.
export async function restartWritten({ world, service, auth, jobId, restartBuyer, writtenOnce }) {
  const forward = world.options.fetchImpl;
  const lost = new Promise(() => {});
  let poll, disconnected = false;
  globalThis.__dacsTestnetBuyFetchImpl = async (url, init) => {
    if (disconnected) return lost;
    if (new URL(url).pathname === paths.replies) {
      poll ??= Buffer.from(init.body);
      return lost;
    }
    const response = await forward(url, init);
    return disconnected ? lost : response;
  };
  const old = service.agreementContextAccept(auth).then(() => assert.fail('context finished without a poll'));
  const file = join(world.dataDirectory, 'transport', 'transport.sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  const read = db => JSON.parse(db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?')
    .get(jobId)?.record ?? 'null')?.sellerDecision?.row;
  let saved;
  try {
    const timeout = AbortSignal.timeout(60_000);
    while (!poll || !(saved = read(db))?.receipt) {
      await Promise.race([old, delay(10, undefined, { signal: timeout })]);
    }
    disconnected = true;
    assert.equal(JSON.parse(poll).answer, null);
    assert.equal(db.prepare('SELECT 1 FROM seller_replies WHERE jobId = ?').get(jobId), undefined);
    const tx = writtenOnce(world, 'CompositeVerificationRecord');
    assert.equal(saved.body.jobId, jobId);
    assert.equal(saved.signature.signer, world.signer.claim);
    assert.equal(saved.receipt.state, 'finalized');
    assert.equal(saved.receipt.transactionRef.value, tx.hash);
    assert.deepEqual({ ...saved.body, signature: saved.signature }, tx.content.data[1].data);
  } finally { db.close(); }
  const check = () => {
    const fresh = new DatabaseSync(file, { readOnly: true });
    try { assert.deepEqual(read(fresh), saved); } finally { fresh.close(); }
  };
  const advance = world.clock.advance;
  world.clock.advance = () => {};
  try { await reopen(world); } finally { world.clock.advance = advance; }
  advance(10);
  check();
  globalThis.__dacsTestnetBuyFetchImpl = forward;
  await restartBuyer();
  writtenOnce(world, 'CompositeVerificationRecord');
  return check;
}
