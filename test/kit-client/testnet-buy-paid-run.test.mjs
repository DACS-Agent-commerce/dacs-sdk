import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { installPaidWorldSeams } from './paid-world-seams.mjs';

const seams = await installPaidWorldSeams({ mock });
const { buildCountingSigns } = await import('../../packages/dacs-client/test/helpers/keystore-world.mjs');
const { jsonResponse, ok } = await import('../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs');
const { paymentFeeAllowanceOs } = await import('@kynesyslabs/dacs-client');
const { createRunLatch } = await import('../../scripts/testnet-buy/limits.mjs');
const { createPaidWorld, stampBlocks, assertPaymentOnly, assertPaidResult } = await import('./paid-world.mjs');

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

const OS_PER_DEM = 1_000_000_000n;
const osOf = (amount) => (typeof amount === 'string' ? BigInt(amount) : BigInt(amount) * OS_PER_DEM);
// Everything one signed transaction takes from its sender: the three fees and each amount its edits remove, storage and gas included.
const takenBy = ({ content }) => ['network_fee', 'rpc_fee', 'additional_fee'].reduce((sum, name) => sum + osOf(content.transaction_fee[name]), 0n)
  + content.gcr_edits.filter((edit) => edit.type === 'balance' && edit.operation === 'remove' && edit.account === content.from)
    .reduce((sum, edit) => sum + osOf(edit.amount), 0n);

test('the fees, gas and storage the buyer really signs over one whole purchase never pass 18 DEM, however late the fee rises', async (t) => {
  // When the buyer opens the approval, the fee rises to exactly what is left, or to one DEM more before the payment preview or after its approval.
  // After the payment the fee is 1 DEM, so the seller can write its own records. It reserves enough for the largest payment.
  const receiptFeeCeilings = { payFeeCeilingOs: '9000000000', anchorFeeCeilingOs: '9000000000' };
  for (const [name, over, code] of [['the payment uses all that is left', null], ['one DEM more before the preview', 'preview', 'write-fee-cap'],
    ['one DEM more after the approval', 'approval', 'paid_approval_mismatch']]) {
    await t.test(name, async (t) => {
      const world = await createPaidWorld(t, { seams, receiptFeeCeilings }), limit = 18n * OS_PER_DEM;
      stampBlocks(world);
      const prior = world.node.intercept;
      const buyerSigned = () => world.signedTransactions.filter(({ content }) => content.from === world.options.buyerAddress);
      let atPreview = false, high = false;
      seams.beforePaymentPreview = () => { atPreview = true; };
      t.after(() => { delete seams.beforePaymentPreview; });
      // The SDK keeps a fee it has read for 30 seconds, and this world's clock moves only when it is told to. It moves only between
      // the buyer's steps: a seller answer the buyer is still checking would expire if the clock moved under it.
      const setHigh = (next) => { if (next !== high) { high = next; world.wall.offsetMs += 30_000; } };
      const open = world.open;
      world.open = async () => {
        const buyer = await open();
        return { ...buyer, service: { ...buyer.service, issueApprovalChallenge(input) {
          setHigh(true);
          return buyer.service.issueApprovalChallenge(input);
        } } };
      };
      const quote = () => {
        const [create, payment] = buyerSigned();
        if (!high) return payment ? 1 : 6;
        const left = Number((limit - takenBy(create)) / OS_PER_DEM) - 1;
        const approved = world.prompts.some(({ content }) => content?.action === 'native DEM transfer');
        return left + Number(over === 'preview' ? atPreview : over === 'approval' && approved);
      };
      world.node.intercept = (row) => {
        if (world.node.broadcasts.some(({ content }) => content.type === 'native')) setHigh(false);
        if (row.body?.params?.[0]?.message === 'getNetworkParameters') return jsonResponse(ok({ networkFee: quote(), rpcFee: 0, additionalFee: 0 }));
        return prior(row);
      };
      const { record } = await world.run(), signed = buyerSigned(), kinds = signed.map(({ content }) => content.type);
      const total = signed.reduce((sum, tx) => sum + takenBy(tx), 0n) - (over ? 0n : BigInt(world.verification.price.amountOs));
      assert.ok(atPreview, JSON.stringify(record.steps));
      assert.equal(record.success, over === null, JSON.stringify(record.steps));
      assert.equal(record.steps.find(({ outcome }) => outcome === 'refused')?.code, code);
      assert.deepEqual(kinds, over ? ['storageProgram'] : ['storageProgram', 'native']);
      assert.equal(world.node.broadcasts.filter(({ content }) => content.type === 'native').length, over ? 0 : 1);
      if (over) assert.ok(total < limit, String(total));
      else assert.equal(total, limit, 'the largest payment that is still signed brings the purchase to the limit exactly');
    });
  }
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
  // The refusal stops the run for good. The buyer has a stop of its own, as the host has when it opens the purchase later.
  world.options.latch = createRunLatch();
  let buyer;
  const counts = await buildCountingSigns(t, { build: async () => { buyer = await world.open(); } });
  world.open = async () => buyer;
  const fromBuyer = (txs) => txs.filter(({ content }) => content.from === world.options.buyerAddress);
  const { record } = await world.run();
  assert.ok(raised, JSON.stringify(record.steps));
  assert.equal(record.success, false);
  assert.equal(counts.inSign, 0);
  // The seller's own records from before the buyer's CREATE are on the same chain; none of the transactions is the buyer's.
  assert.deepEqual(fromBuyer(world.signedTransactions), []);
  assert.deepEqual(fromBuyer(world.node.broadcasts), []);
  assert.equal(world.prompts.find(({ content }) => content?.artifactKind === 'Agreement').content.feeCeilingOs, '13000000000');
  assert.deepEqual(seams.passLimits, ['13000000000']);
  const result = await buyer.service.cancel({ accountId: buyer.accountId, operationId: world.prepared[0].id });
  assert.equal(result.operation.status, 'cancelled');
  assert.equal(result.release, undefined);
});
