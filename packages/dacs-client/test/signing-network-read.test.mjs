import test from 'node:test';
import assert from 'node:assert/strict';
import { readableSigningNetwork } from '../src/wallet/node-signing-inputs.mjs';
import { requireOsDenominationActive } from '../src/dacs/os-denomination.mjs';

test('an inactive denomination is readable and still refuses signing', async () => {
  const reply = { forks: { signatureDomain: { activated: false }, osDenomination: { activated: false } } };
  assert.ok(readableSigningNetwork(reply));
  await assert.rejects(requireOsDenominationActive(async () => reply, { errorFactory: message => new Error(message) }), /active/);
  reply.forks.signatureDomain.activated = true;
  assert.equal(readableSigningNetwork(reply), false);
  reply.chainId = 1;
  assert.ok(readableSigningNetwork(reply));
  for (const activated of [null, 'false', undefined]) {
    reply.forks.osDenomination.activated = activated;
    assert.equal(readableSigningNetwork(reply), false);
  }
});
