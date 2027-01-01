import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';

const [, , root, jobId, step, part, keptArg, kind] = process.argv;
const kept = keptArg ? JSON.parse(keptArg) : [];
// Match purchase-start-child.mjs: override the continuation list only in startup readers.
registerHooks({ resolve(name, context, next) {
  if (name !== '@kynesyslabs/dacs/wire' || !/\/(buyer-start|seller-start|seller-state-lock|durable-journal)\.mjs$/.test(context.parentURL)) return next(name, context);
  const source = `export * from '${next(name, context).url}'; export const TP1_PROFILE_REVISIONS = Object.freeze(${JSON.stringify(kept)});`;
  return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
} });
const { createSellerDurableState } = await import('../../../dacs-seller/src/dacs/seller-durable-state.mjs');
const { signAnchorWrite } = await import('../../../dacs-seller/src/dacs/fixture-anchors.mjs');
const { localAnchor } = await import('../../../dacs-seller/test/helpers/local-anchor-fixture.mjs');
const { buyer, seller } = await import('../../../dacs-seller/test/helpers/protocol-fixture.mjs');
const { finish } = await import('./purchase-start-delivery.mjs');
const durable = await createSellerDurableState({ twoSided: kind === 'two-sided', dir: join(root, 'seller'), integritySigner: { claim: seller.claim, sign: seller.signBytes },
  listingPin: { contentHash: contentHash({ test: 'listing' }) } });
const stop = () => process.kill(process.pid, 'SIGKILL');
if (step === 'recover') {
  try {
    assert.deepEqual(durable.releaseStaleLocks().map(row => row.job), [jobId]);
    if (part === 'intent' || part === 'complete') assert.equal(durable.loadSession(jobId), null);
    else if (part === 'finish') assert.equal(durable.loadSession(jobId).stage, 'delivery-ready');
    else assert.equal(durable.loadSession(jobId).stage, 'proposed');
  } finally { durable.close(); }
  process.exit(0);
}
await durable.withJob(jobId, async session => {
  const proposal = { jobId, stage: 'proposed', buyerBundle: { presentedBy: buyer.claim } };
  if (['intent', 'complete', 'bound', 'finish', 'paid', 'delivered'].includes(step)) {
    assert.equal(session, null);
    const bytes = Buffer.from('TEST-proposal-' + jobId);
    const id = 'signature:' + sha256Hex(bytes);
    if (step !== 'finish') durable.signOnce(id, bytes, step === 'intent' ? stop : seller.signBytes);
    if (['bound', 'finish', 'paid', 'delivered'].includes(step)) finish(root, durable, jobId, id, step, part);
    if (part === 'anchor') {
      const logicalAddress = 'TEST-anchor-' + jobId, artifact = { jobId };
      const sign = message => durable.signOnce('signature:' + sha256Hex(message), message, seller.signBytes);
      await durable.anchor({ jobId, logicalAddress, artifact, anchors: localAnchor({ now: () => 5000 }),
        authorize: () => signAnchorWrite(sign, logicalAddress, contentHash(artifact)) });
    }
  } else if (step === 'proposal') {
    assert.equal(session, null);
    durable.saveSession(proposal);
  } else {
    assert.deepEqual(session, proposal);
    if (step === 'reserve') durable.reserveSignatureCommitment(buyer.claim, jobId);
    else if (step === 'release') durable.releaseSignatureCommitment(buyer.claim, jobId);
    else {
      assert.equal(step, 'anchor');
      const logicalAddress = 'TEST-anchor-' + jobId, artifact = { jobId };
      await durable.anchor({ jobId, logicalAddress, artifact, anchors: { write: stop, read: () => assert.fail('unexpected anchor read') },
        authorize: () => signAnchorWrite(seller.signBytes, logicalAddress, contentHash(artifact)) });
      assert.fail('expected a stop at the anchor write');
    }
  }
  stop();
});
