// The purchase command started through scripts/rig/testnet-buy.mjs: which profile, hash, RPC origin and seller configuration it
// accepts, and that a refusal leaves every file as it was. The node on this machine answers recorded replies. No other network, no funds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sha256Hex } from '@kynesyslabs/dacs/canonical';
import { activeRig } from '@kynesyslabs/dacs/rig';
import { makeEnrollment } from '../../scripts/rig/make-enrollment.mjs';
import { runRigTestnetBuy } from '../../scripts/rig/testnet-buy.mjs';
import { PASSPHRASE, addressOfFixture, keystoreDir } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';
import { fakeNode, signProfile } from '../rig/fake-node.mjs';
import replies from '../rig/node-replies-b4f11ef.json' with { type: 'json' };
import { SELLER } from './fixtures.mjs';
import { filesOf } from './state-files.mjs';

const SCRIPT = fileURLToPath(new URL('../../scripts/rig/testnet-buy.mjs', import.meta.url));
const POLICY = { use: 'live-testnet', purpose: 'approve purchase', challengeTtlMs: 300_000, handoffTtlMs: 900_000 };
const clock = { now: () => performance.now(), setTimer: setTimeout, clearTimer: clearTimeout };
const NO_EFFECT = { reads: [], spawned: 0, prompts: 0, stdout: '' };

async function setup(t) {
  const node = await fakeNode(t, {}, { replies }), { options, hash } = node, file = options.out;
  const root = await mkdtemp(join(tmpdir(), 'testnet-buy-launcher-'));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const variant = async (name, change) => {
    const path = join(node.dir, name), bytes = signProfile({ ...JSON.parse(await readFile(file, 'utf8')), ...change });
    await writeFile(path, bytes, { mode: 0o600 });
    return { file: path, bytes, hash: sha256Hex(bytes) };
  };
  const other = await variant('other.json', { policyOrigins: [...options.policyOrigins, 'http://127.0.0.1:8790'] });
  const policy = join(root, 'policy.json'), enrollment = join(root, 'enrollment.json'), sellerDataDir = join(root, 'seller'), keys = keystoreDir(t);
  await writeFile(policy, JSON.stringify({ ...POLICY, origin: options.policyOrigins[0] }), { mode: 0o600 });
  await makeEnrollment({ file, claim: SELLER.claim, out: enrollment }, { write() {} });
  await mkdir(sellerDataDir, { mode: 0o700 });
  const nameProfile = (named) => writeFileSync(join(sellerDataDir, 'seller.json'),
    JSON.stringify({ listener: { mode: 'proxy', host: '127.0.0.1' }, ...(named && { networkProfile: { kind: 'rig', file: named } }) }), { mode: 0o600 });
  nameProfile(file);

  // The seller's readiness answer; the child itself is scripted.
  const ready = createServer((request, response) => { response.writeHead(200).end('ready'); });
  await new Promise((resolve) => { ready.listen(0, '127.0.0.1', resolve); });
  t.after(() => { ready.closeAllConnections(); ready.close(); });
  const common = { 'state-dir': join(root, 'state'), rpc: `${options.rpc}/`, 'transport-authority': 'TEST-buyer', keystore: keys.file(),
    'buyer-address': await addressOfFixture(t), 'seller-enrollment-file': enrollment, 'purchase-policy': policy };
  const buyOnly = { 'seller-data-dir': sellerDataDir, 'directory-origin': options.directoryOrigins[0], 'listing-id': 'TEST-listing', 'listing-version': '1',
    'seller-claim': SELLER.claim, 'fee-ceiling-os': '18000000000' };

  /** One start of the launcher. `onWarning` runs after the profile was read and before the callback, `onPrompt` at the passphrase prompt. */
  async function run({ command = 'buy', profile = file, expected = hash, result = 'result.json', change = {}, onWarning, onPrompt } = {}) {
    const seen = { reads: [], spawned: 0, prompts: 0, stdout: '' }, resultPath = join(root, result);
    let errors = '';
    const stdin = new PassThrough();
    stdin.isTTY = true;
    stdin.setRawMode = (on) => { if (on) { seen.prompts++; onPrompt?.(); queueMicrotask(() => stdin.write(`${PASSPHRASE}\n`)); } };
    const io = { stdin, stdout: { isTTY: true, write: (text) => { seen.stdout += text; return true; } },
      stderr: { write: (text) => { errors += text; if (text.startsWith('WARNING rig mode')) onWarning?.(); return true; } }, now: Date.now };
    const fetchImpl = async (url, init) => {
      const { origin } = new URL(String(url));
      seen.reads.push({ origin, profile: activeRig()?.hash });
      if (origin !== options.rpc) throw new Error('TEST-directory-offline');
      return fetch(url, init);
    };
    const spawnImpl = () => {
      seen.spawned++;
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
      child.stdout.write(`listening: http://127.0.0.1:${ready.address().port}\npublic origin: ${options.sellerOrigins[0]}\n`);
      child.kill = () => { child.emit('exit', 0, null); return true; };
      return child;
    };
    const values = { ...common, ...(command === 'buy' && buyOnly), result: resultPath, ...change };
    const argv = ['--network-profile', profile, '--profile-sha256', expected, command, ...Object.entries(values).flatMap(([name, value]) => [`--${name}`, value])];
    const exit = await runRigTestnetBuy({ argv, io, clock, fetchImpl, spawnImpl });
    const record = await readFile(resultPath, 'utf8').then(JSON.parse, () => null);
    return { exit, seen, record, errors: errors.replace(/^WARNING rig mode .*\n/, '') };
  }
  /** The launcher refuses with `reason` and changes no file. */
  async function refuses(reason, options) {
    const before = [await filesOf(root), await filesOf(keys.dir)], { exit, seen, record, errors } = await run(options);
    assert.deepEqual([exit, errors, record], [2, `${reason}\n`, null]);
    assert.deepEqual(seen, NO_EFFECT);
    assert.deepEqual([await filesOf(root), await filesOf(keys.dir)], before);
  }
  return { file, hash, other, variant, options, root, common, nameProfile, run, refuses };
}

const ok = (step) => ({ step, outcome: 'ok' });
// The Directory of this world is offline, so each run stops at the Listing and has nothing to approve, sign or send.
const LISTING_UNREAD = [...['seller-start', 'seller-ready', 'seller-stop'].map(ok), { step: 'listing-verify', outcome: 'unknown', code: 'outbound_unavailable' }];

function assertRan(world, { exit, seen, record, errors }) {
  assert.equal(exit, 1, errors);
  assert.deepEqual(record.networkProfile, { kind: 'rig', hash: world.hash });
  assert.deepEqual(record.steps, LISTING_UNREAD);
  assert.deepEqual(record.transactions, []);
  assert.equal(seen.spawned, 1);
  const { rpc, directoryOrigins: [directory] } = world.options;
  for (const asked of [rpc, directory]) assert.ok(seen.reads.some(({ origin }) => origin === asked), asked);
  for (const read of seen.reads) assert.ok([rpc, directory].includes(read.origin) && read.profile === world.hash, JSON.stringify(read));
}

test('the right profile runs the driver inside its scope, and a repeat after the stop continues on the same state directory', async (t) => {
  const world = await setup(t);
  assertRan(world, await world.run());
  assert.equal(activeRig(), undefined);

  // The stopped run leaves its state directory. A start under another selection does not touch it, the same command goes on with it.
  await world.refuses('rig_profile_invalid (digest_mismatch)', { expected: world.other.hash, result: 'second.json' });
  await world.refuses('seller_config_invalid', { profile: world.other.file, expected: world.other.hash, result: 'second.json' });
  const repeat = await world.run({ result: 'second.json' });
  assertRan(world, repeat);
  assert.equal(repeat.seen.prompts, 1);
});

test('readback runs inside the profile, starts no seller and leaves the state directory as it was', async (t) => {
  const world = await setup(t), stateDir = world.common['state-dir'];
  await world.run();
  const before = await filesOf(stateDir);
  world.nameProfile(null);
  const { exit, seen, record } = await world.run({ command: 'readback', result: 'readback.json' });
  assert.equal(exit, 1);
  assert.deepEqual(record.networkProfile, { kind: 'rig', hash: world.hash });
  assert.deepEqual(record.steps.map(({ step }) => step), ['readback']);
  assert.equal(seen.spawned, 0);
  assert.deepEqual(await filesOf(stateDir), before);
});

test('a wrong hash, a missing profile and a missing operator key are refused before the driver starts', async (t) => {
  const world = await setup(t);
  for (const command of ['buy', 'readback']) {
    await world.refuses('rig_profile_invalid (digest_mismatch)', { command, expected: 'a'.repeat(64) });
    await world.refuses('rig_profile_invalid (file_unreadable)', { command, profile: join(world.root, 'absent.json') });
  }
  const operator = process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
  delete process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
  try { await world.refuses('rig_profile_invalid (operator_key_missing)'); } finally { process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = operator; }
});

test('a profile file that is replaced or removed between the start and the callback is refused', async (t) => {
  const world = await setup(t), original = await readFile(world.file);
  for (const command of ['buy', 'readback']) {
    await world.refuses('rig_profile_invalid (digest_mismatch)', { command, onWarning: () => writeFileSync(world.file, world.other.bytes) });
    await writeFile(world.file, original);
    await world.refuses('rig_profile_invalid (file_unreadable)', { command, onWarning: () => rmSync(world.file) });
    await writeFile(world.file, original, { mode: 0o600 });
  }
});

test('a seller whose configuration names no profile or another one is refused before the run and again before its process', async (t) => {
  const world = await setup(t);
  for (const named of [null, world.other.file]) {
    world.nameProfile(named);
    await world.refuses('seller_config_invalid');
  }
  world.nameProfile(world.file);
  const { exit, seen, record } = await world.run({ onPrompt: () => world.nameProfile(null) });
  assert.equal(exit, 1);
  assert.equal(seen.spawned, 0);
  assert.deepEqual(record.steps, [{ step: 'seller-start', outcome: 'refused', code: 'seller_config_invalid' }]);
});

test('the public testnet, mainnet and an RPC origin outside the profile are refused', async (t) => {
  const world = await setup(t), { chain } = JSON.parse(await readFile(world.file, 'utf8'));
  for (const rpc of ['https://rpc.example.com/', 'http://127.0.0.1:9/', world.options.rpc]) await world.refuses('rpc_not_in_profile', { change: { rpc } });
  const publicId = await world.variant('public.json', { chain: { ...chain, chainId: 1 }, signatureChainId: 1 });
  const mainnet = await world.variant('main.json', { chain: { ...chain, chainId: 'mainnet' } });
  for (const { file: profile, hash: expected } of [publicId, mainnet]) await world.refuses('rig_profile_invalid (chain_invalid)', { profile, expected });
});

test('the script prints its usage, and refuses a start without both profile arguments', async (t) => {
  const world = await setup(t), start = (...args) => promisify(execFile)(process.execPath, [SCRIPT, ...args]).then(({ stdout }) => [0, stdout], ({ code, stderr }) => [code, stderr]);
  const [helped, help] = await start('--help');
  assert.deepEqual([helped, help.startsWith('Usage:\n')], [0, true]);
  for (const args of [[], ['buy'], ['--network-profile', world.file, 'buy'], ['--network-profile', world.file, '--profile-sha256', 'short', 'buy']]) {
    const [exit, stderr] = await start(...args);
    assert.deepEqual([exit, stderr.includes('Usage:\n')], [2, true], args.join(' '));
  }
  const [exit, stderr] = await start('--network-profile', world.file, '--profile-sha256', world.other.hash, 'readback');
  assert.deepEqual([exit, stderr.includes('rig_profile_invalid (digest_mismatch)\n')], [2, true]);
});
