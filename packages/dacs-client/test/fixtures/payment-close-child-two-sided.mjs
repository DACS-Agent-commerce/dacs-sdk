// A second process over the files of a file-backed retained-native-lane-world-two-sided.mjs: it opens them, cancels one purchase through the
// real purchase service and prints the answer. `at` names a moment of that cancel: `closed` (the close is committed), `entered` (the
// source keeps the cancelled transfer), `checked` (inside the status transaction), `marked` (its event is written there) or `ended`
// (the status is committed). There the process kills itself, or, with `wait`, prints `at` and goes on once its input closes.
// Input: one JSON argument, `{ directory, wallet, operationId, chainNonce, at, wait }`.
import { BOUND_PIN_VERSION } from '../helpers/native-payment-relay.mjs'; // first: it installs the purchase-admission hook
import { StatementSync } from 'node:sqlite';
import '../helpers/wire-client-fixture.mjs';
import { closePayment, signedLane } from '../helpers/closing-relay.mjs';
import { installRetainedReadbackStandIns } from '../helpers/retained-native-readback-stand-ins.mjs';

const { directory, wallet, operationId, chainNonce, at, wait = false } = JSON.parse(process.argv[2]);
const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('../helpers/retained-native-lane-world-two-sided.mjs');
const reach = (moment) => { if (!wait && moment === at) process.kill(process.pid, 'SIGKILL'); };
const ends = [];
const w = await retainedLaneWorld({ after: (end) => ends.push(end) }, standIns, { existing: { directory, wallet: { address: wallet } }, fileBacked: true, pinVersion: BOUND_PIN_VERSION, ownRpc: false,
  signedLane: (question) => signedLane(w, question),
  closePayment: (question) => {
    const answer = closePayment(w, question, () => reach('closed'));
    if (question.step === 'finish') reach('checked');
    return answer;
  } });
w.chainNonce = chainNonce;
w.db.exec('PRAGMA busy_timeout = 10000');
const { run } = StatementSync.prototype;
StatementSync.prototype.run = function (...values) {
  const result = run.apply(this, values);
  if (values.includes('payment_close_checked')) reach('marked');
  return result;
};
w.ops.onTransition(() => reach('ended'));
const { put } = w.native.journal;
w.native.journal.put = async (key, value) => {
  await put(key, value);
  if (!key.startsWith('devnet/cancelled-payments/')) return;
  reach('entered');
  if (!wait) return;
  process.stdout.write(`${at}\n`);
  await new Promise((resolve) => { process.stdin.on('end', resolve).resume(); });
};
const { cancelled, message, operation } = await w.service.cancel({ accountId: w.accountId, operationId });
process.stdout.write(JSON.stringify({ cancelled, message, status: operation.status }));
for (const end of ends.reverse()) await end();
