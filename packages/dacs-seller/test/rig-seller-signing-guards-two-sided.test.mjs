import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  canonicalize,
  contentHash,
  createFixedPriceAgreementSignatureContribution,
  createFixedPriceAgreementSigningPlan,
  deriveFixedPriceAgreement,
  finalizeFixedPriceAgreementContributions,
  logicalToStorageProgramName,
  sha256Hex,
} from '@kynesyslabs/dacs';
import { agreementInput, contributionVerifier } from '../src/dacs/purchase-protocol.mjs';
import { anchorWriteMessage } from '../src/dacs/fixture-anchors.mjs';
import { withRigProfile, withRigRecovery } from '@kynesyslabs/dacs/rig';
import { fakeNode, silentStderr } from './helpers/rig-test-fixture.mjs';
import * as sigDomain from '../src/dacs/signature-domain.mjs';
import { createAgentEffectSigner } from '../src/dacs/agent-effect-signer.mjs';
import { createAnswerSigners } from '../src/dacs/answer-signers.mjs';
import { createPaymentEvidenceWalletJournal } from '../src/dacs/payment-evidence-wallet-journal.mjs';
import { createSellerAgent } from '../src/dacs/seller-agent.mjs';
import { createEffectBoundary } from '../src/dacs/effect-boundary.mjs';
import { createEffectHistory } from '../src/dacs/effect-history.mjs';
import { createOperationSuspensions } from '../src/dacs/operation-suspension.mjs';
import { bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { MONOTONIC_CLOCK } from './helpers/agent-signing.mjs';
import { anchorFixture } from './helpers/anchor-isolated-fixture.mjs';
import { confirmedTransfer, observeConfirmedNativeTransfer } from './helpers/confirmed-native-transfer-fixture.mjs';
import { localAnchor } from './helpers/local-anchor-fixture.mjs';
import { seller as fixtureSeller, JOB as FIXTURE_JOB } from './helpers/protocol-fixture.mjs';
import { buildListingDraft, buildUnsignedIdentityBundle, attachIdentityPresentation, attachListingSignature, listingSigningMessage } from '../src/dacs/listing.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { createExactOperatorApproval, parsePolicyLedger, policyRefusal, SELLER_POLICY_DEFAULTS } from '../src/devnet-demo/operator-approval.mjs';
import { address as policyAddress, agreementHash, artifactAuthority, buyer as policyBuyer, JOBS, pin, requestFor, seller as policySeller, transportBinding } from './helpers/d5-policy-fixtures.mjs';
import { appendApprovalLedgerLine } from '../src/devnet-demo/approval-ledger-append.mjs';
import { createAnchorProjectionChecker } from '../src/devnet-demo/artifact-projection-check.mjs';
import { makeProfile } from '../../../scripts/rig/make-profile.mjs';

function makeEd25519Identity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const pubHex = rawPub.toString('hex');
  const address = `0x${pubHex}`;
  const claim = `did:demos:agent:${pubHex}`;
  const signBytes = (bytes) => edSign(null, Buffer.from(bytes), privateKey);
  const signHex = (msg) => `0x${edSign(null, Buffer.from(msg, 'utf8'), privateKey).toString('hex')}`;
  return { publicKey, privateKey, address, claim, signBytes, signHex };
}

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-seller-rig-sign-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The getNetworkInfo answer of a node on the profile's own network.
const networkInfoOf = (rig) => ({
  chainId: rig.signatureChainId,
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: rig.signatureDomainActivationHeight } },
});

test('seller agent refuses receipt save and delivery if scope closes between proven payment and receipt, then finishes once', async (t) => {
  const nodeA = await fakeNode(t);
  const seller = makeEd25519Identity();
  const buyer = makeEd25519Identity();
  const nowSec = Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;

  const { bundle: sellerUnsigned, bundleHash: sHash, message: sMsg } = buildUnsignedIdentityBundle({ address: seller.address, presentedAt: nowSec });
  const sellerBundle = attachIdentityPresentation({ bundle: sellerUnsigned, bundleHash: sHash }, seller.signBytes(Buffer.from(sMsg, 'utf8')).toString('base64url'));
  const { bundle: buyerUnsigned, bundleHash: bHash, message: bMsg } = buildUnsignedIdentityBundle({ address: buyer.address, presentedAt: nowSec, sessionNonce: 'b'.repeat(32) });
  const buyerBundle = attachIdentityPresentation({ bundle: buyerUnsigned, bundleHash: bHash }, buyer.signBytes(Buffer.from(bMsg, 'utf8')).toString('base64url'));

  const anchors = localAnchor({ now: () => nowMs });
  let anchorWrites = 0;
  const origWrite = anchors.write.bind(anchors);
  anchors.write = async (arg) => { anchorWrites += 1; return origWrite(arg); };

  let keyCalls = 0;
  const effectSigner = { claim: seller.claim, sign: (bytes) => { keyCalls += 1; return seller.signBytes(bytes); } };
  const dir = makeTempDir(t);

  const transfer = confirmedTransfer({
    signer: buyer,
    payee: seller.address,
    amountOs: '1000000000',
    blockNumber: 5,
    includedAt: nowSec + 1,
  });
  const { txHash } = transfer;
  const observation = await observeConfirmedNativeTransfer(transfer);
  let releaseObservationGate;
  let observationHit;
  const observedGate = new Promise((r) => { releaseObservationGate = r; });
  const observationSeen = new Promise((r) => { observationHit = r; });
  let stallFirst = true;

  let agent;
  await withRigProfile(nodeA.options.out, async (rig) => {
    const local = { endpoint: `${nodeA.options.rpc}/`, transportAuthority: 'rig-test-authority', connectionId: 'conn-1' };
    const binding = await bindTp1Profile({
      record: rig.record,
      local,
      readAuthority: async ({ local: loc, sessionId, participants }) => ({
        local: loc, chainIdentity: rig.chain.genesisHash, provenance: `rig-test:${rig.recordDigest.slice(0, 16)}`, sessionId, participants,
      }),
    });
    const history = createEffectHistory({ dataDirectory: dir });
    const suspensions = createOperationSuspensions({ dataDirectory: dir, now: () => nowMs });
    const boundary = createEffectBoundary({
      binding,
      history,
      suspensions,
      currentLocal: () => local,
      stopped: () => false,
      assertLocalEffectAdmission: () => {},
      clock: MONOTONIC_CLOCK,
    });
    const draft = buildListingDraft({
      seller: seller.claim, listingId: 'listing-rig-1', displayName: 'Shop', title: 'Report', description: 'Desc',
      category: 'data.report', tags: ['rig'], publicEndpoint: nodeA.options.sellerOrigins[0], priceDem: '1', deadlineSecAfterCommit: 300,
      identityBundle: sellerBundle, listingVersion: 1, notBefore: nowMs - 60_000, notAfter: nowMs + 86_400_000,
    });
    const listing = attachListingSignature(draft, seller.signBytes(listingSigningMessage(draft)).toString('base64url'));
    agent = await createSellerAgent({
      effectSigner,
      integritySigner: effectSigner,
      readOnlyAnswerSigner: async () => effectSigner,
      effectBoundary: boundary,
      listing,
      anchors,
      simulatedFixture: true,
      now: () => nowMs,
      observeDemosTransfer: async () => {
        if (stallFirst) {
          stallFirst = false;
          observationHit();
          await observedGate;
        }
        return structuredClone(observation);
      },
      jobSlotReleased: () => false,
    });

    // Propose, agree, and commit under rig A.
    const jobId = '01J8N4YV7YVYQ4DB7M8T4C7W0A';
    const agInput = agreementInput({ jobId, listing, buyerBundle, generatedAt: nowMs });
    const agDraft = deriveFixedPriceAgreement(agInput);
    const plan = createFixedPriceAgreementSigningPlan(agDraft);
    const buyerContribution = await createFixedPriceAgreementSignatureContribution(plan, 'buyer', {
      party: buyer.claim, algorithm: 'ed25519', sign: buyer.signBytes,
    });
    const material = { proposalVersion: '1', plan, buyerContribution };
    const proposalObj = { ...material, proposalHash: sha256Hex(canonicalize(material)) };
    const proposal = await agent.receiveProposal({
      proposal: proposalObj,
      transportIdentity: {
        jobId, planHash: plan.planHash, agreementHash: plan.agreementHash,
        buyer: buyer.claim, seller: seller.claim, proposalHash: proposalObj.proposalHash,
      },
      buyerIdentityBundle: buyerBundle,
    });
    assert.equal(proposal.disposition, 'complete');
    const agreement = await finalizeFixedPriceAgreementContributions(plan, [buyerContribution, proposal.contribution], contributionVerifier);
    const agAddr = `dacs3:agreement:${jobId}`;
    await origWrite({
      logicalAddress: agAddr, artifact: agreement, writer: buyer.claim,
      writerSignature: buyer.signBytes(Buffer.from(anchorWriteMessage(agAddr, contentHash(agreement)), 'utf8')).toString('base64url'),
    });
    await agent.commit({ jobId });
    agent._testJobId = jobId;
    assert.ok(rig);
  }, silentStderr());

  // Start payment inside rig A, then let rig A's scope close WHILE observeDemosTransfer is pending!
  const jobId = agent._testJobId;
  let outerPending;
  const keyBefore = keyCalls;
  const writesBefore = anchorWrites;

  await withRigProfile(nodeA.options.out, async () => {
    const obsP = agent.submitPayment({ jobId, txHash, payerPayingKey: buyer.claim });
    outerPending = obsP;
    void obsP.catch(() => {});
    await observationSeen;
  }, silentStderr());
  // Scope is now closed; let the proven payment return from observeDemosTransfer!
  releaseObservationGate();
  await assert.rejects(() => outerPending, (err) => ['rig_profile_invalid', 'network_profile_mismatch'].includes(err.code));
  assert.equal(keyCalls, keyBefore, 'no key call after scope closed');
  assert.equal(anchorWrites, writesBefore, 'no anchor write after scope closed');

  // Retry the same order under the right profile: finishes ONCE with one evidence and one delivery!
  stallFirst = false;
  await withRigProfile(nodeA.options.out, async () => {
    const res = await agent.submitPayment({ jobId, txHash, payerPayingKey: buyer.claim });
    assert.equal(res.status, 'delivered');
    const writesAfterFirst = anchorWrites;
    const res2 = await agent.submitPayment({ jobId, txHash, payerPayingKey: buyer.claim });
    assert.equal(res2.status, 'delivered');
    assert.equal(res2.settlementId, res.settlementId);
    assert.equal(anchorWrites, writesAfterFirst, 'retry does not write second evidence or delivery');
  }, silentStderr());
});
