import assert from 'node:assert/strict';
import test from 'node:test';
import { retainedApprovalIncluded } from '../src/devnet-demo/retained-resume.mjs';
import { confirmationFor, requestFor } from './helpers/d5-policy-fixtures.mjs';

const kinds = ['Listing', 'FinalityCommitmentRecord', 'CompositeVerificationRecord', 'Deliverable', 'SettlementEvidence'];

// The anchor's authenticated projection and inclusion ports; the integration tests exercise the real transport readers.
function fixture(kind) {
  const request = requestFor({ artifactKind: kind === 'Listing' ? 'Deliverable' : kind });
  request.content.artifactKind = kind;
  if (kind === 'Listing') request.content.jobId = 'listing:TEST-listing';
  const projection = confirmationFor(request).response.data.transaction, hash = projection.hash;
  const retained = { input: { logicalAddress: request.content.logicalAddress, artifactKind: kind, writer: request.content.owner,
    artifact: { listingId: 'TEST-listing' } } };
  let reads = 0;
  const anchor = {
    kinds: new Set(kinds), claim: request.content.owner, owner: request.content.wallet,
    keyFor: (address) => address, journal: { get: async () => retained },
    retainedHash: async () => hash, publicProjection: async () => projection,
    projectionAuthentic: (value, receipt) => value === projection && receipt.transactionRef.value === hash,
    createBinding: () => ({ jobId: kind === 'Listing' ? undefined : request.content.jobId }),
    observeSource: async (selected) => { reads++; assert.equal(selected, hash); return { disposition: 'included', receipt: { hash } }; },
  };
  return { anchor, request, retained, hash, reads: () => reads };
}

for (const kind of kinds) test(`retained approval inclusion matches the exact CREATE and hash for ${kind}`, async () => {
  const f = fixture(kind);
  assert.equal(await retainedApprovalIncluded(f.anchor, f.request), true);
  assert.equal(f.reads(), 1);
});

for (const field of ['nonce', 'timestamp', 'wallet', 'owner', 'jobId', 'network', 'chainIdentity', 'artifactKind', 'logicalAddress', 'programName', 'contentHash', 'envelopeHash', 'exactCreate', 'exactStorageBytes', 'deliveryBinding', 'debit']) {
  test(`retained approval inclusion keeps a different ${field} held`, async () => {
    const f = fixture('FinalityCommitmentRecord'), request = structuredClone(f.request);
    request.content[field] = field === 'debit' ? { ...request.content.debit, totalOs: '1' } : 'different';
    assert.equal(await retainedApprovalIncluded(f.anchor, request), false);
    assert.equal(f.reads(), 0, 'unmatched bytes cannot query inclusion');
  });
}

for (const outcome of ['absent', 'pending', 'wrong-hash', 'unreadable']) test(`retained approval inclusion keeps ${outcome} evidence held`, async () => {
  const f = fixture('FinalityCommitmentRecord');
  f.anchor.observeSource = async () => {
    if (outcome === 'unreadable') throw new Error('TEST inclusion unavailable');
    return { disposition: outcome === 'wrong-hash' ? 'included' : outcome, receipt: { hash: 'another hash' } };
  };
  if (outcome === 'unreadable') await assert.rejects(retainedApprovalIncluded(f.anchor, f.request), /inclusion unavailable/);
  else assert.equal(await retainedApprovalIncluded(f.anchor, f.request), false);
});

for (const changed of ['missing intent', 'other writer', 'other kind', 'missing projection', 'unauthenticated projection', 'ambiguous hash']) {
  test(`retained approval inclusion keeps ${changed} held`, async () => {
    const f = fixture('FinalityCommitmentRecord');
    if (changed === 'missing intent') f.anchor.journal.get = async () => null;
    if (changed === 'other writer') f.retained.input.writer = 'another seller';
    if (changed === 'other kind') f.retained.input.artifactKind = 'Deliverable';
    if (changed === 'missing projection') f.anchor.publicProjection = async () => null;
    if (changed === 'unauthenticated projection') f.anchor.projectionAuthentic = () => false;
    if (changed === 'ambiguous hash') f.anchor.retainedHash = async () => null;
    assert.equal(await retainedApprovalIncluded(f.anchor, f.request), false);
    assert.equal(f.reads(), 0);
  });
}
