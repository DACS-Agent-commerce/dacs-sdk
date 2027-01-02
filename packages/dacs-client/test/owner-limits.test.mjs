import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { OWNER_DAY_MS, openOwnerLimits, saveOwnerLimits, writeOf } from '../src/host/owner-limits.mjs';
import { isDacsProof } from '../src/wallet/node-signing-inputs.mjs';

const wallet = '0x' + 'ab'.repeat(32);

function world(t, limits = { dayOs: '1000', purchaseOs: '600', feeOs: '50' }) {
  const directory = mkdtempSync(join(tmpdir(), 'owner-limits-')), file = join(directory, 'limits.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let time = 1_800_000_000_000;
  if (limits) saveOwnerLimits({ file, wallet, ...limits });
  const open = () => {
    const opened = openOwnerLimits({ file, wallet, now: () => time });
    t.after(opened.close);
    return opened;
  };
  return { file, open, advance: ms => { time += ms; } };
}

test('a talk and a fixed price in two programs use one count', t => {
  const { open } = world(t), talk = open(), fixed = open();
  fixed.reserve({ operationId: 'fixed', amountOs: '500', feeOs: '10' });
  assert.deepEqual(talk.remaining('talk'), { dayRemainingOs: '490', purchaseRemainingOs: '600', remainingFeeOs: '50' });
  assert.throws(() => talk.reserve({ operationId: 'talk', amountOs: '481', feeOs: '10' }), { code: 'owner_limit_day' });
  talk.reserve({ operationId: 'talk', amountOs: '480', feeOs: '10' });
  assert.equal(fixed.remaining('fixed').dayRemainingOs, '510');
  assert.equal(fixed.remaining('third').dayRemainingOs, '0');
});

test('two processes contend for the same remaining day limit', { timeout: 30_000 }, async t => {
  const { file, open } = world(t);
  const moduleUrl = new URL('../src/host/owner-limits.mjs', import.meta.url).href;
  const script = `
    import { openOwnerLimits } from '${moduleUrl}';
    const [file, wallet, operationId] = process.argv.slice(1);
    const limits = openOwnerLimits({ file, wallet, now: () => 1_800_000_000_000 });
    process.once('message', () => {
      try {
        limits.reserve({ operationId, amountOs: '500', feeOs: '10' });
        process.send('reserved');
      } catch (error) {
        process.send(error.code);
      } finally {
        limits.close();
        process.disconnect();
      }
    });
    process.send('ready');
  `;
  const message = child => once(child, 'message').then(([value]) => value);
  const contenders = ['talk', 'fixed'].map(id => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, file, wallet, id],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const ready = message(child), closed = once(child, 'close');
    return { child, ready, closed };
  });
  // Release both children only after both have opened the same file.
  for (const { ready } of contenders) assert.equal(await ready, 'ready');
  const results = contenders.map(({ child }) => message(child));
  for (const { child } of contenders) child.send('reserve');
  assert.deepEqual((await Promise.all(results)).sort(), ['owner_limit_day', 'reserved']);
  for (const { closed } of contenders) assert.deepEqual(await closed, [0, null]);
  assert.equal(open().remaining('third').dayRemainingOs, '490');
});

test('one purchase counts its own fees, and its own payment only once', t => {
  const limits = world(t).open();
  limits.reserve({ operationId: 'one', writeKey: 'check', amountOs: '0', feeOs: '30' });
  assert.deepEqual(limits.remaining('one'), { dayRemainingOs: '970', purchaseRemainingOs: '570', remainingFeeOs: '20' });
  assert.throws(() => limits.reserve({ operationId: 'one', amountOs: '100', feeOs: '21' }), { code: 'owner_limit_fee' });
  assert.throws(() => limits.reserve({ operationId: 'one', amountOs: '551', feeOs: '20' }), { code: 'owner_limit_purchase' });
  limits.reserve({ operationId: 'one', amountOs: '550', feeOs: '20' });
  limits.reserve({ operationId: 'one', amountOs: '550', feeOs: '20' });
  assert.deepEqual(limits.remaining('one'), { dayRemainingOs: '970', purchaseRemainingOs: '570', remainingFeeOs: '20' });
  assert.equal(limits.remaining('two').dayRemainingOs, '400');
  limits.release('one');
  assert.equal(limits.remaining('two').dayRemainingOs, '970', 'the fee of the check was really paid');
});

test('the day limit frees after 24 hours, the purchase limit does not', t => {
  const { open, advance } = world(t), limits = open();
  limits.reserve({ operationId: 'one', writeKey: 'check', amountOs: '0', feeOs: '30' });
  advance(OWNER_DAY_MS - 1);
  assert.equal(limits.remaining('one').dayRemainingOs, '970');
  advance(1);
  assert.deepEqual(limits.remaining('one'), { dayRemainingOs: '1000', purchaseRemainingOs: '570', remainingFeeOs: '20' });
});

test('a missing or unreadable limit refuses', t => {
  const { file, open } = world(t, null);
  assert.throws(open, { code: 'owner_limits_missing' });
  assert.throws(() => saveOwnerLimits({ file, wallet, dayOs: '10', purchaseOs: '11', feeOs: '1' }), { code: 'owner_limits_invalid' });
  assert.throws(() => saveOwnerLimits({ file, wallet, dayOs: '10', purchaseOs: '10', feeOs: '0' }), { code: 'owner_limits_invalid' });
  assert.throws(open, { code: 'owner_limits_missing' });
  writeFileSync(file, 'no database, but long enough to be looked at as one', { mode: 0o600 });
  assert.throws(open, { code: 'owner_limits_unreadable' });
  rmSync(file);
  saveOwnerLimits({ file, wallet, dayOs: '10', purchaseOs: '10', feeOs: '1' });
  const limits = open();
  assert.throws(() => openOwnerLimits({ file, wallet: '0x' + 'cd'.repeat(32) }), { code: 'owner_limits_missing' });
  const db = new DatabaseSync(file);
  db.exec("UPDATE owner_limits SET day_os = 'much'");
  assert.throws(() => limits.remaining('one'), { code: 'owner_limits_unreadable' });
  assert.throws(() => limits.reserve({ operationId: 'one', amountOs: '1', feeOs: '1' }), { code: 'owner_limits_unreadable' });
  db.exec('DELETE FROM owner_limits');
  db.close();
  assert.throws(() => limits.remaining('one'), { code: 'owner_limits_missing' });
  chmodSync(file, 0o644);
  assert.throws(open, { code: 'owner_limits_unreadable' });
});

test('the count comes from the content that the wallet shows', () => {
  assert.deepEqual(writeOf({ content: { action: 'native DEM transfer', amountOs: '70', debit: { totalOs: '75' } } }),
    { writeKey: 'payment', amountOs: '70', feeOs: '5' });
  assert.deepEqual(writeOf({ content: { action: 'immutable DACS storage anchor CREATE', logicalAddress: 'a:b', debit: { totalOs: '5' } } }),
    { writeKey: 'create:a:b', amountOs: '0', feeOs: '5' });
  for (const content of [undefined, {}, { action: 'native DEM transfer', amountOs: '70', debit: { totalOs: '69' } }, { action: 'x', debit: { totalOs: '5' } }]) {
    assert.throws(() => writeOf({ content }), { code: 'owner_limits_unreadable' });
  }
});

test('the wallet signs the five texts of a price talk only while price talks are on, and no other text of these kinds', async () => {
  // This version ships with price talks off. Only the copy read under `?on` has them on.
  const off = "import { BUYER_TALKS } from '../dacs/negotiation-switch.mjs';";
  const hook = registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith('/node-signing-inputs.mjs?on')) return loaded;
    const source = Buffer.from(loaded.source).toString('utf8');
    assert.equal(source.split(off).length, 2);
    return { ...loaded, source: source.replace(off, 'const BUYER_TALKS = true;') };
  } });
  const { isDacsProof: withTalks } = await import('../src/wallet/node-signing-inputs.mjs?on');
  hook.deregister();
  const hash = 'a1'.repeat(32), relay = kind => `l2ps-im:v2:${kind}:0x${hash}:${hash}:dacs-p2-testnet:${hash}:1798243200000`;
  for (const kind of ['dacs-x-rfq-open', 'dacs-canonical-channel-message', 'dacs-channel-receipt']) {
    assert.deepEqual([withTalks(`${kind}:v1:${hash}`), isDacsProof(`${kind}:v1:${hash}`)], [true, false]);
    for (const text of [`${kind}:v1:${hash}0`, `${kind}:v2:${hash}`]) assert.deepEqual([withTalks(text), isDacsProof(text)], [false, false]);
  }
  for (const kind of ['register', 'history']) {
    assert.deepEqual([withTalks(relay(kind)), isDacsProof(relay(kind))], [true, false]);
    assert.deepEqual([withTalks(relay(kind) + ':1'), isDacsProof(relay(kind) + ':1')], [false, false]);
  }
  for (const text of [relay('send'), relay('register').replace('testnet', 'mainnet'), 'l2ps-settlement:' + hash, 'dacs-bundle:v1:' + hash]) {
    assert.deepEqual([withTalks(text), isDacsProof(text)], [false, false]);
  }
  // The proofs of an ordinary purchase do not depend on the switch.
  for (const text of [`dacs-agreement:v1:${hash}`, `dacs-evidence:v1:${hash}`]) assert.deepEqual([withTalks(text), isDacsProof(text)], [true, true]);
});

test('a saved address fee survives reopening and a retry replaces it only once', t => {
  const { open } = world(t), before = open();
  before.reserve({ operationId: 'old', writeKey: 'a:b', amountOs: '0', feeOs: '40' });
  before.reserve({ operationId: 'old', amountOs: '100', feeOs: '5' });
  before.close();
  const after = open();
  assert.equal(after.remaining('other').dayRemainingOs, '855');
  assert.equal(after.remaining('old').remainingFeeOs, '10');
  const write = writeOf({ content: { action: 'CREATE', logicalAddress: 'a:b', debit: { totalOs: '45' } } });
  after.reserve({ operationId: 'old', ...write });
  after.reserve({ operationId: 'old', ...write });
  assert.equal(after.remaining('other').dayRemainingOs, '850');
  after.release('old');
  assert.equal(after.remaining('other').dayRemainingOs, '955');
});

test('the same fee under the old and the new name counts once, and different fees stop', t => {
  const limits = world(t).open();
  const write = writeOf({ content: { action: 'CREATE', logicalAddress: 'a:b', debit: { totalOs: '20' } } });
  const old = feeOs => limits.reserve({ operationId: 'one', writeKey: 'a:b', amountOs: '0', feeOs });
  limits.reserve({ operationId: 'one', ...write });
  old('20');
  assert.equal(limits.remaining('one').remainingFeeOs, '10');
  limits.reserve({ operationId: 'one', ...write });
  assert.equal(limits.remaining('one').remainingFeeOs, '30');
  old('19');
  assert.throws(() => limits.reserve({ operationId: 'one', ...write }), { code: 'owner_limits_unreadable' });
  assert.equal(limits.remaining('one').remainingFeeOs, '11', 'both counts stay');
});

test('a write whose address is payment cannot replace or be released with the payment', t => {
  const limits = world(t).open();
  limits.reserve({ operationId: 'one', amountOs: '100', feeOs: '5' });
  const create = writeOf({ content: { action: 'CREATE', logicalAddress: 'payment', debit: { totalOs: '20' } } });
  assert.equal(create.writeKey, 'create:payment');
  limits.reserve({ operationId: 'one', ...create });
  assert.equal(limits.remaining('other').dayRemainingOs, '875');
  limits.release('one');
  assert.equal(limits.remaining('other').dayRemainingOs, '980');
});
