import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { markClosedCommitment, trackCommitments, sweepCommitments } from '../src/devnet-demo/commitment-close.mjs';
import { bindCommitmentWindow, commitmentKey } from '../src/devnet-demo/commitment-window.mjs';
import { createExactOperatorApproval } from '../src/devnet-demo/operator-approval.mjs';
import { LISTING_RESUME_ACTION, assertApprovedCreate, retainedApprovalIncluded, resumeRetainedCreate } from '../src/devnet-demo/retained-resume.mjs';
import { confirmationFor, requestFor, sourceBinding, T0 } from './helpers/d5-policy-fixtures.mjs';
import { closeSource } from './helpers/commitment-close-world.mjs';
import { memoryJournal } from './helpers/anchor-isolated-fixture.mjs';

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

test('a never-executed approval mark applies only to a signature at its reference block, and a mark without one applies as before', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'TEST-never-runs-block-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const request = requestFor({ artifactKind: 'FinalityCommitmentRecord', nonce: 2 });
  const requestBytes = JSON.stringify(request), approvalHash = sha256Hex(requestBytes);
  const { jobId, logicalAddress, owner: claim, wallet: owner, network, chainIdentity } = request.content;
  const r1 = 100, r2 = 200;
  const signLine = (id, block, { ended = false, closing = ended, mismatchedNonce = false } = {}) => {
    const lines = [
      { format: 'dacs-node2-seller-policy-sign-authorization/v1', reservationId: id, approvalHash, requestBytes, totalOs: request.content.debit.totalOs, recordedAt: T0, operationId: `demo/artifact/${jobId}` },
      { format: 'dacs-node2-seller-policy-wallet-asked/v1', reservationId: id, approvalHash, recordedAt: T0, nonce: mismatchedNonce ? request.content.nonce + 1 : request.content.nonce, referenceBlock: block },
    ];
    if (closing && !mismatchedNonce) lines.push({ format: 'dacs-node2-seller-policy-wallet-closed/v1', reservationId: id, approvalHash, closingBlock: { number: block + 11, hash: sha256Hex(String(block + 11)), build: '1.0.0-rc.33 [[true,null],[null,null]]' }, recordedAt: T0 });
    if (ended) lines.push({ format: 'dacs-node2-seller-policy-attempt/v1', reservationId: id, approvalHash, outcome: 'released', reason: 'never-executed', recordedAt: T0 });
    return lines;
  };
  const readLedger = async (name, lines) => {
    const evidencePath = join(dir, name);
    await writeFile(evidencePath, `${lines.map((row) => JSON.stringify(row)).join('\n')}\n`);
    const approve = createExactOperatorApproval({ maxTotalOs: '10000000000', evidencePath, authorize: async () => true, sellerApproval: { mode: 'manual' }, now: () => T0 });
    return approve.approvedCreateRequests({ seller: claim, address: owner, sourceBinding });
  };
  const projectionAt = (referenceBlock) => {
    const tx = structuredClone(confirmationFor(request).response.data.transaction);
    tx.content.reference_block = referenceBlock;
    tx.hash = sha256Hex(JSON.stringify(tx.content));
    return tx;
  };
  const s1 = projectionAt(r1), s2 = projectionAt(r2);
  const artifact = s1.content.data[1].data;
  const input = { logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord', writer: claim };
  const key = commitmentKey(s1.content), pins = { network, chainIdentity, endpoint: sourceBinding.endpoint }, lane = nativeWalletLaneKey(pins, owner);
  const retained = { stage: 'issued', input, inputHash: sha256Hex(canonicalize(input)), transaction: { content: s1.content } };
  const id1 = randomUUID(), id2 = randomUUID(), idLegacy = randomUUID();
  const l1EndedL2Open = await readLedger('l1-ended.jsonl', [...signLine(id1, r1, { ended: true }), ...signLine(id2, r2)]);
  assert.deepEqual(l1EndedL2Open.map(({ neverRuns, referenceBlock }) => ({ neverRuns, referenceBlock })),
    [{ neverRuns: true, referenceBlock: r1 }, { neverRuns: undefined, referenceBlock: undefined }]);
  const l1EndedL2Closing = await readLedger('l2-closing.jsonl', [...signLine(id1, r1, { ended: true }), ...signLine(id2, r2, { closing: true })]);
  assert.equal(l1EndedL2Closing[1].closing, true);
  const l1OpenL2Ended = await readLedger('l2-ended.jsonl', [...signLine(id1, r1), ...signLine(id2, r2, { ended: true })]);
  const bothEnded = await readLedger('both-ended.jsonl', [...signLine(id1, r1, { ended: true }), ...signLine(id2, r2, { ended: true })]);
  const withoutBlock = await readLedger('legacy.jsonl', signLine(idLegacy, r1, { ended: true, mismatchedNonce: true }));
  assert.deepEqual(withoutBlock.map(({ neverRuns, referenceBlock }) => ({ neverRuns, referenceBlock })), [{ neverRuns: true, referenceBlock: undefined }]);

  const makeAnchor = (list) => {
    const journal = memoryJournal();
    let approved = 0, reopened = 0;
    const anchor = {
      kinds: new Set(kinds), claim, owner, pins, lane, signRpc: async () => 'TEST',
      keyFor: () => key, journal, resumeGateKey: 'TEST-gate',
      approvalQueue: (work) => work(), underPublicationLocks: (_addr, work) => work(),
      authorizeRetained: () => {}, retainedValidInVetMode: () => true, signedNothing: async () => false, snapshot: async () => ({}),
      retainedHash: async () => s2.hash, publicProjection: async () => s2,
      projectionAuthentic: (value, receipt) => value.hash === receipt.transactionRef.value,
      createBinding: (tx) => tx.content.data[1].metadata.artifactBinding,
      qualify: async () => 'TEST-gen',
      withheldReopen: { eligibility: async () => ({ status: 'never-transmitted' }), register: () => 'TEST-cap', reopen: async () => { reopened++; return { result: 200, response: {}, require_reply: false, extra: null }; } },
      runCreate: async (_op, work) => work({ guardedSigner: (sign) => sign }),
      observe: async () => ({ status: 'indeterminate' }), lateWriteWatch: () => undefined, now: () => T0,
      approvedCreateRequests: async () => list,
      approveRecorded: async (recorded) => { approved++; return { approval: { requestText: JSON.stringify(recorded), revision: () => 'r1', release: async () => {}, finish: async () => {} } }; },
      releaseRecordedUnsent: async () => {},
    };
    return { anchor, journal, counts: () => ({ approved, reopened }) };
  };
  const baseAnchor = makeAnchor(l1EndedL2Open).anchor;
  assert.equal((await assertApprovedCreate(baseAnchor, retained, s1)).neverRuns, true);
  assert.equal((await assertApprovedCreate(baseAnchor, retained, s2)).neverRuns, undefined);
  assert.equal((await assertApprovedCreate(makeAnchor(l1OpenL2Ended).anchor, retained, s1)).neverRuns, undefined);
  assert.equal((await assertApprovedCreate(makeAnchor(l1OpenL2Ended).anchor, retained, s2)).neverRuns, true);
  assert.equal((await assertApprovedCreate(makeAnchor(withoutBlock).anchor, retained, s1)).neverRuns, true);
  assert.equal((await assertApprovedCreate(makeAnchor(withoutBlock).anchor, retained, s2)).neverRuns, true);

  // Explicit resume of S2 proceeds when only S1's approval ended never-executed, and refuses once S2's own line ends.
  const listingRequest = requestFor({ artifactKind: 'Deliverable', nonce: 2, editArtifact: (a) => { a.listingId = 'TEST-listing'; } });
  listingRequest.content.artifactKind = 'Listing';
  listingRequest.content.jobId = 'listing:TEST-listing';
  const listingTx = (block) => {
    const tx = structuredClone(confirmationFor(listingRequest).response.data.transaction);
    tx.content.reference_block = block;
    tx.hash = sha256Hex(JSON.stringify(tx.content));
    return tx;
  };
  const ls2 = listingTx(r2), listingRetained = { stage: 'issued', input: { logicalAddress: listingRequest.content.logicalAddress, artifactKind: 'Listing', writer: claim, artifact: ls2.content.data[1].data }, transaction: ls2 };
  const makeListingAnchor = (list) => {
    const f = makeAnchor(list);
    f.anchor.retainedHash = async () => ls2.hash;
    f.anchor.publicProjection = async () => ls2;
    f.anchor.createBinding = () => ({});
    return f;
  };
  for (const [list, refused] of [[l1EndedL2Open, false], [l1EndedL2Closing, 'closing'], [bothEnded, true]]) {
    const f = makeListingAnchor(list.map(item => ({ ...item, request: listingRequest })));
    await f.journal.put(key, { ...listingRetained, hash: ls2.hash });
    const run = resumeRetainedCreate(f.anchor, { logicalAddress: listingRequest.content.logicalAddress, artifactKind: 'Listing', explicit: LISTING_RESUME_ACTION, currentAuthorization: () => true });
    if (refused === 'closing') {
      await assert.rejects(run, { code: 'not_resumable', message: /closing block/ });
      assert.deepEqual(f.counts(), { approved: 0, reopened: 0 });
    } else if (refused) {
      await assert.rejects(run, { code: 'not_resumable', reason: 'never-executed' });
      assert.deepEqual(f.counts(), { approved: 0, reopened: 0 });
    } else {
      await run;
      assert.deepEqual(f.counts(), { approved: 1, reopened: 1 });
    }
  }

  // After the deadline, commitment-close ignores S1's proof for S2 and waits for S2's own proof.
  const bytes = Buffer.from(JSON.stringify(s2)), artifactHash = createHash('sha256').update(bytes).digest('hex');
  for (const [list, resolved] of [[l1EndedL2Open, false], [bothEnded, true]]) {
    const artifacts = memoryJournal(), source = memoryJournal();
    await artifacts.put(key, { ...retained, hash: s2.hash });
    await source.put(`eb/${encodeURIComponent(lane)}/${artifactHash}/p1/signed`, { lane, artifactHash, passId: 'p1', state: 'signed', operationId: key, bytes: bytes.toString('base64') });
    bindCommitmentWindow(artifacts, () => ({ agreementHash: artifact.agreementHash, agreement: { terms: { deadline: T0 } } }), () => T0);
    const approvals = { owner, claim, approvedCreateRequests: async () => list, createBinding: (tx) => tx.content.data[1].metadata.artifactBinding };
    // The approval line alone cannot close a retained hash. Give S2 its own confirmed window.
    let locked = false, now = 0;
    const node = { head: r2 + 10, number: s2.content.nonce - 1, known: true, calls: [], blocks: [] };
    const sourceReads = closeSource(pins, s2, node, () => assert.equal(artifacts.rows.get(key).commitmentClose.hash, s2.hash), () => locked);
    const chain = { source: { ...sourceReads, currentLocal: () => ({ connectionId: 'TEST' }) } };
    const withWalletNonceLock = async (_scope, work) => {
      locked = true;
      try { return await work(); } finally { locked = false; }
    };
    trackCommitments({
      session: { address: owner, artifactJournal: artifacts, transport: { pins, journal: source, withWalletNonceLock } },
      claim, chain, stateLock: { held: () => true }, approve: {},
      withheldReopen: { eligibility: async () => ({ status: 'never-transmitted' }) },
      authenticate: (row, tx) => assertApprovedCreate(approvals, row, tx),
    }, () => now);
    await markClosedCommitment(artifacts, key);
    const marked = (await artifacts.get(key)).commitmentClose;
    assert.deepEqual([marked.resolved, marked.neverRuns, marked.reason], [undefined, undefined, 'waiting for closing block']);
    await sweepCommitments(artifacts);
    const waiting = (await artifacts.get(key)).commitmentClose;
    assert.deepEqual([waiting.resolved, waiting.neverRuns, waiting.closingBlock], [undefined, undefined, undefined]);
    if (resolved) {
      node.head = r2 + 11 + 16;
      now += 120_000;
      await sweepCommitments(artifacts);
      const close = (await artifacts.get(key)).commitmentClose;
      assert.deepEqual([close.resolved, close.neverRuns, close.proven], [true, true, true], close.reason);
      assert.equal(close.closingBlock.number, r2 + 11);
      assert.ok(node.blocks.some(block => block.locked));
    }
  }
});
