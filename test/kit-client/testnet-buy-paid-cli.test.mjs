import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { installPaidWorldSeams } from './paid-world-seams.mjs';

const seams = await installPaidWorldSeams({ mock });
const buyerUrl = new URL('../../scripts/testnet-buy/buyer.mjs', import.meta.url);
const stepsUrl = new URL('../../scripts/testnet-buy/steps.mjs', import.meta.url);
const real = await import(buyerUrl);
const steps = await import(stepsUrl);
const buyers = [], handoffs = [], purchases = [];
let world;
mock.module(buyerUrl, { namedExports: { ...real,
  async composeTestnetBuyer(options) {
    const buyer = observeBuyer(world, await real.composeTestnetBuyer(options));
    buyers.push(buyer);
    return buyer;
  },
  createInRunPassiveReadback(buyer) {
    handoffs.push(buyer);
    return countedPassive(world, real.createInRunPassiveReadback(buyer));
  },
} });
mock.module(stepsUrl, { namedExports: { ...steps, async runPurchase(options) {
  const result = await steps.runPurchase(options);
  purchases.push({ result, retained: options.buyer.soleRetainedPurchase() });
  return result;
} } });
const { createPaidWorld, assertPaidResult, assertPaymentOnly, observeBuyer, countedPassive } = await import('./paid-world.mjs');
const { runTestnetBuy } = await import('../../scripts/testnet-buy.mjs');
const admissionState = await import('../../packages/dacs-client/src/dacs/purchase-admission-state.mjs');

test('buy verifies delivery, writes one record, stops the seller and disarms the deadline', async (t) => {
  world = await createPaidWorld(t, { seams });
  assert.equal(admissionState.PURCHASE_ADMISSION, 'testnet-tp1');
  const record = await buy();
  assert.equal(buyers.length, 1);
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0], buyers[0]);
  assert.equal(purchases.length, 1);
  const { retained, result } = purchases[0];
  assertPaidResult(world, result);
  assert.equal(record.purchaseId, retained.operationId);
  assert.deepEqual(record.transactions, result.transactions);
  assertPaymentOnly(record.readback);
  assert.equal(record.seller.exitCode, 0);
  assert.equal(world.nativeSignatures.length, 1);
  assert.equal(world.clock.timers.size, 0);
  world.clock.advance(1_800_001);
  const before = snapshot();
  const preparedAt = Date.parse(JSON.parse(before.operations[0].terms).preparedAt);
  assert.equal(before.operations[0].status, 'settled_verified');
  assert.equal(before.operations.length, 1);
  assert.ok(before.journal.length > 0);

  await t.test('a restart after interruption during passive readback keeps one payment and the same journal', async () => {
    await restart('cut', preparedAt + 780_000, retained);
    assert.deepEqual(snapshot(), before);
    const result = await restart('admitted', preparedAt + 780_000, retained);
    assert.deepEqual(result.readback, record.readback);
    assert.deepEqual(snapshot(), before);
  });

  await t.test('restarted readback preserves the paid purchase and journal with admission held or enabled', async () => {
    for (const admission of ['held', 'admitted']) {
      const result = await restart(admission, preparedAt + 780_000, retained);
      assertPaymentOnly(result.readback);
      assert.deepEqual(snapshot(), before);
    }
  });

  await t.test('payment-only readback exits incomplete even for a settled purchase', async () => {
    const result = await restart('admitted', preparedAt + 780_000, retained);
    assert.deepEqual(result.steps.at(-1), { step: 'readback', outcome: 'incomplete', code: 'payment_only' });
    assertPaymentOnly(result.readback);
    assert.equal(result.stop.reason, 'none');
    assert.deepEqual(snapshot(), before);
  });

  await t.test('expired paid readback makes no token calls and records the recovery action', async () => {
    let calls = 0;
    const count = () => { calls++; };
    const rows = await steps.readbackPurchase({ ...retained, service: { verifyDeal: count, status: count },
      clock: { now: () => 1 }, tokenWindowEnd: 840_000 - 839_999 });
    assert.equal(calls, 0);
    assert.ok(rows.every((row) => row.result === 'incomplete'));
    const result = await restart('expired', preparedAt + 840_001, retained);
    assert.equal(result.steps.at(-1).outcome, 'incomplete');
    assert.ok(result.readback.every((row) => row.result === 'incomplete'));
    assert.equal(result.stop.action, 'readback_same_state_dir_before_new_buy');
    assert.deepEqual(snapshot(), before);
  });
});

function argumentsFor(command, result) {
  const { stateDir, rpcUrl, keystorePath, buyerAddress, transportAuthority, directoryOrigin, feeCeilingOs,
    paymentInclusionMarginMs, sellerEnrollmentFile, selection } = world.options;
  const values = { 'state-dir': stateDir, rpc: rpcUrl, 'transport-authority': transportAuthority, keystore: keystorePath,
    'buyer-address': buyerAddress, 'seller-enrollment-file': sellerEnrollmentFile, 'purchase-policy': join(world.root, 'policy.json'), result };
  if (command === 'buy') Object.assign(values, { 'seller-data-dir': world.dataDirectory, 'directory-origin': directoryOrigin,
    'listing-id': selection.listingId, 'listing-version': String(selection.version), 'seller-claim': selection.seller, 'fee-ceiling-os': feeCeilingOs,
    'payment-inclusion-margin-ms': String(paymentInclusionMarginMs) });
  return [command, ...Object.entries(values).flatMap(([name, value]) => ['--' + name, value])];
}

async function buy() {
  const { terminal, options, clock, started } = world;
  const { input, output } = terminal;
  const result = join(world.root, 'result.json');
  await writeFile(join(world.root, 'policy.json'), JSON.stringify(options.purchasePolicy), { mode: 0o600 });
  const signals = [];
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdout.write(`listening: ${started.host.url}\npublic origin: ${world.config.publicOrigin}\n`);
    child.kill = (signal) => {
      signals.push(signal);
      started.close().then(() => child.emit('exit', 0, null), () => child.emit('exit', 1, null));
      return true;
    };
    return child;
  };
  input.isTTY = output.isTTY = true;
  input.setRawMode = (enabled) => { if (enabled) queueMicrotask(() => terminal.send(options.passphrase)); };
  const errors = [];
  const io = { stdin: input, stdout: output, stderr: { write: (chunk) => errors.push(chunk) }, now: options.now };
  const exit = await runTestnetBuy({ argv: argumentsFor('buy', result), io, clock, fetchImpl: options.fetchImpl, spawnImpl });
  assert.deepEqual(errors, []);
  const record = JSON.parse(await readFile(result, 'utf8'));
  assert.equal(exit, 0, JSON.stringify(record.steps));
  assert.deepEqual(signals, ['SIGTERM']);
  return record;
}

function snapshot() {
  const rows = (name, query) => {
    const db = new DatabaseSync(join(world.options.stateDir, name), { readOnly: true });
    try { return db.prepare(query).all(); } finally { db.close(); }
  };
  return { operations: rows('purchases.sqlite', "SELECT * FROM operations WHERE kind = 'purchase'"),
    journal: rows('wallet-journal.sqlite', 'SELECT * FROM records ORDER BY seq'),
    signed: world.signatures.length, broadcasts: world.node.broadcasts.length, hashes: [...world.node.applied.keys()] };
}

let sequence = 0;
async function restart(mode, epoch, retained) {
  const result = join(world.root, `readback-${++sequence}.json`);
  const count = world.relay.requests.length;
  const file = (name) => fileURLToPath(new URL(name, import.meta.url));
  const env = { ...process.env, NODE_OPTIONS: '', NODE_EXTRA_CA_CERTS: world.caFile,
    DACS_TESTNET_BUY_PASSPHRASE: world.options.passphrase, DACS_TEST_EPOCH: String(epoch), DACS_TEST_RPC: world.relay.endpoint,
    DACS_TEST_ADMISSION: mode, DACS_TEST_HANDOFF_DIGEST: createHash('sha256').update(retained.token).digest('hex') };
  const args = ['--experimental-test-module-mocks', '--import', file('./paid-world-child-preload.mjs'),
    file('./testnet-buy-readback-child.mjs'), ...argumentsFor('readback', result)];
  const failure = await promisify(execFile)(process.execPath, args, { env, timeout: 60_000 }).then(() => null, (error) => error);
  if (mode === 'cut') {
    assert.equal(failure?.signal, 'SIGKILL', failure?.stderr);
    return;
  }
  assert.equal(failure?.code, 1, failure?.stderr);
  assert.match(failure.stdout, /passive readback checked/);
  const record = JSON.parse(await readFile(result, 'utf8'));
  assert.equal(record.purchaseId, retained.operationId);
  const reads = world.relay.requests.slice(count).filter(({ body }) => body?.includes(world.node.broadcasts.find((tx) => tx.content.type === 'native').hash));
  assert.equal(reads.length > 0, mode !== 'expired');
  return record;
}
