import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSellerDurableState } from '../src/dacs/seller-durable-state.mjs';
import { seller } from './helpers/protocol-fixture.mjs';

test('only an explicitly two-sided store checks the adjacent transport database before opening', async t => {
  const root = mkdtempSync(join(tmpdir(), 'TEST-ordinary-open-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'transport'), { mode: 0o700 });
  writeFileSync(join(root, 'transport', 'transport.sqlite'), 'not a database', { mode: 0o600 });
  const config = { dir: join(root, 'seller'), integritySigner: { claim: seller.claim, sign: seller.signBytes },
    listingPin: { contentHash: 'a'.repeat(64) } };
  await assert.rejects(createSellerDurableState({ ...config, twoSided: true }), { code: 'previous_purchase_open' });
  const store = await createSellerDurableState(config);
  store.close();
});
