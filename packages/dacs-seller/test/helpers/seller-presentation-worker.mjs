// A second process over the same transport store. Signal the end of the unlocked look before waiting for SQLite.
import { once } from 'node:events';
import Database from 'better-sqlite3';
import { createRefusedMessageLimit } from '../../src/dacs/seller-presentation.mjs';

const [path, action, options] = process.argv.slice(2);
const input = JSON.parse(options);
const ready = async () => { process.send('ready'); await once(process, 'message'); };
const die = () => process.kill(process.pid, 'SIGKILL');

if (action === 'mint') {
  const { default: assert } = await import('node:assert/strict');
  const { custodyWorld } = await import('./delegated-custody-fixture.mjs');
  const { sellerSessionStore } = await import('../../src/dacs/seller-delegated-keys.mjs');
  const { sellerCapabilityStore } = await import('../../src/dacs/seller-delegated-capabilities.mjs');
  const w = await custodyWorld({ after() {} }, { dataDirectory: path });
  const { internals, hostLease } = w.custody;
  const store = sellerSessionStore(internals);
  const capabilities = sellerCapabilityStore({ ...internals, transaction: (work) => internals.transaction((tx) => {
    const answer = work(tx);
    if (input.cut === 'before') die();
    return answer;
  }) });
  const args = { ...input.mint, presentationBytes: Buffer.from(input.mint.presentationBytes), store, lease: hostLease };
  assert.equal(w.store.challenges.retained(args.nonce).state, 'issued');
  await ready();
  if (input.cut === 'conflict') assert.throws(() => capabilities.mintCapability(args), { code: 'seller_session_request_conflict' });
  else capabilities.mintCapability(args);
  die();
} else if (action === 'route') {
  const { contextWireWorld } = await import('./context-wire-world.mjs');
  const cleanup = [];
  const w = await contextWireWorld({ after: (fn) => cleanup.push(fn) }, { storeOptions: { path } });
  w.state.time = input.time;
  const actor = input.other ? w.other : w.buyer;
  const challenge = await w.sign({ actor });
  await ready();
  const issued = await w.post(challenge);
  process.send({ status: issued.status, error: issued.body.error });
  await once(process, 'message');
  const nonce = issued.body.sessionNonce ?? '0'.repeat(64);
  const answer = await w.post(await w.startContext({ actor, nonce }));
  process.send({ status: answer.status, holds: w.counts.holds.length, writes: w.counts.vetWrites });
  for (const fn of cleanup) await fn();
} else {
  const db = new Database(path);
  db.pragma('busy_timeout = 5000');
  if (action === 'refusal') {
    const { sellerSessionStore } = await import('../../src/dacs/seller-delegated-keys.mjs');
    const { createSellerChallengeLedger } = await import('../../src/dacs/seller-challenge-ledger.mjs');
    const transaction = (work) => db.transaction(work).immediate();
    const now = () => input.time;
    const store = sellerSessionStore({ db, now, transaction, registerSchema() {}, assertLease() {} });
    const ledger = createSellerChallengeLedger({ db, now, transaction, generation: 'test', ready: () => true, stopped: () => false,
      sessionState: () => null, admissionCounts: () => ({}) });
    ledger.attempt(input.attempt, (answer, handle) => {
      store.consumeUseOnAttempt(input.consume)(answer, handle);
      if (input.kill === 'before') die();
    });
    die();
  } else if (action === 'lock') {
    db.exec('BEGIN IMMEDIATE');
    await ready();
    db.exec('ROLLBACK');
  } else {
    let time = input.time;
    const transaction = (work) => {
      if (input.wait) process.send('waiting');
      return db.transaction(() => {
        time += input.advance ?? 0;
        const result = work();
        if (input.kill === 'before') die();
        return result;
      }).immediate();
    };
    const limit = createRefusedMessageLimit({ db, transaction, now: () => time });
    await ready();
    const results = [];
    for (let i = 0; i < input.count; i++) {
      try {
        const place = limit.enter(input.message);
        if (input.kill === 'after') die();
        place.answered(409);
        results.push('taken');
      } catch (error) { results.push(error.code); }
      if (input.count > 1) {
        process.send(results.at(-1));
        if (i + 1 < input.count) await once(process, 'message');
      }
    }
    if (input.count === 1) process.send(results);
  }
  db.close();
}
process.disconnect();
