#!/usr/bin/env node
// The step-by-step two-sided purchase, for one private test network only: `seller` runs the packaged seller in this terminal, `buy` starts
// or goes on with the purchase and can stop after a named step, `readback` reads it again. The purchase itself is `testnet-buy.mjs`: same
// steps, approvals, wallet and payment. This file adds the network check before it, the two-sided values of a private build, the stop and
// the step times. It holds no key, asks for none and does nothing until a command is given.
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { sameCanonicalClaimIdentity } from '@kynesyslabs/dacs/identity';
import { assertPrivateChain, withRigProfile, withRigRecovery } from '@kynesyslabs/dacs/rig';
import { runTestnetBuy, RUN_REFUSAL_EXIT, RUN_USAGE_EXIT } from './testnet-buy.mjs';
import { readSavedPurchaseMeta } from './testnet-buy/resume.mjs';
import { attachSellerProcess, startSellerProcess } from './testnet-buy/seller-process.mjs';
import { STOP_STEPS, assertStopAhead, readStepTimes, stopAfterStep, timeSteps } from './testnet-buy/step-times.mjs';
import { privateBuyerRelease } from './testnet-buy/two-sided.mjs';

const NETWORK = ['network-profile', 'network', 'genesis', 'chain'];
const OWN_OPTIONS = { seller: [...NETWORK, 'seller-data-dir', 'log-dir'], readback: NETWORK,
  buy: [...NETWORK, 'clock-uncertainty-ms', 'max-future-skew-ms', 'seller-listening', 'seller-origin', 'stop-after'] };
const PUBLIC_NAMES = /main[-_.:]?net|^main$|production|public|^(demos[-_.:]?)?test[-_.:]?net$/i;
const USAGE = `Usage:
  private-buy.mjs seller   <network> --seller-data-dir <absolute dir> --log-dir <existing absolute dir>
  private-buy.mjs buy      <network> --clock-uncertainty-ms <n> --max-future-skew-ms <n> --seller-listening <http loopback URL>
                           --seller-origin <origin> [--stop-after <step>] <every option of testnet-buy.mjs buy>
  private-buy.mjs readback <network> <every option of testnet-buy.mjs readback>
  <network> is --network-profile <absolute file> --network <name> --genesis <64 hex> --chain <number>

The same buy command, with a new --result file, goes on after a stop. The time of each step is added to <state-dir>.times.jsonl.
Steps for --stop-after: ${STOP_STEPS.join(', ')}
`;
const refusal = (code, message, options) => Object.assign(new Error(message, options), { code });
const usage = (message) => refusal('cli_usage', message);

// Splits this command's own options from those `testnet-buy.mjs` reads and checks itself.
function parse(argv) {
  const [command, ...rest] = argv;
  if (!Object.hasOwn(OWN_OPTIONS, command ?? '')) throw usage('the command is seller, buy or readback');
  const values = Object.create(null), passed = [command];
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index], value = rest[index + 1], name = flag.slice(2);
    if (!flag.startsWith('--') || value === undefined || value.startsWith('--')) throw usage(`unexpected argument: ${flag}`);
    if (Object.hasOwn(values, name)) throw usage(`repeated option: ${flag}`);
    values[name] = value;
    if (OWN_OPTIONS[command].includes(name)) continue;
    if (command === 'seller') throw usage(`unknown option: ${flag}`);
    passed.push(flag, value);
  }
  for (const name of [...OWN_OPTIONS[command], ...(command === 'seller' ? [] : ['state-dir', 'rpc'])]) {
    if (name !== 'stop-after' && !values[name]) throw usage(`--${name} is required`);
  }
  for (const name of ['network-profile', 'seller-data-dir', 'log-dir', 'state-dir']) {
    if (values[name] !== undefined && !isAbsolute(values[name])) throw usage(`--${name} must be an absolute path`);
  }
  return { command, values, passed };
}

function wholeNumber(values, name) {
  const value = /^(0|[1-9][0-9]*)$/.test(values[name]) ? Number(values[name]) : NaN;
  if (!Number.isSafeInteger(value)) throw usage(`--${name} must be a whole number`);
  return value;
}

// What the person says about the network, checked before the profile file opens: a public name, genesis or chain number ends here.
function checkTold(values) {
  const chain = wholeNumber(values, 'chain');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(values.network) || PUBLIC_NAMES.test(values.network)) {
    throw refusal('private_network_refused', 'the network name is missing its private form or names a public network');
  }
  try { assertPrivateChain(values.genesis, chain); } catch (cause) { throw refusal('private_network_refused', 'the genesis or chain number is public or malformed', { cause }); }
  return chain;
}

// The signed profile must name exactly the network the person told, and the buyer's node must be one of its nodes.
function checkProfile(rig, values, chain) {
  const { chainId, genesisHash } = rig.chain, named = typeof chainId === 'string' && Number.isNaN(Number(chainId));
  if (genesisHash !== values.genesis || rig.signatureChainId !== chain || (named && chainId !== values.network)) {
    throw refusal('private_network_mismatch', 'the network profile names another network than --network, --genesis and --chain');
  }
  if (values.rpc !== undefined && !(URL.canParse(values.rpc) && rig.rpcOrigins.includes(new URL(values.rpc).origin))) {
    throw refusal('private_network_mismatch', '--rpc is not a node of the network profile');
  }
}

/** listSeller(...) puts the chosen seller on the buyer's own list after a typed APPROVE. A seller already on it is not asked again. */
export async function listSeller({ buyer, seller, approval, now }) {
  if (buyer.ownList.read(buyer.accountId)?.some(({ party }) => sameCanonicalClaimIdentity(party, seller))) return;
  if (!await approval.promptExact(canonicalize({ action: 'add-seller-to-own-list', seller }), 'You buy only from sellers on your own list. This signs and pays nothing.')) {
    throw refusal('seller_not_listed', 'the seller was not added to the own list');
  }
  buyer.ownList.add(seller, now());
}

// Everything a two-sided buy adds to the driver. The refusals here run before a wallet, a node or a file of the purchase opens.
function privateRunFor(values) {
  const twoSided = privateBuyerRelease({ clockUncertaintyMs: wholeNumber(values, 'clock-uncertainty-ms'),
    maxFutureSkewMs: wholeNumber(values, 'max-future-skew-ms'), vetFeeCeilingOs: values['fee-ceiling-os'] });
  const stateDir = values['state-dir'], stopAfter = values['stop-after'], path = `${stateDir}.times.jsonl`;
  if (!existsSync(stateDir) && existsSync(path)) throw refusal('step_times_exists', 'a step time file of an earlier purchase stands beside the new state directory');
  const times = readStepTimes(path);
  if (stopAfter !== undefined) assertStopAhead({ stopAfter, times, status: readSavedPurchaseMeta(stateDir)?.status ?? null });
  return Object.freeze({ twoSided, listSeller,
    attachSeller: ({ sellerDataDir, clock }) => attachSellerProcess({ sellerDataDir, clock, listening: values['seller-listening'], publicOrigin: values['seller-origin'] }),
    watch({ record, latch, clock, wallNow }) {
      const close = timeSteps({ record, path, clock, wallNow });
      if (stopAfter !== undefined) stopAfterStep({ record, latch, stopAfter });
      return close;
    } });
}

// The packaged seller in the foreground, with its own approvals and its own checks, until this terminal stops it.
async function runSeller({ values, output, clock, spawnImpl }) {
  const { KIT_TP1_VET_MODE } = await import('../packages/dacs-seller/src/host.mjs');
  if (KIT_TP1_VET_MODE !== 'counterparty') throw refusal('two_sided_mode_off', 'this build runs the seller for ordinary purchases only');
  const seller = await startSellerProcess({ sellerDataDir: values['seller-data-dir'], stateDir: values['log-dir'], spawnImpl, clock });
  output.write(`listening: ${seller.listening}\npublic origin: ${seller.publicOrigin}\nPress Ctrl-C to stop this seller.\n`);
  let stop;
  const asked = new Promise((resolve) => { stop = resolve; });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try { await Promise.race([asked, seller.ended()]); } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  const { exitCode, code } = await seller.stop();
  return exitCode === 0 && code === undefined ? 0 : RUN_REFUSAL_EXIT;
}

/**
 * runPrivateBuy({ argv, io, clock, fetchImpl, spawnImpl }) runs one command and resolves its exit code: 0 done, 1 refused or stopped,
 * 2 for wrong arguments or a refused network. A `buy` stopped by `--stop-after` resolves 1, as every buy that has not delivered.
 */
export async function runPrivateBuy({ argv, io = {}, clock, fetchImpl = globalThis.fetch, spawnImpl = spawn }) {
  const output = io.stdout ?? process.stdout, errorOutput = io.stderr ?? process.stderr;
  try {
    if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) { output.write(USAGE); return 0; }
    const { command, values, passed } = parse(argv);
    const chain = checkTold(values);
    // Reading back signs and sends nothing, so it may use a profile that is too old for a new purchase.
    const scope = command === 'readback' ? withRigRecovery : withRigProfile;
    return await scope(values['network-profile'], (rig) => {
      checkProfile(rig, values, chain);
      if (command === 'seller') return runSeller({ values, output, clock, spawnImpl });
      return runTestnetBuy({ argv: passed, io, clock, fetchImpl, spawnImpl, privateRun: command === 'buy' ? privateRunFor(values) : null });
    }, errorOutput);
  } catch (error) {
    // Only this file's own texts and the profile's fixed reasons are shown; any other error gives its code alone.
    const own = typeof error?.code === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(error.code) ? error.code : 'unknown_error';
    errorOutput.write(`${own}${/^(cli_usage|private_network_|two_sided_|step_|stop_step_|rig_profile_)/.test(own) ? `: ${error.message}` : ''}\n`);
    return RUN_USAGE_EXIT;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await runPrivateBuy({ argv: process.argv.slice(2), io: { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, now: Date.now },
    clock: { now: () => performance.now(), setTimer: (fire, ms) => setTimeout(fire, ms), clearTimer: (timer) => clearTimeout(timer) } });
}
