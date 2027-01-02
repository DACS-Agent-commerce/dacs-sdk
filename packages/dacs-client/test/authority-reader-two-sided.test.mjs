import { api, scriptedNode, T0 } from './helpers/tp1-node-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertTp1Authority, bindTp1Profile, signSellerSessionDelegation,
  TESTNET_PROFILE_TP1, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';

// Loaded after the admission hook, so everything under test sees the admission double.

const { createAuthorityReader } = await import('../src/wallet/authority-reader.mjs');

const { addressForClaim } = await import('../src/signatures.mjs');

const { record } = await import('./helpers/chain-identity-fixture.mjs');
const { queuedOwner } = await import('./helpers/queued-owner.mjs');

// Reuse the retained, signed public CREATE unchanged. The counterparty's
// endpoint is in its signed metadata; each reader owns a different endpoint.

const CHAIN = record.chainIdentity, DISCOVERY = 'dacs-seller-discovery/v1';
const claimOf = digit => 'did:demos:agent:' + digit.repeat(64);
const BUYER = claimOf('4'), SELLER = claimOf('5'), OTHER_SELLER = claimOf('6'), OTHER_BUYER = claimOf('7');
const JOB = '01M5YKPJG0248H248H248H248H', SECOND_JOB = '01M5YKPJG0248H248H248H248J';
const OWN_PROFILE = { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity: CHAIN, pinVersion: record.pinVersion };
// The seam admits no array longer than this; the limit is documented on createNodeAuthorityCapability.

const mismatch = { code: 'tp1_participant_profile_mismatch' };

const enrollment = (claim, patch = {}) => ({ claim, profile: { ...OWN_PROFILE }, modules: { ...TESTNET_PROFILE_TP1.tuple }, evidence: 'TEST-enrollment-record', revoked: false, ...patch });
// The members of a saved purchase row the reader uses, where the purchase service saves them: the buyer's wallet address in
// its terms, the job id in its protocol terms and the verified Listing in its protocol state (`savedPurchase` builds a whole row).
const purchaseRow = (jobId, seller = SELLER, buyer = BUYER) => ({ terms: { buyer: { accountId: 'TEST-buyer', wallet: addressForClaim(buyer) }, seller: { claim: seller }, protocol: { jobId } },
  state: { protocol: { stage: 'identity', listing: { seller: { identity: { presentedBy: seller } } }, attempts: [] } } });

const countingSigner = claim => { const signer = { claim, signs: 0, async sign() { signer.signs++; return Buffer.alloc(64, 7); } }; return signer; };
const delegationPayload = (buyer, jobId) => ({ version: '1', kind: 'seller-session-delegation', buyer, sessionPublicKey: '9'.repeat(64), seller: SELLER,
  listingPin: { listingId: 'TEST-listing', version: 1, contentHash: 'c'.repeat(64) }, jobId, notBefore: T0, expiresAt: T0 + 60_000, profile: { ...OWN_PROFILE } });

// A real client reader over a real stage-one capability on a queued owner. Only the node, the Listing registry, the
// purchase rows and the enrollment source are the test's; `reads.enrollment` counts the reader's enrollment lookups.
function readerWorld(t, { fetchImpl } = {}) {
  const node = scriptedNode(), wallet = { claim: BUYER }, registered = new Set([SELLER]), reads = { enrollment: 0 };
  const rows = new Map([[JOB, purchaseRow(JOB)], [SECOND_JOB, purchaseRow(SECOND_JOB)]]);
  const enrolled = new Map([[SELLER, [enrollment(SELLER)]]]);
  const owner = queuedOwner({ fetchImpl: (url, init) => (fetchImpl ?? node.fetch)(url, init) });
  const authority = api.createNodeAuthorityCapability({ owner, claim: () => wallet.claim });
  const sources = { authority, identityRecord: record, claim: authority.claim,
    listings: { isRegistered: seller => registered.has(seller) },
    purchases: { findByJobId: jobId => rows.get(jobId) ?? null },
    participantImplementations: { entriesFor: claim => { reads.enrollment++; return enrolled.get(claim) ?? []; } } };
  const reader = createAuthorityReader(sources);
  const bind = () => bindTp1Profile({ record, local: owner.currentLocal(), readAuthority: reader });
  t.after(() => owner.close());
  return { node, owner, authority, wallet, registered, rows, enrolled, reads, sources, reader, bind };
}

// A whole saved purchase row as the purchase service's `prepare` writes it for a protocol purchase: its terms with the buyer's
// wallet address and the job id, its state with the protocol's prepared state, which keeps the seller-signed Listing.

// The client composition from an unopened owner: the test supplies no binding, reader or boundary.

test("open payments and verified settlement keep the saved seller without an entry on the host's list", async t => {
  const w = readerWorld(t), binding = await w.bind(), local = w.owner.currentLocal();
  const row = w.rows.get(JOB);
  for (const entries of [[], [enrollment(SELLER, { revoked: true })]]) {
    w.enrolled.set(SELLER, entries);
    for (const status of ['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified']) {
      w.rows.set(JOB, { ...row, status });
      await assertTp1Authority(binding, local, [BUYER, SELLER], JOB);
    }
    const bilateral = purchaseRow(JOB);
    bilateral.terms.protocol.partyCheck = 'two-sided';
    w.rows.set(JOB, { ...bilateral, status: 'payment_handoff' });
    await assertTp1Authority(binding, local, [BUYER, SELLER], JOB);
    w.rows.set(JOB, { ...bilateral, status: 'agreement_pending' });
    await assert.rejects(assertTp1Authority(binding, local, [BUYER, SELLER], JOB), mismatch);
  }
  assert.equal(w.reads.enrollment, 0);
  await assert.rejects(assertTp1Authority(binding, local, [SELLER], DISCOVERY), mismatch);
});

test('an ordinary build asks for one current enrollment of a registered seller at discovery', async t => {
  const w = readerWorld(t), binding = await w.bind(), local = w.owner.currentLocal();
  await assertTp1Authority(binding, local, [SELLER], DISCOVERY);
  assert.equal(w.reads.enrollment, 1);
  for (const entries of [[], [enrollment(SELLER, { revoked: true })]]) {
    w.enrolled.set(SELLER, entries);
    await assert.rejects(assertTp1Authority(binding, local, [SELLER], DISCOVERY), mismatch);
  }
  assert.equal(w.reads.enrollment, 3);
});

test('only the exact two-sided marker blocks an unpaid job even with a current enrollment', async t => {
  const w = readerWorld(t), binding = await w.bind(), local = w.owner.currentLocal(), signer = countingSigner(BUYER);
  const row = purchaseRow(JOB);
  row.terms.protocol.partyCheck = 'two-sided';
  w.enrolled.set(SELLER, [enrollment(SELLER)]);
  for (const status of ['agreement_pending', 'approved', undefined, 'unknown']) {
    w.rows.set(JOB, { ...row, status });
    await assert.rejects(signSellerSessionDelegation(delegationPayload(BUYER, JOB), signer, binding, local), mismatch);
  }
  assert.equal(signer.signs, 0);
  assert.equal(w.reads.enrollment, 0);
  for (const marker of ['two-sided ', 'two-Sided', 'one-sided', true, null]) {
    const other = purchaseRow(JOB);
    other.terms.protocol.partyCheck = marker;
    w.rows.set(JOB, { ...other, status: 'agreement_pending' });
    w.enrolled.clear();
    await assert.rejects(assertTp1Authority(binding, local, [BUYER, SELLER], JOB), mismatch);
    w.enrolled.set(SELLER, [enrollment(SELLER)]);
    await assertTp1Authority(binding, local, [BUYER, SELLER], JOB);
  }
});

test('a restart preserves refusal of an unpaid two-sided agreement and accepts the saved seller for each payment status without a list read', t => {
  const directory = mkdtempSync(join(tmpdir(), 'saved-seller-')), path = join(directory, 'purchase.json');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const child = fileURLToPath(new URL('./helpers/saved-seller-child.mjs', import.meta.url));
  for (const status of ['agreement_pending', 'payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified']) {
    const row = { ...purchaseRow(JOB), status };
    const args = [child, path, JOB, BUYER, SELLER, status === 'agreement_pending' ? 'refuse' : 'accept'];
    if (status === 'agreement_pending') row.terms.protocol.partyCheck = 'two-sided';
    const saved = JSON.stringify(row);
    const cut = spawnSync(process.execPath, [...args, saved], { encoding: 'utf8' });
    assert.equal(cut.signal, 'SIGKILL', cut.stderr);
    const restart = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(restart.status, 0, restart.stderr);
    assert.equal(readFileSync(path, 'utf8'), saved);
  }
});

test("an unpaid one-sided purchase, and one whose status is missing or unknown, still needs the host's list", async t => {
  const w = readerWorld(t), binding = await w.bind(), local = w.owner.currentLocal();
  const check = () => assertTp1Authority(binding, local, [BUYER, SELLER], JOB);
  for (const status of ['agreement_pending', 'agreement_rejected', 'awaiting_approval', 'approved', 'payment_failed',
    'payment_mismatch', 'expired', 'terms_changed', 'superseded', 'cancelled', undefined, 'unknown']) {
    const row = purchaseRow(JOB);
    if (status !== undefined) row.status = status;
    w.rows.set(JOB, row);
    w.enrolled.clear();
    await assert.rejects(check(), mismatch);
    w.enrolled.set(SELLER, [enrollment(SELLER)]);
    await check();
  }
  for (const row of [purchaseRow(JOB, SELLER, OTHER_BUYER), purchaseRow(JOB, OTHER_SELLER), purchaseRow(SECOND_JOB)]) {
    w.rows.set(JOB, { ...row, status: 'payment_handoff' });
    await assert.rejects(check(), mismatch);
  }
});

// The recorded TP-1 node replies: the four-field block-zero error, then blocks one and two; the string "0" read gets the recorded genesis.

// A node intercept that answers identity reads with the recorded replies, each first changed by `mutate(answer, height)`.

