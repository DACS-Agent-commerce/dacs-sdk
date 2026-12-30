import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@kynesyslabs/dacs';
import { anchorFixture, signSdkCreate } from './helpers/anchor-isolated-fixture.mjs';
import { seller, buyer, JOB } from './helpers/protocol-fixture.mjs';
import { createOperatorBuyerAccess } from '../src/devnet-demo/buyer-access.mjs';
import { DEVNET_DEMO_ARTIFACT_POLICY } from '../src/dacs/devnet-source.mjs';
import { privateModule } from './helpers/private-module.mjs';
import { readbackFixture } from './helpers/sr2-readback-fixture.mjs';
import { fixtureListing } from './fixtures/listings.mjs';
import { createDevnetPurchasedReportProducer } from '../src/devnet-demo/deliverable.mjs';
import { createDevnetDemoDeliveryCapability } from '../src/devnet-demo/native-delivery.mjs';
import { keptCreates } from '../src/devnet-demo/artifact-projection-check.mjs';
import { logicalListingAddress } from '../src/dacs/listing.mjs';
import { readNativeDemDelivery, submitNativeDemDelivery } from '../src/dacs/native-dem-delivery-consumer.mjs';

const { assembleArtifactAnchor } = await privateModule(new URL('../src/devnet-demo/artifact-anchor.mjs', import.meta.url), ['assembleArtifactAnchor']);
const activeInfo = (chainId = 1337, activationHeight = 0) => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } },
  chainId,
});
const inactiveInfo = () => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } },
});
const WINDOW_REASON = 'the signature in a block of the activation window cannot be decided from here';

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

// `blockHeight(hash)` is the block the node lists a CREATE in; `artifactKinds` (optional) the kinds the anchor publishes.
async function openDomainAnchor({ networkInfo, signChainId, blockHeight = () => 1, artifactKinds }) {
  const f = await anchorFixture({ artifactKinds });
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
  f.controls.reader.read = async (logicalAddress, { signedProjection, expectedWriter, isKept }) =>
    readerAt(signedProjection, blockHeight(signedProjection.hash), await networkInfo()).read(logicalAddress, { signedProjection, expectedWriter, isKept });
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

test('a seller reopening its commitment keeps the original receipt when one or two signatures arrive', async () => {
  const ctx = await openDomainAnchor({ networkInfo: activeInfo, signChainId: () => 1337 });
  const signatures = { a: 'one', b: 'two' };
  let now = 1800000000000;
  const reader = signedTransaction => {
    const f = readbackFixture({ signedTransaction, networkInfo: activeInfo(), adapter: { now: () => now } });
    Object.assign(f.block.validation_data, { round: 2, signatures: { ...signatures } });
    return f.adapter;
  };
  ctx.f.controls.reader.read = (address, options) => reader(options.signedProjection).read(address, options);
  ctx.f.controls.reader.verifyReceipt = (input, options) => reader(input.signedProjection).verifyReceipt(input, options);
  const scope = { logicalAddress: core.finalityCommitmentAddress(JOB), artifactKind: 'FinalityCommitmentRecord' };
  const artifact = await ctx.f.artifact(JOB);
  const published = await ctx.open().publish({ ...scope, artifact });
  assert.equal(published.status, 'present', published.reason);
  const saved = JSON.stringify(published.receipt);
  const { rows } = ctx.f.journal;
  const [key] = [...rows].find(([, row]) => row.receipt?.logicalAddress === scope.logicalAddress);
  const check = () => ctx.open().verifyReceipt({ ...scope, artifact, receipt: JSON.parse(saved),
    signedProjection: published.signedProjection, fresh: true });
  for (const [name, value] of [['c', 'three'], ['d', 'four']]) {
    rows.set(key, JSON.parse(JSON.stringify(rows.get(key))));
    signatures[name] = value;
    now += 1000;
    const read = await ctx.open().readRetained({ ...scope, fresh: true });
    assert.equal(read.status, 'present', read.reason);
    assert.deepEqual(JSON.parse(read.demosEvidence.finalityProof).signatures, signatures);
    assert.equal(JSON.stringify(read.receipt), saved);
    assert.equal(JSON.stringify(rows.get(key).receipt), saved);
    assert.equal(await check(), 'valid');
  }
  signatures.b = 'changed';
  assert.equal(await check(), 'invalid');
  assert.equal(JSON.stringify(rows.get(key).receipt), saved);
  assert.equal(JSON.stringify(published.receipt), saved);
  assert.equal(ctx.walletCalls(), 1);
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

  // The own bare write in a block of the activation window (100 to 150) is read in the form of its kept signature; a reader without the journal leaves it undecided.
  for (const h of [100, 103, 150]) {
    const verdict = await anchor.verifyReceipt({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord', receipt: await receiptAt(published.signedProjection, h), signedProjection: published.signedProjection, fresh: true });
    assert.equal(verdict, 'valid', `own kept bare write counts at block ${h}`);
    const reader = readerAt(published.signedProjection, h, info);
    assert.equal(await reader.verifyReceipt({ logicalAddress, artifact, artifactKind: 'FinalityCommitmentRecord', expectedWriter: seller.claim, receipt: await receiptAt(published.signedProjection, h), signedProjection: published.signedProjection }), 'indeterminate', `the reader without the journal leaves it undecided at block ${h}`);
  }
  assert.equal(ctx.walletCalls(), 1, 'nothing is signed or sent for a kept write');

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
  assert.deepEqual(await check(inWindow), ['valid', []]);
  assert.deepEqual(await check(withoutBlock), ['indeterminate', [['indeterminate', 'the receipt names no block, so the form of its signature cannot be decided from here']]]);
  info = null;
  assert.deepEqual(await check(inWindow), ['indeterminate', [['indeterminate', 'seller network info read failed: TEST-node-down']]]);

  // A decided answer has no such reason.
  info = activeInfo(1337, 100);
  assert.deepEqual(await check(await receiptAt(signedProjection, 99)), ['valid', []]);
  assert.deepEqual(await check(await receiptAt(signedProjection, 151)), ['invalid', []]);
  assert.equal(ctx.walletCalls(), 1);
});

// One commitment signed over the hash alone before the fork activates at block 100, with its receipt in a block and the anchor's verdict on it.
async function keptBareCommitment({ block = 99 } = {}) {
  const at = { info: inactiveInfo(), block };
  const ctx = await openDomainAnchor({ networkInfo: () => at.info, signChainId: () => null, blockHeight: () => at.block });
  const request = { logicalAddress: core.finalityCommitmentAddress(JOB), artifactKind: 'FinalityCommitmentRecord' }, artifact = await ctx.f.artifact(JOB);
  const publish = () => ctx.open().publish({ ...request, artifact });
  const check = async (signedProjection, height) => {
    const reasons = [];
    const verdict = await ctx.open().verifyReceipt({ ...request, artifact, receipt: await receiptAt(signedProjection, height), signedProjection, fresh: true }, { onIndeterminate: (error) => reasons.push(error.message) });
    return [verdict, reasons];
  };
  return { at, ctx, request, artifact, publish, check };
}

test('in the activation window a bare CREATE counts only for the exact bytes one intent of the seller\'s journal keeps in that form', async () => {
  const { at, ctx, publish, check } = await keptBareCommitment();
  const { signedProjection } = await publish(), { hash } = signedProjection, { rows } = ctx.f.journal, { rows: sourceRows } = ctx.f.sourceJournal;
  at.info = activeInfo(1337, 100);
  const intentKey = [...rows.keys()].find((key) => key.startsWith('demo/artifact/')), laneKey = [...rows.keys()].find((key) => key.startsWith('demo/wallet/'));
  const saved = structuredClone([...rows]), savedSource = structuredClone([...sourceRows]), UNDECIDED = ['indeterminate', [WINDOW_REASON]], KEPT = ['valid', []];
  const cases = {
    'as kept': [() => {}, KEPT],
    'an intent without a form': [(intent) => { delete intent.signatureDomain; }, KEPT],
    'an intent without a hash': [(intent) => { delete intent.hash; }, KEPT],
    'an intent without a hash whose form is the chain-bound one': [(intent) => { delete intent.hash; intent.signatureDomain = { activated: true, chainId: 1337 }; }, UNDECIDED],
    'an intent that names the chain-bound form': [(intent) => { intent.signatureDomain = { activated: true, chainId: 1337 }; }, UNDECIDED],
    'an intent with a malformed form': [(intent) => { intent.signatureDomain = { activated: true, chainId: -1 }; }, UNDECIDED],
    'a wallet row that names the chain-bound form': [(intent, lane) => { lane.signatureDomain = { activated: true, chainId: 1337 }; }, UNDECIDED],
    'an intent of another hash': [(intent) => { intent.hash = 'f'.repeat(64); }, UNDECIDED],
    'an intent of another writer': [(intent) => { intent.input.writer = buyer.claim; }, UNDECIDED],
    'an intent of another address': [(intent) => { intent.input.logicalAddress = core.finalityCommitmentAddress('01ARZ3NDEKTSV4RRFFQ69G5FAX'); }, UNDECIDED],
    'an intent of another content': [(intent) => { intent.input.artifact.createdAt += 1; }, UNDECIDED],
    'an intent without its content': [(intent) => { delete intent.input.artifact; }, UNDECIDED],
    'an intent that replaces this CREATE': [(intent) => { delete intent.hash; intent.supersedes = { hash }; }, UNDECIDED],
    'a second intent of the address': [(intent) => { rows.set('demo/artifact/TEST-second', structuredClone(intent)); }, UNDECIDED],
    'other signature bytes in one row': [(intent, lane) => { lane.signedTransaction.signature.data = '0x' + '1'.repeat(128); }, UNDECIDED],
    'other bytes in a source row': [() => { sourceRows.set('devnet/source/TEST-other', { hash, signedTransaction: { ...structuredClone(signedProjection), signature: { type: 'ed25519', data: '0x' + '1'.repeat(128) } } }); }, UNDECIDED],
    'no signed bytes in any row': [(intent, lane) => { delete intent.signedTransaction; delete lane.signedTransaction; }, UNDECIDED],
    'no intent': [() => { rows.delete(intentKey); }, UNDECIDED],
  };
  for (const [name, [change, expected]] of Object.entries(cases)) {
    rows.clear();
    for (const [key, row] of structuredClone(saved)) rows.set(key, row);
    sourceRows.clear();
    for (const [key, row] of structuredClone(savedSource)) sourceRows.set(key, row);
    change(rows.get(intentKey), rows.get(laneKey));
    assert.deepEqual(await check(signedProjection, 120), expected, name);
  }
  assert.equal(ctx.walletCalls(), 1);
});

test('a journal that cannot be read keeps no CREATE: the window reason stays and nothing is signed', async () => {
  const { at, ctx, publish } = await keptBareCommitment();
  const { signedProjection } = await publish(), { logicalAddress } = signedProjection.content.data[1].metadata;
  at.info = activeInfo(1337, 100);
  assert.equal(await keptCreates(async () => { throw new Error('TEST-journal-down'); })(signedProjection, logicalAddress)(true), false);
  const rows = async () => [...ctx.f.journal.rows];
  assert.equal(await keptCreates(rows)(signedProjection, logicalAddress)(true), true);
  assert.equal(await keptCreates(rows)(signedProjection, logicalAddress)(false), false, 'a block outside the window');
  assert.equal(ctx.walletCalls(), 1);
});

test('a bare CREATE listed after the activation window gets no second signature and no replacement, also after a restart', async () => {
  const { at, ctx, request, publish, check } = await keptBareCommitment({ block: 151 });
  // The fork activates while the signed CREATE waits for its block.
  const sign = ctx.f.controls.request;
  ctx.f.controls.request = async (input) => { const answer = await sign(input); at.info = activeInfo(1337, 100); return answer; };
  await assert.rejects(publish(), { code: 'invalid' });
  const [signedProjection] = [...ctx.applied.values()];
  for (let restart = 0; restart < 2; restart += 1) {
    await assert.rejects(publish(), { code: 'invalid' });
    await assert.rejects(ctx.open().readRetained(request), { code: 'invalid' });
    assert.deepEqual(await check(signedProjection, 151), ['invalid', []]);
  }
  // A receipt that names a block of the window does not move the CREATE there: the node's own block decides.
  const claimed = await receiptAt(signedProjection, 120), { artifact } = await ctx.f.journal.get([...ctx.f.journal.rows.keys()].find((key) => key.startsWith('demo/artifact/'))).then((row) => row.input);
  ctx.f.controls.reader.verifyReceipt = async (input, options) => readerAt(input.signedProjection, 151, at.info).verifyReceipt(input, options);
  assert.equal(await ctx.open().verifyReceipt({ ...request, artifact, receipt: claimed, signedProjection, fresh: true }), 'invalid');
  assert.equal(ctx.walletCalls(), 1);
  assert.equal([...ctx.f.journal.rows.values()].some((row) => row.supersedes !== undefined), false);
});

test('a bare CREATE of another writer stays undecided in the activation window and invalid after it, whatever the seller\'s journal holds', async () => {
  const { at, ctx, publish } = await keptBareCommitment();
  const { signedProjection } = await publish(), { logicalAddress } = signedProjection.content.data[1].metadata;
  at.info = activeInfo(1337, 100);
  const other = structuredClone(signedProjection);
  other.content.from = other.content.from_ed25519_address = buyer.address;
  other.hash = core.sha256Hex(JSON.stringify(other.content));
  other.signature.data = '0x' + buyer.signBytes(Buffer.from(other.hash, 'utf8')).toString('hex');
  // Even a journal that holds the other writer's signed bytes keeps no CREATE of its own for them.
  const rows = async () => [...ctx.f.journal.rows, ['demo/wallet/TEST-other', { hash: other.hash, signedTransaction: other }]];
  for (const [height, code] of [[100, 'indeterminate'], [150, 'indeterminate'], [151, 'invalid']]) {
    const { state, adapter } = readbackFixture({ signedTransaction: other, networkInfo: at.info });
    state.tx.blockNumber = state.block.number = height; state.native.owner = buyer.address;
    await assert.rejects(adapter.read(logicalAddress, { expectedWriter: buyer.claim, signedProjection: other, isKept: keptCreates(rows)(other, logicalAddress) }), { code }, `block ${height}`);
  }
});

test('what the seller offers a buyer of its kept write are the signed bytes: a reader without the seller\'s journal leaves them undecided in the activation window', async () => {
  const { at, ctx, request, publish, check } = await keptBareCommitment();
  const { signedProjection } = await publish();
  at.info = activeInfo(1337, 100);
  assert.deepEqual(await check(signedProjection, 120), ['valid', []]);
  const offered = await ctx.open().retainedSignedCreate(request), receipt = await receiptAt(offered, 120);
  assert.deepEqual(offered, signedProjection, 'the seller offers the signed bytes and no verdict on them');
  const buyerReader = readerAt(offered, 120, at.info);
  await assert.rejects(buyerReader.read(request.logicalAddress, { expectedWriter: seller.claim, signedProjection: offered }), { code: 'indeterminate' });
  assert.equal(await buyerReader.verifyReceipt({ logicalAddress: request.logicalAddress, artifact: offered.content.data[1].data, artifactKind: request.artifactKind, expectedWriter: seller.claim, receipt, signedProjection: offered }), 'indeterminate');
});

for (const switched of ['Listing', 'commitment', 'Deliverable', 'delivery evidence']) {
  test(`a paid order whose ${switched} CREATE is signed before the fork and listed in the activation window ends in one delivery and one signature per account number, also after a restart`, async () => {
    let info = inactiveInfo(), writing = null;
    const blocks = new Map(), ctx = await openDomainAnchor({ networkInfo: () => info, signChainId: () => (info.chainId ?? null), blockHeight: (hash) => blocks.get(hash),
      artifactKinds: ['Listing', 'FinalityCommitmentRecord', 'Deliverable', 'SettlementEvidence'] });
    // The fork activates at block 100 while the wallet's answer for this write is on its way; the node lists that write in block 120.
    const sign = ctx.f.controls.request;
    ctx.f.controls.request = async (request) => {
      const before = info, answer = await sign(request);
      if (writing === switched) info = activeInfo(1337, 100);
      blocks.set(answer.data.hash, before.chainId !== undefined ? 130 : writing === switched ? 120 : 99);
      return answer;
    };
    const listing = fixtureListing(seller), listingRef = { listingId: listing.listingId, version: listing.listingVersion, contentHash: core.contentHash(listing) };
    const report = createDevnetPurchasedReportProducer({ producer: seller.claim, produce: () => 'TEST purchased content' })({ agreement: { jobId: JOB, listingRef }, listing, settlementId: 'TEST-settlement' });
    const logicalAddress = `dacs4:deliverable:${JOB}`, receiptContentHash = core.contentHash(report);
    const input = { jobId: JOB, logicalAddress, report, receiptContentHash, deliveryBinding: { version: '1', profile: 'dacs-native-delivery-publication/v1', jobId: JOB, phase: 'deliver-storage-program', phaseIndex: 0,
      listing: listingRef, agreementHash: report.agreementHash, fulfilmentId: 'TEST-fulfilment', purchaseAmount: { currency: 'DEM', amount: '2.5' }, payloadHash: receiptContentHash } };
    const evidence = await core.signComponentArtifact({ evidenceVersion: '1', jobId: JOB, phase: 'deliver-storage-program', outcome: 'success', dacsSdkAuditSourceHash: 'a'.repeat(64), deliverableContentHash: receiptContentHash,
      deliverableAnchor: { kind: 'storage-program', locator: logicalAddress }, observedAt: 1800000000000 }, core.ARTIFACT_SEPARATORS.SettlementEvidence, { signer: seller.claim, algorithm: 'ed25519', sign: seller.signBytes });
    const commitment = { logicalAddress: core.finalityCommitmentAddress(JOB), artifact: await ctx.f.artifact(JOB), artifactKind: 'FinalityCommitmentRecord' };
    const evidenceWrite = { logicalAddress: `dacs4:evidence:${JOB}`, artifact: evidence, artifactKind: 'SettlementEvidence' };
    // A new anchor and delivery capability each time: the seller restarted.
    const order = async () => {
      const anchor = ctx.open(), capability = createDevnetDemoDeliveryCapability({ authority: 'TEST-local', anchor: { ...anchor, authority: 'TEST-local' } });
      writing = 'Listing'; const listed = await anchor.publish({ logicalAddress: logicalListingAddress(listing), artifact: listing, artifactKind: 'Listing' });
      writing = 'commitment'; const committed = await anchor.publish(commitment);
      writing = 'Deliverable'; const submitted = await submitNativeDemDelivery(capability, input, () => true), delivered = await readNativeDemDelivery(capability, input);
      writing = 'delivery evidence'; const evidenced = await anchor.publish(evidenceWrite);
      const receipts = [listed, committed, delivered, evidenced].map(({ receipt }) => receipt?.transactionRef.value);
      const verdict = await anchor.verifyReceipt({ ...evidenceWrite, receipt: evidenced.receipt, signedProjection: evidenced.signedProjection, fresh: true });
      return { statuses: [listed.status, committed.status, submitted.status, delivered.status, evidenced.status, verdict], receipts };
    };
    const first = await order();
    assert.deepEqual(first.statuses, ['present', 'present', 'accepted', 'present', 'present', 'valid']);
    assert.deepEqual([...ctx.applied.values()].map(({ content }) => content.nonce), [1, 2, 3, 4], 'one signature per account number');
    assert.deepEqual(first.receipts, [...ctx.applied.keys()]);
    for (let restart = 0; restart < 2; restart += 1) assert.deepEqual(await order(), first);
    assert.equal(ctx.walletCalls(), 4, 'nothing is signed again');
  });
}

test('anchorJournal.put routes key-call and number-lock keys to shared keys over a real file while keeping the wallet lane prefixed', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
  const dir = mkdtempSync(join(tmpdir(), 'anchor-key-row-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'artifact.sqlite');
  let journal = openDurableWalletJournal({ path, mode: 'create' });
  const journalId = journal.journalId;
  t.after(() => journal.close());
  const f = await anchorFixture();
  let capturedJournal;
  assembleArtifactAnchor({
    sourceCapability: f.source, journal, network: f.source.pins.network,
    signer: seller, binding: {}, observeIdentity: async () => f.source.pins.chainIdentity,
    runCreate: Object.assign(async (_op, work) => work({ guardedSigner: s => s }), { recordStoppedBeforePass: () => {} }),
    qualify: async () => {}, stopped: () => false,
    withheldReopen: { register: () => {}, reopen: async () => {}, eligibility: async () => ({}) },
    walletFactory: ({ anchorJournal }) => {
      capturedJournal = anchorJournal;
      return {
        request: async () => ({ success: false }),
        getPublicAccount: () => ({ address: f.owner }),
        getWriteProfile: () => ({ demoArtifactPublication: { policy: DEVNET_DEMO_ARTIFACT_POLICY } }),
      };
    },
  }, { reader: f.controls.reader, signRpc: null });
  const laneKey = JSON.stringify([f.source.pins.network, f.source.pins.chainIdentity, f.owner]);
  const callKey = JSON.stringify([f.source.pins.network, f.source.pins.chainIdentity, f.owner, 'stor-' + '1'.repeat(40)]);
  const lockKey = JSON.stringify([f.source.pins.network, f.source.pins.chainIdentity, f.owner, 7]);
  const callRow = { stage: 'request-taken', requestHash: 'a'.repeat(64), nonce: 7, requestId: 'r1' };
  const walletRow = { stage: 'broadcast-started', hash: 'b'.repeat(64), nonce: 7 };
  await capturedJournal.withWalletLock(lockKey, () => capturedJournal.put(callKey, callRow));
  assert.deepEqual(await capturedJournal.get(callKey), callRow);
  assert.deepEqual(await journal.get(callKey), callRow);
  assert.equal(await journal.get(`demo/wallet/${callKey}`), undefined);
  await capturedJournal.withWalletLock(laneKey, () => capturedJournal.put(laneKey, walletRow));
  assert.deepEqual(await capturedJournal.get(laneKey), walletRow);
  assert.deepEqual(await journal.get(`demo/wallet/${laneKey}`), walletRow);
  assert.equal(await journal.get(laneKey), undefined);
  journal.close();
  journal = openDurableWalletJournal({ path, mode: 'open', expectedJournalId: journalId });
  assert.deepEqual(await journal.get(callKey), callRow);
  assert.deepEqual(await journal.get(`demo/wallet/${laneKey}`), walletRow);
});
