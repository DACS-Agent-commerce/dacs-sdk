import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@kynesyslabs/dacs';
import { commitmentFixture } from './helpers/commitment-fixture.mjs';
import { agreementCreateProjection } from './helpers/agreement-create-projection.mjs';
import { buyer, NOW, fixtureRecord } from './helpers/protocol-fixture.mjs';
import { SELLER_STATE_SIGNING_DOMAIN } from '../src/dacs/seller-durable-state.mjs';

const activeInfo = (chainId = 1337, activationHeight = 0) => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } },
  chainId,
});
const inactiveInfo = () => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } },
});

function signedProjectionFor(agreement, { chainId = null } = {}) {
  const tx = agreementCreateProjection(agreement);
  const message = chainId === null ? tx.hash : `demos-tx:v1:${chainId}:${tx.hash}`;
  tx.signature = { type: 'ed25519', data: '0x' + buyer.signBytes(Buffer.from(message, 'utf8')).toString('hex') };
  return tx;
}

const protocolSignatures = (f) => f.signed.filter((text) => !text.startsWith(SELLER_STATE_SIGNING_DOMAIN)).length;

async function setupAgent(t, { networkInfo }) {
  const f = await commitmentFixture(t, { early: true });
  let publishes = 0;
  const origPublish = f.native.publish;
  f.native.publish = async (input) => { publishes++; return origPublish(input); };
  f.native.readNetworkInfo = async () => networkInfo();
  const { agent, agreement } = await f.prepare();
  t.after(() => agent.close());
  return { f, agent, agreement, publishes: () => publishes };
}

test('seller-agent early commit accepts chain-bound Agreement CREATE when signatureDomain is active and publishes once', async (t) => {
  const { f, agent, agreement, publishes } = await setupAgent(t, { networkInfo: () => activeInfo(1337, 0) });
  const sigsBefore = protocolSignatures(f);
  const projection = signedProjectionFor(agreement, { chainId: 1337 });

  const committed = await agent.commit({ jobId: agreement.jobId, signedProjection: projection }, { signatureAgreement: agreement });
  assert.equal(committed.status, 'committed');
  assert.equal(publishes(), 1, 'commitment published once');
  assert.equal(protocolSignatures(f) - sigsBefore, 1, 'commitment signed once');

  // Ordinary readback after early commitment resumes without a second signature or publish.
  const resumed = await agent.commit({ jobId: agreement.jobId, signedProjection: projection });
  assert.equal(resumed.status, 'committed');
  assert.equal(publishes(), 1);
  assert.equal(protocolSignatures(f) - sigsBefore, 1);
});

test('seller-agent early commit refuses bare-hash Agreement CREATE when signatureDomain is active', async (t) => {
  const { f, agent, agreement, publishes } = await setupAgent(t, { networkInfo: () => activeInfo(1337, 0) });
  const sigsBefore = protocolSignatures(f);
  const bare = signedProjectionFor(agreement, { chainId: null });

  await assert.rejects(
    agent.commit({ jobId: agreement.jobId, signedProjection: bare }, { signatureAgreement: agreement }),
    { code: 'signature_agreement_invalid' },
  );
  assert.equal(publishes(), 0);
  assert.equal(protocolSignatures(f) - sigsBefore, 0);
});

test('seller-agent early commit retains pre-activation commitment across restart after activation without re-signing', async (t) => {
  let info = inactiveInfo();
  const f = await commitmentFixture(t, { early: true });
  let publishes = 0;
  const origPublish = f.native.publish;
  f.native.publish = async (input) => { publishes++; return origPublish(input); };
  f.native.readNetworkInfo = async () => info;

  const { agent, agreement } = await f.prepare();
  const sigsBefore = protocolSignatures(f);
  const bare = signedProjectionFor(agreement, { chainId: null });
  const first = await agent.commit({ jobId: agreement.jobId, signedProjection: bare }, { signatureAgreement: agreement });
  assert.equal(first.status, 'committed');
  assert.equal(publishes(), 1);
  assert.equal(protocolSignatures(f) - sigsBefore, 1);
  agent.close();

  // Fork activates before restart; retained commitment still verifies without a second signature.
  info = activeInfo(1337, 100);
  const reopened = await f.open({ commitOnSignature: true });
  t.after(() => reopened.close());
  const readBack = await reopened.commit({ jobId: agreement.jobId });
  assert.equal(readBack.status, 'committed');
  assert.equal(publishes(), 1);
  assert.equal(protocolSignatures(f) - sigsBefore, 1);
});

test('seller-agent early commit holds as substrate_unavailable when getNetworkInfo fails or lacks signatureDomain, then proceeds when node recovers', async (t) => {
  let mode = 'throw';
  const { f, agent, agreement, publishes } = await setupAgent(t, {
    networkInfo: () => {
      if (mode === 'throw') throw new Error('node down');
      if (mode === 'missing') return { forks: { osDenomination: { activated: true } }, chainId: 1337 };
      return activeInfo(1337, 0);
    },
  });
  const sigsBefore = protocolSignatures(f);
  const activeProj = signedProjectionFor(agreement, { chainId: 1337 });

  await assert.rejects(
    agent.commit({ jobId: agreement.jobId, signedProjection: activeProj }, { signatureAgreement: agreement }),
    { code: 'substrate_unavailable' },
  );
  assert.equal(publishes(), 0);
  assert.equal(protocolSignatures(f) - sigsBefore, 0);

  mode = 'missing';
  await assert.rejects(
    agent.commit({ jobId: agreement.jobId, signedProjection: activeProj }, { signatureAgreement: agreement }),
    { code: 'substrate_unavailable' },
  );
  assert.equal(publishes(), 0);
  assert.equal(protocolSignatures(f) - sigsBefore, 0);

  // Node recovers: the same early commit now succeeds once.
  mode = 'active';
  const committed = await agent.commit({ jobId: agreement.jobId, signedProjection: activeProj }, { signatureAgreement: agreement });
  assert.equal(committed.status, 'committed');
  assert.equal(publishes(), 1);
  assert.equal(protocolSignatures(f) - sigsBefore, 1);

  // Monotonic latch: once active has been observed, an inactive reply refuses rather than reverting to bare hash.
  mode = 'missing';
  f.controls.agreement = fixtureRecord(core.fixedPriceAgreementLogicalAddress(agreement.jobId), agreement, buyer);
});

test('seller-agent early commit preserves inactive bare-hash acceptance and refuses chain-bound form when inactive', async (t) => {
  const { f, agent, agreement, publishes } = await setupAgent(t, { networkInfo: () => inactiveInfo() });
  const sigsBefore = protocolSignatures(f);
  const activeProj = signedProjectionFor(agreement, { chainId: 1337 });
  const bareProj = signedProjectionFor(agreement, { chainId: null });

  await assert.rejects(
    agent.commit({ jobId: agreement.jobId, signedProjection: activeProj }, { signatureAgreement: agreement }),
    { code: 'signature_agreement_invalid' },
  );
  assert.equal(publishes(), 0);

  const committed = await agent.commit({ jobId: agreement.jobId, signedProjection: bareProj }, { signatureAgreement: agreement });
  assert.equal(committed.status, 'committed');
  assert.equal(publishes(), 1);
  assert.equal(protocolSignatures(f) - sigsBefore, 1);
});
