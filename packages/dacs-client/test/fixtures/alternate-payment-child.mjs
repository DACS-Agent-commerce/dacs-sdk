// Opens a file-backed purchase store in a second process, runs one verification step
// against the caller's configured transfer observation, and exits with SIGKILL after saving.
import '../../../../test/wire/privateProfile.mjs';
await import('../helpers/wire-client-fixture.mjs');
const { installRetainedReadbackStandIns } = await import('../helpers/retained-native-readback-stand-ins.mjs');
import { withTransaction } from '../../src/dacs/transfer-record.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('../helpers/retained-native-lane-world-two-sided.mjs');
const { BOUND_PIN_VERSION } = await import('../helpers/native-payment-relay.mjs');

const { directory, wallet, seller, operationId, txHash, nodeAnswer, finalResultFrom, chainNonce, killAfter } = JSON.parse(process.argv[2]);
const world = await retainedLaneWorld(
  { after: () => {} },
  standIns,
  { fileBacked: true, pinVersion: BOUND_PIN_VERSION, existing: { directory, wallet }, seller },
);
world.chainNonce = chainNonce;
// The observation's transaction is held in a process-local WeakMap.
withTransaction(nodeAnswer.observation, nodeAnswer.body);
world.node.answer(txHash, nodeAnswer);
// Reopen with the same result policy as the parent that issued this handoff.
const service = world.serviceWith(world.protocol, { purchaseChecks: { finalResultFrom } });
await service.verifyDeal({ accountId: world.accountId, operationId, txHash });
if (killAfter) process.kill(process.pid, 'SIGKILL');
