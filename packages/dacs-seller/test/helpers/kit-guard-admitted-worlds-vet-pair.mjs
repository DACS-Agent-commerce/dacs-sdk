// The valid world of the two-sided host's saved pair reader, `twoSidedHost.readVetPair`: the real host over
// seller-checks-world.mjs, with both signed Vet records of one admitted job saved in its stores and readable on its chain double.
// seller-fast-pair-reads.test.mjs reads the same pair through the seller agent. Run by kit-guard-probe.mjs's `admittedGroup` case.
import { privateDirectory, target } from './kit-guard-world-target.mjs';

// The receipt as the chain reader proves it: a CREATE by `writer`.
function provenReceipt({ canonicalize, logicalToStorageProgramName }, receipt, writer) {
  const { logicalAddress, observedAt, contentHash: valueHash } = receipt;
  const proof = { proofVersion: '1', chainIdentity: 'a'.repeat(64), writer: writer.address, operation: 'create', signedTransactionHash: 'b'.repeat(64),
    finalityProofHash: 'c'.repeat(64), nativeRead: { observedAt, programName: logicalToStorageProgramName(logicalAddress), valueHash } };
  return { ...receipt, nonce: '2', finalityProfile: 'demos-bft-confirmed-native-read', transactionRef: { ...receipt.transactionRef, kind: 'demos-storage-program' },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') } };
}

async function vetPairGroup(context) {
  const core = await import('@kynesyslabs/dacs');
  const { BASE_REQUIREMENT, canonicalize, contentHash, evaluationDigest, expectedEvaluations, sha256Hex, vetKey } = core;
  const { READ_PEER_CREATE } = await import('../../src/dacs/demos-sr2-adapter.mjs');
  const { fixtureIdentityBundle } = await import('../fixtures/listings.mjs');
  const { proposalAdmissionFixture } = await import('./proposal-admission-fixture.mjs');
  const { buyer, seller, JOB, NOW } = await import('./protocol-fixture.mjs');
  const { world } = await import('./seller-checks-world.mjs');
  const { FIXTURE_PROFILE } = await import('./wire-authority-fixture.mjs');
  const parties = { buyer: buyer.claim, seller: seller.claim }, registryHash = sha256Hex('TEST guard world registry');
  const saved = new Map(), writes = new Map(), reads = { own: 0, peer: 0 };
  let f = null, own = null, sends = 0;
  const counts = { get signs() { return f?.signed.length ?? 0; }, get sends() { return sends; } };
  const chainRead = (address) => structuredClone(writes.get(address));

  const prepare = async () => {
    f = await proposalAdmissionFixture(context, { assembled: true, vetMode: 'counterparty', buyerRequirement: BASE_REQUIREMENT });
    const agent = await f.open(), sellerBundle = fixtureIdentityBundle(seller, NOW);
    const { buyerIdentityBundle: buyerBundle } = await f.proposal(agent, JOB, { sellerBundle, sellerRecord: { requirement: BASE_REQUIREMENT } });
    const saidContext = f.contexts.get(JOB);
    saidContext.vetRequirements[1].requirement = structuredClone(BASE_REQUIREMENT);
    const { input: { generatedAt, ...input }, vetRequirements } = saidContext;
    const requirements = { buyerAboutSeller: BASE_REQUIREMENT, sellerAboutBuyer: f.listing.buyerRequirement };
    const { evaluations } = expectedEvaluations({ job: JOB, parties }, requirements);
    const { records, receipts } = f.admission.retain(), byHash = new Map(records), [ours, theirs] = records.map(([, record]) => record);
    for (const [hash, receipt] of receipts) {
      const artifact = byHash.get(hash);
      writes.set(receipt.logicalAddress, { status: 'present', artifact, receipt: provenReceipt(core, receipt, artifact === ours ? seller : buyer) });
    }
    // The seller's own row, as its decision saved it, and the job's party-vet state with the buyer's record.
    const { signature, ...body } = ours;
    const asked = expectedEvaluations({ job: JOB, profile: sha256Hex(canonicalize(FIXTURE_PROFILE)), chain: FIXTURE_PROFILE.chainIdentity,
      parties: { ...parties, orchestrator: seller.claim } }, requirements).evaluations.sellerAboutBuyer;
    own = { evaluator: seller.claim, body, signature, receipt: chainRead(input.buyer.vetRecordRef.anchor.locator).receipt, evaluation: evaluationDigest(asked),
      registryHash, presence: { sessionRecipeRegistrySnapshotHash: registryHash } };
    const until = NOW + 600000;
    saved.set('party-vet/' + sha256Hex(canonicalize([seller.claim, JOB])), { version: 'dacs-devnet-demo-party-vet-state/v2', revision: 1, writer: seller.claim, jobId: JOB,
      binding: { buyerIdentityBundle: buyerBundle }, presentation: { bundle: sellerBundle, challenge: { for: evaluations.buyerAboutSeller, nonce: sellerBundle.sessionNonce, until } },
      lifecycle: { state: 'selected', selected: generatedAt, times: [generatedAt] }, seller: { input, vetRequirements }, directedRecord: ours, counterpartyRecord: theirs });
    const copies = vetKey(buyer.claim, JOB) + '/copies', id = sha256Hex(canonicalize(theirs));
    saved.set(copies, { proven: [{ id, content: contentHash(theirs) }], unproven: [], leftOut: false, notKept: [] });
    saved.set(copies + '/' + id, theirs);

    const publish = async () => { sends++; throw new Error('TEST unexpected publish'); };
    const w = world(privateDirectory(context), {
      profile: FIXTURE_PROFILE,
      provider: {
        policyDigest: 'b'.repeat(64),
        vetStore: { read: (key) => structuredClone(saved.get(key) ?? null), update: () => { throw new Error('TEST unexpected store write'); },
          entries: () => { throw new Error('TEST unexpected store scan'); } },
        recordProof: { finalResultFrom: 'not-active', readTransaction: async (hash) => ({ row: { hash, status: 'confirmed', content: { to: 'stor-peer' }, signature: {} } }) },
        reader: { read: async (address, options) => { reads.peer++; await options[READ_PEER_CREATE]('b'.repeat(64), 'stor-peer', options.signal); return chainRead(address); },
          verifyReceipt: () => 'valid' },
        anchor: { publish, readRetained: async ({ logicalAddress }) => { reads.own++; return chainRead(logicalAddress); }, verifyReceipt: () => 'valid' },
      },
      parts: { stored: () => true, createSellerDirectedVet: () => ({ saved: () => structuredClone(own) }) },
    }, parties);
    context.after(() => w.close());
    w.state.now = NOW;
    const buyerChallenge = { nonce: buyerBundle.sessionNonce, until: f.store.challenges.retained(buyerBundle.sessionNonce).expiresAt };
    return { w, ours, theirs, request: { jobId: JOB, evaluations, context: saidContext, buyerBundle, sellerBundle, buyerChallenge } };
  };
  const entry = await target(context, counts, { issued: true, prepare, call: async ({ w, ours, theirs, request }) => {
    const pair = await w.wire.agent.readVetPair(request, { signal: w.stop.signal }), peer = await pair.receiptOf(theirs);
    return { ownRecord: contentHash({ ...pair.row.body, signature: pair.row.signature }) === contentHash(ours), peerReceipt: { from: peer.from, state: peer.receipt.state }, reads: { ...reads },
      snapshot: pair.sessionRecipeRegistrySnapshotHash === registryHash };
  } });
  context.controls.reads = { ...reads };
  return { 'twoSidedHost.readVetPair': entry };
}

/** The pair reader's group for ADMITTED_GROUPS. */
export const VET_PAIR_GROUPS = Object.freeze({ 'vet-pair': { entries: ['twoSidedHost.readVetPair'], run: vetPairGroup } });
