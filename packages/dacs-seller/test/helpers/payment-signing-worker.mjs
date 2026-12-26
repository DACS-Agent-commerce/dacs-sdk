import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '@kynesyslabs/dacs';
import { integrityRoleOf } from './agent-signing.mjs';
import { seller } from './protocol-fixture.mjs';
import { agentFixture } from './seller-agent-isolated-fixture.mjs';

const [directory, file] = process.argv.slice(2);
const state = JSON.parse(readFileSync(file, 'utf8'));
function stop(step) {
  state.steps.push(step);
  writeFileSync(file, JSON.stringify(state));
  process.kill(process.pid, 'SIGKILL');
}

const effectSigner = {
  claim: seller.claim,
  sign(bytes) {
    if (!state.steps.length && f.store.loadSession(state.payment.jobId).paymentWork) stop('payment saved');
    const signature = seller.signBytes(bytes);
    queueMicrotask(() => {
      if (f.store.signature('signature:' + sha256Hex(bytes)).disposition !== 'present') throw new Error('signature not retained');
      state.messages.push(Buffer.from(bytes).toString());
      state.octets.push([...bytes]);
      stop('signature saved');
    });
    return signature;
  },
};

const f = await agentFixture({ directory: join(directory, 'seller'), anchorRows: state.rows,
  roles: { effectSigner, integritySigner: integrityRoleOf({ claim: seller.claim, sign: seller.signBytes }) } });
const write = f.anchors.write;
f.anchors.write = async input => {
  await write(input);
  state.rows = [...f.anchors.rows];
  state.writes.push(input.logicalAddress);
  stop('record saved');
};
const answer = await f.agent.submitPayment(state.payment);
if (!state.answer) {
  state.answer = answer;
  stop('answer saved');
}
state.replay = answer;
writeFileSync(file, JSON.stringify(state));
f.close();
