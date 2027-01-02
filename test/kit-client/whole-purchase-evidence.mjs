// Observe the real reader at the receipt boundary. Return its exact answer.
import { readStoredWrite as read } from '@kynesyslabs/dacs/evidence';

export { writeGone } from '../../dist/substrate/evidence/stored.js';

export async function readStoredWrite(request) {
  const answer = await read(request);
  const { state, reason, next } = answer;
  process.send({ proof: { direction: request.direction, height: request.receipt.blockRef.height,
    state, reason, next, checkpoint: request.start.checkpoint.height, activation: request.finalResultFrom } });
  return answer;
}
