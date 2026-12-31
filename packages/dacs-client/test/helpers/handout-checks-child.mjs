import { inTransaction } from './sqlite-engine-floor.mjs';
await import('../../../../test/wire/privateProfile.mjs');
const { world, at } = await import('./two-sided-service.mjs');

const [, , file, gate] = process.argv;
const w = world(null, file);
const { id } = w.seed('approved', { end: at + 600_000 });
const receipt = w.protocol.assertSellerReceiptReservation;
w.protocol.assertSellerReceiptReservation = () => {
  receipt();
  if (!inTransaction(w.db)) return;
  if (gate === 'time') w.time = at + 200_000;
  if (gate === 'proof') w.proof = false;
  if (gate === 'lane') w.coordinates.unresolvedForSender = () => [{ operationId: 'other', status: 'payment_uncertain' }];
};
if (gate === 'admission') w.admission = 'unknown';
if (gate === 'credentials') w.checks.requiredCredentials = () => 'unknown';
if (gate === 'block') w.checks.proofStart = () => null;
const result = await w.handout();
process.send({ id, issued: Boolean(result.payload), refused: result.refused }, () => process.kill(process.pid, 'SIGKILL'));
