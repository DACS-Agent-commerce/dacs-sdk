// The private two-sided command: which networks it refuses and when, what an ordinary build answers, and what it adds to the driver:
// a running seller, the own list, the stop, the go-on and the step times. The node, the buyer and the release values are simulated.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { mock, test } from 'node:test';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { fakeNode } from '../rig/fake-node.mjs';
import { SELLER } from './fixtures.mjs';

const moduleUrl = (name) => new URL(`../../scripts/testnet-buy/${name}.mjs`, import.meta.url).href;
const realBuyer = await import(moduleUrl('buyer')), realSteps = await import(moduleUrl('steps')), realTwoSided = await import(moduleUrl('two-sided'));
const cells = {};
mock.module(moduleUrl('buyer'), { namedExports: { ...realBuyer, composeTestnetBuyer: async (options) => cells.buyer(options),
  readSellerEnrollment: async () => ({ entriesFor: () => [{}] }), createInRunPassiveReadback: () => ({}) } });
mock.module(moduleUrl('steps'), { namedExports: { ...realSteps, runPurchase: async (options) => cells.runPurchase(options) } });
mock.module(moduleUrl('two-sided'), { namedExports: { ...realTwoSided, privateBuyerRelease: (options) => (cells.release ?? realTwoSided.privateBuyerRelease)(options) } });
const { runPrivateBuy } = await import('../../scripts/private-buy.mjs');

const NAME = 'TEST-own-net', clock = { now: () => performance.now(), setTimer: setTimeout, clearTimer: clearTimeout };

function terminal(answer) {
  const written = [], errors = [], stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = (on) => { if (on) queueMicrotask(() => stdin.write('TEST-passphrase\n')); };
  const stdout = { isTTY: true, write(text) {
    written.push(text);
    const [, asked] = /Type (APPROVE [0-9a-f]{64})/.exec(text) ?? [];
    if (asked) queueMicrotask(() => stdin.write(`${answer ?? asked}\n`));
  } };
  return { io: { stdin, stdout, stderr: { isTTY: true, write: (text) => errors.push(text) } }, written: () => written.join(''), errors: () => errors.join('') };
}

async function world(t) {
  const ready = createServer((request, response) => response.writeHead(request.headers.host === '127.0.0.1:8787' ? 200 : 421).end());
  await new Promise((resolve) => ready.listen(0, '127.0.0.1', resolve));
  t.after(() => { ready.closeAllConnections(); ready.close(); });
  const node = await fakeNode(t), { dir } = node;
  await mkdir(join(dir, 'seller'), { mode: 0o700 });
  await writeFile(join(dir, 'seller', 'seller.json'), JSON.stringify({ listener: { mode: 'proxy', host: '127.0.0.1' }, networkProfile: { kind: 'rig', file: node.options.out } }), { mode: 0o600 });
  await writeFile(join(dir, 'policy.json'), JSON.stringify({ use: 'live-testnet', origin: 'http://127.0.0.1:8789', purpose: 'approve purchase', challengeTtlMs: 300_000, handoffTtlMs: 900_000 }), { mode: 0o600 });
  const network = { 'network-profile': node.options.out, network: NAME, genesis: node.chain.genesisHash, chain: '7' };
  const buy = { ...network, 'clock-uncertainty-ms': '20', 'max-future-skew-ms': '1000', 'seller-origin': 'http://127.0.0.1:8787',
    'seller-listening': `http://127.0.0.1:${ready.address().port}`, 'state-dir': join(dir, 'state'), 'seller-data-dir': join(dir, 'seller'), rpc: node.options.rpc,
    'transport-authority': 'TEST-authority', keystore: join(dir, 'keystore.json'), 'buyer-address': 'TEST-buyer', 'directory-origin': 'http://127.0.0.1:8788',
    'listing-id': 'TEST-listing', 'listing-version': '1', 'seller-claim': SELLER.claim, 'seller-enrollment-file': join(dir, 'enrollment.json'),
    'fee-ceiling-os': '18000000000', 'payment-inclusion-margin-ms': '180000', 'purchase-policy': join(dir, 'policy.json'), result: join(dir, 'result.json') };
  const run = async (command, values, answer) => {
    const screen = terminal(answer), argv = [command, ...Object.entries(values).flatMap(([name, value]) => [`--${name}`, value])];
    const exitCode = await runPrivateBuy({ argv, io: { ...screen.io, now: Date.now }, clock, fetchImpl: async () => { throw new Error('TEST-no-network'); },
      spawnImpl: () => { throw new Error('TEST-no-process'); } });
    return { exitCode, errors: screen.errors(), written: screen.written() };
  };
  return { dir, network, buy, run, times: `${join(dir, 'state')}.times.jsonl`, record: async () => JSON.parse(await readFile(buy.result, 'utf8')) };
}

test('every network but the told private one is refused by name, genesis, chain number and node before anything opens', async (t) => {
  const w = await world(t);
  cells.release = () => assert.fail('the values of the build are read only after the network checks');
  const refused = async (change, code) => {
    for (const [command, values] of [['buy', w.buy], ['readback', { ...w.network, 'state-dir': w.buy['state-dir'], rpc: w.buy.rpc }]]) {
      const { exitCode, errors } = await w.run(command, { ...values, ...change });
      assert.equal(exitCode, 2, JSON.stringify(change));
      assert.ok(errors.startsWith(`${code}:`) || errors.includes(`\n${code}:`), `${JSON.stringify(change)} ${errors}`);
    }
  };
  for (const network of ['mainnet', 'demos-mainnet', 'main', 'Production', 'testnet', 'demos-testnet', 'public-net', 'a b']) await refused({ network }, 'private_network_refused');
  await refused({ genesis: TP1_APPROVED_IDENTITY_RECORD.chainIdentity }, 'private_network_refused');
  await refused({ genesis: 'ab' }, 'private_network_refused');
  await refused({ chain: '1' }, 'private_network_refused');
  await refused({ chain: '8' }, 'private_network_mismatch');
  await refused({ genesis: 'a'.repeat(64) }, 'private_network_mismatch');
  await refused({ rpc: 'https://node.example.com/' }, 'private_network_mismatch');
  await refused({ 'network-profile': join(w.dir, 'missing.json') }, 'rig_profile_invalid');
  assert.equal(existsSync(w.buy['state-dir']) || existsSync(w.buy.result) || existsSync(w.times), false);
});

test('an ordinary build has no two-sided values: the buyer and the seller refuse and start nothing', async (t) => {
  const w = await world(t);
  cells.release = null;
  const buy = await w.run('buy', w.buy);
  assert.equal(buy.exitCode, 2);
  assert.match(buy.errors, /two_sided_release_missing/);
  const seller = await w.run('seller', { ...w.network, 'seller-data-dir': w.buy['seller-data-dir'], 'log-dir': w.dir });
  assert.equal(seller.exitCode, 2);
  assert.match(seller.errors, /two_sided_mode_off/);
  assert.equal(existsSync(w.buy['state-dir']) || existsSync(w.buy.result) || existsSync(join(w.dir, 'seller-stderr.log')), false);
});

test('a buy uses the running seller, lists it after a typed approval, stops after the step and saves the time of each step', async (t) => {
  const w = await world(t), listed = [], seen = { closed: 0, runs: 0 };
  cells.release = (options) => ({ TEST: 'release', ...options });
  cells.buyer = (options) => {
    seen.twoSided = options.twoSided;
    return { accountId: 'local:TEST-buyer', walletAddress: 'TEST-buyer', readTransactionFees: async () => 2_000_000_000n, registerVerifiedSeller() {},
      verifier: { verify: async () => ({ transactable: true, listingId: 'TEST-listing', version: 1, seller: SELLER.claim, price: { amountOs: '16000000000' } }) },
      ownList: { read: () => listed, add: (party) => { listed.push({ party }); } }, async close() { seen.closed += 1; } };
  };
  cells.runPurchase = async ({ record, latch, selection }) => {
    seen.runs += 1;
    seen.endpoint = selection.publicEndpoint;
    record.step('prepare', 'ok');
    seen.stopped = [latch.stopped()];
    record.step('agreement-begin-request', 'ok');
    seen.stopped.push(latch.stopped());
    record.stop = { reason: latch.reason() };
  };
  const refused = await w.run('buy', w.buy, 'no');
  assert.equal(refused.exitCode, 1);
  assert.equal((await w.record()).stop.code, 'seller_not_listed');
  assert.deepEqual([listed.length, seen.runs, seen.closed], [0, 0, 1]);

  const again = { ...w.buy, 'state-dir': join(w.dir, 'second'), result: join(w.dir, 'second.json'), 'stop-after': 'agreement-begin-request' };
  const { exitCode } = await w.run('buy', again);
  assert.equal(exitCode, 1);
  assert.deepEqual(listed, [{ party: SELLER.claim }]);
  assert.deepEqual(seen.stopped, [false, true]);
  assert.equal(seen.endpoint, 'http://127.0.0.1:8787');
  assert.deepEqual(seen.twoSided, { TEST: 'release', clockUncertaintyMs: 20, maxFutureSkewMs: 1000, vetFeeCeilingOs: '18000000000' });
  const record = JSON.parse(await readFile(again.result, 'utf8'));
  assert.equal(record.stop.reason, 'operator-interrupt');
  assert.equal(record.steps.some(({ step }) => step === 'seller-stop'), false, 'the seller runs on in its own terminal');
  const times = (await readFile(`${again['state-dir']}.times.jsonl`, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(times.map(({ step }) => step), ['seller-start', 'seller-ready', 'listing-verify', 'price-check', 'discovery-verify', 'prepare', 'agreement-begin-request']);
  assert.ok(times.every(({ ms }) => Number.isSafeInteger(ms) && ms >= 0));

  // A stop this purchase has passed would run on to a later step, and a new purchase must not add to an old time file.
  assert.match((await w.run('buy', { ...again, result: join(w.dir, 'third.json') })).errors, /^stop_step_passed|\nstop_step_passed/);
  assert.match((await w.run('buy', { ...again, 'stop-after': 'payment-approval' })).errors, /stop_step_unknown/);
  await writeFile(`${join(w.dir, 'fourth')}.times.jsonl`, '', { mode: 0o600 });
  assert.match((await w.run('buy', { ...again, 'state-dir': join(w.dir, 'fourth') })).errors, /step_times_exists/);
  assert.equal(seen.runs, 1);
});
