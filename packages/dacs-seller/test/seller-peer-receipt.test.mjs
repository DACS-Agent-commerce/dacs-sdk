import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalize, compositeVerificationAddress, contentHash, identityBundleHash,
  logicalToStorageProgramName, sha256Hex,
} from '@kynesyslabs/dacs';
import { createDevnetDemoAgreementContextProvider } from '../src/devnet-demo/agreement-context.mjs';
import { verifyComponent } from '../src/dacs/listing.mjs';
import { buyer, seller, JOB, NOW } from './helpers/protocol-fixture.mjs';
import { productionFixture, recordFor } from './helpers/vet-production-fixture.mjs';

const hash = value => sha256Hex(canonicalize(value));
const nextJob = JOB.slice(0, -1) + 'B';
const held = { code: 'seller_vet_reconciliation_required' };

function receiptFor(record, observedAt) {
  const logicalAddress = compositeVerificationAddress(record.jobId, record.evaluatedParty);
  const writer = record.signature.signer;
  const proof = {
    proofVersion: '1', chainIdentity: hash('chain'), operation: 'create',
    writer: writer === seller.claim ? seller.address : buyer.address,
    signedTransactionHash: hash(['signed', record]), finalityProofHash: hash('finality'),
    nativeRead: { observedAt, programName: logicalToStorageProgramName(logicalAddress), valueHash: hash(record) },
  };
  return {
    receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read',
    writer, state: 'finalized', observationDisposition: 'established', observedAt, logicalAddress,
    nativeAddress: 'stor-' + hash(logicalAddress).slice(0, 40), nonce: '3', contentHash: contentHash(record),
    transactionRef: { kind: 'demos-storage-program', value: hash(['transaction', record]) },
    blockRef: { id: hash('block'), height: '3', timestamp: NOW - 1 },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') },
  };
}

async function setup() {
  const w = productionFixture(), base = w.listing.buyerRequirement;
  const own = new Map(), anchorCalls = [], reads = [];
  for (const jobId of [JOB, nextJob]) {
    const { buyerIdentityBundle: identityBundle } = w.input(jobId);
    const record = await recordFor({ jobId, identityBundle, requirement: base }, seller);
    const { signature, ...body } = record;
    own.set(jobId, { operationId: hash(body), body, signature, receipt: receiptFor(record, NOW) });
  }
  const saved = (_, jobId) => own.get(jobId);
  const controls = { own: 'valid', latest: result => result };
  const anchor = {
    ...w.anchor, publish: assert.fail,
    verifyReceipt({ artifact, receipt, verifier, fresh }) {
      anchorCalls.push(verifier);
      if (verifier !== seller.claim) return 'indeterminate';
      assert.equal(fresh, true);
      assert.deepEqual(receipt, own.get(artifact.jobId).receipt);
      return controls.own;
    },
  };
  function open() {
    const provider = createDevnetDemoAgreementContextProvider({ ...w.config, counterparty: null, anchor });
    provider.bindCounterparty({
      directedVet: { saved, finish: saved }, counterparty: w.counterparty, endCheck: assert.fail,
      signedRecord: row => ({ ...row.body, signature: row.signature }),
      BASE_REQUIREMENT: base, possibleRequirements: () => new Map([[hash(base), base]]),
      expectedEvaluations: session => ({ ok: true, evaluations: {
        buyerAboutSeller: { session, subject: seller.claim, evaluator: buyer.claim, requirement: hash(base) },
      } }),
      prepareSellerAnswer(value, { evaluation, now, identity }) {
        const bundle = { ...identity, presentedAt: now, sessionNonce: value.sessionNonce };
        delete bundle.presentation;
        return { bundle, challenge: { for: evaluation, nonce: value.sessionNonce, until: value.expiresAt },
          signedBytes: Buffer.from('dacs-bundle-presentation:v1:' + identityBundleHash(bundle)) };
      },
      checkAnswer: (bundle, challenge) => ({ presented: { for: challenge.for, challenge: hash(challenge), bundle } }),
      deps: { nowMs: () => NOW, resolve: async () => null, resolveRecipe: async () => null,
        isRecipeSignerAuthorized: () => false, isVerifyResultSignerAuthorized: () => false,
        resolvePublicKey: signature => signature.signer, verify: verifyComponent, verifyAuthorityAttestation: () => 'unresolved' },
      // Isolate the last check from the separate presence check. The copy has the first chain reading.
      otherSide(_, [{ record }]) {
        return { state: 'fetched', copies: [{ verification: { status: 'valid', record }, receipt: receiptFor(record, NOW) }] };
      },
      receiptOf(record) {
        reads.push(record.jobId);
        assert.equal(record.signature.signer, buyer.claim);
        return controls.latest({ from: 'chain', receipt: receiptFor(record, NOW + 1) }, record);
      },
    });
    return provider;
  }
  const provider = open();
  return { w, controls, anchorCalls, reads, open,
    start: (id = JOB) => provider.resolveBuyer(w.input(id), { writable: () => true }),
    recover: () => provider.recoverBuyer(w.input()) };
}

test('buyer write uses fresh chain proof while seller keeps its own anchor', async () => {
  const { w, start, recover, open, reads, anchorCalls } = await setup();
  const answer = await start();
  assert.equal(answer.disposition, 'present');
  assert.deepEqual(await recover(), answer);
  assert.deepEqual(await open().recoverBuyer(w.input()), answer);
  assert.equal((await start(nextJob)).disposition, 'present');
  assert.deepEqual(reads, [JOB, JOB, JOB, nextJob]);
  assert.deepEqual(anchorCalls, Array(4).fill(seller.claim));
  assert.equal(w.controls.presentationSigns, 2);
  assert.equal(w.seen.length, 2);
});

for (const [reason, change] of [
  ['foreign writer', ({ receipt }) => { receipt.writer = seller.claim; }],
  ['another transaction', ({ receipt }) => { receipt.transactionRef.value = hash('another'); }],
  ['another record', ({ receipt }) => { receipt.contentHash = hash('another'); }],
  ['another job', ({ receipt }) => { receipt.logicalAddress = compositeVerificationAddress(nextJob, seller.claim); }],
  ['another native address', ({ receipt }) => { receipt.nativeAddress = 'stor-' + 'e'.repeat(40); }],
  ['another block', ({ receipt }) => { receipt.blockRef.id = hash('another'); }],
  ['another height', ({ receipt }) => { receipt.blockRef.height = '4'; }],
  ['another block time', ({ receipt }) => { receipt.blockRef.timestamp++; }],
  ['damaged evidence', ({ receipt }) => { receipt.evidence.value = 'damaged'; }],
  ['different signed write', ({ receipt }) => {
    const proof = JSON.parse(Buffer.from(receipt.evidence.value, 'base64url'));
    proof.signedTransactionHash = hash('different');
    receipt.evidence.value = Buffer.from(canonicalize(proof)).toString('base64url');
  }],
  ['unestablished read', ({ receipt }) => { receipt.observationDisposition = 'indeterminate'; }],
  ['missing block', ({ receipt }) => { delete receipt.blockRef; }],
  ['missing transaction', ({ receipt }) => { delete receipt.transactionRef; }],
  ['buyer claim alone', result => { result.from = 'evaluator'; }],
]) {
  test(reason + ' holds until the reader proves the original write', async () => {
    const { controls, start, recover } = await setup();
    const answer = await start();
    controls.latest = result => { change(result); return result; };
    await assert.rejects(recover(), held);
    controls.latest = result => result;
    assert.deepEqual(await recover(), answer);
  });
}

for (const [reason, read] of [
  ['no proof', () => null],
  ['older proof', (_, record) => ({ from: 'chain', receipt: receiptFor(record, NOW - 1) })],
  ['unreadable chain', async () => { throw new Error('unavailable'); }],
]) {
  test(reason + ' holds on first projection and restart, then resolves without another presentation', async () => {
    const { controls, start, open, w } = await setup();
    controls.latest = read;
    await assert.rejects(start(), held);
    const restarted = open();
    const retry = () => restarted.resolveBuyer(w.input(), { writable: () => true });
    await assert.rejects(retry(), held);
    controls.latest = result => result;
    assert.equal((await retry()).disposition, 'present');
    assert.equal(w.controls.presentationSigns, 1);
    assert.equal(w.seen.length, 1);
  });
}

test('no buyer proof can take the place of the seller anchor', async () => {
  const { controls, start, recover, reads } = await setup();
  const answer = await start();
  for (const verdict of ['invalid', 'indeterminate']) {
    controls.own = verdict;
    await assert.rejects(recover(), held);
  }
  assert.deepEqual(reads, [JOB]);
  controls.own = 'valid';
  assert.deepEqual(await recover(), answer);
});

test('a different saved job and bound ports cannot supply a missing two-sided marker', async () => {
  const { w, start, open, reads } = await setup();
  await start();
  await start(nextJob);
  const [key, row] = (await w.store.entries()).find(([, value]) => value.jobId === JOB && value.directedRecord);
  const { scope, buyerIdentityBundle } = w.input();
  const request = { ...scope, buyerIdentityBundle };
  await w.store.update(key, current => { delete current.binding.directed; return current; });
  await assert.rejects(open().resolveSeller(request), held);
  assert.deepEqual(reads, [JOB, nextJob]);
  await w.store.update(key, () => row);
  assert.equal((await open().resolveSeller(request)).disposition, 'present');
});

test('ordinary order beside a two-sided job still needs both seller anchor receipts', async () => {
  const { w, start, reads } = await setup();
  await start();
  const checked = [];
  const anchor = { ...w.anchor, verifyReceipt(input) {
    if (input.artifact.jobId === nextJob) checked.push(input.artifact.evaluatedParty);
    return w.anchor.verifyReceipt(input);
  } };
  const ordinary = createDevnetDemoAgreementContextProvider({ ...w.config, anchor });
  const input = w.input(nextJob);
  const answer = await ordinary.resolveBuyer(input, { writable: () => true });
  assert.equal(answer.disposition, 'present');
  checked.length = 0;
  assert.deepEqual(await ordinary.recoverBuyer(input), answer);
  assert.deepEqual(checked, [buyer.claim, seller.claim]);
  w.controls.receiptVerdict = 'indeterminate';
  assert.equal(await ordinary.recoverBuyer(input), null);
  w.controls.receiptVerdict = null;
  assert.deepEqual(await ordinary.recoverBuyer(input), answer);
  assert.deepEqual(reads, [JOB]);
});
