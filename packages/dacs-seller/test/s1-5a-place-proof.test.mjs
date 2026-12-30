import assert from 'node:assert/strict';
import test from 'node:test';
import { nativePaymentContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { agreementExclusion } from '../src/devnet-demo/agreement-exclusion.mjs';
import { scriptedChain } from './helpers/asked-line-world.mjs';
import { sourceBinding, T0 } from './helpers/d5-policy-fixtures.mjs';
import { privateModule } from './helpers/private-module.mjs';
import { buyer, JOB } from './helpers/protocol-fixture.mjs';

const agent = new URL('../src/dacs/seller-agent.mjs', import.meta.url);
const next = JOB.slice(0, -1) + 'B';
const signed = { hash: 'a'.repeat(64), content: { from: buyer.address, nonce: 1, reference_block: 100 } };

async function makeCheck(rows, nativeArtifactAnchor, { failPersistOnce = false } = {}) {
  const { placeCheck } = await privateModule(agent, [], source => `
    import { SellerAgentError } from './seller-agent.mjs';
    export function placeCheck(durable, nativeArtifactAnchor) {
      const sessions = new Map(), restore = () => {}, persist = session => durable.saveSession(session);
      const twoSidedOrder = () => true, runVetStep = work => work();
      const commit = async () => { throw new SellerAgentError('agreement_not_anchored', 'absent'); };
      ${source.slice(source.indexOf('async function checkSignaturePlace('), source.indexOf('async function commit('))}
      return checkSignaturePlace;
    }
  `);
  let failed = false;
  const durable = {
    pendingSignatureCommitment(presentedBy) {
      for (const row of rows.values()) {
        if (row.buyerBundle.presentedBy === presentedBy && row.signatureCommitmentAttempt && !row.signatureCommitmentClosed && !row.commitment) return row.jobId;
      }
      return null;
    },
    async withJob(jobId, fn) { return fn(rows.get(jobId)); },
    saveSession(session) {
      if (failPersistOnce && !failed && session.signatureCommitmentClosed) {
        failed = true;
        throw new Error('TEST stop before save');
      }
      rows.set(session.jobId, session);
    },
  };
  return placeCheck(durable, nativeArtifactAnchor);
}

function chainSource({ head = 116, through = 116, version = '1.0.0-rc.33', room10 = true, statusReply, usedBlock } = {}) {
  const chain = scriptedChain({ head });
  chain.forks.referenceBlockRoom10 = { activated: room10 };
  if (usedBlock !== undefined) {
    const content = nativePaymentContent({ from: buyer.address, to: buyer.address, amount: '1', nonce: 1, timestamp: T0 });
    const other = signedTransaction(content, bytes => '0x' + buyer.signBytes(Buffer.from(bytes)).toString('hex'));
    chain.include(other, usedBlock);
  }
  chain.answer = message => message === 'getNetworkInfo' ? { nodeVersion: { version }, forks: chain.forks, chainId: 1 } : undefined;
  const source = { ...chain.proof.source, async fetchImpl(url, options) {
    const { message, data } = JSON.parse(options.body).params[0];
    if (message === 'getTransactionStatus' && data.hash === signed.hash) {
      return Response.json(statusReply ?? { result: 404, require_reply: false, extra: { reason: 'not_found' }, response: { state: 'unknown', checkedThroughBlock: through } });
    }
    return chain.proof.source.fetchImpl(url, options);
  } };
  return { chain, source };
}

test('checkSignaturePlace refuses number-used, early room-10, invalid reference_block, and unknown answers', async () => {
  const base = { jobId: JOB, buyerBundle: { presentedBy: buyer.claim }, signatureCommitmentAttempt: true, agreementSignedProjection: signed };
  const rows = new Map([[JOB, base]]);
  let proof;
  const check = await makeCheck(rows, { agreementExclusion: async projection => {
    assert.deepEqual(projection, rows.get(JOB).agreementSignedProjection);
    return proof;
  } });
  const rejected = [
    null,
    { kind: 'number-used', hash: signed.hash, blockNumber: 104 },
    { kind: 'number-used', hash: 'b'.repeat(64), blockNumber: 104 },
    { kind: 'room-10', hash: signed.hash, blockNumber: 115, blockHash: 'c'.repeat(64), checkedThroughBlock: 115 },
    { kind: 'room-10', hash: signed.hash, blockNumber: 116, blockHash: 'c'.repeat(64), checkedThroughBlock: 115 },
    { kind: 'room-10', hash: 'b'.repeat(64), blockNumber: 116, blockHash: 'c'.repeat(64), checkedThroughBlock: 116 },
    { kind: 'room-10', hash: signed.hash, blockNumber: 116, blockHash: 'bad', checkedThroughBlock: 116 },
  ];
  for (proof of rejected) {
    await assert.rejects(check(buyer.claim, next), { code: 'seller_signature_buyer_unresolved' });
    assert.equal(rows.get(JOB).signatureCommitmentClosed, undefined);
  }
  proof = { kind: 'room-10', hash: signed.hash, blockNumber: 116, blockHash: 'c'.repeat(64), checkedThroughBlock: 116 };
  rows.set(JOB, { ...base, agreementSignedProjection: { hash: signed.hash, content: { reference_block: -1 } } });
  await assert.rejects(check(buyer.claim, next), { code: 'seller_signature_buyer_unresolved' });
  assert.equal(rows.get(JOB).signatureCommitmentClosed, undefined);
  rows.set(JOB, base);
  await check(buyer.claim, next);
  assert.deepEqual(rows.get(JOB).signatureCommitmentClosed, proof);
});

test('agreementExclusion + checkSignaturePlace: used number while open, late answer, stop before save, restart, and legacy closed row', async () => {
  const rows = new Map([[JOB, { jobId: JOB, buyerBundle: { presentedBy: buyer.claim }, signatureCommitmentAttempt: true, agreementSignedProjection: signed }]]);
  let opts = { head: 115, through: 115, usedBlock: 104 };
  let calls = 0;
  const anchor = { agreementExclusion: async projection => {
    calls++;
    const { source } = chainSource(opts);
    return agreementExclusion(source, sourceBinding, projection);
  } };
  const first = await makeCheck(rows, anchor, { failPersistOnce: true });
  // Window open with used number keeps place
  await assert.rejects(first(buyer.claim, next), { code: 'seller_signature_buyer_unresolved' });
  // 0.9.8 and unknown keep place even past block 116
  for (const version of ['0.9.8', 'unknown']) {
    opts = { head: 116, through: 116, usedBlock: 104, version };
    await assert.rejects(first(buyer.claim, next), { code: 'seller_signature_buyer_unresolved' });
  }
  // Write ends unknown without checkedThroughBlock keeps place
  opts = { head: 116, usedBlock: 104, statusReply: { result: 200, require_reply: false, extra: '', response: { state: 'unknown' } } };
  await assert.rejects(first(buyer.claim, next), { code: 'seller_signature_buyer_unresolved' });
  // One block too early on checkedThroughBlock keeps place
  opts = { head: 116, through: 115, usedBlock: 104 };
  await assert.rejects(first(buyer.claim, next), { code: 'seller_signature_buyer_unresolved' });
  // Complete room-10 proof, stop before save leaves place held
  opts = { head: 116, through: 116, usedBlock: 104 };
  const { chain: expectedChain } = chainSource(opts);
  await assert.rejects(first(buyer.claim, next), { code: 'seller_signature_buyer_unresolved' });
  assert.equal(rows.get(JOB).signatureCommitmentClosed, undefined);
  // Restart: fresh check closes once with room-10 proof
  const afterRestart = await makeCheck(rows, anchor);
  await afterRestart(buyer.claim, next);
  assert.deepEqual(rows.get(JOB).signatureCommitmentClosed, {
    kind: 'room-10', hash: signed.hash, blockNumber: 116, blockHash: expectedChain.blockHash(116), checkedThroughBlock: 116,
  });
  const countAfterClose = calls;
  await afterRestart(buyer.claim, next);
  assert.equal(calls, countAfterClose);
  // Pre-existing row already closed with number-used stays closed without calling agreementExclusion
  const legacy = { kind: 'number-used', hash: 'b'.repeat(64), blockNumber: 104 };
  const legacyRows = new Map([[JOB, { jobId: JOB, buyerBundle: { presentedBy: buyer.claim }, signatureCommitmentAttempt: true, agreementSignedProjection: signed, signatureCommitmentClosed: legacy }]]);
  const legacyCheck = await makeCheck(legacyRows, { agreementExclusion: () => { throw new Error('must not be called'); } });
  await legacyCheck(buyer.claim, next);
  assert.deepEqual(legacyRows.get(JOB).signatureCommitmentClosed, legacy);
});
