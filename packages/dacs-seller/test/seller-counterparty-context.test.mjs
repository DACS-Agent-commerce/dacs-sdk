import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitmentFixture, paymentEvidenceFor } from './helpers/commitment-fixture.mjs';
import { hostAuthority } from './helpers/kit-wallet-session.mjs';
import { FIXTURE_ENDPOINT } from './helpers/wire-buyer.mjs';
import { proxyListener } from './helpers/listener-host.mjs';
import { KIT_TP1_VET_MODE, startSellerHost } from '../src/host.mjs';

test('the ordinary host refuses a counterparty context before accepting any order', async t => {
  assert.equal(KIT_TP1_VET_MODE, 'tp1-g3-orchestrator');
  const f = await commitmentFixture(t, { vetMode: KIT_TP1_VET_MODE, publicEndpoint: FIXTURE_ENDPOINT, deferPaymentEvidence: true });
  const { nativeArtifactAnchor, ...config } = f.config;
  for (const name of ['durableDirectory', 'commitOnSignature', 'vetMode', 'challengeLedger']) delete config[name];
  const dataDirectory = await mkdtemp(join(tmpdir(), 'counterparty-context-'));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  await assert.rejects(startSellerHost({ dataDirectory, buildCapabilities: async lease => ({
    ...config, ...hostAuthority(), ...paymentEvidenceFor(lease), artifactAnchor: nativeArtifactAnchor,
    listener: proxyListener(), demDeliveryContext: f.capability('counterparty'),
  }) }), { code: 'vet_mode_mismatch' });
});
