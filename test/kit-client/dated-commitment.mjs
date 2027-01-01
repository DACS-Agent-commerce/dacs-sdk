import assert from 'node:assert/strict';
import { contentHash, requirementHash, sha256Hex, vetKey } from '@kynesyslabs/dacs';
import { RELEASE_BLOCKS } from '@kynesyslabs/dacs/evidence';
import { earlyRelease } from './early-chain.mjs';
import { createContextWorkRegistry } from '../../packages/dacs-seller/src/dacs/context-work-registry.mjs';
import { bindSellerProvider, wireTwoSidedHost } from '../../packages/dacs-seller/src/dacs/two-sided-host.mjs';
import { twoSidedParts } from '../../packages/dacs-seller/src/dacs/two-sided-parts.mjs';
import { sellerWorld } from '../../packages/dacs-seller/test/helpers/buyer-credential-world.mjs';

// The real SDK refused the verified member. Exercise only the later seller
// guard on a separate SQLite backup of that exact admission. Nothing here
// returns to the running seller, signs a record or authorizes a payment.
export function openAdmission({ directory, listing, jobId, answer }, at, fresh) {
  const seller = listing.seller.identity.presentedBy;
  const release = RELEASE_BLOCKS.find(r => r.genesisHash === earlyRelease().genesisHash);
  const work = createContextWorkRegistry();
  let decision;
  const w = sellerWorld(directory, { listing, now: at, bind({ store, db, now, admission }) {
    const context = {}, stop = new AbortController();
    const profile = fresh?.profile ?? JSON.parse(db.prepare('SELECT profile FROM kit_purchase_profiles WHERE job = ?').get(jobId).profile);
    bindSellerProvider(context, { chain: { genesisHash: release.genesisHash }, release, policyDigest: release.approvedPolicyDigest,
      provider: { bindCounterparty() {} }, chosen: [], readIdentity: assert.fail, nodeSource: {},
      recordProof: { finalResultFrom: release.finalResultFrom }, signBytes: assert.fail, runCreate: assert.fail });
    const wire = wireTwoSidedHost({ context, db, store, dataDirectory: directory, seller, listing, profile, admission, now,
      track: work.track, stopped: () => false, signal: stop.signal, inspectWireOperation: () => ({ state: 'none' }),
      agent: { retainsCommitmentWork: () => false, retainsPaymentWork: () => false, holdsRecordedPayment: () => false },
    }, { ...twoSidedParts, signing: release.signing, stored: assert.fail,
      createSellerDirectedVet(ports) {
        decision = ports;
        return twoSidedParts.createSellerDirectedVet(ports);
      },
    });
    return { ...wire, stop() { stop.abort(); work.stop(); } };
  } }, fresh);

  // Supply just the unsigned decision input to the real atomic save, as
  // buyer-credential-host does. The read, admission, proof and dates are real.
  function stage() {
    const { buyer, vetOperationId } = w.row(jobId);
    assert.equal(vetOperationId, null);
    const hash = requirementHash(listing.buyerRequirement);
    const body = { jobId, evaluatedParty: buyer, bundleHash: answer.read.bundleHash, requirementHash: hash,
      generatedAt: answer.read.judgedAt, overallDecision: 'pass' };
    const operationId = 'vet-signature-' + sha256Hex('dacs-composite:v1:' + contentHash(body));
    decision.store.update(vetKey(seller, jobId), saved => {
      assert.equal(saved, null);
      decision.admission.keepVetOperation(jobId, operationId, { body, checkedBy: seller, requirementHash: hash, answer });
      return { evaluator: seller, body, operationId };
    });
  }
  return { ...w, stage, drain: work.drain };
}

export async function checkDate(proof, head) {
  const { jobId, answer, until } = proof;
  const { bundleHash, judgedAt } = answer.read;
  let w = openAdmission(proof, judgedAt);
  const start = () => w.wire.agent.commitmentStart(jobId, bundleHash);
  try {
    w.stage();
    assert.deepEqual(w.admission.credentialRead(jobId), { jobId, bundleHash, countsUntil: until });
    assert.equal(w.row(jobId).buyerCheck.judgedAt, judgedAt);
    const first = start();
    assert.ok(first.height >= earlyRelease().height && first.height <= head);
    assert.deepEqual(start(), first);
    w.close();
    w = openAdmission(proof, until);
    assert.deepEqual(start(), first);
    w.wire.agent.beforeSigning(jobId, bundleHash);
    w.state.now++;
    assert.throws(start, { code: 'PROFILE-JOB-MISSING', status: 409 });
    await w.drain();
    assert.throws(start);
    assert.equal(w.row(jobId).state, 'aborted');
    assert.equal(w.capacity.capacityReport().allotted, 0);
  } finally { w.close(); }
}
