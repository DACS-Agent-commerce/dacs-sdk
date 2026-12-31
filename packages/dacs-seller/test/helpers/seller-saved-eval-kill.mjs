import { onWindowDeployment } from './order-deployment.mjs';
// Child helper for seller-saved-evaluation.test.mjs: starts a real seller host
// and sends SIGKILL to itself immediately after the challenge acceptance commits,
// before the context reservation or HTTP answer runs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { startSellerHost } from '../../src/host.mjs';
import { commitmentFixture, paymentEvidenceFor } from './commitment-fixture.mjs';
import { contextCapability } from './host-context-client.mjs';
import { hostAuthority } from './kit-wallet-session.mjs';
import { proxyListener } from './listener-host.mjs';
import { FIXTURE_ENDPOINT } from './wire-buyer.mjs';
import { KIT_TP1_VET_MODE } from './seller-vet-mode.mjs';

const { dataDirectory, jobId } = JSON.parse(readFileSync(0, 'utf8'));
const noop = { after() {} };
const f = await commitmentFixture(noop, { vetMode: KIT_TP1_VET_MODE, publicEndpoint: FIXTURE_ENDPOINT, deferPaymentEvidence: true });
const { nativeArtifactAnchor, ...config } = f.config;
for (const key of ['durableDirectory', 'commitOnSignature', 'vetMode', 'challengeLedger']) delete config[key];

const exec = Database.prototype.exec;
const dbPath = join(dataDirectory, 'transport', 'transport.sqlite');
let killed = false;
Database.prototype.exec = function (sql) {
  const result = exec.call(this, sql);
  if (!killed && typeof sql === 'string' && sql.toUpperCase().includes('COMMIT') && this.name === dbPath) {
    const hasTables = this.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('kit_challenges', 'kit_context_admissions')").get().n === 2;
    if (hasTables) {
      const row = this.prepare('SELECT state FROM kit_challenges WHERE jobId = ?').get(jobId);
      const adm = this.prepare('SELECT state FROM kit_context_admissions WHERE jobId = ?').get(jobId);
      if (row?.state === 'accepted' && adm?.state === 'admitted') {
        killed = true;
        process.kill(process.pid, 'SIGKILL');
      }
    }
  }
  return result;
};

const host = await onWindowDeployment(startSellerHost, {
  dataDirectory,
  buildCapabilities: async (lease) => ({
    ...config,
    ...paymentEvidenceFor(lease),
    artifactAnchor: nativeArtifactAnchor,
    ...hostAuthority(),
    demDeliveryContext: contextCapability(),
    listener: proxyListener(),
  }),
});
process.stdout.write(`${JSON.stringify({ url: host.url, listingPin: host.listingPin })}\n`);
