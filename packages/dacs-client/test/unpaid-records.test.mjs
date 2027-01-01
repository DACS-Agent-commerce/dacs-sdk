import { writtenTransfers } from './helpers/unpaid-transport.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { closeUnpaid, createProvenUnpaid, standingOf, walletFacts, walletFactsSync } from '../src/dacs/unpaid-closing.mjs';
import { records, restartRecords } from './helpers/unpaid-records.mjs';
import { accountId, approved, buyer, claimsKey, intentFor, lane, laneFor, now, other as sender, signText, transfer, world } from './helpers/unpaid-world.mjs';

const options = { wallet: buyer, claimsKey: claimsKey(buyer), now: now() };
const worker = fileURLToPath(new URL('./helpers/unpaid-worker.mjs', import.meta.url));

function close(w, id, args = {}) {
  const { journal, claimsKey, now } = w;
  return closeUnpaid(w, { accountId, id, why: 'admission-ended', holds: () => true, journal, claimsKey, now, ...args });
}

async function transportStages(t, type) {
  const written = new Map();
  for (const [outcome, chainId] of [['observed', 0], ['broadcast-answered', null], ['failed', 17]]) {
    for (const [path, row] of await writtenTransfers(t, type, chainId, outcome)) {
      written.set(row.stage, structuredClone(row));
      const journal = { entriesSync: () => [[path, row]] };
      const read = () => walletFactsSync(journal, options).signed;
      const expected = type === 'storageProgram' || row.stage === 'observed' ? 'none' : 'present';
      assert.equal(row.signatureChainId, chainId ?? undefined);
      assert.equal(Object.hasOwn(row, 'signatureChainId'), chainId !== null);
      assert.equal(read(), expected, row.stage);
      if (chainId !== null) {
        delete row.signatureChainId;
        assert.equal(read(), 'unknown');
      }
      for (const id of [null, -0, -1, '17', 0.5, Number.MAX_SAFE_INTEGER + 1, 23]) {
        row.signatureChainId = id;
        assert.equal(read(), 'unknown');
      }
      if (chainId === null) delete row.signatureChainId;
      else row.signatureChainId = chainId;
      row.signedTransaction.signature.data = signText(sender, (chainId === null ? '' : `demos-tx:v1:${chainId}:`) + row.hash);
      assert.equal(read(), 'unknown');
    }
  }
  return written;
}

for (const storage of [false, true]) {
  test(`the ${storage ? 'storage' : 'native'} proof checks each part at every stage`, async t => {
    const w = world(t), op = approved(w), paid = approved(w);
    w.handout(paid.id);
    const handed = w.ops.get(accountId, paid.id);
    const history = w.ops.history(op.id), paidHistory = w.ops.history(paid.id);
    const senderLane = laneFor(transfer('pending', 'storageProgram', sender));
    let count = 0;
    for (const [label, row, signed] of records(storage)) {
      const path = storage ? (row.signedTransaction?.content?.from === sender ? senderLane : lane) : intentFor(row);
      const entriesSync = () => [[path, row]];
      const journal = { entriesSync, entries: entriesSync };
      const expected = { signed, claim: 'none' };
      assert.deepEqual(walletFactsSync(journal, options), expected, label);
      assert.deepEqual(await walletFacts(journal, options), expected, label);
      const proof = createProvenUnpaid({ ...w, journal });
      assert.equal(proof(op), signed === 'none', label);
      assert.equal(proof(handed), false, label);
      assert.equal(standingOf(w.db, op.id, expected), signed === 'none' ? 'unpaid' : 'may-be-paid', label);
      count++;
    }
    assert.deepEqual(w.ops.get(accountId, op.id), op);
    assert.deepEqual(w.ops.history(op.id), history);
    assert.deepEqual(w.ops.get(accountId, paid.id), handed);
    assert.deepEqual(w.ops.history(paid.id), paidHistory);
    t.diagnostic(`${count} matrix cases`);
  });

  test(`durable ${storage ? 'storage' : 'native'} transport records require complete agreeing evidence across restart`, async t => {
    const written = await transportStages(t, storage ? 'storageProgram' : 'native');
    const w = world(t), first = written.get('broadcast-started');
    const path = storage ? laneFor(first) : intentFor(first);
    const paid = approved(w);
    w.handout(paid.id);
    const handed = w.ops.get(accountId, paid.id);
    const history = w.ops.history(paid.id);
    let previous;
    function run(next) {
      const child = spawnSync(process.execPath, [worker, w.dir, 'evidence'], {
        encoding: 'utf8', input: JSON.stringify({ previous, next }),
      });
      assert.equal(child.signal, 'SIGKILL', `${previous?.label} / ${next?.label} ${child.stderr}`);
      if (previous) {
        const { purchase, row, signed, label } = previous;
        const saved = w.ops.get(accountId, purchase.id);
        const events = w.ops.history(purchase.id);
        if (signed === 'none') {
          assert.equal(saved.status, 'cancelled', label);
          assert.deepEqual(events.map(event => event.type), ['created', 'closed_unpaid', 'challenge_closed'], label);
        } else {
          assert.deepEqual(saved, purchase, label);
          assert.deepEqual(events, previous.history, label);
        }
        if (!next) assert.equal(close(w, purchase.id).closed, false, label);
        assert.deepEqual(w.ops.history(purchase.id), events, label);
        assert.deepEqual(w.ops.get(accountId, paid.id), handed, label);
        assert.deepEqual(w.ops.history(paid.id), history, label);
        if (!next) assert.deepEqual(w.journal.entriesSync(), [[path, row]], label);
      }
      previous = next;
    }
    let count = 0;
    const cases = w.transaction(w.db, () => Array.from(restartRecords(storage, written), entry => [...entry, approved(w)]));
    for (const [label, row, signed, purchase] of cases) {
      run({ label, path, row, signed, purchase, history: w.ops.history(purchase.id), paid: handed });
      if (signed === 'none') run();
      count++;
    }
    if (previous) run();
    assert.equal(count, 6);
    t.diagnostic(`${count} journal rows`);

    const row = structuredClone(written.get('broadcast-accepted')), purchase = approved(w);
    assert.equal(row.signatureChainId, 0);
    delete row.signatureChainId;
    run({ label: 'legacy numbered signature', path, row, signed: 'unknown', purchase, history: w.ops.history(purchase.id), paid: handed });
    run();
  });
}
