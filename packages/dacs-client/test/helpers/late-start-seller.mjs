// One start of the seller in a process of its own, over the folders an earlier process left. The chain and the counts of every start are
// kept in files, so they outlive a killed seller. The parent sends one step at a time and waits for its reply.
import { twoSidedHostSource as hostSource } from '../../../dacs-seller/test/helpers/two-sided-own-run.mjs';
import '../../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import { once } from 'node:events';
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { deserialize, serialize } from 'node:v8';
import { useTP2 } from './next-profile.mjs';

useTP2();
const { approved } = await import('./approved-policy.mjs');
const directory = process.argv[2], file = (name) => join(directory, name);
const { now, policyDigest, railAuthority, sourceBinding } = deserialize(readFileSync(file('start')));
approved.push(policyDigest);
const { paidDelegatedHostWorld } = await import('../../../dacs-seller/test/helpers/delegated-host.mjs');
const { SWEEP_INTERVAL_MS } = await import('../../../dacs-seller/test/helpers/payment-expiry-world.mjs');

const record = (event) => appendFileSync(file('events'), JSON.stringify(event) + '\n');
let native, host, hidden = null;
function leave() {
  writeFileSync(file('next-chain'), serialize(native.retain()));
  renameSync(file('next-chain'), file('chain'));
  record({ counts: { evidenceSigned: native.counts.evidenceSignatures, walletSigned: native.counts.walletSignatures, sent: native.counts.walletBroadcasts, resent: native.counts.resends } });
}
const sweeps = [], { setInterval } = globalThis;
mock.method(globalThis, 'setInterval', (callback, ms, ...rest) => { if (ms === SWEEP_INTERVAL_MS) sweeps.push(callback); return setInterval(callback, ms, ...rest); });
const cleanups = [], t = { mock, after: (act) => cleanups.push(act) };
const steps = {
  clock: (at) => native.setClock(at),
  // The seller cannot read the transfer of `txHash`: from now on, or only once it has saved the payment. `kill` ends the process there.
  hide: (next) => { hidden = next; },
  pass: () => host.agent().newPaymentPass()(),
  sweep: async () => { await sweeps.at(-1)(); await host.agent().newPaymentPass()(); },
};
try {
  host = await paidDelegatedHostWorld(t, { hostSource, vettedContext: 'seller', deadlineSecAfterCommit: 3600, sourceBinding,
    capabilities: (built) => ({ ...built, railAuthority, maxStartsPerHour: 8 }),
    nativeOptions: { retained: deserialize(readFileSync(file('chain'))), walletNow: () => native?.clock() ?? now, policyDigest, vetMode: 'counterparty',
      onEvent: (name, detail) => { if (name === 'write') record({ write: detail.address }); }, startAt: now,
      directories: { data: file('data'), wallet: file('wallet') } } });
  native = host.native;
  native.setClock(now);
  native.node.script.transferRead = (hash, transfer) => {
    if (hidden?.txHash !== hash || (hidden.afterWork && !host.agent().durableSessionOf(hidden.jobId)?.nativeEvidenceWork)) return transfer;
    if (hidden.kill) {
      leave();
      process.kill(process.pid, 'SIGKILL');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    return null;
  };
  await host.agent().initialPaymentPass;
  process.send({ url: native.host().url });
  for (;;) {
    const [{ step, value }] = await once(process, 'message');
    if (step === 'close') break;
    await steps[step](value);
    process.send({ done: step });
  }
  leave();
} catch (error) {
  process.send({ refused: error.code ?? error.name, message: error.message });
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup();
  process.disconnect();
}
