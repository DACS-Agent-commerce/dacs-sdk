import test from 'node:test';
import assert from 'node:assert/strict';
const { partyVetCompositeAddress } = await import('@kynesyslabs/dacs');
const { snapshot } = await import('../../packages/dacs-client/src/dacs/sr2-artifact-snapshot.mjs');
import { world } from './buyer-step-world.mjs';

const read = input => snapshot(input, code => { throw Object.assign(new Error(code), { code }); });

test('only the exact signed buyer composite at the seller subject address is a Vet CREATE', async t => {
  const w = await world(t);
  await new Promise(resolve => setImmediate(resolve));
  const artifact = w.local, writer = w.buyer.claim, jobId = artifact.jobId;
  const logicalAddress = partyVetCompositeAddress(jobId, w.seller.claim);
  const input = { artifact, jobId, writer, logicalAddress, artifactKind: 'CompositeVerificationRecord' };
  assert.deepEqual(read(input).artifact, artifact);
  const changed = patch => ({ artifact: { ...artifact, ...patch } });
  for (const patch of [
    { artifactKind: undefined }, { artifactKind: 'Agreement' }, { artifactKind: 'Other' },
    { logicalAddress: partyVetCompositeAddress(jobId, writer) }, { writer: w.seller.claim }, { jobId: jobId + 'x' },
    changed({ generatedAt: artifact.generatedAt + 1 }), changed({ extra: true }),
    changed({ artifactType: input.artifactKind }), changed({ signature: { ...artifact.signature, value: 'A'.repeat(86) } }),
    changed({ jobId: jobId + 'x' }), changed({ evaluatedParty: writer }),
  ]) assert.throws(() => read({ ...input, ...patch }), { code: 'invalid' });
});
