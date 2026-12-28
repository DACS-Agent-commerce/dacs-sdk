// The fee ceiling of a storage CREATE's recovery resend reads the debit of the signed transaction it resends:
// the CREATE declares no amount, so that debit is its signed fees. A resend whose signed fees exceed the
// ceiling is withheld before the resend is counted, and nothing is broadcast. The real transport,
// effect boundary and durable journal run in this process against a scripted TEST node. No network, chain or funds.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { commitment, droppedAt, retainCommitment } from './helpers/windowed-commitment.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
// The CREATE below is signed with a 1 DEM network fee and a 1 DEM rpc fee.
const SIGNED_DEBIT_OS = '3000000000';

// A CREATE signed with 2 DEM in fees and the SDK's 1 DEM gas, retained as a prior run left it once its broadcast was accepted, then recovered
// under `feeCeilingOs`.
async function recovered(t, feeCeilingOs) {
  const c = await boundedCreateWorld(t, { feeCeilingOs });
  const tx = await commitment(c.world);
  c.answer = droppedAt();
  tx.content.transaction_fee = { ...tx.content.transaction_fee, network_fee: 1, rpc_fee: 1 };
  tx.hash = sha(JSON.stringify(tx.content));
  tx.signature = { type: 'ed25519', data: c.world.wallet.signHex(tx.hash) };
  await retainCommitment(c.world, c.journal, tx);
  const outcome = await c.world.recover(tx);
  return { c, tx, outcome, lane: await c.journal.get(c.world.laneKey) };
}

test("a recovery resend whose signed fees exceed the ceiling is withheld as write-fee-cap: nothing reserved, nothing broadcast", async t => {
  const { c, tx, outcome, lane } = await recovered(t, String(BigInt(SIGNED_DEBIT_OS) - 1n));
  assert.deepEqual(outcome, { disposition: 'pending', hash: tx.hash, noResend: true, reason: 'not_sent_again' });
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 0 }, 'recovery confirms and resends nothing');
  assert.deepEqual(c.world.sent.broadcasts, []);
  assert.deepEqual((await c.states(tx)).slice(-2), ['recovery-dispatch-started', 'recovery-dispatch-withheld']);
  assert.equal((await c.records(tx)).at(-1).cause.code, 'write-fee-cap');
  assert.deepEqual([lane.storageWriteResends ?? 0, lane.storageWriteTries.count], [0, 1], 'the try is counted, a send is not');
});

test('a recovery resend whose signed fees are within the ceiling is resent once', async t => {
  const { c, tx, outcome, lane } = await recovered(t, SIGNED_DEBIT_OS);
  assert.deepEqual(outcome, { disposition: 'pending', hash: tx.hash, noResend: true, reason: 'sent_again' });
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  assert.deepEqual(c.world.sent.broadcasts, [tx.hash]);
  assert.deepEqual((await c.states(tx)).slice(-2), ['recovery-dispatch-started', 'recovery-dispatch-acknowledged']);
  assert.equal(lane.storageWriteResends, 1);
});
