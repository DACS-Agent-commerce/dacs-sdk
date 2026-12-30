import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { leaseFile, PROCESS_LEASE_ID } from '../src/dacs/process-lease.mjs';
import { acquireSellerStateLock, SELLER_STATE_LOCK_FILE } from '../src/devnet-demo/seller-state-lock.mjs';
import { privateDirectory } from './helpers/kit-guard-world-target.mjs';

// P2.5 — Refusing an unverified lock holder must leave no permanent lease for the refused process.
test('a doubtful seller lock is refused before taking the process lease', async t => {
  const directory = privateDirectory(t);
  writeFileSync(join(directory, SELLER_STATE_LOCK_FILE), '{}\n', { mode: 0o600 });
  const lease = leaseFile(directory, PROCESS_LEASE_ID);
  assert.equal(existsSync(lease), false);
  await assert.rejects(acquireSellerStateLock(directory), { code: 'seller_state_locked', reason: 'doubt' });
  assert.equal(existsSync(lease), false, 'refused start created holders/<process>.sqlite');
});
