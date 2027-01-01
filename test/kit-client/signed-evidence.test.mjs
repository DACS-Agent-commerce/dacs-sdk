import assert from 'node:assert/strict';
import test from 'node:test';
import { contentHash, isSettlementEvidence } from '@kynesyslabs/dacs';
import { signingBytesFor } from '@kynesyslabs/dacs/ingress/v1';
import { verifyDemosSignature } from '../../packages/dacs-client/src/signatures.mjs';
import { agentSigning, integrityRoleOf } from '../../packages/dacs-seller/test/helpers/agent-signing.mjs';
import { JOBS } from '../../packages/dacs-seller/test/helpers/bilateral-vet-fixture.mjs';
import { localAnchor } from '../../packages/dacs-seller/test/helpers/local-anchor-fixture.mjs';
import { privateModule } from '../../packages/dacs-seller/test/helpers/private-module.mjs';
import { NOW, seller } from '../../packages/dacs-seller/test/helpers/protocol-fixture.mjs';
import { agentFixture, firstPayment, secondPayment } from '../../packages/dacs-seller/test/helpers/seller-agent-isolated-fixture.mjs';
import { signingRecords } from '../../packages/dacs-seller/test/helpers/signing-records.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from '../../packages/dacs-seller/test/helpers/wire-authority-fixture.mjs';

function checkEvidence(record) {
  assert.ok(isSettlementEvidence(record));
  const message = 'dacs-evidence:v1:' + contentHash(record);
  assert.equal(record.signature.signer, seller.claim);
  assert.ok(verifyDemosSignature({ address: seller.address, message, signature: record.signature.value }));
  return message;
}

test('the buyer verifies the payment evidence in the shared signed records', async () => {
  const { SettlementEvidence: evidence } = await signingRecords();
  assert.equal(evidence.jobId, JOBS[0]);
  checkEvidence(evidence);
});

test('each payment keeps its evidence signatures on repeat and reopen, including the next purchase', async t => {
  const messages = [];
  const effectSigner = { claim: seller.claim, sign(bytes) {
    const message = Buffer.from(bytes).toString('utf8');
    if (message.startsWith('dacs-evidence:v1:')) messages.push(message);
    return seller.signBytes(bytes);
  } };
  const roles = { effectSigner, integritySigner: integrityRoleOf({ claim: seller.claim, sign: seller.signBytes }) };
  const f = await agentFixture({ roles });
  t.after(() => f.close());
  const expected = [];
  for (const [jobId, txHash] of [[JOBS[0], firstPayment], [JOBS[1], secondPayment]]) {
    assert.equal((await f.agent.commit({ jobId })).status, 'committed');
    const payment = { jobId, txHash, payerPayingKey: f.buyer.claim };
    const answer = await f.agent.submitPayment(payment);
    assert.equal(answer.status, 'delivered');
    for (const address of [answer.evidenceAddress, answer.deliveryEvidenceAddress]) {
      const { artifact } = f.anchors.rows.get(address);
      assert.equal(artifact.jobId, jobId);
      expected.push(checkEvidence(artifact));
    }
    assert.deepEqual(messages, expected);
    assert.deepEqual(await f.agent.submitPayment(payment), answer);
    await f.reopen();
    assert.deepEqual(await f.agent.submitPayment(payment), answer);
    assert.deepEqual(messages, expected);
  }
});

test('the saved profile of the order alone selects the evidence check and a failed read stops signing', async () => {
  // Expose the private step and observe its two collaborators without changing its profile selection.
  const { createSellerAgent } = await privateModule(new URL('../../packages/dacs-seller/src/dacs/seller-agent.mjs', import.meta.url), [],
    source => source.replace('signEvidence = async (jobId, unsigned)', 'signEvidence = async (jobId, unsigned, sign, signingBytesFor)')
      .replace('  return api;', '  return { ...api, signEvidence };'));
  const { Listing: listing, SettlementEvidence: evidence } = await signingRecords();
  const draft = { ...evidence };
  delete draft.signature;
  const [jobId, next] = JOBS;
  const profiles = new Map([[jobId, FIXTURE_PROFILE], [next, PUBLIC_PROFILE]]);
  const now = () => NOW;
  const purchaseProfile = id => {
    const row = profiles.get(id);
    if (row instanceof Error) throw row;
    return row;
  };
  for (let turn = 0; turn < 2; turn++) {
    const agent = await createSellerAgent({ ...agentSigning({ claim: seller.claim, sign: assert.fail }),
      listing, anchors: localAnchor({ now }), simulatedFixture: true, now, purchaseProfile });
    try {
      let checked;
      function capture(...args) {
        const input = signingBytesFor(...args);
        if (input.ok) checked = input.value.bytes;
        return input;
      }
      const sign = (bytes, options) => {
        assert.strictEqual(bytes, checked);
        assert.deepEqual(options, { jobId, resumesAfterStop: true });
        return seller.signBytes(bytes);
      };
      for (const bad of [null, { ...FIXTURE_PROFILE, modules: {} }, new Error('row unreadable')]) {
        profiles.set(jobId, bad);
        await assert.rejects(agent.signEvidence(jobId, draft, assert.fail, assert.fail), { code: 'PROFILE-JOB-HELD' });
        const ordinary = { ...draft, jobId: next };
        checkEvidence(await agent.signEvidence(next, ordinary, seller.signBytes, assert.fail));
      }
      profiles.set(jobId, FIXTURE_PROFILE);
      await assert.rejects(agent.signEvidence(jobId, {}, assert.fail, capture), { code: 'evidence_invalid' });
      for (let repeat = 0; repeat < 2; repeat++) {
        checked = undefined;
        assert.deepEqual(await agent.signEvidence(jobId, draft, sign, capture), evidence);
      }
    } finally { await agent.close(); }
  }
});
