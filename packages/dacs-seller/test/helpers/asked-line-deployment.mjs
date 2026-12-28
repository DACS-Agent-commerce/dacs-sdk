// Load before the wallet and factory in the two asked-line process tests.
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { engageFixtureDeploymentSeam, openFixtureDeploymentAdmission } from './fixture-deployment-seam.mjs';

engageFixtureDeploymentSeam({ kit: fileURLToPath(new URL('../../', import.meta.url)) });

export function windowDeployment(t) {
  const endpoint = 'https://127.0.0.1:8443/';
  const expected = Object.freeze({ authority: 'fixture', endpoint, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
    runId: randomBytes(16).toString('hex'), nodePublicKey: 'a'.repeat(64), tlsCertificateSha256: 'b'.repeat(64) });
  const admission = openFixtureDeploymentAdmission({ expected, readDeploymentEvidence: () => expected });
  t.after(admission.close);
  return { endpoint, readDeploymentEvidence: admission.readDeploymentEvidence };
}
