import './wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./retained-native-lane-world-two-sided.mjs');
const [directory, address, operationId, key] = process.argv.slice(2);
const w = await retainedLaneWorld({ after() {} }, standIns, { existing: { directory, wallet: { address } }, fileBacked: true });
const { terms, state } = w.ops.get(w.accountId, operationId);
const { agreement, commitment } = state.protocol;
standIns.agreements.set(agreement.anchorReceipt.logicalAddress, agreement.anchorReceipt);
standIns.commitments.set(terms.protocol.jobId, commitment);
await w.service.nativePaymentLane({ operationId, token: w.ops.handoffTokenFor(operationId), key });
process.kill(process.pid, 'SIGKILL');
