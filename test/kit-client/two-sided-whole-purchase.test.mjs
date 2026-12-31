// The seller owns main-thread state. Give each order its own process and module graph.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PASSPHRASE } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';
import test from 'node:test';

function forkPurchase(t, mode, ...args) {
  const directory = mkdtempSync(join(tmpdir(), 'purchase-fd-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture');
  writeFileSync(path, PASSPHRASE, { mode: 0o600 });
  const fd = openSync(path, 'r');
  let child;
  try {
    child = fork(new URL('./whole-purchase.mjs', import.meta.url), [mode, ...args], {
      ...((mode === 'counterparty' || args.length) && { execArgv: [...process.execArgv, '--import', new URL('./owner-switch.mjs', import.meta.url).href] }),
      stdio: ['ignore', 'inherit', 'inherit', fd, 'ipc'],
    });
  } finally { closeSync(fd); }
  return child;
}

for (const [mode, ...args] of [['ordinary'], ['counterparty'], ['ordinary', 'early']]) {
  const name = args.length ? 'ordinary whole purchase proves a network BEFORE activation'
    : `${mode === 'counterparty' ? 'two-sided' : 'ordinary'} whole purchase through the testnet buyer and delegated seller`;
  test(name, async t => {
    const child = forkPurchase(t, mode, ...args);
    let history;
    let refusal;
    let stops;
    child.on('message', (message) => {
      if (message.history) history = message.history;
      else if (message.stops) stops = message.stops;
      else if (message.failed) refusal = message.failed;
      else t.diagnostic(`passed ${message.passed}`);
    });
    const [exit] = await once(child, 'close');
    if (stops) {
      for (const line of stops) t.diagnostic(line);
      assert.equal(stops.length, 35, 'expected one status line per STOPS.tsv step 01..35');
    }
    if (refusal) assert.fail(refusal);
    assert.equal(exit, 0);
    assert.ok(stops, 'expected STOPS.tsv step summary');
    if (mode === 'ordinary') {
      const first = args.length ? 120248 : 120348;
      assert.deepEqual(history.executions, Array.from({ length: 8 }, (_, i) => first + i * 2));
      assert.equal(history.head, first + 15);
      assert.equal(history.head < 120348, args.length > 0);
      assert.equal(stops[33], '34 free slots: passed');
      assert.equal(stops[34], '35 completion: passed');
    }
  });
}

for (const access of ['listed', 'unlisted']) {
  test(`two-sided session with an independently ${access} buyer`, async t => {
    const child = forkPurchase(t, 'counterparty', access);
    let stops, refusal;
    child.on('message', message => {
      if (message.stops) stops = message.stops;
      if (message.failed) refusal = message.failed;
    });
    const [exit] = await once(child, 'close');
    assert.equal(stops[15], '16 order terms: passed');
    assert.ifError(refusal);
    assert.equal(exit, 0);
    assert.equal(stops[16], access === 'listed' ? '17 session: passed' : '17 session: not reached');
    assert.equal(stops[17], access === 'listed' ? '18 replies: passed' : '18 replies: not reached');
  });
}

for (const history of ['activated', 'early']) {
  const early = history === 'early';
  const name = early ? 'two-sided whole purchase proves a network BEFORE activation'
    : 'two-sided whole purchase at 120350 holds on receipt-not-final';
  test(name, async t => {
    // The early purchase is complete, with an interrupted payment step (36). The other one stops after both check records: neither is final.
    const child = forkPurchase(t, 'counterparty', history, ...(early ? ['36'] : []));
    const proofs = [];
    let stops, refusal;
    child.on('message', message => {
      if (message.proof) proofs.push(message.proof);
      if (message.stops) stops = message.stops;
      if (message.failed) refusal = message.failed;
    });
    const [exit] = await once(child, 'close');
    assert.ifError(refusal);
    assert.equal(exit, 0);
    assert.ok(proofs.length > 0);
    // The seller proves its own record first. In the complete purchase each side proves its own record and the other side's.
    // Without final results the seller doesn't come to the buyer's record.
    assert.deepEqual([proofs[0].direction, proofs[0].height], ['own', early ? '120250' : '120350']);
    assert.deepEqual([...new Set(proofs.map(({ direction, height }) => direction + ' ' + height))].sort(),
      early ? ['own 120250', 'own 120252', 'peer 120250', 'peer 120252'] : ['own 120350', 'own 120352', 'peer 120350']);
    for (const proof of proofs) {
      assert.deepEqual(proof, {
        direction: proof.direction, activation: 120348, height: proof.height,
        ...(early
          ? { checkpoint: 120246, state: 'stored', reason: 'verified' }
          : { checkpoint: 120346, state: 'unknown', reason: 'receipt-not-final', next: 'new-check' }),
      });
    }
    assert.equal(stops[16], '17 session: passed');
    assert.equal(stops[19], early ? '20 seller decides: passed' : '20 seller decides: stopped here receipt-not-final');
    if (early) {
      for (const line of ['22 buyer decides', '23 agreement', '29 approval', '30 native payment', '31 settlement evidence', '32 delivery',
        '33 chain readback', '34 free slots', '35 completion', '36 saved payment, step not recorded']) {
        assert.equal(stops[Number(line.slice(0, 2)) - 1], line + ': passed');
      }
      return;
    }
    assert.equal(stops[21], '22 buyer decides: not reached');
    assert.equal(stops[29], '30 native payment: not reached');
  });
}
