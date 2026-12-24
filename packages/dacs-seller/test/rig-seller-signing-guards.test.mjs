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
import { observeConfirmedNativeTransfer } from './helpers/confirmed-native-transfer-fixture.mjs';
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

test('signature domain enforces rig chain id, active fork, and activation height before signing', async (t) => {
  const { BARE_HASH_DOMAIN, savedSignatureDomain, signatureDomainFromNetworkInfo, signatureDomainFromSavedRecord, transactionSignatureMessage } = sigDomain;
  assert.deepEqual(Object.keys(sigDomain).filter((name) => name.endsWith('Message')), ['transactionSignatureMessage'], 'one function names the signed message');
  const node = await fakeNode(t);
  const hash = 'a'.repeat(64);

  // Unselected keeps bare hash and chain id 1 rules.
  const unselectedBare = signatureDomainFromNetworkInfo({
    chainId: 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false, activationHeight: 100 } },
  });
  assert.equal(transactionSignatureMessage(unselectedBare, hash), hash);

  await withRigProfile(node.options.out, async (rig) => {
    const expected = `demos-tx:v1:${rig.signatureChainId}:${hash}`;

    const goodInfo = {
      chainId: rig.signatureChainId,
      forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: rig.signatureDomainActivationHeight } },
    };
    const domain = signatureDomainFromNetworkInfo(goodInfo);
    assert.equal(transactionSignatureMessage(domain, hash), expected);

    // Chain id 1, wrong chain id, inactive fork, and mismatched activation height are refused.
    assert.throws(() => signatureDomainFromNetworkInfo({ ...goodInfo, chainId: 1 }), { code: 'signature_domain_unreadable' });
    assert.throws(() => signatureDomainFromNetworkInfo({ ...goodInfo, chainId: rig.signatureChainId + 1 }), { code: 'signature_domain_unreadable' });
    assert.throws(() => signatureDomainFromNetworkInfo({
      chainId: rig.signatureChainId,
      forks: { osDenomination: { activated: true }, signatureDomain: { activated: false, activationHeight: rig.signatureDomainActivationHeight } },
    }), { code: 'signature_domain_unreadable' });
    assert.throws(() => signatureDomainFromNetworkInfo({
      chainId: rig.signatureChainId,
      forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: rig.signatureDomainActivationHeight + 5 } },
    }), { code: 'signature_domain_unreadable' });

    // Bare-hash domain and unselected domains return null under rig.
    assert.equal(transactionSignatureMessage(BARE_HASH_DOMAIN, hash), null);
    assert.equal(transactionSignatureMessage(unselectedBare, hash), null);

    // A saved record keeps the form it was signed in; a saved bare hash, a missing field and another chain id give no message.
    const saved = savedSignatureDomain(domain);
    assert.deepEqual(saved, { activated: true, chainId: rig.signatureChainId });
    assert.equal(transactionSignatureMessage(signatureDomainFromSavedRecord(saved), hash), expected);
    for (const other of [undefined, { activated: false, chainId: null }, { activated: true, chainId: 1 }, { activated: true, chainId: rig.signatureChainId + 1 }]) {
      assert.equal(transactionSignatureMessage(signatureDomainFromSavedRecord(other), hash), null, JSON.stringify(other));
    }
  }, silentStderr());
});

test('a node answer that does not say whether the signature domain is active is refused, with a rig profile and without one', async (t) => {
  const node = await fakeNode(t);
  const refusesUndecided = (chainId) => {
    const osDenomination = { activated: true };
    for (const forks of [undefined, {}, { osDenomination }, { osDenomination, signatureDomain: null }, { osDenomination, signatureDomain: { activationHeight: 0 } },
      { osDenomination, signatureDomain: { activated: 'false', activationHeight: 0 } }, { signatureDomain: { activated: true, activationHeight: 0 } }]) {
      assert.throws(() => sigDomain.signatureDomainFromNetworkInfo({ chainId, forks }), { code: 'signature_domain_unreadable' }, JSON.stringify(forks));
    }
  };
  refusesUndecided(1);
  await withRigProfile(node.options.out, async (rig) => refusesUndecided(rig.signatureChainId), silentStderr());
});

test('a bare signature in the first 50 blocks of the chain-bound form is undecided under a profile and never accepted, as without one', async (t) => {
  const node = await fakeNode(t, {}, { generate: false });
  node.info.forks.signatureDomain.activationHeight = 100;
  await makeProfile(node.options);
  const seller = makeEd25519Identity(), content = { from: seller.address }, hash = sha256Hex(JSON.stringify(content));
  const signedOver = (message) => ({ content, hash, signature: { type: 'ed25519', data: seller.signHex(message) } });
  const bare = signedOver(hash), bound = signedOver(`demos-tx:v1:7:${hash}`);
  const info = { chainId: 7, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 100 } } };
  const verdicts = async () => {
    const { verifyReceiptProjection } = createAnchorProjectionChecker({ owner: seller.address, readNetworkInfo: async () => info, readsNode: true });
    const verdict = (projection, height, own) => verifyReceiptProjection({ projection, ...own, receipt: { transactionRef: { value: hash }, blockRef: { height: String(height) } } });
    for (const height of [100, 101, 150]) {
      assert.equal(await verdict(bare, height), 'indeterminate', `bare at ${height}`);
      assert.equal(await verdict(bound, height), 'valid', `chain-bound at ${height}`);
    }
    assert.equal(await verdict(bare, 151), 'invalid');
    assert.equal(await verdict(bound, 99), 'invalid');
    return verdict(bare, 110, { ownProjection: bare, ownRow: { signatureDomain: { activated: false, chainId: null } } });
  };
  assert.equal(await verdicts(), 'valid', 'without a profile the own row names the bare form it was signed in');
  await withRigProfile(node.options.out, async () => assert.equal(await verdicts(), 'indeterminate', 'a profile accepts no bare form'), silentStderr());
});

test('payment evidence wallet journal refuses sign and broadcast on profile switch, closed scope, or node drift, then finishes once', async (t) => {
  const nodeA = await fakeNode(t);
  const nodeB = await fakeNode(t, { sellerOrigins: ['http://127.0.0.1:8797'] });
  const seller = makeEd25519Identity();
  const dir = makeTempDir(t);
  const privDir = join(dir, 'priv');
  mkdirSync(privDir, { mode: 0o700 });
  const journalPath = join(privDir, 'pe.sqlite');

  let signCalls = 0;
  let broadcastCalls = 0;
  let nodeInfoMode = 'good';
  let onApproveAhead = null;
  let onApproveSend = null;

  const logicalAddress = 'dacs4:evidence:job-rig-guard-1:demos-native:DEM:1';
  const artifact = { evidenceVersion: '1', jobId: 'job-rig-guard-1', phase: 'pay-dem', outcome: 'success' };
  const input = { logicalAddress, artifact, writer: seller.claim, artifactKind: 'SettlementEvidence', jobId: 'job-rig-guard-1', receiptContentHash: contentHash(artifact) };

  const buildSignedCreate = (rig, nonce = 1) => {
    const programName = logicalToStorageProgramName(logicalAddress);
    const storageAddress = deriveStorageAddress(seller.address, programName, nonce, '');
    const tx = buildStorageProgramCreatePayload({
      from: seller.address, storageAddress, programName, logicalAddress, signedListing: artifact, nonce, timestamp: 1700000000000,
    });
    tx.content.from_ed25519_address = seller.address;
    tx.content.network = 'demos-testnet';
    tx.content.chainIdentity = rig.chain.genesisHash;
    tx.content.reference_block = 2;
    tx.content.transaction_fee = { network_fee: 1, rpc_fee: 0, additional_fee: 0, rpc_address: null };
    Object.assign(tx.content.data[1].metadata, {
      artifactKind: 'SettlementEvidence',
      contentHash: input.receiptContentHash,
      envelopeHash: sha256Hex(canonicalize(artifact)),
    });
    const op = tx.content.data[1];
    tx.content.gcr_edits = [
      { type: 'balance', operation: 'remove', isRollback: false, account: seller.address, txhash: '', amount: 1 },
      { type: 'storageProgram', target: op.storageAddress, isRollback: false, txhash: '', context: { operation: 'CREATE_STORAGE_PROGRAM', sender: seller.address, data: { variables: op, metadata: op.metadata } } },
      { type: 'balance', account: seller.address, operation: 'remove', amount: 1, txhash: '', isRollback: false },
      { type: 'nonce', operation: 'add', account: seller.address, amount: 1, txhash: '', isRollback: false },
    ];
    const txHash = sha256Hex(JSON.stringify(tx.content));
    const msg = `demos-tx:v1:${rig.signatureChainId}:${txHash}`;
    const signed = { content: tx.content, hash: txHash, signature: { type: 'ed25519', data: seller.signHex(msg) } };
    return { signedTransaction: JSON.stringify(signed), txHash, nonce };
  };

  let journal;
  let rigA;
  await withRigProfile(nodeA.options.out, async (rig) => {
    rigA = rig;
    journal = createPaymentEvidenceWalletJournal({
      path: journalPath,
      approveAhead: async () => {
        if (onApproveAhead) await onApproveAhead();
        return { approval: { revision: () => 1, release: async () => {} } };
      },
      approveSendAhead: async () => {
        if (onApproveSend) await onApproveSend();
        return { approval: { revision: () => 1, release: async () => {} } };
      },
      signCreate: async () => {
        signCalls += 1;
        return buildSignedCreate(rig, 1);
      },
      broadcast: async () => {
        broadcastCalls += 1;
        return { accepted: true };
      },
      readAccountNonce: async () => ({ nonce: 0, blockHeight: 2 }),
      readTransactionState: async () => ({ state: 'absent', checkedThroughBlock: 2 }),
      readNetworkInfo: async () => {
        if (nodeInfoMode === 'chain1') return { chainId: 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } } };
        if (nodeInfoMode === 'inactive') return { chainId: rig.signatureChainId, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false, activationHeight: 0 } } };
        return { chainId: rig.signatureChainId, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: rig.signatureDomainActivationHeight } } };
      },
    });
    t.after(() => journal.close());

    // 1. Node drift to chain id 1 refuses BEFORE signCreate is called.
    nodeInfoMode = 'chain1';
    await assert.rejects(() => journal.anchorEvidence(input), { code: 'wallet_signature_domain_unreadable' });
    assert.equal(signCalls, 0);
    assert.equal(broadcastCalls, 0);

    // 2. Node drift to inactive fork refuses BEFORE signCreate is called.
    nodeInfoMode = 'inactive';
    await assert.rejects(() => journal.anchorEvidence(input), { code: 'wallet_signature_domain_unreadable' });
    assert.equal(signCalls, 0);
    assert.equal(broadcastCalls, 0);
    nodeInfoMode = 'good';

    // 3. Node drifts between signature and send: signCreate runs once, broadcast is NOT called!
    onApproveSend = async () => { nodeInfoMode = 'chain1'; };
    await assert.rejects(() => journal.anchorEvidence(input), { code: 'wallet_signature_domain_unreadable' });
    assert.equal(signCalls, 1);
    assert.equal(broadcastCalls, 0);
    onApproveSend = null;
    nodeInfoMode = 'good';
  }, silentStderr());

  // 4. Calling the rig A journal outside scope or under rig B or recovery refuses without signing or sending.
  await assert.rejects(() => journal.anchorEvidence(input), { code: 'network_profile_mismatch' });
  await withRigProfile(nodeB.options.out, async () => {
    await assert.rejects(() => journal.anchorEvidence(input), { code: 'network_profile_mismatch' });
  }, silentStderr());
  await withRigRecovery(nodeA.options.out, async () => {
    await assert.rejects(() => journal.anchorEvidence(input), (err) => err.code === 'rig_profile_invalid' && err.reason === 'read_only');
  }, silentStderr());
  assert.equal(signCalls, 1);
  assert.equal(broadcastCalls, 0);

  // 2b. Scope closes between approveAhead and signCreate: signCreate is NEVER called, broadcast is NEVER called!
  const journalPath2 = join(privDir, 'pe2.sqlite');
  let signCalls2 = 0, broadcastCalls2 = 0;
  let approveEntered, releaseApprove;
  const approveHit = new Promise((r) => { approveEntered = r; });
  const approveGate = new Promise((r) => { releaseApprove = r; });
  let pendingBeforeSign;
  await withRigProfile(nodeA.options.out, async (rig) => {
    const j2 = createPaymentEvidenceWalletJournal({
      path: journalPath2,
      approveAhead: async () => {
        approveEntered();
        await approveGate;
        return { approval: { revision: () => 1, release: async () => {} } };
      },
      approveSendAhead: async () => ({ approval: { revision: () => 1, release: async () => {} } }),
      signCreate: async () => { signCalls2 += 1; return buildSignedCreate(rig, 1); },
      broadcast: async () => { broadcastCalls2 += 1; return { accepted: true }; },
      readAccountNonce: async () => ({ nonce: 0, blockHeight: 2 }),
      readTransactionState: async () => ({ state: 'absent', checkedThroughBlock: 2 }),
      readNetworkInfo: async () => ({ chainId: rig.signatureChainId, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: rig.signatureDomainActivationHeight } } }),
    });
    t.after(() => j2.close());
    pendingBeforeSign = j2.anchorEvidence(input);
    void pendingBeforeSign.catch(() => {});
    await approveHit;
  }, silentStderr());
  releaseApprove();
  await assert.rejects(() => pendingBeforeSign, (err) => ['rig_profile_invalid', 'network_profile_mismatch'].includes(err.code));
  assert.equal(signCalls2, 0, 'signCreate must not be called after scope closes between approval and sign');
  assert.equal(broadcastCalls2, 0, 'broadcast must not be called after scope closes between approval and sign');

  // 5. Under the right profile again, the kept row finishes with NO second signature and ONE broadcast!
  await withRigProfile(nodeA.options.out, async () => {
    const res = await journal.anchorEvidence(input);
    assert.equal(res.status, 'submitted');
  }, silentStderr());
  assert.equal(signCalls, 1);
  assert.equal(broadcastCalls, 1);
  assert.ok(rigA);
});

test('effect signer and answer signers refuse cross-network, closed-scope, and recovery signing with zero key calls', async (t) => {
  const nodeA = await fakeNode(t);
  const nodeB = await fakeNode(t, { sellerOrigins: ['http://127.0.0.1:8797'] });
  const seller = makeEd25519Identity();
  let keyCalls = 0;
  const countingKey = {
    claim: seller.claim,
    sign: (bytes) => { keyCalls += 1; return seller.signBytes(bytes); },
    readOnlyAnswerSigner: async () => ({ claim: seller.claim, sign: (bytes) => { keyCalls += 1; return seller.signBytes(bytes); } }),
  };
  const boundary = {
    signPass: async (_op, inner) => ({ bytes: inner() }),
    withFence: async (_op, fn) => fn({}),
    signerFor: (_held, role) => role,
  };

  let effectSign, answerSigners;
  await withRigProfile(nodeA.options.out, async (rig) => {
    effectSign = createAgentEffectSigner({ effectBoundary: boundary, effectSigner: countingKey, durable: null, pinVersion: rig.record.pinVersion });
    answerSigners = createAnswerSigners({ roles: countingKey, effectBoundary: boundary, binding: { profile: { pinVersion: rig.record.pinVersion } }, local: () => ({}) });
  }, silentStderr());

  // After scope ends: both refuse with zero key calls.
  await assert.rejects(() => effectSign(Buffer.from('vet-bytes'), { jobId: 'job-1' }), { code: 'network_profile_mismatch' });
  await assert.rejects(() => answerSigners.signAnswer({
    request: { path: '/dacs/v1/payments', jobId: 'job-1' }, status: 200, text: '{"result":{}}', assertUnexpired: () => {},
  }, (s) => s.sign(Buffer.from('answer'))), { code: 'network_profile_mismatch' });
  assert.equal(keyCalls, 0);

  // Under rig B: both refuse with zero key calls.
  await withRigProfile(nodeB.options.out, async () => {
    await assert.rejects(() => effectSign(Buffer.from('vet-bytes'), { jobId: 'job-1' }), { code: 'network_profile_mismatch' });
    await assert.rejects(() => answerSigners.signAnswer({
      request: { path: '/dacs/v1/payments', jobId: 'job-1' }, status: 200, text: '{"result":{}}', assertUnexpired: () => {},
    }, (s) => s.sign(Buffer.from('answer'))), { code: 'network_profile_mismatch' });
  }, silentStderr());
  assert.equal(keyCalls, 0);

  // Under recovery mode of rig A: both write signers refuse read_only with zero key calls.
  await withRigRecovery(nodeA.options.out, async () => {
    await assert.rejects(() => effectSign(Buffer.from('vet-bytes'), { jobId: 'job-1' }), (err) => err.code === 'rig_profile_invalid' && err.reason === 'read_only');
    await assert.rejects(() => answerSigners.signAnswer({
      request: { path: '/dacs/v1/payments', jobId: 'job-1' }, status: 200, text: '{"result":{}}', assertUnexpired: () => {},
    }, (s) => s.sign(Buffer.from('answer'))), (err) => err.code === 'rig_profile_invalid' && err.reason === 'read_only');
  }, silentStderr());
  assert.equal(keyCalls, 0);
});

test('seller agent refuses receipt save and delivery if scope closes between proven payment and receipt, then finishes once', async (t) => {
  const nodeA = await fakeNode(t);
  const seller = makeEd25519Identity();
  const buyer = makeEd25519Identity();
  const nowSec = Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;

  const { bundle: sellerUnsigned, bundleHash: sHash, message: sMsg } = buildUnsignedIdentityBundle({ address: seller.address, presentedAt: nowSec, sessionNonce: 'a'.repeat(32) });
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

  const txHash = 'e'.repeat(64);
  const confirmedTransfer = await observeConfirmedNativeTransfer({
    txHash,
    payer: buyer.address,
    payee: seller.address,
    amountOs: '1000000000',
    blockNumber: 5,
    includedAt: nowSec + 1,
  });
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
        return structuredClone(confirmedTransfer);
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

test('operator approval ledger stamps under rig and refuses cross-network lines', async (t) => {
  const nodeA = await fakeNode(t);
  const nodeB = await fakeNode(t, { sellerOrigins: ['http://127.0.0.1:8797'] });
  const dir = makeTempDir(t);
  const ledgerPath = join(dir, 'approvals.jsonl');

  await withRigProfile(nodeA.options.out, async () => {
    appendApprovalLedgerLine(ledgerPath, {
      format: 'dacs-node2-operator-approval-evidence/v1',
      decision: 'approved',
      approvalHash: 'a'.repeat(64),
      recordedAt: 1700000000000,
    });
    const text = (await import('node:fs')).readFileSync(ledgerPath, 'utf8');
    assert.equal(parsePolicyLedger(text).rows.length, 0); // decision without requestBytes is valid headerless line
  }, silentStderr());

  const rawText = (await import('node:fs')).readFileSync(ledgerPath, 'utf8');
  // Unselected refuses rig-stamped ledger line.
  assert.throws(() => parsePolicyLedger(rawText), /network_profile_mismatch/);
  // Different rig profile refuses rig A ledger line.
  await withRigProfile(nodeB.options.out, async () => {
    assert.throws(() => parsePolicyLedger(rawText), /network_profile_mismatch/);
  }, silentStderr());
  // Recovery mode refuses appending to the approval ledger.
  await withRigRecovery(nodeA.options.out, async () => {
    assert.throws(() => appendApprovalLedgerLine(ledgerPath, {
      format: 'dacs-node2-operator-approval-evidence/v1',
      decision: 'approved',
      approvalHash: 'b'.repeat(64),
      recordedAt: 1700000000001,
    }), (err) => err.code === 'rig_profile_invalid' && err.reason === 'read_only');
  }, silentStderr());

  // Approval object made under rig A refuses under rig B.
  let approval;
  await withRigProfile(nodeA.options.out, async () => {
    approval = createExactOperatorApproval({ maxTotalOs: '50000000000', evidencePath: ledgerPath, authorize: async () => true, sellerApproval: { mode: 'manual' } });
    t.after(() => approval.stop());
  }, silentStderr());
  await withRigProfile(nodeB.options.out, async () => {
    await assert.rejects(() => approval({ method: 'sendTransaction', params: [] }), { code: 'network_profile_mismatch' });
  }, silentStderr());
});

test('artifact anchor accepts an empty extra on getAddressNonce only under a rig profile, refuses other extra, and guards publish by network', async (t) => {
  const runWithExtra = async (extraValue) => {
    const f = await anchorFixture();
    const signedCommit = await f.artifact(FIXTURE_JOB);
    let walletRequests = 0;
    f.source.readRpc = async (_path, body) => {
      const msg = body?.params?.[0]?.message;
      if (msg === 'getAddressNonce') return { result: 200, response: 0, require_reply: false, extra: extraValue };
      if (msg === 'getLastBlockNumber') return { result: 200, response: 2, require_reply: false, extra: '' };
      return { result: 200, response: null, require_reply: false, extra: null };
    };
    f.controls.request = async () => { walletRequests += 1; return { success: false, error: { code: 'user_rejected', message: 'stop after nonce' } }; };
    const anchor = f.open();
    await anchor.publish({ logicalAddress: `dacs3:commit:${FIXTURE_JOB}`, artifact: signedCommit, artifactKind: 'FinalityCommitmentRecord', writer: fixtureSeller.claim });
    return walletRequests;
  };

  // Without a profile: only extra: null succeeds past the nonce read.
  assert.equal(await runWithExtra(null), 1);
  await assert.rejects(() => runWithExtra(''), { code: 'indeterminate' });
  await assert.rejects(() => runWithExtra('unexpected'), { code: 'indeterminate' });

  // Under a rig profile: extra: '' succeeds and sets reference_block, and the kept intent names the form the node answered;
  // an anchor made under rig A refuses under rig B with 0 wallet calls.
  const nodeA = await fakeNode(t);
  const nodeB = await fakeNode(t, { sellerOrigins: ['http://127.0.0.1:8797'] });
  let rigAnchor, rigWalletCalls = 0, rigCommit;
  await withRigProfile(nodeA.options.out, async (rig) => {
    const f = await anchorFixture({ pins: { network: 'demos-testnet', chainIdentity: rig.chain.genesisHash } });
    rigCommit = await f.artifact(FIXTURE_JOB);
    f.source.readRpc = async (_path, body) => {
      const msg = body?.params?.[0]?.message;
      if (msg === 'getAddressNonce') return { result: 200, response: 0, require_reply: false, extra: '' };
      if (msg === 'getLastBlockNumber') return { result: 200, response: 42, require_reply: false, extra: '' };
      if (msg === 'getNetworkInfo') return { result: 200, response: networkInfoOf(rig), require_reply: false, extra: '' };
      return { result: 200, response: null, require_reply: false, extra: '' };
    };
    f.controls.request = async () => { rigWalletCalls += 1; return { success: false, error: { code: 'user_rejected', message: 'stop' } }; };
    rigAnchor = f.open();
    await rigAnchor.publish({ logicalAddress: `dacs3:commit:${FIXTURE_JOB}`, artifact: rigCommit, artifactKind: 'FinalityCommitmentRecord', writer: fixtureSeller.claim });
    assert.equal(rigWalletCalls, 1);
    assert.equal(f.captured[0].transaction.content.reference_block, 42);
    const kept = [...f.sourceJournal.rows.values(), ...f.journal.rows.values()].filter((row) => row?.signatureDomain !== undefined);
    assert.ok(kept.length > 0);
    for (const row of kept) assert.deepEqual(row.signatureDomain, { activated: true, chainId: rig.signatureChainId });
  }, silentStderr());

  // Same anchor called under rig B refuses before touching wallet.
  await withRigProfile(nodeB.options.out, async () => {
    await assert.rejects(() => rigAnchor.publish({ logicalAddress: `dacs3:commit:${FIXTURE_JOB}`, artifact: rigCommit, artifactKind: 'FinalityCommitmentRecord', writer: fixtureSeller.claim }),
      { code: 'network_profile_mismatch' });
  }, silentStderr());
  assert.equal(rigWalletCalls, 1);
});

test('a rig profile publishes no artifact while the node names another signature form, or none', async (t) => {
  const node = await fakeNode(t);
  await withRigProfile(node.options.out, async (rig) => {
    const good = networkInfoOf(rig), { osDenomination, signatureDomain } = good.forks;
    const walletCallsWith = async (info) => {
      const f = await anchorFixture({ pins: { network: 'demos-testnet', chainIdentity: rig.chain.genesisHash } });
      let walletCalls = 0;
      f.source.readRpc = async (_path, body) => ({
        result: 200, response: { getAddressNonce: 0, getLastBlockNumber: 42, getNetworkInfo: info }[body.params[0].message] ?? null, require_reply: false, extra: '',
      });
      f.controls.request = async () => { walletCalls += 1; return { success: false, error: { code: 'user_rejected', message: 'stop' } }; };
      const publishing = f.open().publish({ logicalAddress: `dacs3:commit:${FIXTURE_JOB}`, artifact: await f.artifact(FIXTURE_JOB), artifactKind: 'FinalityCommitmentRecord', writer: fixtureSeller.claim });
      if (info !== good) await assert.rejects(publishing, { code: 'indeterminate' }, JSON.stringify(info));
      else await publishing;
      return [f.captured.length, walletCalls];
    };
    assert.deepEqual(await walletCallsWith(good), [1, 1]);
    for (const info of [
      { ...good, forks: { osDenomination, signatureDomain: { ...signatureDomain, activated: false } } },
      { ...good, chainId: 1 },
      { ...good, chainId: rig.signatureChainId + 1 },
      { ...good, forks: { osDenomination, signatureDomain: { ...signatureDomain, activationHeight: rig.signatureDomainActivationHeight + 1 } } },
      { ...good, forks: { osDenomination } },
      { ...good, forks: { osDenomination, signatureDomain: {} } },
    ]) assert.deepEqual(await walletCallsWith(info), [0, 0], JSON.stringify(info));
  }, silentStderr());
});

test('policy approval takes a signature chain id only under the profile that names it', async (t) => {
  const node = await fakeNode(t);
  // An otherwise approvable commitment write on `chainIdentity`, with the extra request members a selected network may add.
  const refusalOf = (chainIdentity, extra = {}) => {
    const sourceBinding = transportBinding({ network: 'demos-devnet', chainIdentity, endpoint: 'https://node.test.invalid/', pinVersion: 'TEST-pin', transportAuthority: 'TEST-owner' });
    const request = requestFor({ artifactKind: 'FinalityCommitmentRecord', sourceBinding });
    Object.assign(request.content, extra);
    const purchase = { jobId: JOBS[0], seller: policySeller, buyer: policyBuyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding, agreementHash,
      amountOs: '1000000000', paymentObserved: false, paymentTxRef: null, prePaymentOpen: true };
    return policyRefusal(request, { address: policyAddress, seller: policySeller, sourceBinding, artifactAuthority, listingPin: () => pin, resolvePurchase: () => purchase,
      paymentPhaseIndex: () => 2, deliveryPhaseIndex: () => 3, deliveredPayloadHash: () => null }, SELLER_POLICY_DEFAULTS);
  };
  const publicChain = 'd'.repeat(64), chainId = node.info.chainId;
  assert.equal(await refusalOf(publicChain), null, 'without a profile the plain request is approved as before');
  for (const signatureChainId of [chainId, 1, 0, null, undefined]) {
    assert.equal(await refusalOf(publicChain, { signatureChainId }), 'request-shape', `no profile, ${signatureChainId}`);
  }
  assert.equal(await refusalOf(node.chain.genesisHash, { signatureChainId: chainId }), 'request-shape', 'no profile, the private chain');

  await withRigProfile(node.options.out, async (rig) => {
    assert.equal(rig.signatureChainId, chainId);
    assert.equal(await refusalOf(rig.chain.genesisHash, { signatureChainId: chainId }), null);
    for (const signatureChainId of [1, chainId + 1, String(chainId), null, undefined]) {
      assert.equal(await refusalOf(rig.chain.genesisHash, { signatureChainId }), 'request-shape', `under the profile, ${signatureChainId}`);
    }
  }, silentStderr());
});
