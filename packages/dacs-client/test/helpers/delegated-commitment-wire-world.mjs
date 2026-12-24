// Real-wire delegated commitment test harness over SQLite and createProtocolPurchases (no filesystem fenced store required).
// Signs every seller command answer with @kynesyslabs/dacs/wire (30s answer lifetime) and replays stored answers by requestId
// while answering a new requestId for a completed commitment from the one stored operation without a second write.
import { canonicalize, createFixedPriceAgreementSignatureContribution, createFixedPriceAgreementSigningPlan, demosSignedTransactionProofHash, finalityCommitmentAddress, fixedPriceAgreementLogicalAddress, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';
import { armCommitmentReadback } from './delegated-commitment-readback.mjs';
import { withSeller } from './seller-stand-in.mjs';
import { FIXTURE_RECEIPT_LIMITS, JOB, PUBLIC_ENDPOINT, T0, validReceipt, world } from './wire-client-fixture.mjs';
import { committedPurchase } from './wire-committed-purchase.mjs';
import { fixtureApproval, seedApproval } from './approval-reader.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';

const { openDatabase } = await import('./purchase-integrity-database.mjs');
const { createOperationStore } = await import('./purchase-integrity-operations.mjs');
const { createSqlitePurchaseStore } = await import('../../src/seams/purchase-store-not-wired.mjs');
const { createSourceDemoSellerTransport } = await import('../../src/dacs/source-demo-seller-transport.mjs');
const { createProtocolPurchases } = await import('../../src/dacs/protocol-purchases.mjs');
const { createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } = await import('../../src/wallet/devnet-native-transport.mjs');
const { createDevnetNativeCommitmentCapability, DEVNET_NATIVE_COMMITMENT_MARKER } = await import('../../src/devnet-demo/commitment-consumer.mjs');
const { NATIVE_AGREEMENT_PAYMENT } = await import('../../src/dacs/native-agreement-payment-consumer.mjs');
const { createNativePaymentEvidenceConsumer, NATIVE_PAYMENT_EVIDENCE } = await import('../../src/dacs/native-payment-evidence-consumer.mjs');
const { SellerHttpsConnectorError } = await import('../../src/dacs/seller-https-connector.mjs');
const { registerCreatePath } = await import('../../src/dacs/demos-sr2-wallet-bridge.mjs');
const { mkdtempSync, rmSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');

const { commitments: COMMITMENTS, payments: PAYMENTS, proposals: PROPOSALS, state: STATE } = wire.DACS_SELLER_HTTP_PATHS;
const DERIVED_HEADER = 'x-dacs-derived-request';
const PEER_HEADER = wire.DACS_SELLER_HTTP_HEADER;
const COMMANDS_PATH = wire.DACS_SELLER_SESSION_PATHS.commands;
const COMMITMENT_PROJECTION = Object.freeze({ hash: 'd'.repeat(64), content: { from: 'seller', to: 'stor-commitment', data: ['storageProgram', { metadata: { artifactKind: 'FinalityCommitmentRecord' } }] }, signature: { type: 'ed25519', data: '00' } });

const encoded = (value) => Buffer.from(canonicalize(value), 'utf8').toString('base64url');

/**
 * Creates a real delegated purchase at stage `agreement-anchored` (one Agreement write already on chain) with a real
 * createProtocolPurchases service, real SQLite store, real createSellerSessionCommandClient, and real wire signing/verification.
 */
export async function commitmentWireWorld(t, { capabilityLifetimeMs = 900_000, scopeLifetimeMs = 1_800_000, approvalLifetimeMs = 3_600_000 } = {}) {
  const made = await committedPurchase({ jobId: JOB, publicEndpoint: PUBLIC_ENDPOINT });
  const w = await world(t, { pin: made.pin, agreementHash: made.agreementHash, readCommitmentReceipt: validReceipt });
  const agreementAddress = fixedPriceAgreementLogicalAddress(JOB);
  const commitmentAddress = finalityCommitmentAddress(JOB);

  armCommitmentReadback(t, async (input) => {
    if (!input.signedProjection) return { status: 'absent', reason: 'no commitment pointer yet' };
    return { status: 'verified', address: commitmentAddress, ref: made.summary.ref, contentHash: made.summary.contentHash,
      signer: made.summary.signer, committedAt: made.summary.committedAt, anchored: made.anchored, chainSignedCreate: input.signedProjection };
  });

  const agreementSignedTx = { hash: '', content: { nonce: 1, data: ['storageProgram', { metadata: { logicalAddress: agreementAddress } }] }, signature: { type: 'ed25519', data: '00' } };
  agreementSignedTx.hash = sha256Hex(JSON.stringify(agreementSignedTx.content));
  const agreementProof = { proofVersion: '1', chainIdentity: w.binding.profile.chainIdentity, writer: w.buyer.claim, operation: 'create',
    signedTransactionHash: demosSignedTransactionProofHash(agreementSignedTx), finalityProofHash: sha256Hex(`TEST-final:${agreementSignedTx.hash}`),
    nativeRead: { programName: logicalToStorageProgramName(agreementAddress), valueHash: sha256Hex(`TEST-value:${agreementSignedTx.hash}`), observedAt: T0 } };
  const agreementReceipt = { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', logicalAddress: agreementAddress, nativeAddress: 'stor-agreement',
    contentHash: made.agreementHash, transactionRef: { kind: 'demos-storage-program', value: agreementSignedTx.hash }, writer: w.buyer.claim, nonce: '1', state: 'finalized',
    observationDisposition: 'established', observedAt: T0, blockRef: { id: sha256Hex(`TEST-block:1:${agreementSignedTx.hash}`), height: '1', timestamp: T0 },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(agreementProof)).toString('base64url') } };

  const unsignedAgreement = { ...made.agreement };
  delete unsignedAgreement.signatures;
  const plan = createFixedPriceAgreementSigningPlan(unsignedAgreement);
  const sellerContribution = await createFixedPriceAgreementSignatureContribution(plan, 'seller', { party: w.seller.claim, algorithm: 'ed25519', sign: (bytes) => w.seller.sign(bytes) });
  const counts = { agreementWrites: 0, commitmentWrites: 0, walletSignatures: 0, paymentSends: 0 };
  const sentCommands = [], completedRows = new Map(), nextHandlers = [];
  let completedCommitment = null, storedProposal = null, stopped = false, nonceSeq = 0;

  let endpointProof = w.endpointProof, endpointProofUntil = T0 + 120_000;
  async function currentEndpointProof() {
    if (w.state.time < endpointProofUntil) return endpointProof;
    const doc = await wire.signDiscoveryDocument({
      format: 'dacs-seller-discovery/v1', profile: w.binding.profile, seller: w.seller.claim, publicEndpoint: PUBLIC_ENDPOINT,
      transport: ['dacs-seller-http/v1'], listings: [made.pin], capabilities: wire.TP1_CAPABILITIES, ready: true,
      issuedAt: w.state.time, expiresAt: w.state.time + 120_000,
    }, w.seller, w.binding, w.local);
    endpointProof = await wire.verifyEndpointProof(doc, {
      binding: w.binding, local: w.local, now: w.state.time, listing: { seller: w.seller.claim, publicEndpoint: PUBLIC_ENDPOINT, listingPin: made.pin },
      readCommitmentReceipt: validReceipt,
      readListingEligibility: async (scope) => ({
        seller: scope.seller, publicEndpoint: scope.publicEndpoint, listingPin: scope.listingPin, pricingKind: 'fixed', negotiation: 'negotiate-fixed-price',
        commitPhase: 'commit-payee-bound-agreement', rail: 'pay-dem', delivery: { channel: 'demos-storage', address: 'dacs4:deliverable:{jobId}' },
        service: { kind: 'fixed-text' }, output: { envelope: 'dacs-chatgpt-plugin/devnet-purchased-report', reportVersion: '1', mediaType: 'text/plain; charset=utf-8', maxCharacters: 16384, synchronous: true },
        buyerRequestInput: false, notBefore: 0, expiresAt: Number.MAX_SAFE_INTEGER,
      }),
    });
    endpointProofUntil = w.state.time + 120_000;
    return endpointProof;
  }

  async function buildSignedCommandAnswer(cmdBody, status, baseAnswer) {
    const route = cmdBody.body.route;
    const wireText = canonicalize(cmdBody.body.payload);
    const wireBodyHash = sha256Hex(wireText);
    const signedReq = await wire.signWireRequest({
      signer: w.session, binding: w.binding, local: w.local, endpointProof: await currentEndpointProof(), publicEndpoint: PUBLIC_ENDPOINT,
      path: route, jobId: JOB, text: wireText, seller: w.seller.claim, job: w.job, delegation: cmdBody.delegation,
      now: w.state.time, lifetimeMs: wire.DACS_SELLER_HTTP_LIMITS.maxSignedLifetimeMs, nonce: Buffer.from(sha256Hex(`${++nonceSeq}:${cmdBody.requestId}`), 'hex').toString('base64url'),
    });
    const envelope = JSON.parse(Buffer.from(signedReq.header, 'base64url').toString('utf8'));
    const request = { requestId: cmdBody.requestId, method: 'POST', path: route, route, bodyHash: cmdBody.bodyHash, wireBodyHash,
      jobId: JOB, buyer: cmdBody.scope.buyer, seller: cmdBody.scope.seller, listingPin: cmdBody.scope.listingPin,
      contextScopeHash: cmdBody.scope.contextScopeHash, agreementHash: cmdBody.scope.agreementHash,
      nonce: signedReq.payload.nonce, expiresAt: signedReq.payload.expiresAt, generation: 1 };
    const text = canonicalize({ request, result: { answer: baseAnswer } });
    const peerHeader = await wire.signWireResponse(signedReq.payload, status, text, {
      signer: w.seller, binding: w.binding, local: w.local, purchaseProfile: w.binding.profile,
      now: w.state.time, lifetimeMs: wire.DACS_SELLER_HTTP_LIMITS.maxSignedLifetimeMs,
    });
    const derivedHeader = encoded({ envelope, request });
    return { status, headers: { 'content-type': 'application/json', [PEER_HEADER]: peerHeader, [DERIVED_HEADER]: derivedHeader }, body: Buffer.from(text, 'utf8') };
  }

  const connector = {
    async send({ path, body, beforeTransmit }) {
      beforeTransmit();
      const cmdBody = JSON.parse(Buffer.from(body).toString('utf8'));
      const route = path === COMMANDS_PATH ? cmdBody.body.route : path;
      sentCommands.push({ path, route, requestId: cmdBody.requestId, body: cmdBody, at: w.state.time });
      if (route === PAYMENTS) counts.paymentSends++;
      if (route === STATE) {
        return buildSignedCommandAnswer(cmdBody, 200, { proposal: storedProposal, contribution: storedProposal ? sellerContribution : null });
      }
      if (route === PROPOSALS) {
        storedProposal = cmdBody.body.payload.proposal;
        const answer = await buildSignedCommandAnswer(cmdBody, 200, { disposition: 'complete', contribution: sellerContribution });
        completedRows.set(cmdBody.requestId, answer);
        return answer;
      }
      const scripted = nextHandlers.shift();
      if (scripted) {
        const result = await scripted({ cmdBody, route, completedRows, buildSignedCommandAnswer, completeCommitment: () => {
          if (!completedCommitment) {
            counts.commitmentWrites++;
            completedCommitment = { status: 'committed', address: commitmentAddress, resumed: false,
              sellerReceipt: { agreementHash: made.agreementHash, reservedMaximumOs: '1000003000' },
              publicSignedCreates: { [commitmentAddress]: JSON.stringify(COMMITMENT_PROJECTION) } };
          }
          return completedCommitment;
        } });
        if (result !== undefined) return result;
      }
      if (completedRows.has(cmdBody.requestId)) return completedRows.get(cmdBody.requestId);
      if (route === COMMITMENTS) {
        if (!completedCommitment) {
          counts.commitmentWrites++;
          completedCommitment = { status: 'committed', address: commitmentAddress, resumed: false,
            sellerReceipt: { agreementHash: made.agreementHash, reservedMaximumOs: '1000003000' },
            publicSignedCreates: { [commitmentAddress]: JSON.stringify(COMMITMENT_PROJECTION) } };
        }
        const answer = await buildSignedCommandAnswer(cmdBody, 200, completedCommitment);
        completedRows.set(cmdBody.requestId, answer);
        return answer;
      }
      throw new Error(`TEST unexpected route ${route}`);
    },
  };

  const dir = mkdtempSync(join(tmpdir(), 'TEST-commit-wire-')), dbPath = join(dir, 'state.sqlite');
  let db, ops, service, reader;
  const transport = createSourceDemoSellerTransport({
    authority: 'TEST-commit-wire',
    delegatedCommandsFor: () => ({ endpoint: PUBLIC_ENDPOINT, approval: reader }),
    sessionPolicyFor: () => ({ expiresAt: T0 + scopeLifetimeMs }),
    endpointProofFor: () => w.endpointProof,
    effectBoundary: w.options.effectBoundary,
  });
  const journal = { get: async () => null, put: async () => { throw new Error('unexpected wallet write'); },
    entries: async () => [[`sr2/adapter/${agreementSignedTx.hash}`, { stage: 'verified', authorizationProfile: 'embedded-storage-anchor-create', logicalAddress: agreementAddress,
      writer: w.buyer.claim, transactionHash: agreementSignedTx.hash, hash: made.agreementHash, authorizedTransaction: agreementSignedTx }]],
    withWalletLock: (_k, work) => work() };
  const sourceCapability = createDevnetSettlementTransport({
    boundary: readOnlyBoundary,
    settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: 'TEST-wire' },
    expected: { network: 'testnet', chainIdentity: w.binding.profile.chainIdentity, pinVersion: w.binding.profile.pinVersion, endpoint: w.local.endpoint, transportAuthority: w.local.transportAuthority },
    transportOwner: { getContext() { throw new Error('unexpected wallet context'); }, acquireConnectionFence() { throw new Error('unexpected wallet fence'); } },
    journal,
  });
  const agreementBridge = registerCreatePath(
    { keepsFeeLimit: () => true,
      anchor: async () => { counts.agreementWrites++; return { status: 'native-read-visible', artifact: made.agreement, receipt: agreementReceipt }; },
      resume: async () => ({ status: 'native-read-visible', artifact: made.agreement, receipt: agreementReceipt }),
      verifyReceipt: async () => 'valid' },
    { anchor: async (wanted, claim, limitOs) => {
        counts.agreementWrites++;
        claim?.({ planId: agreementSignedTx.hash, nonce: 1, nativeAddress: 'stor-agreement', feeCeilingOs: limitOs,
          requestHash: sha256Hex(canonicalize({ planId: agreementSignedTx.hash, nonce: 1, nativeAddress: 'stor-agreement' })),
          scope: { jobId: wanted.jobId, writer: wanted.writer, logicalAddress: wanted.logicalAddress, agreementHash: wanted.receiptContentHash,
            envelopeHash: sha256Hex(canonicalize(wanted.artifact)), network: sourceCapability.pins.network, chainIdentity: sourceCapability.pins.chainIdentity } });
        return { status: 'native-read-visible', artifact: made.agreement, receipt: agreementReceipt };
      },
      observe: async () => ({ status: 'native-read-visible', artifact: made.agreement, receipt: agreementReceipt }) },
  );
  const dacsProtocol = {
    sellerTransport: transport,
    nativeSellerCommitment: createDevnetNativeCommitmentCapability({ authority: 'TEST-RUN-wire000000' }),
    walletAgreement: { sourceCapability, rpcUrl: w.local.endpoint, journal, bridgeFor: () => agreementBridge, network: 'testnet' },
    nativeAgreementPayment: sourceCapability,
    nativePaymentEvidence: createNativePaymentEvidenceConsumer({ rpcUrl: w.local.endpoint, sourceCapability }),
  };
  const listingVerifier = { async verify() { return { transactable: true, checks: [], listing: made.listing }; } };
  const reopen = () => {
    if (db) db.close();
    db = openDatabase(dbPath);
    reader = fixtureApproval({ db, binding: w.binding });
    ops = createOperationStore({ db, handoffSecret: 'TEST-commit-wire-'.repeat(3), now: () => w.state.time });
    service = withSeller(connector, () => createProtocolPurchases({
      db, ops, admission: w.admission, now: () => w.state.time, store: createSqlitePurchaseStore(),
      coordinates: { get: () => null, unresolvedForSender: () => [] },
      buyerAccess: { assertWallet() {} }, stopped: () => stopped,
      dacsProtocol, feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n },
      ...FIXTURE_RECEIPT_LIMITS, listingVerifier, service: { kind: 'fixed-text' },
    }));
  };
  reopen();
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('TEST-buyer', 'TEST', 'TEST-buyer', new Date(T0).toISOString());

  const approvalExpiresAt = new Date(Math.max(Date.now(), T0) + approvalLifetimeMs).toISOString();
  const terms = {
    approvalExpiresAt, buyer: { wallet: w.buyer.address }, seller: { claim: w.seller.claim, payee: w.seller.raw },
    listing: made.pin, price: { amount: '1', currency: 'DEM', amountOs: '1000000000' }, rail: 'demos-native:DEM', network: 'testnet',
    domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: w.binding.profile.chainIdentity },
    protocol: { jobId: JOB, profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', sellerAgent: PUBLIC_ENDPOINT,
      sellerTransport: transport.declaration, wireProfile: w.binding.profile, sellerAgreementProjection: 'public-signed-create',
      nativePayment: NATIVE_AGREEMENT_PAYMENT, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE,
      sellerCommitment: DEVNET_NATIVE_COMMITMENT_MARKER, transportBinding: sourceCapability.transportBinding },
  };
  const protocolPatch = {
    stage: 'agreement-signing',
    listing: made.listing,
    buyerBundle: { bundleVersion: '1', presentedBy: w.buyer.claim, presentedAt: T0, claims: [{ ref: w.buyer.claim }], presentation: { kind: 'per-claim', signatures: [{ ref: w.buyer.claim, signature: 'identity-proof' }] } },
    planned: { plan, draft: unsignedAgreement, anchorAddress: agreementAddress },
    signatures: { agreement: made.agreement.signatures[0].value },
    agreementBinding: { agreementHash: made.agreementHash, generation: 1 },
    sessionCommandCapability: { token: 'TEST-session-capability', scope: {}, generation: 1, expiresAt: T0 + capabilityLifetimeMs },
    sessionDelegation: w.delegation,
    sessionBegin: { scope: { jobId: JOB, buyer: w.buyer.claim, seller: w.seller.claim, listingPin: w.pin, contextScopeHash: 'c'.repeat(64), agreementHash: null,
      route: wire.DACS_SELLER_SESSION_PATHS.begin, expiresAt: T0 + scopeLifetimeMs } },
    attempts: [],
  };
  const op = ops.createIdempotent({
    accountId: 'TEST-buyer', kind: 'purchase', idempotencyKey: 'TEST-commit-wire', request: {}, status: 'agreement_pending',
    terms, termsHash: sha256Hex(canonicalize(terms)), state: { protocol: protocolPatch }, expiresAt: approvalExpiresAt,
  }).operation;
  seedApproval(db, op, w.binding, null);

  return {
    w, made, counts, sentCommands, completedRows,
    commitmentSends: () => sentCommands.filter(({ route }) => route === COMMITMENTS),
    get: () => ops.get(op.accountId, op.id),
    protocol: () => ops.get(op.accountId, op.id).state.protocol,
    entries: (route = COMMITMENTS) => Object.entries(ops.get(op.accountId, op.id).state.protocol.delegatedCommandHandoffs ?? {})
      .filter(([, entry]) => entry.route === route).sort(([, a], [, b]) => a.revision - b.revision),
    recheck: () => service.recheck(ops.get(op.accountId, op.id), null),
    advance: (ms) => { w.state.time += ms; },
    now: () => w.state.time,
    setStopped: (on) => { stopped = on; },
    reopen,
    scriptNext: (fn) => { nextHandlers.push(fn); },
    scriptRefusal: (status, error) => {
      nextHandlers.push(async ({ cmdBody, buildSignedCommandAnswer }) => {
        const answer = await buildSignedCommandAnswer(cmdBody, status, { error, message: `TEST ${error}` });
        if (status !== 408 && status < 500) completedRows.set(cmdBody.requestId, answer);
        return answer;
      });
    },
    loseNextAnswer: () => {
      nextHandlers.push(async ({ cmdBody, buildSignedCommandAnswer, completeCommitment }) => {
        const answer = await buildSignedCommandAnswer(cmdBody, 200, completeCommitment());
        completedRows.set(cmdBody.requestId, answer);
        throw new SellerHttpsConnectorError('response', 'network', 'TEST answer lost after seller completed');
      });
    },
    loseNextUnsent: () => {
      nextHandlers.push(async () => {
        throw new SellerHttpsConnectorError('connect', 'network', 'TEST connection failed before first byte');
      });
    },
    unsignedNextAnswer: (status = 502) => {
      nextHandlers.push(async () => ({ status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ error: 'bad_gateway' })) }));
    },
    failNextNetwork: () => {
      nextHandlers.push(async () => {
        throw new SellerHttpsConnectorError('response', 'network', 'TEST network failure');
      });
    },
  };
}
