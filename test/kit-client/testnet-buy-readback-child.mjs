// Test-only child entry for the testnet buy command's `readback`: it runs the real `runTestnetBuy` in a new process over
// the argument list it is given, with a scripted TTY stdin that answers the one passphrase prompt from the
// `DACS_TESTNET_BUY_PASSPHRASE` environment variable. The result file, not this process's output, carries the record.
import { PassThrough } from 'node:stream';
import { runTestnetBuy } from '../../scripts/testnet-buy.mjs';

const passphrase = process.env.DACS_TESTNET_BUY_PASSPHRASE ?? '';
const stdin = new PassThrough();
stdin.isTTY = true;
stdin.setRawMode = (enabled) => { if (enabled) queueMicrotask(() => stdin.write(`${passphrase}\n`)); };
stdin.resume();
const stdout = { isTTY: true, write: (chunk) => process.stdout.write(chunk) };
const stderr = { isTTY: true, write: (chunk) => process.stderr.write(chunk) };

process.exitCode = await runTestnetBuy({
  argv: process.argv.slice(2),
  io: { stdin, stdout, stderr, now: Date.now },
  clock: { now: () => performance.now(), setTimer: (fire, ms) => setTimeout(fire, ms), clearTimer: (timer) => clearTimeout(timer) },
});
