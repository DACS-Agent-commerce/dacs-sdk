import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BASE_REQUIREMENT } from '@kynesyslabs/dacs';
import { buyerReadOptions } from '../src/dacs/buyer-credential-read.mjs';
import { account, buyer, day, metadata, time, world } from './helpers/seller-checks-world.mjs';

test('CRED.require 13/17/18: seller uses its optional ages and keeps the Listing age for a demand', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'credential-seller-ages-'));
  const listed = { ...BASE_REQUIREMENT, required: [...BASE_REQUIREMENT.required, {
    scheme: 'domain', verificationRequired: true, recipeVersion: 1, maxAge: 7 * 86400,
    parameters: { verificationMethod: 'demos-gcr-domain' },
  }] };
  const age = { all: 90, domain: 30, lei: 365 };
  let saved;
  try {
    for (const [i, setting, days, lei] of [[0, age, 30, 365], [1, age, 30, 365], [2, { all: 180 }, 180, 180], [3, undefined, 90, 90]]) {
      const host = world(dir, { provider: { credentialAges: setting } });
      try {
        const { credentials } = host.route;
        const options = buyerReadOptions(BASE_REQUIREMENT, credentials.limits);
        assert.deepEqual(options.limits, { domain: days * 86400, lei: lei * 86400 });
        assert.deepEqual(buyerReadOptions(listed, credentials.limits).limits, { domain: 604800, lei: lei * 86400 });
        const jobId = 'purchase-' + i;
        const input = {
          ...options, signedBy: account, jobId, earlier: null, evaluatedAt: time + i * day, acceptInCode: false,
          bundle: { bundleVersion: '1', presentedBy: buyer, presentedAt: time, sessionNonce: jobId,
            claims: [{ ref: buyer }, { ref: 'domain:one.example', metadata: { demosGcrDomain: metadata } }],
            presentation: { kind: 'siwd', message: 'presentation', signature: 'sig', address: buyer } },
        };
        const { read } = await credentials.read(input);
        assert.equal(read.credentials[0].limitSec, days * 86400);
        const repeated = await credentials.read({ ...input, earlier: JSON.parse(JSON.stringify(read)) });
        assert.deepEqual(repeated.read, read);
        saved ??= structuredClone(read);
        assert.equal(saved.credentials[0].limitSec, 2592000);
      } finally { await host.close(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
