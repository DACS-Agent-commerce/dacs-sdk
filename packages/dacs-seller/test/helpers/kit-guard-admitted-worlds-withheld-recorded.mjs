// Valid worlds for the guarded entries that act on a CREATE whose first broadcast was withheld: the Vet provider's explicit
// resume, the seller Node wallet's withheld-broadcast reopen and its new approval of a recorded request. They join the groups of
// kit-guard-admitted-worlds.mjs and run the same way: every module is imported inside a run, and `target` measures each call.
// Each target is set up afresh while admitted, so its held call is made on the same world with the guard set off.
import { isDeepStrictEqual } from 'node:util';
import { target } from './kit-guard-world-target.mjs';

// The wire's longest signed lifetime of a proof.
const PROOF_LIFETIME_MS = 30_000;

// The Vet provider's explicit resume over the resume host world (seller-resume-host-world.mjs) in its orchestrator Vet mode: a
// first context request whose seller Vet CREATE is withheld, then the provider's resume of it, called with the buyer's proof the
// host's own explicit resume verifies. `signs` counts transaction signatures and `sends` broadcasts.
async function vetResumeGroup(context) {
  const hosts = await import('./seller-resume-host-world.mjs');
  const { buyer } = await import('./protocol-fixture.mjs');
  const { compositeVerificationAddress, sha256Hex } = await import('@kynesyslabs/dacs');
  const { DACS_SELLER_HTTP_PATHS: PATHS, signExplicitCreateResume, wireRequestHash } = await import('@kynesyslabs/dacs/wire');
  const { createExplicitResume } = await import('../../src/dacs/explicit-resume.mjs');
  const { createResumeProofLedger } = await import('../../src/dacs/resume-proof-ledger.mjs');
  const { sellerContextScopeHash } = await import('../../src/dacs/seller-transport-auth.mjs');
  let r = null;
  const counts = { get signs() { return r?.world.trace.events().filter((event) => event === 'sign').length ?? 0; }, get sends() { return r?.effects().broadcastTx ?? 0; } };
  // The buyer's proof for the accepted context request, signed under its scope hash over the withheld Vet's scope.
  const admitterFor = async (jobId, body, address) => {
    const { wire } = r.world.driver, agreementHash = sellerContextScopeHash(body.scope);
    const explicit = createExplicitResume({ wire: { binding: wire.binding, local: wire.connection, now: r.clock.now }, ledger: createResumeProofLedger({ dataDirectory: r.files.dataDirectory }) });
    const signed = await wire.signRequest(PATHS.context, body, { jobId, agreementHash });
    const payload = { version: '1', kind: 'explicit-create-resume', buyer: buyer.claim, seller: r.world.signer.claim, listingPin: signed.payload.listingPin, jobId, path: PATHS.context,
      agreementHash, requestHash: wireRequestHash(signed.payload), nonce: Buffer.from(sha256Hex(`TEST-guard-vet-${jobId}`).slice(0, 32), 'hex').toString('base64url'),
      expiresAt: r.clock.now() + PROOF_LIFETIME_MS, profile: wire.binding.profile, ...(await r.scope(jobId, address)) };
    const header = await signExplicitCreateResume(payload, { signer: { claim: buyer.claim, sign: buyer.signBytes }, binding: wire.binding, local: wire.connection(), now: r.clock.now() });
    return { admitResume: explicit.admitterFor({ header, request: signed.payload, delegation: null }), expectedAgreementHash: agreementHash };
  };
  const withheldVet = async () => {
    let provider = null;
    r = await hosts.resumeHostWorld(context, { vetResume: (composed) => { provider = composed; return composed.resumeWithheldVet; } });
    const jobId = hosts.resumeJob(1), address = compositeVerificationAddress(jobId, r.world.signer.claim);
    const { answer, body } = await r.firstContext(jobId, { withhold: address });
    const retained = await hosts.assertWithheld(r, jobId, answer, address);
    r.clock.advance(hosts.PAST_LEASE_MS);
    return { provider, body, sent: () => r.broadcasts(jobId, address), retained, resume: await admitterFor(jobId, body, address) };
  };
  return {
    'agreementContextProvider.resumeWithheldVet': await target(context, counts, { issued: true, prepare: withheldVet, call: async ({ provider, body, sent, retained, resume }) => {
      const answer = await provider.resumeWithheldVet(body, { writable: () => true, ...resume });
      return { status: answer.status, retainedSent: isDeepStrictEqual(sent(), [retained]) };
    } }),
  };
}

// The Listing world of seller-withheld-world.mjs, in manual approval mode: a Listing publication whose first CREATE broadcast a
// re-applied purchase hold withheld, over the production wallet-session port. Resolves the world's counters (`signs` counts
// transaction signatures and `sends` the node's broadcasts) and `withheld()`, which opens a fresh world and resolves it with the
// retained CREATE, its scope, the finalized session's wallet view and the request the manual approval recorded for it.
async function withheldListings(context) {
  const listings = await import('./seller-withheld-world.mjs');
  let w = null;
  const counts = { get signs() { return w?.signatures.length ?? 0; }, get sends() { return w?.node.broadcasts.length ?? 0; } };
  const withheld = async () => {
    w = await listings.listingResumeWorld(context);
    const retained = await listings.assertWithheld(w, await w.withhold());
    const recorded = w.world.ledgerLines().find((line) => line.decision === 'approved');
    return { w, retained, scope: { operationId: await w.operationId(), lane: w.lane, hash: retained.hash }, wallet: w.session.walletFactory(), request: JSON.parse(recorded.requestBytes) };
  };
  return { counts, withheld };
}

// The finalized session's withheld-broadcast reopen: `register` of the withheld Listing CREATE's scope, and `reopen` on a capability
// registered while admitted, called as the resume calls it: in a job-resume pass of that operation, on a new approval of its
// recorded request. The pass checks the guard itself (effectBoundary), so a held reopen opens its pass while the fixture setter
// admits and sets the guard off inside it, right before the reopen.
async function withheldReopenGroup(context) {
  const { SELLER_WALLET_LANE } = await import('../../src/devnet-demo/artifact-anchor.mjs');
  const { sellerWithheldReopen } = await import('../../src/devnet-demo/seller-wallet-session.mjs');
  const { storageWriteRpcSigner } = await import('../../src/devnet-demo/storage-write-recovery.mjs');
  const { mnemonicSigner } = await import('./seller-wallet-session-world.mjs');
  const { counts, withheld } = await withheldListings(context);
  const signer = await mnemonicSigner(), signRpc = storageWriteRpcSigner(signer, signer.claim);
  const registration = (scope) => ({ ...scope, operationClass: 'job-resume', currentAuthorization: () => true });
  const reopenable = async () => {
    const world = await withheld(), reopen = sellerWithheldReopen(world.w.session);
    return { ...world, reopen, hold: (await world.wallet.approveRecorded(world.request)).approval, capability: reopen.register(registration(world.scope)) };
  };
  // The pass wraps the RPC signer (the boundary checks the guard as it does) before a held call sets the guard off.
  const reopenInResumePass = ({ w, scope, hold, reopen, capability }) => {
    const held = context.guard === 'held';
    if (held) context.setGuard('testnet-tp1');
    const resume = { operationId: scope.operationId, retainedHash: scope.hash, acknowledged: () => true };
    return w.world.port.runCreate({ operationId: scope.operationId, lane: SELLER_WALLET_LANE, operationClass: 'job-resume', currentAuthorization: () => true, approvalRef: hold, resume },
      ({ guardedSigner }) => {
        const passSigner = guardedSigner(signRpc);
        if (held) context.setGuard('off');
        return reopen.reopen({ capability, signRpc: passSigner });
      });
  };
  return {
    'withheldReopen.register': await target(context, counts, { issued: true, prepare: withheld, call: async ({ w, scope }) => {
      const reopen = sellerWithheldReopen(w.session), capability = reopen.register(registration(scope));
      return { frozenCapability: Object.isFrozen(capability), eligibility: (await reopen.eligibility(scope)).status };
    } }),
    'withheldReopen.reopen': await target(context, counts, { issued: true, prepare: reopenable, call: async (world) => {
      const reopened = await reopenInResumePass(world);
      return { disposition: reopened?.writeProof?.disposition ?? null, retainedSent: isDeepStrictEqual(world.w.node.broadcasts, [world.retained]) };
    } }),
  };
}

// The issued wallet view's new approval of the request the manual approval recorded for the withheld Listing CREATE, which asks
// the operator once more, and its release of the open sign lines that request's earlier decision left: the manual ledger keeps
// decision lines only, so it releases none and the ledger is unchanged.
async function recordedApprovalGroup(context) {
  const { counts, withheld } = await withheldListings(context);
  return {
    approveRecorded: await target(context, counts, { issued: true, prepare: withheld, call: async ({ w, wallet, request }) => {
      const before = w.approvals(), answer = await wallet.approveRecorded(request), after = w.approvals();
      return { answers: Object.keys(answer), hold: typeof answer.approval?.revision === 'function', asked: after.asks - before.asks, decided: after.decisions - before.decisions };
    } }),
    releaseRecordedUnsent: await target(context, counts, { issued: true, prepare: withheld, call: async ({ w, wallet, request }) => {
      const before = w.world.ledgerLines().length;
      await wallet.releaseRecordedUnsent(request);
      return { ledgerLinesAdded: w.world.ledgerLines().length - before };
    } }),
  };
}

/** The Vet resume, withheld reopen and recorded approval worlds, each `{ entries, run }` as in ADMITTED_GROUPS. */
export const WITHHELD_AND_RECORDED_GROUPS = Object.freeze({
  'vet-resume': { entries: ['agreementContextProvider.resumeWithheldVet'], run: vetResumeGroup },
  'withheld-reopen': { entries: ['withheldReopen.register', 'withheldReopen.reopen'], run: withheldReopenGroup },
  'recorded-approval': { entries: ['approveRecorded', 'releaseRecordedUnsent'], run: recordedApprovalGroup },
});
