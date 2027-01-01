import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ARTIFACT_SEPARATORS, BASE_REQUIREMENT, canonicalize, contentHash, identityBundleHash,
  sha256Hex, signComponentArtifact, signedRecord, vetKey } from '@kynesyslabs/dacs';
import { prepareSellerAnswer } from '../src/dacs/seller-presentation.mjs';
import { purchaseSupport } from '../src/dacs/listing.mjs';
import { buyer, seller, JOB as jobId, NOW } from './helpers/protocol-fixture.mjs';
import { LISTING, PIN, openJoin } from './helpers/seller-directed-join.mjs';

test('a retained buyer answer reaches the SDK copy check after restart, without proving either write', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-bind-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stop = new Error('stop after the seller signature');
  let finishing = false;
  const first = await openJoin(dir, 'create', { saved(row) { if (finishing && row?.signature) throw stop; } });
  const scope = { jobId, seller: seller.claim, buyer: buyer.claim, payee: seller.address,
    price: purchaseSupport(LISTING).price, listingPin: PIN };
  let input, peer, own;
  try {
    const { bundle } = await first.decide();
    input = { scope: { ...scope, generatedAt: NOW }, buyerIdentityBundle: bundle };
    finishing = true;
    await assert.rejects(first.finish(), error => error === stop);
    finishing = false;
    own = signedRecord(await first.saved());
    assert.equal(own.evaluatedParty, buyer.claim);
    assert.equal(own.signature.signer, seller.claim);
    const evaluation = first.evaluations.buyerAboutSeller;
    const prepared = prepareSellerAnswer({ issuer: buyer.claim, jobId, seller: seller.claim,
      sessionNonce: sha256Hex('peer challenge'), expiresAt: NOW + 600000 },
    { evaluation, identity: LISTING.seller.identity, now: NOW });
    const signature = seller.signBytes(prepared.signedBytes).toString('base64url');
    const answer = { ...prepared.bundle, presentation: { kind: 'per-claim', signatures: [{ ref: seller.claim, signature }] } };
    peer = await signComponentArtifact({ recordVersion: '1', jobId, evaluatedParty: seller.claim,
      bundleHash: identityBundleHash(answer), requirementHash: evaluation.requirement, freshness: [], supplementary: [],
      dealSpecific: [], overallDecision: 'pass', generatedAt: NOW }, ARTIFACT_SEPARATORS.CompositeVerificationRecord,
    { algorithm: 'ed25519', signer: buyer.claim, sign: buyer.signBytes });

    // A prior context names both signed records. It carries no chain proof and must be checked afresh.
    const key = 'party-vet/' + sha256Hex(canonicalize([seller.claim, jobId]));
    await first.vetStore.update(key, () => ({
      version: 'dacs-devnet-demo-party-vet-state/v2', jobId, writer: seller.claim, revision: 1,
      binding: { scope, buyerIdentityBundle: bundle, sellerRequirement: BASE_REQUIREMENT, directed: true },
      lifecycle: { incarnation: 'first', epoch: 0, state: 'open', times: [NOW] },
      directedRecord: own, counterpartyRecord: peer, presentation: { challenge: prepared.challenge, bundle: answer },
    }));
  } finally { first.close(); }

  const next = await openJoin(dir, 'open', { sign: assert.fail, publish: assert.fail });
  try {
    const copies = vetKey(buyer.claim, jobId) + '/copies';
    assert.equal(await next.vetStore.read(copies), null);
    // Stop before any chain I/O. A signed evaluator copy alone cannot authorize an agreement.
    next.controller.abort();
    await assert.rejects(next.provider.recoverBuyer(input), { code: 'seller_vet_reconciliation_required' });
    const list = await next.vetStore.read(copies);
    assert.deepEqual(list?.proven.map(entry => entry.content), [contentHash(peer)]);
    assert.equal(list.proven[0].receipt ?? null, null);
    assert.deepEqual(signedRecord(await next.saved()), own);
    assert.equal(next.provider.contexts.size, 0);
  } finally { next.close(); }
});
