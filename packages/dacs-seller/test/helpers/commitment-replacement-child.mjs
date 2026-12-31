// Unshipped test child: a seller of commitment-replacement-world.mjs over the durable journals in the directory of the first argument,
// whose clock stands at the second. It publishes the order's replacement and, by the third argument,
// - kills itself with SIGKILL at that point of the world; a request that ends before the point exits with code 3; or
// - `retry`: answers the request according to the fourth argument and reports the result.
// - `race`: says `asked` to its parent while its approval is open, goes on at the answer, says how its request ended and exits.
import { once } from 'node:events';
import { durableJournals, replacementWorld } from './commitment-replacement-world.mjs';

// A fifth argument `recorded` opens the world with its recorded approvals, `policy` as a seller in policy mode, `counterparty` as a two-sided one.
const [directory, time, mode, stop, kind] = process.argv.slice(2);
const { journals, close } = await durableJournals(directory, 'open');
const w = await replacementWorld({ journals, directory, time: Number(time), recorded: kind === 'recorded', policy: kind === 'policy', vetMode: kind === 'counterparty' ? kind : undefined, stop: () => { process.kill(process.pid, 'SIGKILL'); } });
if (stop) {
  const refusal = { success: false, error: { code: stop } };
  if (stop === 'wallet-refused') w.controls.request = async () => refusal;
  else if (stop === 'signature-domain-changed') {
    let reads = 0;
    w.controls.readNetworkInfo = async () => ({ chainId: 42, forks: {
      osDenomination: { activated: true }, signatureDomain: { activated: ++reads > 1, activationHeight: 1 },
    } });
  } else if (stop === 'nonce-lane-changed') w.controls.approval = async () => { w.use(1); };
  else w.controls.approvalAnswer = refusal;
}
if (mode === 'race') {
  const approve = w.controls.approval;
  w.controls.approval = async () => {
    const answer = once(process, 'message');
    process.send('asked');
    await answer;
    await approve();
  };
} else if (mode !== 'retry') w.cut(mode);
const outcome = await w.publish().then(({ status }) => status, ({ code, message }) => code ?? message);
close();
if (mode !== 'race' && mode !== 'retry') {
  process.stderr.write(`the request ended without reaching '${mode}': ${outcome}\n`);
  process.exit(3);
}
process.send(outcome, () => process.disconnect());
