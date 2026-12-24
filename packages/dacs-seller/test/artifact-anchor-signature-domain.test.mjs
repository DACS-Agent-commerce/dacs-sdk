import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@kynesyslabs/dacs';
import { anchorFixture, signSdkCreate } from './helpers/anchor-isolated-fixture.mjs';
import { seller, buyer, JOB } from './helpers/protocol-fixture.mjs';
import { createOperatorBuyerAccess } from '../src/devnet-demo/buyer-access.mjs';
import { DEVNET_DEMO_ARTIFACT_POLICY } from '../src/dacs/devnet-source.mjs';
import { privateModule } from './helpers/private-module.mjs';
import { readbackFixture } from './helpers/sr2-readback-fixture.mjs';

const { assembleArtifactAnchor } = await privateModule(new URL('../src/devnet-demo/artifact-anchor.mjs', import.meta.url), ['assembleArtifactAnchor']);
const activeInfo = (chainId = 1337, activationHeight = 0) => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } },
  chainId,
});
const inactiveInfo = () => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } },
});

async function signWithChainId(transaction, chainId) {
  const signed = await signSdkCreate(transaction, { postFork: true, writer: seller });
  const message = chainId === null ? signed.hash : `demos-tx:v1:${chainId}:${signed.hash}`;
  signed.signature = { type: 'ed25519', data: '0x' + seller.signBytes(Buffer.from(message, 'utf8')).toString('hex') };
  return signed;
}

// The seller's own SR-2 reader over a scripted node that holds this signed CREATE in this block and gives this getNetworkInfo answer.
function readerAt(signedProjection, blockHeight, networkInfo) {
  const { state, adapter } = readbackFixture({ signedTransaction: signedProjection, networkInfo });
  state.tx.blockNumber = blockHeight;
  state.block.number = blockHeight;
  return adapter;
}

// The receipt of a bare CREATE in this block, as that reader gives it while the signature domain is not active.
async function receiptAt(signedProjection, blockHeight = 1) {
  const { logicalAddress } = signedProjection.content.data[1].metadata;
  return (await readerAt(signedProjection, blockHeight, inactiveInfo()).read(logicalAddress, { expectedWriter: seller.claim, signedProjection })).receipt;
}

async function openDomainAnchor({ networkInfo, signChainId, blockHeight = () => 1 }) {
  const f = await anchorFixture();
  const applied = new Map();
  let walletCalls = 0;
  f.source.binding = async ({ hash }) => (applied.has(hash) ? { disposition: 'included', hash } : { disposition: 'absent' });
  f.source.observeBinding = async () => ({});
  f.source.readRpc = async (_path, body) => {
    const message = body?.params?.[0]?.message;
    if (message === 'getNetworkInfo') return { result: 200, response: await networkInfo(), require_reply: false, extra: null };
    return { result: 200, response: f.controls.nonce, require_reply: false, extra: null };
  };
  f.controls.request = async (req) => {
    walletCalls += 1;
    const signed = await signWithChainId(req.transaction, signChainId());
    const lane = `demo/wallet/${JSON.stringify([f.source.pins.network, f.source.pins.chainIdentity, f.owner])}`;
    await f.journal.put(lane, { stage: 'broadcast-accepted', hash: signed.hash, signedTransaction: signed });
    applied.set(signed.hash, signed);
    f.controls.nonce = signed.content.nonce;
    return { success: true, data: { hash: signed.hash } };
  };
  f.controls.reader.read = async (logicalAddress, { signedProjection, expectedWriter }) =>
    readerAt(signedProjection, blockHeight(), await networkInfo()).read(logicalAddress, { signedProjection, expectedWriter });
  f.controls.reader.verifyReceipt = async (request, options) =>
    readerAt(request.signedProjection, Number(request.receipt.blockRef.height), await networkInfo()).verifyReceipt(request, options);

  // Build anchor with explicit readNetworkInfo wired to the node's getNetworkInfo RPC.
  const openWithReader = () => {
    const base = f.open();
    // Re-open with readNetworkInfo passed via assembleArtifactAnchor when supported.
    const anchor = assembleArtifactAnchor({
      runCreate: Object.assign(async (_op, work) => work({ guardedSigner: (s) => s }), { recordStoppedBeforePass: () => {} }),
      stopped: () => false,
      qualify: async () => 'TEST-gen',
      withheldReopen: { register: () => {}, reopen: async () => {}, eligibility: async () => ({ status: 'unavailable' }) },
      sourceCapability: f.source,
      journal: f.journal,
      walletFactory: () => ({
        getPublicAccount: () => ({ address: f.owner }),
        getWriteProfile: () => ({ demoArtifactPublication: { policy: DEVNET_DEMO_ARTIFACT_POLICY } }),
        guardsSigning: true,
        approveAhead: async (request) => {
          const text = JSON.stringify(request), hash = core.sha256Hex(text);
          return { approval: Object.freeze({ requestText: text, approvalHash: hash, revision: () => hash, release: async () => {}, finish: async () => {} }) };
        },
        request: async (request) => f.controls.request(request.params[0]),
      }),
      network: f.source.pins.network,
      signer: { claim: seller.claim, sign: seller.signBytes },
      buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: false, custodyBuyer: buyer.claim, buyerForJob: () => buyer.address }),
      now: () => 1800000000000,
      readNetworkInfo: async () => {
        const reply = await f.source.readRpc('/', { method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] });
        if (reply?.result !== 200) throw new Error('network info unavailable');
        return reply.response;
      },
    }, { reader: f.controls.reader, signRpc: null });
    void base;
    return Object.freeze({ ...anchor, publish: (input) => anchor.publish({ operationClass: 'job-create', currentAuthorization: () => true, ...input }) });
  };
  return { f, applied, walletCalls: () => walletCalls, open: openWithReader };
}

test('artifact-anchor active signatureDomain: publish, readRetained, retainedSignedCreate and verifyReceipt succeed once with chain-bound signature', async () => {
  const ctx = await openDomainAnchor({ networkInfo: () => activeInfo(1337, 0), signChainId: () => 1337 });
  const anchor = ctx.open();
  const logicalAddress = core.finalityCommitmentAddress(JOB);
  const artifact = await ctx.f.artifact(JOB);

  const published = await anchor.publish({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord' });
  assert.equal(published.status, 'present', JSON.stringify(published));
  assert.equal(ctx.walletCalls(), 1, 'signed and sent once');

  const readBack = await anchor.readRetained({ logicalAddress, artifactKind: 'FinalityCommitmentRecord' });
  assert.equal(readBack.status, 'present');
  assert.equal(ctx.walletCalls(), 1);

  const offered = await anchor.retainedSignedCreate({ logicalAddress, artifactKind: 'FinalityCommitmentRecord' });
  assert.equal(offered?.hash, published.signedProjection.hash);

  const verdict = await anchor.verifyReceipt({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord', receipt: published.receipt, signedProjection: published.signedProjection, fresh: true });
  assert.equal(verdict, 'valid');
});

test('artifact-anchor refuses bare-signed CREATE under active signatureDomain (publish and verifyReceipt)', async () => {
  const ctx = await openDomainAnchor({ networkInfo: () => activeInfo(1337, 0), signChainId: () => null });
  const anchor = ctx.open();
  const logicalAddress = core.finalityCommitmentAddress(JOB);
  const artifact = await ctx.f.artifact(JOB);

  // Wallet returned bare signature while fork is active from block 0 -> refused.
  const published = await anchor.publish({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord' });
  assert.equal(published.status, 'indeterminate');

  // Foreign bare-signed projection passed to verifyReceipt at block 1 -> invalid.
  const [bareProjection] = [...ctx.applied.values()];
  const receipt = await receiptAt(bareProjection, 1);
  const verdict = await anchor.verifyReceipt({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord', receipt, signedProjection: bareProjection, fresh: true });
  assert.equal(verdict, 'invalid');
});

test('artifact-anchor recognizes pre-activation bare CREATE after activation, handles 50-block pool grace boundaries, and opens rows without signatureDomain', async () => {
  let info = inactiveInfo();
  let blockNum = 99;
  const ctx = await openDomainAnchor({ networkInfo: () => info, signChainId: () => null, blockHeight: () => blockNum });
  const anchor = ctx.open();
  const logicalAddress = core.finalityCommitmentAddress(JOB);
  const artifact = await ctx.f.artifact(JOB);

  const published = await anchor.publish({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord' });
  assert.equal(published.status, 'present');
  assert.equal(ctx.walletCalls(), 1);

  // Fork activates at block 100 on chain 1337.
  info = activeInfo(1337, 100);

  // (3) Pre-activation block 99: readRetained, retainedSignedCreate and verifyReceipt still accept, 0 second signatures.
  assert.equal((await anchor.readRetained({ logicalAddress, artifactKind: 'FinalityCommitmentRecord' })).status, 'present');
  assert.equal((await anchor.retainedSignedCreate({ logicalAddress, artifactKind: 'FinalityCommitmentRecord' }))?.hash, published.signedProjection.hash);
  assert.equal(await anchor.verifyReceipt({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord', receipt: await receiptAt(published.signedProjection, 99), signedProjection: published.signedProjection, fresh: true }), 'valid');
  assert.equal(ctx.walletCalls(), 1);

  // The own bare write in a block of the activation window (100 to 150) is undecided, like any other bare write there.
  for (const h of [100, 103, 150]) {
    const verdict = await anchor.verifyReceipt({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord', receipt: await receiptAt(published.signedProjection, h), signedProjection: published.signedProjection, fresh: true });
    assert.equal(verdict, 'indeterminate', `own bare write undecided at block ${h}`);
    const reader = readerAt(published.signedProjection, h, info);
    assert.equal(await reader.verifyReceipt({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord', expectedWriter: seller.claim, receipt: await receiptAt(published.signedProjection, h), signedProjection: published.signedProjection }), 'indeterminate', `the reader gives the same answer at block ${h}`);
  }
  assert.equal(ctx.walletCalls(), 1, 'nothing is signed or sent for an undecided write');

  // Foreign/unkept bare projection at blocks 100, 103, 150 -> indeterminate (held, never invalid); at block 151 -> invalid.
  const otherArtifact = await ctx.f.artifact(JOB);
  const otherTx = structuredClone(published.signedProjection);
  otherTx.content.timestamp += 1;
  otherTx.hash = core.sha256Hex(JSON.stringify(otherTx.content));
  otherTx.signature = { type: 'ed25519', data: '0x' + seller.signBytes(Buffer.from(otherTx.hash, 'utf8')).toString('hex') };
  for (const h of [100, 103, 150]) {
    const verdict = await anchor.verifyReceipt({ logicalAddress, artifact: otherArtifact, artifactKind: 'FinalityCommitmentRecord', receipt: await receiptAt(otherTx, h), signedProjection: otherTx, fresh: true });
    assert.equal(verdict, 'indeterminate', `unkept bare write held undecided at block ${h}`);
  }
  assert.equal(await anchor.verifyReceipt({ logicalAddress, artifact: otherArtifact, artifactKind: 'FinalityCommitmentRecord', receipt: await receiptAt(otherTx, 151), signedProjection: otherTx, fresh: true }), 'invalid', 'bare write refused past 50-block pool grace at block 151');

  // (4) Strip signatureDomain from stored artifact row (older row without the member) -> still opens as bare hash.
  const [artifactKey, artifactRow] = [...ctx.f.journal.rows.entries()].find(([k]) => k.startsWith('demo/artifact/'));
  const legacyRow = structuredClone(artifactRow);
  delete legacyRow.signatureDomain;
  await ctx.f.journal.put(artifactKey, legacyRow);
  const reopened = ctx.open();
  assert.equal((await reopened.readRetained({ logicalAddress, artifactKind: 'FinalityCommitmentRecord' })).status, 'present');
  assert.equal((await reopened.retainedSignedCreate({ logicalAddress, artifactKind: 'FinalityCommitmentRecord' }))?.hash, published.signedProjection.hash);

  // Malformed signatureDomain on stored row refuses without releasing.
  await ctx.f.journal.put(artifactKey, { ...legacyRow, signatureDomain: { activated: true, chainId: -1 } });
  const reopenedBad = ctx.open();
  assert.equal(await reopenedBad.retainedSignedCreate({ logicalAddress, artifactKind: 'FinalityCommitmentRecord' }), null);
  assert.equal((await reopenedBad.readRetained({ logicalAddress, artifactKind: 'FinalityCommitmentRecord' })).status, 'indeterminate');
});

test('artifact-anchor refuses before signing when getNetworkInfo fails or lacks signatureDomain, and proceeds once node recovers', async () => {
  let mode = 'throw';
  const ctx = await openDomainAnchor({
    networkInfo: () => {
      if (mode === 'throw') throw new Error('TEST-node-down');
      if (mode === 'missing') return { forks: { osDenomination: { activated: true } }, chainId: 1337 };
      return activeInfo(1337, 0);
    },
    signChainId: () => 1337,
  });
  const anchor = ctx.open();
  const logicalAddress = core.finalityCommitmentAddress(JOB);
  const artifact = await ctx.f.artifact(JOB);

  await assert.rejects(anchor.publish({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord' }), { code: 'indeterminate' });
  assert.equal(ctx.walletCalls(), 0, '0 wallet calls on getNetworkInfo throw');
  assert.equal(ctx.f.journal.rows.size, 0, 'no intent saved');

  mode = 'missing';
  await assert.rejects(anchor.publish({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord' }), { code: 'indeterminate' });
  assert.equal(ctx.walletCalls(), 0, '0 wallet calls on missing signatureDomain');
  assert.equal(ctx.f.journal.rows.size, 0);

  mode = 'active';
  const published = await anchor.publish({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord' });
  assert.equal(published.status, 'present');
  assert.equal(ctx.walletCalls(), 1);

  // verifyReceipt holds as indeterminate (never invalid) when getNetworkInfo fails, then returns valid on recovery.
  mode = 'throw';
  assert.equal(await anchor.verifyReceipt({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord', receipt: published.receipt, signedProjection: published.signedProjection, fresh: true }), 'indeterminate');
  mode = 'missing';
  assert.equal(await anchor.verifyReceipt({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord', receipt: published.receipt, signedProjection: published.signedProjection, fresh: true }), 'indeterminate');
  mode = 'active';
  assert.equal(await anchor.verifyReceipt({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord', receipt: published.receipt, signedProjection: published.signedProjection, fresh: true }), 'valid');
});

test('artifact-anchor verifyReceipt gives the caller the reason for an undecided signature form', async () => {
  let info = inactiveInfo();
  const ctx = await openDomainAnchor({ networkInfo: () => { if (info === null) throw new Error('TEST-node-down'); return info; }, signChainId: () => null, blockHeight: () => 99 });
  const anchor = ctx.open();
  const logicalAddress = core.finalityCommitmentAddress(JOB);
  const artifact = await ctx.f.artifact(JOB);
  const { signedProjection } = await anchor.publish({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord' });
  const check = async (receipt) => {
    const reasons = [];
    const verdict = await anchor.verifyReceipt({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord', receipt, signedProjection, fresh: true }, { onIndeterminate: (error) => reasons.push([error.code, error.message]) });
    return [verdict, reasons];
  };
  const inWindow = await receiptAt(signedProjection, 120), withoutBlock = { ...inWindow };
  delete withoutBlock.blockRef;

  info = activeInfo(1337, 100);
  assert.deepEqual(await check(inWindow), ['indeterminate', [['indeterminate', 'the signature in a block of the activation window cannot be decided from here']]]);
  assert.deepEqual(await check(withoutBlock), ['indeterminate', [['indeterminate', 'the receipt names no block, so the form of its signature cannot be decided from here']]]);
  info = null;
  assert.deepEqual(await check(inWindow), ['indeterminate', [['indeterminate', 'seller network info read failed: TEST-node-down']]]);

  // A decided answer has no such reason.
  info = activeInfo(1337, 100);
  assert.deepEqual(await check(await receiptAt(signedProjection, 99)), ['valid', []]);
  assert.deepEqual(await check(await receiptAt(signedProjection, 151)), ['invalid', []]);
  assert.equal(ctx.walletCalls(), 1);
});
