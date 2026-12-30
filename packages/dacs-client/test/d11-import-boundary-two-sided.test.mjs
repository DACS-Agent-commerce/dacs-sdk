import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as wallet from '../src/public/portal/embedded-wallet/sdk-provider.mjs';
import * as helpers from '../src/wallet/payload-helpers.mjs';
import { createDevnetAgreementTransport } from '../src/wallet/devnet-native-transport.mjs';
import { closureOf } from './helpers/entry-point-closure.mjs';
import { readOnlyBoundary } from './helpers/read-only-boundary.mjs';

function fresh(source) {
 const result=spawnSync(process.execPath,['--input-type=module','-e',source],{encoding:'utf8'});
 assert.equal(result.status,0,result.stdout+result.stderr);
}
test('the unpaid proof shares terminal statuses without loading purchase services', async () => {
 const paths = closureOf(['src/dacs/unpaid-closing.mjs']);
 assert.ok(!paths.includes('src/purchases.mjs'));
 assert.ok(!paths.includes('src/dacs/protocol-purchases.mjs'));
 const { ENDED_STATUSES } = await import('../src/dacs/unpaid-closing.mjs');
 const { PURCHASE_TERMINAL_STATUSES } = await import('../src/purchases.mjs');
 assert.equal(ENDED_STATUSES, PURCHASE_TERMINAL_STATUSES);
 assert.deepEqual([...ENDED_STATUSES], ['settled_verified', 'payment_failed', 'payment_mismatch', 'expired',
  'terms_changed', 'cancelled', 'superseded', 'agreement_rejected']);
});
