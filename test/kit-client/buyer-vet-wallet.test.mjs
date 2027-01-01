import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

const { driveTwoSidedVetStep } = await import('../../scripts/testnet-buy/steps.mjs');

function drive(w, sign) {
  return driveTwoSidedVetStep({
    operation: w.get(), operationId: w.id, token: w.ops.handoffTokenFor(w.id),
    vetStep: input => w.service.vetStep(input), sign,
  });
}

const saved = w => JSON.parse(w.db.prepare('SELECT value FROM directed_vet_rows').get().value);

test('the buyer saves the exact 64 bytes returned as bare wallet hex for the Vet message', async t => {
  const w = await world(t, { pending: true });
  let bytes;
  await drive(w, message => {
    assert.match(message, /^dacs-composite:v1:[0-9a-f]{64}$/);
    bytes = w.buyer.signBytes(Buffer.from(message));
    return bytes.toString('hex');
  });
  assert.equal(w.localWrites, 1);
  assert.deepEqual(saved(w).signature, {
    algorithm: 'ed25519', signer: w.buyer.claim, value: bytes.toString('base64url'),
  });
  await drive(w, assert.fail);
  await w.reopen();
  await drive(w, assert.fail);
  assert.equal(w.localWrites, 1);

  const next = await world(t, { pending: true });
  await assert.rejects(drive(next, () => bytes.toString('hex')), /signature of the saved Vet record is not valid/);
  assert.equal(saved(next).signature, null);
  await drive(next, message => next.buyer.signBytes(Buffer.from(message)).toString('base64url'));
  assert.equal(next.localWrites, 1);
  assert.equal(saved(next).signature.signer, next.buyer.claim);
});

test('only exact wallet encodings reach signature verification and a refusal leaves the same request open', async t => {
  const w = await world(t, { pending: true });
  const op = w.get();
  const { message } = await w.protocol.vetStep(op);
  const bytes = w.buyer.signBytes(Buffer.from(message));
  const hex = bytes.toString('hex'), b64 = bytes.toString('base64url');
  // Change just the unused low bits of the final character.
  const alias = b64.slice(0, -1) + 'BRhx'['AQgw'.indexOf(b64.at(-1))];
  assert.deepEqual(Buffer.from(alias, 'base64url'), bytes);
  for (const bad of [hex.toUpperCase(), '0x' + hex, ' ' + hex, hex + '\n', hex.slice(2), hex + '00',
    'z' + hex.slice(1), b64 + '==', alias, b64 + '\n', b64.slice(1), '/' + b64.slice(1),
    null, undefined, {}, bytes, 42]) {
    await assert.rejects(drive(w, () => bad), { code: 'bad_signature' });
    assert.equal(saved(w).signature, null);
  }
  for (const length of [63, 65]) {
    await assert.rejects(w.protocol.vetStep(op, new Uint8Array(length)), { code: 'bad_signature' });
  }
  assert.equal(w.localWrites ?? 0, 0);
  assert.equal((await w.protocol.vetStep(op)).message, message);
  // Payment already submits raw signature bytes.
  await w.protocol.vetStep(op, bytes);
  assert.equal(saved(w).signature.value, b64);
  assert.equal(w.localWrites, 1);
});

for (const kind of ['foreign signer', 'damaged message']) {
  test(kind + ' cannot authorize the saved record', async t => {
    const w = await world(t, { pending: true });
    const sign = message => w.buyer.signBytes(Buffer.from(message)).toString('hex');
    await assert.rejects(drive(w, message => kind === 'foreign signer'
      ? w.seller.signBytes(Buffer.from(message)).toString('hex') : sign(message + ' ')),
    /signature of the saved Vet record is not valid/);
    assert.equal(saved(w).signature, null);
    assert.equal(w.localWrites ?? 0, 0);
    await drive(w, sign);
    assert.equal(w.localWrites, 1);
  });
}

for (const kind of ['expired', 'unreadable']) {
  test(kind + ' challenge at wallet return blocks a valid signature', async t => {
    const w = await world(t, { pending: true });
    const change = w.db.prepare('UPDATE identity_challenges SET challenge = ?');
    const original = w.db.prepare('SELECT challenge FROM identity_challenges').get().challenge;
    await assert.rejects(drive(w, message => {
      change.run(kind === 'expired' ? JSON.stringify({ until: w.at }) : '{');
      return w.buyer.signBytes(Buffer.from(message)).toString('hex');
    }), { code: 'purchase_deadline_passed' });
    assert.equal(saved(w).signature, null);
    assert.equal(w.localWrites ?? 0, 0);
    change.run(original);
    await drive(w, message => w.buyer.signBytes(Buffer.from(message)).toString('hex'));
    assert.equal(w.localWrites, 1);
  });
}

test('an unreadable saved decision cannot turn into an ordinary purchase while the wallet answers', async t => {
  const w = await world(t, { pending: true });
  await assert.rejects(drive(w, message => {
    w.db.exec("UPDATE directed_vet_rows SET value = '{}'");
    return w.buyer.signBytes(Buffer.from(message)).toString('hex');
  }), { code: 'vet.record_changed' });
  assert.equal(w.get().status, 'cancelled');
  assert.equal(w.localWrites ?? 0, 0);
  assert.equal(w.writes, 0);
});

test('unproven or unreadable receipts block progress until chain proof is available', async t => {
  const w = await world(t);
  for (const flag of ['missingReceipt', 'unreadable']) {
    w[flag] = true;
    await assert.rejects(w.step(assert.fail), { code: 'vet_not_passed' });
    assert.equal(w.get().status, 'agreement_pending');
    w[flag] = false;
    assert.equal(await w.step(() => true), true);
  }
  assert.equal(w.localWrites, 1);
  assert.equal(w.writes, 0);
});

test('ordinary acceptance preserves the Phase 0 operation without a Vet or wallet call', async () => {
  const operation = { terms: { protocol: {} } };
  assert.equal(await driveTwoSidedVetStep({ operation, vetStep: assert.fail, sign: assert.fail }), operation);
});
