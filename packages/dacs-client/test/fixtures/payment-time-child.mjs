await import('../../../../test/wire/privateProfile.mjs');
const { BOUND_PIN_VERSION } = await import('../helpers/native-payment-relay.mjs');
await import('../helpers/wire-client-fixture.mjs');
import { installRetainedReadbackStandIns } from '../helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('../helpers/retained-native-lane-world-two-sided.mjs');
const { directory, address, operationId, key } = JSON.parse(process.argv[2]);
const w = await retainedLaneWorld({ after() {} }, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION, existing: { directory, wallet: { address } } });
const operation = w.operation({ operationId }), agreement = operation.state.protocol.agreement;
standIns.agreements.set(agreement.ref.anchor.locator, agreement.anchorReceipt);
await w.protocol.readNativePaymentLane(operation, key, () => 10_000);
process.kill(process.pid, 'SIGKILL');
