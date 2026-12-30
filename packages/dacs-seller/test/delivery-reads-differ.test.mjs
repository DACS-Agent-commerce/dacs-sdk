// The seller reads a sent delivery twice before it signs the delivery evidence. While the node names another block time on every read,
// nothing is signed, sent again or closed, and the operator sees why in status and doctor. The real seller host runs over a scripted node.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { nativePaymentWorld } from './helpers/native-payment-wire-fixture.mjs';
import { doctorWorld, runDoctorWith } from './helpers/doctor-world.mjs';
import { runStatus } from '../src/cli/status.mjs';
import { runDoctor } from '../src/cli/doctor.mjs';
import { PAYMENTS_TO_CHECK_DIRECTORY } from '../src/dacs/payments-to-check.mjs';

/** Makes each read of the Deliverable name a block time one more millisecond later, until the returned function is called. */
function everyReadDiffers({ node: { reader } }) {
  const shown = { read: reader.read, verifyReceipt: reader.verifyReceipt }, blocks = new Map();
  Object.assign(reader, {
    async read(address, options) {
      const value = await shown.read(address, options);
      if (options?.expectedArtifactKind !== 'Deliverable' || !value?.receipt?.blockRef) return value;
      const { blockRef } = value.receipt, timestamp = blockRef.timestamp + blocks.size + 1;
      blocks.set(timestamp, blockRef);
      return { ...value, receipt: { ...value.receipt, blockRef: { ...blockRef, timestamp } } };
    },
    // The node vouches for each of its own answers.
    verifyReceipt: (input) => shown.verifyReceipt({ ...input, receipt: { ...input.receipt, blockRef: blocks.get(input.receipt.blockRef?.timestamp) ?? input.receipt.blockRef } }),
  });
  return () => { Object.assign(reader, shown); };
}

/** What status and doctor print for the seller's list of payments to check, read from a configured data directory that holds a copy of it. */
async function operatorView(t) {
  const { dataDirectory, identity } = await doctorWorld(t);
  const copy = join(dataDirectory, 'seller', PAYMENTS_TO_CHECK_DIRECTORY);
  mkdirSync(join(dataDirectory, 'seller'), { recursive: true, mode: 0o700 });
  return async (world) => {
    const list = join(world.dataDirectory, 'seller', PAYMENTS_TO_CHECK_DIRECTORY);
    rmSync(copy, { recursive: true, force: true });
    if (existsSync(list)) cpSync(list, copy, { recursive: true });
    let status = '';
    await runStatus({ dataDirectory, stdout: { write: (chunk) => { status += chunk; } } });
    return { status, doctor: (await runDoctorWith({ dataDirectory, identity, runDoctor })).output };
  };
}

test('reads that always differ leave the order paid and open with the reason in status and doctor, then it finishes once', async (t) => {
  const view = await operatorView(t), world = await nativePaymentWorld(t), p = await world.purchase();
  const records = () => [world.evidenceCreates(p), world.deliverableWrites(p), world.deliveryEvidenceWrites(p)];
  const txHash = p.pay(), row = `order ${p.jobId} tx=${txHash} code=delivery-reads-differ`;
  const agreeAgain = everyReadDiffers(world);
  for (let run = 0; run < 3; run++) {
    const held = await p.send(txHash);
    assert.equal(held.body.delivery?.status, 'held', held.text);
    assert.match(held.body.delivery.reason, /delivery-reads-differ/);
    assert.deepEqual(records(), [1, 1, 0]);
    assert.equal(world.counts.resends, 0);
    assert.notEqual(world.wireState(p).state, 'completed');
    const shown = await view(world);
    assert.ok(shown.status.includes(row), shown.status);
    assert.ok(shown.doctor.includes(row), shown.doctor);
    if (run === 1) await world.restart();
  }
  agreeAgain();
  const answer = await p.send(txHash);
  assert.equal(answer.status, 200, answer.text);
  assert.ok(['delivery-ready', 'delivered'].includes(answer.body.delivery.status), answer.text);
  assert.deepEqual(records(), [1, 1, 1]);
  assert.equal(world.counts.resends, 0);
  const shown = await view(world);
  assert.ok(!`${shown.status}${shown.doctor}`.includes('delivery-reads-differ'), shown.status);
});
