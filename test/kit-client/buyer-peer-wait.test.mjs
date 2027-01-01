import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';
const dacs = await import('@kynesyslabs/dacs');

test('an order whose seller record is not found or not readable stays open, asks again and goes on, also after a restart and at the next purchase', async t => {
  for (const jobId of ['01J8N4YV7YVYQ4DB7M8T4C7W0A', '01J8N4YV7YVYQ4DB7M8T4C7W0B']) {
    const w = await world(t, { pending: true, jobId });
    const ask = value => w.protocol.vetStep(w.get(), value);
    const open = () => assert.equal(w.get().status, 'agreement_pending');
    const { message } = await ask();
    // Absent for the reader: the own record is written once and the order waits.
    await ask(w.buyer.signBytes(Buffer.from(message)).toString('hex'));
    open();
    await assert.rejects(w.step(() => 'saved'), { code: 'vet_not_passed' });
    open();
    // Unreadable: the caller hears it, and nothing is ended.
    w.unreadable = true;
    await assert.rejects(ask());
    open();
    await assert.rejects(w.step(() => 'saved'), { code: 'vet_not_passed' });
    open();
    await w.reopen();
    await assert.rejects(ask());
    open();
    // A restart alone does not read the seller's record again once the own receipt is saved.
    const before = w.reads;
    await w.reopen();
    assert.equal(w.reads, before);
    w.unreadable = false;
    const { listing, buyerBundle } = w.get().state.protocol;
    const body = { recordVersion: '1', jobId, evaluatedParty: w.buyer.claim, bundleHash: dacs.identityBundleHash(buyerBundle),
      requirementHash: dacs.requirementHash(listing.buyerRequirement), freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'pass', generatedAt: w.at };
    const value = w.seller.signBytes(Buffer.from('dacs-composite:v1:' + dacs.contentHash(body))).toString('base64url');
    w.arrivals = [{ from: 'chain', record: { ...body, signature: { algorithm: 'ed25519', signer: w.seller.claim, value } } }];
    await ask();
    assert.equal(await w.step(() => 'saved'), 'saved');
    open();
    assert.equal(w.localWrites, 1);
  }
});
