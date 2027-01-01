import { readFileSync, writeFileSync } from 'node:fs';
import { JOB } from './protocol-fixture.mjs';
import { railSteward } from './rail-authority-fixture.mjs';
import { loadRecoveryStart } from './seller-recovery-profile.mjs';

// The same start as the test that runs this process.
await loadRecoveryStart();
const { commitmentFixture } = await import('./commitment-fixture.mjs');
const { provenUnsignedAbsence } = await import('../../src/dacs/native-dem-delivery-consumer.mjs');

// `profile` and `binding` are what the caller's store keeps for the job: the saved purchase profile and the challenge's job binding.
const { directory, challenge, profile, binding, agreement, records, context, stop, vetMode = 'counterparty' } = JSON.parse(readFileSync(0, 'utf8'));
const f = await commitmentFixture({ after() {} }, { vetMode });
f.config.railAuthority = railSteward('purchase recovery').railAuthority();
f.controls.agreement = agreement;
f.contexts.set(JOB, context);
f.admission.restore(records);
const halt = () => process.kill(process.pid, 'SIGKILL');
f.native.readRetained = async () => {
  if (stop === 'mark') halt();
  return provenUnsignedAbsence('no fixture intent');
};
f.native.publish = input => {
  if (stop === 'withheld') writeFileSync(1, JSON.stringify(input));
  halt();
};
const agent = await f.open({ durableDirectory: directory, challengeLedger: {
  ...f.config.challengeLedger, retainedForSession: () => challenge, retained: () => challenge,
  purchaseProfile: () => profile, jobBinding: () => binding,
} });
agent.releaseStaleLocks();
await agent.commit({ jobId: JOB });
throw Error('the commitment did not reach the requested stop');
