import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const cause = 'explicit_resume_required';

// Stand in for a seller returning a verified refusal. The buyer owns request admission and answer storage.
export function createSellerSessionCommandClient() {
  return { async command({ body, expected }) {
    const request = { ...expected.request, wireBodyHash: body.bodyHash };
    const answer = { error: 'seller_stopped', message: 'TEST stopped', cause };
    return { status: 503, request, bodyBytes: Buffer.from(JSON.stringify({ request, result: { answer } })), finish() {} };
  } };
}

test('P1.7 an alternate payment refusal is answered in its own lane without suspending the approved payment', async t => {
  const reads = installRetainedReadbackStandIns();
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === './seller-session-command-client.mjs' && context.parentURL.endsWith('/protocol-purchases.mjs')) {
      return { shortCircuit: true, url: import.meta.url };
    }
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const { storedWorld } = await import('./helpers/stored-request-fixture.mjs');
  const { FIXTURE_RECEIPT_LIMITS } = await import('./helpers/wire-client-fixture.mjs');
  const { createProtocolPurchases } = await import('../src/dacs/protocol-purchases.mjs');
  const { createSqlitePurchaseStore, createDemDeliveryContextRouteCaller, createNativeDemDeliveryCapability } = await import('../src/index.mjs');
  const { w, p, made, patch } = await storedWorld(t, {
    paid: true, delegated: true, stage: 'seller-committed', status: 'payment_handoff',
    configureTerms(terms) {
      terms.network = 'testnet';
      terms.domain = { mode: 'public-chain-read', chainIdentity: terms.protocol.wireProfile.chainIdentity };
    },
  });
  const locator = 'TEST-agreement', hash = made.agreementHash;
  const anchorReceipt = { nativeAddress: locator, transactionRef: { value: sha256Hex(locator) } };
  reads.agreements.set(locator, anchorReceipt);
  reads.commitments.set(made.agreement.jobId, made.summary);
  patch({ agreementBinding: { agreementHash: hash }, commitment: made.summary, delegatedCommandHandoffs: {},
    agreement: { hash, artifact: made.agreement, ref: { anchor: { locator } }, anchorReceipt } });
  const unused = () => assert.fail('unexpected delivery operation');
  const demDeliveryContext = createDemDeliveryContextRouteCaller({ authority: 'TEST-context' });
  const nativeDemDelivery = createNativeDemDeliveryCapability({ authority: 'TEST-delivery',
    submit: unused, reconcile: unused, read: unused, verifyReceipt: unused });
  const protocol = createProtocolPurchases({ db: p.db, ops: p.ops, store: createSqlitePurchaseStore(), passiveOnly: true,
    admission: w.admission, now: () => w.state.time, coordinates: { unresolvedForSender: () => [] },
    dacsProtocol: { ...p.config, demDeliveryContext, nativeDemDelivery }, ...FIXTURE_RECEIPT_LIMITS, ...p.factory });
  if (!protocol.readAlternateDelivery) return t.skip('requires private alternate payments');
  const txHash = sha256Hex('TEST-alternate-payment');
  await protocol.readAlternateDelivery(p.get(), null, { txHash, blockNumber: 9, signerDiffers: true, eligible: true });

  // Readback absorbs connector failures, so check both persisted maps.
  const saved = p.get().state.protocol;
  const alternate = Object.values(saved.alternateCommandHandoffs ?? {});
  const payments = [...alternate, ...Object.values(saved.delegatedCommandHandoffs)]
    .filter(entry => entry.route === DACS_SELLER_HTTP_PATHS.payments);
  assert.equal(payments.length, 1);
  assert.equal(JSON.parse(Buffer.from(payments[0].bodyB64, 'base64url')).body.payload.txHash, txHash);
  assert.equal(payments[0].stage, 'answered');
  assert.equal(payments[0].refusal.cause, cause);
  assert.ok(alternate.includes(payments[0]), 'the alternate answer was saved in the approved payment lane');
  assert.deepEqual(saved.delegatedCommandHandoffs, {});
  assert.equal(saved.sellerSuspension, undefined);
});
