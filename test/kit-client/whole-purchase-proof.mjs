import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { BASE_REQUIREMENT, NO_CHOICE, identityBundleHash, requirementHash } from '@kynesyslabs/dacs';
import { composeBuyerTwoSided as compose } from '../../packages/dacs-client/src/host/two-sided-composition.mjs';
import { composePurchaseChecks } from '../../packages/dacs-client/src/host/purchase-checks.mjs';
import { openBuyerPresentation } from '../../packages/dacs-client/src/dacs/buyer-presentation.mjs';
import { claimForAddress } from '../../packages/dacs-client/src/signatures.mjs';
import { createOwnListStore } from '../../packages/dacs-client/src/host/own-list-store.mjs';
import { attachIdentityPresentation, buildUnsignedIdentityBundle } from '../../packages/dacs-seller/src/dacs/listing.mjs';
import { withDomainProof } from './whole-purchase-release.mjs';

const method = 'demos-gcr-domain';
const stronger = withDomainProof(BASE_REQUIREMENT);
let host;

export function composeBuyerTwoSided(input) {
  // For the isolated read use terms that already require the proof. Leave
  // both the recipe registry and the node's inability to prove links intact.
  host = process.argv[4] === 'link-proof' ? { ...input, choice: { ...NO_CHOICE, domain: true } }
    : { ...input, baseRequirement: stronger };
  return compose(host);
}

export async function unavailable({ world, buyer, service, accountId }) {
  const { db } = host;
  const { seller, listingId, version, protocol, idempotencyKey } = world.selection(buyer);
  createOwnListStore({ db, accountId }).add(seller, Date.now());
  const selection = { seller, listingId, version, protocol, idempotencyKey, accountId, walletAddress: world.options.buyerAddress };
  const prompts = world.prompts.length;
  for (const key of [idempotencyKey, idempotencyKey, 'TEST-next-demand']) {
    await assert.rejects(service.prepare({ ...selection, idempotencyKey: key }), { code: 'REQUIREMENT-NOT-OFFERED' });
    assert.equal(db.prepare("SELECT count(*) AS n FROM operations WHERE kind = 'purchase'").get().n, 0);
    assert.equal(world.prompts.length, prompts);
  }
  assert.deepEqual(world.nativeSignatures, []);
  assert.deepEqual(world.node.broadcasts.map(tx => tx.content.data[1].metadata.artifactKind), ['Listing']);
}

async function present(world, operation) {
  const { db, store } = host;
  const { jobId } = operation.terms.protocol;
  const { signer, listing } = world;
  const jobs = {
    read(job) {
      const row = db.prepare('SELECT id, terms, status FROM operations WHERE job_id = ?').get(job);
      assert.equal(row.id, operation.id);
      assert.equal(row.status, 'agreement_pending');
      const terms = JSON.parse(row.terms);
      assert.equal(terms.protocol.partyCheck, 'two-sided');
      assert.deepEqual(terms.protocol.requirement, stronger);
      return { operationId: row.id, standing: 'unpaid', deadline: Date.parse(operation.expiresAt),
        session: { job, parties: { buyer: claimForAddress(terms.buyer.wallet), seller: terms.seller.claim } },
        requirements: { buyerAboutSeller: terms.protocol.requirement, sellerAboutBuyer: listing.buyerRequirement } };
    },
    end: () => assert.fail('the fixture presentation must prove DID control'),
  };
  const reader = await openBuyerPresentation({ db, store, jobs,
    clock: () => ({ now: Date.now(), uncertainty: host.clockUncertaintyMs }) });
  const fromSeller = body => ({ connection: world.config.publicOrigin, sender: () => signer.claim,
    bytes: Buffer.from(JSON.stringify({ jobId, ...body })) });
  const issued = await reader.issue(fromSeller({ ...jobs.read(jobId).session.parties, idempotencyKey: randomUUID() }));
  assert.equal(issued.refusal, null);
  const unsigned = buildUnsignedIdentityBundle({ address: signer.address, presentedAt: Date.now(),
    sessionNonce: issued.challenge.sessionNonce, claims: listing.seller.identity.claims.slice(1) });
  const bundle = attachIdentityPresentation(unsigned, signer.signBytes(Buffer.from(unsigned.message)).toString('base64url'));
  const received = await reader.receive(fromSeller({ identityBundle: bundle }));
  assert.equal(received.refusal, null);
  assert.deepEqual(reader.accepted(jobId).presented.bundle, bundle);
  return bundle;
}

export async function savedProof(world, operation) {
  const bundle = await present(world, operation);
  const { jobId, credentialLimits, requirementHash: hash } = operation.terms.protocol;
  assert.equal(hash, requirementHash(stronger));
  const { twoSidedPorts } = composePurchaseChecks(host);
  const input = { jobId, bundle, signedBy: world.signer.address.slice(2), limits: credentialLimits,
    evaluatedAt: Date.now(), earlier: null, acceptInCode: false };
  // DACS-1 DCR-3/4 and DACS-2 7.4.3 step 4 distinguish these two cases.
  for (const [requiredDomainMethod, decision, reason] of [
    [null, 'indeterminate', 'record-not-provable'], [method, 'error', 'recipe-not-usable'],
  ]) {
    const { read, keep } = await twoSidedPorts.credentials.read({ ...input, requiredDomainMethod });
    const link = read.credentials.find(c => c.claim === 'domain:shop.example.com');
    assert.equal(link.decision, decision);
    assert.equal(link.reason, reason);
    assert.equal(link.controlled, false);
    assert.deepEqual(keep, []);
    if (requiredDomainMethod) {
      assert.equal(read.bundleHash, identityBundleHash(bundle));
      host.db.prepare('INSERT INTO credential_reads VALUES (?, ?, ?, ?, ?)').run(jobId, read.bundleHash, hash,
        read.judgedAt, JSON.stringify(read));
    }
  }
  const db = new DatabaseSync(join(world.options.stateDir, 'purchases.sqlite'), { readOnly: true });
  try {
    const { purchaseChecks } = composePurchaseChecks({ ...host, db });
    assert.equal(purchaseChecks.credentialsOf(operation).jobId, jobId);
    assert.equal(purchaseChecks.requiredCredentials(operation, Date.now()), 'unknown');
    assert.equal(db.prepare('SELECT count(*) AS n FROM credential_passes').get().n, 0);
  } finally { db.close(); }
  assert.deepEqual(world.nativeSignatures, []);
  assert.deepEqual(world.node.broadcasts.map(tx => tx.content.data[1].metadata.artifactKind), ['Listing']);
}

// A cancelled job and a fresh one can name the very same seller and domain.
// The fresh answer must stay bound to its own challenge and requirement.
export async function separateReads(world, buyer, first) {
  const { purchaseService: service, accountId } = buyer;
  const prior = await present(world, first);
  const oldJob = first.terms.protocol.jobId;
  assert.equal((await service.cancel({ accountId, operationId: first.id })).cancelled, true);
  const { listingId, version, seller, protocol } = world.selection(buyer);
  const { operation: next } = await service.prepare({ accountId, listingId, version, seller, protocol,
    idempotencyKey: 'TEST-new-challenge', walletAddress: world.options.buyerAddress });
  const newJob = next.terms.protocol.jobId;
  assert.notEqual(newJob, oldJob);
  await savedProof(world, next);
  const { purchaseChecks } = composePurchaseChecks(host);
  const read = purchaseChecks.credentialsOf(next);
  assert.notEqual(read.bundleHash, identityBundleHash(prior));
  // Simulate a misfiled answer without changing either signed presentation.
  const copied = host.db.prepare(`INSERT INTO credential_reads
    SELECT ?, bundle_hash, requirement_hash, read_at, answer FROM credential_reads WHERE job_id = ?`).run(oldJob, newJob);
  assert.equal(copied.changes, 1);
  assert.equal(purchaseChecks.credentialsOf(first), null);
  assert.equal(purchaseChecks.requiredCredentials(first, Date.now()), 'unknown');
  assert.deepEqual(purchaseChecks.credentialsOf(next), read);
}
