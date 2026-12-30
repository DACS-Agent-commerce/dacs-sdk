import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import test from 'node:test';
import * as dacs from '@kynesyslabs/dacs';
import { createVetDecision } from '../src/dacs/two-sided-vet-decision.mjs';

function party(nonce) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const claim = 'did:demos:agent:' + Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  const signature = bytes => sign(null, bytes, privateKey).toString('base64url');
  const bundle = { bundleVersion: '1', presentedBy: claim, presentedAt: 500000, sessionNonce: nonce, claims: [{ ref: claim }] };
  const proof = signature(dacs.signedBytes('dacs-bundle-presentation:v1:', dacs.identityBundleHash(bundle)));
  bundle.presentation = { kind: 'per-claim', signatures: [{ ref: claim, signature: proof }] };
  return { claim, bundle, signature, publicKey };
}

function purchase(job) {
  const buyer = party('c2'.repeat(32)), seller = party('c1'.repeat(32));
  const terms = {
    session: { job, parties: { buyer: buyer.claim, seller: seller.claim } },
    requirements: { buyerAboutSeller: dacs.BASE_REQUIREMENT, sellerAboutBuyer: dacs.BASE_REQUIREMENT },
  };
  const { buyerAboutSeller: ours, sellerAboutBuyer: theirs } = dacs.expectedEvaluations(terms.session, terms.requirements).evaluations;
  const presented = { for: ours, challenge: 'd'.repeat(64), bundle: seller.bundle };
  const { claims } = dacs.checkPresentation(seller.bundle, { nonce: seller.bundle.sessionNonce, for: ours });
  const signatures = {
    resolvePublicKey: ({ signer }) => signer === buyer.claim ? buyer.publicKey : seller.publicKey,
    verify: ({ signedBytes, publicKey, signature }) => verify(null, signedBytes, publicKey, Buffer.from(signature.value, 'base64url')),
  };
  const inputs = (sessionNonce = buyer.bundle.sessionNonce, accepted = { presented, claims }) => {
    const { verificationInputs } = createVetDecision({
      signatures, payClock: () => 800000, buyerPresented: () => ({ for: theirs, challenge: 'a'.repeat(64), bundle: buyer.bundle }),
    });
    const op = { state: { protocol: { challenge: { sessionNonce } } } };
    return verificationInputs(op, terms, theirs, accepted, 'b'.repeat(64));
  };
  const body = {
    recordVersion: '1', jobId: job, evaluatedParty: seller.claim, bundleHash: dacs.identityBundleHash(seller.bundle),
    requirementHash: ours.requirement, freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'pass', generatedAt: 700000,
  };
  const value = buyer.signature(dacs.signedBytes('dacs-composite:v1:', dacs.contentHash(body)));
  const row = { body, signature: { algorithm: 'ed25519', signer: buyer.claim, value }, receipt: null };
  return { inputs, row, ours, presented };
}

test('read-back refuses uncontrolled presentations at the same point as the Agreement check', () => {
  const { inputs, presented } = purchase('01K0000000000000000000000A');
  assert.throws(() => inputs('ee'.repeat(32)), { code: 'vet_not_passed' });
  assert.throws(() => inputs(undefined, { presented }), { code: 'vet_not_passed' });
});

test('read-back and Agreement share the saved snapshot for repeated, reopened and subsequent jobs', async () => {
  const first = purchase('01K0000000000000000000000A');
  const second = purchase('01K0000000000000000000000B');
  for (const { inputs, ours, row, presented } of [first, second]) {
    const read = inputs();
    const status = async (check, saved) => (await check(saved, ours)).copies[0].verification.status;
    for (const check of [read.checkOwn, read.checkOwn, inputs().checkOwn]) {
      assert.equal(await status(check, structuredClone(row)), 'valid');
    }
    assert.notEqual(await status(inputs(undefined, { presented, claims: [] }).checkOwn, row), 'valid');
  }
  assert.notEqual((await second.inputs().checkOwn(first.row, second.ours)).copies[0].verification.status, 'valid');
});
