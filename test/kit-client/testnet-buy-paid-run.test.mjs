import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { installPaidWorldSeams } from './paid-world-seams.mjs';

const seams = await installPaidWorldSeams({ mock });
const { createPaidWorld, assertPaymentOnly, assertPaidResult } = await import('./paid-world.mjs');

test('only complete approval lets the paid wallet sign and broadcast one native transfer', async (t) => {
  for (const refused of [false, true]) {
    await t.test(refused ? 'the refusal wallet stops before signing' : 'approval covers the full native content', async (t) => {
      const world = await createPaidWorld(t, { seams, refused });
      const { record } = await world.run();
      const native = (tx) => tx.content.type === 'native';
      const payments = world.node.broadcasts.filter(native);
      assert.equal(record.success, !refused, JSON.stringify(record.steps));
      assert.equal(world.node.confirms.filter(native).length, Number(!refused));
      assert.equal(payments.length, Number(!refused));
      assert.equal(world.nativeSignatures.length, Number(!refused));
      const approvals = world.prompts.filter(({ content }) => content?.action === 'native DEM transfer');
      assert.equal(approvals.length, payments.length);
      if (refused) {
        assert.equal(record.steps.at(-2).step, 'payment-handoff');
        assert.equal(record.steps.at(-2).outcome, 'refused');
      } else {
        const { from, to, nonce, amountOs, feeCeilingOs, debit } = approvals[0].content;
        const signed = payments[0].content;
        assert.deepEqual([from, to, nonce, amountOs], [signed.from, signed.to, signed.nonce, world.verification.price.amountOs]);
        assert.equal(feeCeilingOs, world.options.feeCeilingOs);
        assert.ok(debit);
        assert.deepEqual(world.nativeSignatures, [payments[0].hash]);
      }
    });
  }
});

test('one purchase runs from prepare to the verified Deliverable and readback, and the record lists each transaction hash', async (t) => {
  const world = await createPaidWorld(t, { seams });
  const { buyer, record } = await world.run();
  assertPaidResult(world, record);
  const routes = world.sellerCalls.filter(({ method }) => method === 'POST');
  assert.equal(routes[0].path, '/dacs/v1/sessions/begin');
  assert.ok(routes.every(({ path }) => path.startsWith('/dacs/v1/sessions/')));
  assertPaymentOnly(await world.readback(buyer));
});
