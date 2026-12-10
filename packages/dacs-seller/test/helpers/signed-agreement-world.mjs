// A real seller agent over a buyer's signed Agreement CREATE, and the shipped purchase resolver over its durable session. The
// buyer signs the CREATE, the agent's Agreement read authenticates that signature, and the agent retains the CREATE when it commits.
import assert from 'node:assert/strict';
import { contentHash, fixedPriceAgreementLogicalAddress, sha256Hex } from '@kynesyslabs/dacs';

// Imported dynamically: a test that lifts the client's purchase hold registers its hook first, and every module that reaches the
// client must load after it.
const { commitmentFixture } = await import('./commitment-fixture.mjs');
const { buyer, JOB, NOW } = await import('./protocol-fixture.mjs');
const { fixtureRef, fixtureTxRef } = await import('./local-anchor-fixture.mjs');
const { sellerRecordsPurchaseResolver } = await import('../../src/devnet-demo/seller-purchase-source.mjs');

/** The buyer's signed Agreement CREATE for `agreement`, carrying `binding` on the network and chain identity it names. */
export function signedAgreementCreate(agreement, binding) {
  const logicalAddress = fixedPriceAgreementLogicalAddress(agreement.jobId);
  const content = { type: 'storageProgram', from: buyer.address, network: binding.network, chainIdentity: binding.chainIdentity, nonce: 1, timestamp: NOW,
    data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', programName: logicalAddress, data: agreement,
      metadata: { logicalAddress, artifactKind: 'Agreement', contentHash: contentHash(agreement), networkBinding: binding } }] };
  const hash = sha256Hex(JSON.stringify(content));
  return { content, hash, signature: { type: 'ed25519', data: `0x${buyer.signBytes(Buffer.from(hash)).toString('hex')}` } };
}

// Whether `projection` is exactly what the buyer signed (Ed25519 signatures are deterministic, so the buyer's key reproduces them).
const buyerSigned = (projection) => projection?.hash === sha256Hex(JSON.stringify(projection.content))
  && projection.signature?.data === `0x${buyer.signBytes(Buffer.from(projection.hash)).toString('hex')}`;

/**
 * A real agent that has not yet committed, whose Agreement read authenticates only the buyer's own signature, and the shipped
 * resolver over its durable session. `reads` counts payment observations.
 */
export async function agreementAgentWorld(t) {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  f.controls.read = (query) => {
    if (!buyerSigned(query.signedProjection)) return { disposition: 'rejected' };
    const row = f.controls.agreement;
    return { disposition: 'present', artifact: structuredClone(row.artifact), ref: fixtureRef(query.logicalAddress, contentHash(row.artifact)),
      native: { source: 'TEST-native-agreement', evidenceMode: 'TEST-writer-proof', nativeAddress: row.receipt.nativeAddress, txRef: fixtureTxRef(row.receipt) } };
  };
  const reads = { count: 0 };
  const resolve = sellerRecordsPurchaseResolver({ sessionOf: (jobId) => agent.durableSessionOf(jobId), buyerAccess: () => ({ allowsWallet: () => true }), now: () => NOW,
    observePayment: (query) => { reads.count += 1; return { disposition: 'absent', jobId: query.jobId, agreementHash: query.agreementHash, observedAt: query.observedAt }; } });
  return { f, agent, agreement, resolve, reads };
}

/** An agent world that committed after authenticating and retaining the buyer's signed Agreement CREATE for `binding`. */
export async function retainedWorld(t, binding) {
  const world = await agreementAgentWorld(t);
  const projection = signedAgreementCreate(world.agreement, binding);
  assert.equal((await world.agent.commit({ jobId: JOB, signedProjection: projection })).status, 'committed');
  assert.deepEqual(world.agent.durableSessionOf(JOB).agreementSignedProjection, projection, 'the agent retained the signed CREATE it authenticated');
  return world;
}
