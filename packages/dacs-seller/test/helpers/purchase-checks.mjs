import { DACS_STANDARD_PIN, canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS } from '@kynesyslabs/dacs/ingress/v1';
import { createProfileGate } from '../../../../dist/ingress/v1/profile/gate.js';
import { expectedEvaluations } from '../../../../dist/identity/presentationContract.js';
import { decidePair } from '../../../../dist/agent/directedVet/decide.js';
import { otherSide, ownSide } from '../../../../dist/agent/directedVet/recordCopies.js';
import { verifyComponent } from '../../src/dacs/listing.mjs';
import { createInMemoryPartyVetStore } from '../../src/devnet-demo/party-vet-store.mjs';

export function purchaseChecks({ buyer, seller, records, receipts, now }) {
  const pin = { base: DACS_STANDARD_PIN, revision: 'R1', modules: PHASE1_MODULE_VERSIONS };
  const profile = { ...pin, id: 'dacs-testnet-tp1', chainIdentity: 'a'.repeat(64), pinVersion: 'pin-v1', recordWrites: 'before-agreement/v1' };
  const local = { profile, policyDigest: 'c'.repeat(64) };
  const active = { ...pin, id: profile.id, recordWrites: 'before-agreement/v1' };
  const profileGate = createProfileGate({ active, declared: [profile], kept: [], earlierRevisions: [], refusedChainIdentities: [] });
  const copies = new Map();
  function readSavedRequest(jobId) {
    if (!copies.has(jobId)) {
      const payload = { jobId, buyer: buyer.claim, seller: seller.claim, profile };
      const bytes = Uint8Array.from(Buffer.from(canonicalize({ payload, signature: 'A'.repeat(86) })));
      copies.set(jobId, { jobSaved: true, saved: { bytes, hash: sha256Hex(bytes), policyDigest: local.policyDigest },
        admission: { jobId, role: 'buyer', party: buyer.claim, pin, admittedAt: now() } });
    }
    return structuredClone(copies.get(jobId));
  }
  const vetRows = createInMemoryPartyVetStore();
  const unused = () => { throw new Error('an empty requirement needs no recipe'); };
  const deps = { nowMs: now, resolve: unused, resolveRecipe: unused, isRecipeSignerAuthorized: unused,
    isVerifyResultSignerAuthorized: unused, verifyAuthorityAttestation: unused,
    resolvePublicKey: ({ signer }) => signer, verify: verifyComponent };
  const receiptOf = record => {
    const receipt = receipts.get(contentHash(record));
    return receipt ? { from: 'chain', receipt } : null;
  };
  // A fixture can declare failure even for an empty requirement. Only the authenticated failure is readable.
  const readable = async pending => {
    const side = await pending;
    for (const copy of side.copies ?? []) {
      if (copy.signed?.overallDecision === 'fail' && copy.verification.code === 'aggregation-mismatch')
        copy.verification = { status: 'valid', record: copy.signed };
    }
    return side;
  };
  return {
    local, profileGate, readSavedRequest, ownList: { read: () => [{ party: buyer.claim, pin, addedAt: now() }] },
    expectedEvaluations, decidePair, otherSide: (...args) => readable(otherSide(...args)), ownSide: (...args) => readable(ownSide(...args)),
    readVetPair({ evaluations, agreement, buyerBundle, sellerBundle }) {
      const presented = {
        buyerAboutSeller: { for: evaluations.buyerAboutSeller, challenge: 'seller', bundle: sellerBundle },
        sellerAboutBuyer: { for: evaluations.sellerAboutBuyer, challenge: 'buyer', bundle: buyerBundle },
      };
      const record = records.get(agreement.seller.vetRecordRef.contentHash);
      const localRecord = records.get(agreement.buyer.vetRecordRef.contentHash);
      const { signature, ...body } = localRecord ?? {};
      const row = localRecord ? { body, signature, receipt: receipts.get(contentHash(localRecord)) ?? null } : null;
      return { presented, deps, vetRows, receiptOf, sessionRecipeRegistrySnapshotHash: null,
        arrived: record ? [{ from: 'chain', record }] : [], row };
    },
  };
}
