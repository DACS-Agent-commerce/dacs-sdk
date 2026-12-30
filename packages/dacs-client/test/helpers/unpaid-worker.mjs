import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeUnpaid, createProvenUnpaid, standingOf, walletFacts, walletFactsSync } from '../../src/dacs/unpaid-closing.mjs';
import { accountId, approved, claim, claimsKey, intentFor, reopen } from './unpaid-world.mjs';

const [, , dir, action, id] = process.argv;
const w = reopen(dir);
const { db, journal, now, ops, transaction } = w;

function close(id) {
  return closeUnpaid(w, { accountId, id, why: 'admission-ended', holds: () => true, journal, claimsKey, now });
}

async function checkEvidence({ path, row, signed, purchase, paid }, saved) {
  const buyer = purchase.terms.buyer.wallet;
  const options = { wallet: buyer, claimsKey: claimsKey(buyer), now: now() };
  const expected = { signed, claim: 'none' };
  assert.deepEqual(await journal.get(path), row);
  assert.deepEqual(walletFactsSync(journal, options), expected);
  assert.deepEqual(await walletFacts(journal, options), expected);
  assert.equal(createProvenUnpaid(w)(purchase), signed === 'none');
  assert.equal(standingOf(db, purchase.id, expected), signed === 'none' ? 'unpaid' : 'may-be-paid');
  assert.equal(close(paid.id).closed, false);
  assert.deepEqual(ops.get(accountId, paid.id), paid);
  if (saved && signed === 'none') {
    transaction(db, () => {
      assert.equal(close(purchase.id).closed, true);
      process.kill(process.pid, 'SIGKILL');
    });
  }
  assert.deepEqual(close(purchase.id), { closed: signed === 'none', facts: { handoff: 'none', ...expected } });
  assert.equal(close(purchase.id).closed, false);
  if (signed !== 'none') assert.deepEqual(ops.get(accountId, purchase.id), purchase);
  assert.deepEqual(await journal.get(path), row);
}

function compete({ id, role, order }) {
  const marker = join(dir, id);
  if (order === 'second') {
    db.exec('PRAGMA busy_timeout = 0');
    assert.throws(() => db.exec('BEGIN IMMEDIATE'), /locked/);
    db.exec('PRAGMA busy_timeout = 5000');
    writeFileSync(marker, 'waiting');
  }
  try {
    return transaction(db, () => {
      if (order === 'first') {
        process.send('locked');
        const wait = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync(marker)) Atomics.wait(wait, 0, 0, 1);
      }
      if (role === 'close') return close(id);
      w.handout(id);
      return 'saved';
    });
  } catch (error) {
    if (error.code === 'invalid_state') return error.code;
    throw error;
  }
}

if (action === 'race') {
  process.on('message', data => process.send(compete(data)));
  process.send('ready');
} else {
  const stop = () => process.kill(process.pid, 'SIGKILL');
  ops.joinTransition(operation => {
    if (operation.status === 'cancelled') {
      ops.appendEvent(operation.id, 'challenge_closed');
      if (action === 'before') stop();
    }
  });
  if (action === 'evidence') {
    const { previous, next } = JSON.parse(readFileSync(0, 'utf8'));
    if (previous) await checkEvidence(previous, false);
    if (next) {
      await journal.put(next.path, next.row);
      await checkEvidence(next, true);
    }
    stop();
  } else if (action === 'restart') {
    const first = close(id), retry = close(id);
    process.stdout.write(JSON.stringify({ first, retry }));
    db.close();
    journal.close();
  } else {
    switch (action) {
      case 'approval': transaction(db, () => approved(w)); break;
      case 'claim': await journal.put(claimsKey(ops.get(accountId, id).terms.buyer.wallet), { claims: [claim(1)] }); break;
      case 'transfer': case 'contradiction': {
        const row = JSON.parse(readFileSync(0, 'utf8'));
        await journal.put(intentFor(row), row);
        break;
      }
      case 'handout': w.handout(id); break;
      case 'settled': ops.transition(id, 'payment_handoff', 'settled_verified'); break;
      case 'before': case 'after': close(id); break;
      default: throw new Error('unknown action');
    }
    stop();
  }
}
