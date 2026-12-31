// The qualification client driver's delegated resolver, from the driver's own composition over a fresh store.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { testOnlyNodeKey, trustedNodeFor } from '../../dacs-seller/test/helpers/enrollment-signing.mjs';

const CHILD = fileURLToPath(new URL('./helpers/qualification-driver-child.mjs', import.meta.url));
const SELLER_ORIGIN = 'https://seller.invalid', PUBLIC_ORIGIN = 'https://buyer.invalid', BUYER = 'b'.repeat(64);

// Runs the child with the passphrase file as its descriptor 3 and returns the line it prints.
function runChild(args, passphrasePath) {
  const fd = openSync(passphrasePath, 'r');
  try {
    const { status, stdout, stderr } = spawnSync(process.execPath, [CHILD, ...args], { stdio: ['ignore', 'pipe', 'pipe', fd], encoding: 'utf8' });
    assert.equal(status, 0, stderr);
    return JSON.parse(stdout);
  } finally { closeSync(fd); }
}

test('the client driver gives each delegated purchase its Listing endpoint and an approval reader over its own store, with the live session binding', t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-driver-approval-'))), file = (name) => join(directory, name);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(file('store'), { mode: 0o700 });
  writeFileSync(file('passphrase'), 'TEST', { mode: 0o600 });
  const listing = { listingId: 'TEST-listing', version: 1, seller: 'TEST-seller', contentHash: 'c'.repeat(64), endpoint: SELLER_ORIGIN, provenance: 'TEST' };
  writeFileSync(file('config.json'), JSON.stringify({ buyerKeystorePath: file('keystore.json'), buyerAddress: `0x${BUYER}`, buyerPassphraseFd: '3', durableStoreDir: file('store'), chainRpcOrigin: 'https://node.invalid',
    directoryOrigin: 'https://directory.invalid', publicOrigin: PUBLIC_ORIGIN, listingId: listing.listingId, trustedNode: trustedNodeFor(testOnlyNodeKey()), buyerMandateCapOs: '100000000000', paymentInclusionMarginMs: 180_000 }));
  const answer = runChild([file('config.json'), JSON.stringify({ sellerOrigin: SELLER_ORIGIN, buyerPublicOrigin: PUBLIC_ORIGIN, pinnedIdentity: 'f'.repeat(64), listing })], file('passphrase'));
  assert.deepEqual(answer.members, ['endpoint', 'approval']);
  assert.equal(answer.endpoint, SELLER_ORIGIN);
  assert.deepEqual(answer.open.begin, { current: true });
  const { current, purchaseId, buyer, sessionBinding, terminal, withdrawn } = answer.open.read;
  assert.deepEqual({ current, purchaseId, buyer, sessionBinding, terminal, withdrawn }, { current: true, purchaseId: answer.purchaseId, buyer: `did:demos:agent:${BUYER}`, sessionBinding: true, terminal: false, withdrawn: false });
  const closed = { current: false, code: 'approval_withdrawn' };
  assert.deepEqual(answer.withdrawn, { begin: closed, read: closed });
});
