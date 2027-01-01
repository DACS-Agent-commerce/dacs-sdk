import assert from 'node:assert/strict';
import test from 'node:test';
import '../../../test/ingress/consumers/source-client.mjs';

const { createSellerAgentClient, SellerRefusedError } = await import('../src/dacs/seller-http.mjs');

test('an ordinary loopback refusal keeps the seller’s code and message', async () => {
  const code = 'ab'.repeat(32);
  const message = `refused ${code}`;
  const fetchImpl = async () => Response.json({ error: code, message }, { status: 409 });
  const client = createSellerAgentClient({ url: 'http://127.0.0.1', fetchImpl });
  await assert.rejects(client.propose({}), error => {
    assert.ok(error instanceof SellerRefusedError);
    assert.equal(error.status, 409);
    assert.equal(error.code, code);
    assert.equal(error.message, message);
    return true;
  });
});
