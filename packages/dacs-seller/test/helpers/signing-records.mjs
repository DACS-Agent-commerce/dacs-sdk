import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { contentHash, finalityCommitmentAddress, paymentEvidenceAddress, signComponentArtifact } from '@kynesyslabs/dacs';
import { JOBS, recordFor } from './bilateral-vet-fixture.mjs';
import { NOW } from './protocol-fixture.mjs';
import { railSteward } from './rail-authority-fixture.mjs';
import { agentFixture, firstPayment } from './seller-agent-isolated-fixture.mjs';
import { fixtureIdentityBundle } from '../fixtures/listings.mjs';

export const doubled = record => {
  const name = Object.keys(record)[0];
  return JSON.stringify({ [name]: record[name] }).slice(0, -1) + ',' + JSON.stringify(record).slice(1);
};

export async function signingRecords() {
  const f = await agentFixture({ memory: true });
  try {
    const jobId = JOBS[0], { listing, seller, buyer } = f;
    await f.agent.commit({ jobId });
    const paid = await f.agent.submitPayment({ jobId, txHash: firstPayment, payerPayingKey: buyer.claim });
    assert.equal(paid.status, 'delivered');
    const identityBundle = fixtureIdentityBundle(buyer, NOW);
    const marker = await signComponentArtifact({
      listingId: listing.listingId, listingVersion: listing.listingVersion, listingContentHash: contentHash(listing), revokedAt: NOW,
    }, 'dacs-revocation:v1:', { algorithm: 'ed25519', signer: seller.claim, sign: seller.sign });
    return {
      Listing: listing,
      RevocationMarker: marker,
      IdentityBundle: identityBundle,
      CompositeVerificationRecord: await recordFor({ jobId, identityBundle, requirement: listing.buyerRequirement }, seller),
      RailDefinition: railSteward().railAuthority().rail,
      PayeeBoundAgreementDocument: f.agreements.get(jobId),
      FinalityCommitmentRecord: f.anchors.rows.get(finalityCommitmentAddress(jobId)).artifact,
      SettlementEvidence: f.anchors.rows.get(paymentEvidenceAddress(jobId, 'demos-native:DEM', 2)).artifact,
    };
  } finally { f.close(); }
}

export function noVerification(t) {
  const verify = t.mock.method(crypto, 'verify');
  syncBuiltinESMExports();
  t.after(() => {
    verify.mock.restore();
    syncBuiltinESMExports();
    assert.equal(verify.mock.callCount(), 0);
  });
}
