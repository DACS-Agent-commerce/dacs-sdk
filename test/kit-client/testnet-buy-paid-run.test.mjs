import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { installPaidWorldSeams } from './paid-world-seams.mjs';

const seams = await installPaidWorldSeams({ mock });
const { buildCountingSigns } = await import('../../packages/dacs-client/test/helpers/keystore-world.mjs');
const { jsonResponse, ok } = await import('../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs');
const { paymentFeeAllowanceOs } = await import('@kynesyslabs/dacs-client');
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
        const limit = BigInt(paymentFeeAllowanceOs(world.active.at(-1).operation, world.options.feeCeilingOs)) + 1_000_000_000n;
        assert.ok(limit < BigInt(world.options.feeCeilingOs));
        assert.equal(feeCeilingOs, String(limit));
        assert.equal(seams.passLimits.at(-1), feeCeilingOs);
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

test('a higher fee at CREATE signing leaves the buyer able to cancel with no signature or send', async (t) => {
  const world = await createPaidWorld(t, { seams });
  const prior = world.node.intercept;
  let raised = false;
  seams.beforeCreatePreview = () => { raised = true; };
  t.after(() => { delete seams.beforeCreatePreview; });
  world.node.intercept = (row) => {
    if (row.body?.params?.[0]?.message === 'getNetworkParameters') {
      return jsonResponse(ok({ networkFee: raised ? 15 : 1, rpcFee: 0, additionalFee: 0 }));
    }
    return prior(row);
  };
  let buyer;
  const counts = await buildCountingSigns(t, { build: async () => { buyer = await world.open(); } });
  world.open = async () => buyer;
  const sent = world.node.broadcasts.length;
  const { record } = await world.run();
  assert.ok(raised, JSON.stringify(record.steps));
  assert.equal(record.success, false);
  assert.equal(counts.inSign, 0);
  assert.equal(world.node.broadcasts.length, sent);
  assert.equal(world.prompts.find(({ content }) => content?.artifactKind === 'Agreement').content.feeCeilingOs, '13000000000');
  assert.deepEqual(seams.passLimits, ['13000000000']);
  const result = await buyer.service.cancel({ accountId: buyer.accountId, operationId: world.prepared[0].id });
  assert.equal(result.operation.status, 'cancelled');
  assert.equal(result.release, undefined);
});
