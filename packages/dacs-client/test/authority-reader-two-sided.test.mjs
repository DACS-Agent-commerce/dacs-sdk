import { api, mnemonicBytes, scriptedNode, setPurchaseAdmission, T0 } from './helpers/tp1-node-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, contentHash } from '@kynesyslabs/dacs';
import { assertTp1Authority, assertTp1Binding, bindTp1Profile, DACS_SELLER_HTTP_PATHS, openWireEnvelope, signSellerSessionDelegation,
  TESTNET_PROFILE_TP1, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION, wireEnvelopeSigningBytes } from '@kynesyslabs/dacs/wire';

// Loaded after the admission hook, so everything under test sees the admission double.
const { createDemosSr2Adapter, createInMemoryDemosSr2Journal } = await import('../src/dacs/demos-sr2-adapter.mjs');
const { createDevnetAgreementTransport } = await import('../src/wallet/devnet-native-transport.mjs');
const { createAuthorityReader } = await import('../src/wallet/authority-reader.mjs');
const { PURCHASE_STATUS_HELP } = await import('../src/purchases.mjs');
const { createEffectFence } = await import('../src/wallet/effect-fence.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
const { AUTHORITY_READ_DEADLINE_MS } = await import('../src/public-admission.mjs');
const { addressForClaim } = await import('../src/signatures.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { createAuthorityFixture } = await import('./fixtures/tp1-authority-reader.mjs');
const { record, ownLocal, shared } = await import('./helpers/chain-identity-fixture.mjs');
const { queuedOwner } = await import('./helpers/queued-owner.mjs');
const { deferred, jsonResponse, MIB, ok, sizedReply } = await import('./helpers/source-read-world.mjs');
const { readOnlyBoundary } = await import('./helpers/read-only-boundary.mjs');
const { nodeInclusionAnswer, nodeStorageAnswer, nodeTransactionAnswer } = await import('../../../test/helpers/node-transaction-answer.mjs');

// Reuse the retained, signed public CREATE unchanged. The counterparty's
// endpoint is in its signed metadata; each reader owns a different endpoint.
const f = JSON.parse(readFileSync(new URL('./fixtures/sr2-public-creates.json', import.meta.url)));
function adapterAt(t, endpoint, pinChange = {}) {
  const pins = { ...f.pins, endpoint, transportAuthority: 'TEST-independent-reader', ...pinChange };
  const context = { network: pins.network, endpoint, transportAuthority: pins.transportAuthority, connectionId: 'TEST-reader-connection' };
  const tx = nodeTransactionAnswer(f.valid, { blockNumber: 7 }), op = tx.content.data[1], native = nodeStorageAnswer(f.valid);
  const block = { number: 7, status: 'confirmed', hash: 'a'.repeat(64), content: { timestamp: 1790000010, ordered_transactions: [tx.hash] }, validation_data: { TEST: 'single-node-observation', chainIdentity: pins.chainIdentity } };
  const source = createDevnetAgreementTransport({ boundary: readOnlyBoundary, expected: pins, now: () => 1790000020000,
    journal: { get: async () => null, put: async () => assert.fail('unexpected write'), entries: async () => [], withWalletLock: (_key, work) => work() },
    transportOwner: { getContext: () => ({ ...context }), acquireConnectionFence: () => ({ context: { ...context }, release() {} }) },
    fetchImpl: async (_url, options) => {
      const body = options.body ? JSON.parse(options.body) : null, call = body?.params[0];
      const responses = { getBlockByNumber: call?.data.blockNumber === 0 ? { number: 0, status: 'confirmed', hash: pins.chainIdentity } : block,
        searchStoragePrograms: [{ storageAddress: op.storageAddress, programName: op.programName }], getTxByHash: tx, getTransactionStatus: nodeInclusionAnswer(tx),
        getNetworkInfo: { forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } } };
      if (body) assert.ok(Object.hasOwn(responses, call.message), 'only bounded source reads are allowed');
      return new Response(JSON.stringify(body ? { result: 200, response: responses[call.message] } : native), { headers: { 'content-type': 'application/json' } });
    },
  });
  t.after(() => source.close());
  const adapter = createDemosSr2Adapter({ rpcUrl: endpoint, sourceCapability: source, journal: createInMemoryDemosSr2Journal(), now: () => 1790000020000 });
  const writer = `did:demos:agent:${f.owner.slice(2)}`;
  return { read: () => adapter.read(f.logical, { expectedWriter: writer, signedProjection: f.valid }),
    verify: receipt => adapter.verifyReceipt({ receipt, logicalAddress: f.logical, artifact: f.artifact, expectedWriter: writer, signedProjection: f.valid }) };
}

const CHAIN = record.chainIdentity, DISCOVERY = 'dacs-seller-discovery/v1';
const claimOf = digit => 'did:demos:agent:' + digit.repeat(64);
const BUYER = claimOf('4'), SELLER = claimOf('5'), OTHER_SELLER = claimOf('6'), OTHER_BUYER = claimOf('7');
const JOB = '01M5YKPJG0248H248H248H248H', SECOND_JOB = '01M5YKPJG0248H248H248H248J', UNKNOWN_JOB = '01M5YKPJG0248H248H248H248K';
const OWN_PROFILE = { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity: CHAIN, pinVersion: record.pinVersion };
// The seam admits no array longer than this; the limit is documented on createNodeAuthorityCapability.
const LIST_LIMIT = 1024;
const RPC_BLOCK = number => ({ method: 'nodeCall', params: [{ message: 'getBlockByNumber', data: { blockNumber: number } }] });
const mismatch = { code: 'tp1_participant_profile_mismatch' };
const causesOf = error => { const causes = []; for (let next = error; next; next = next.cause) causes.push(next); return causes; };
const enrollment = (claim, patch = {}) => ({ claim, profile: { ...OWN_PROFILE }, modules: { ...TESTNET_PROFILE_TP1.tuple }, evidence: 'TEST-enrollment-record', revoked: false, ...patch });
// The members of a saved purchase row the reader uses, where the purchase service saves them: the buyer's wallet address in
// its terms, the job id in its protocol terms and the verified Listing in its protocol state (`savedPurchase` builds a whole row).
const purchaseRow = (jobId, seller = SELLER, buyer = BUYER) => ({ terms: { buyer: { accountId: 'TEST-buyer', wallet: addressForClaim(buyer) }, seller: { claim: seller }, protocol: { jobId } },
  state: { protocol: { stage: 'identity', listing: { seller: { identity: { presentedBy: seller } } }, attempts: [] } } });
const otherChainBlock = () => jsonResponse(JSON.stringify(ok({ number: 0, status: 'confirmed', hash: 'e'.repeat(64), content: {} })));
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
function savedPurchase() {
  const buyer = createEphemeralWallet(), seller = createEphemeralWallet(), listing = fixtureListing(seller, { listingId: 'TEST-listing', now: T0 });
  const terms = { operation: 'purchase', buyer: { accountId: 'TEST-buyer', wallet: buyer.address }, seller: { claim: seller.claim, payee: seller.address },
    listing: { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) }, price: { amount: '2.5', amountOs: '2500000000' }, protocol: { jobId: JOB } };
  const state = { preparedVerification: { checks: [], evidence: {} }, protocol: { stage: 'identity', listing: structuredClone(listing), attempts: [] } };
  return { row: { terms, state }, jobId: JOB, buyer: buyer.claim, seller: seller.claim };
}

// The client composition from an unopened owner: the test supplies no binding, reader or boundary.
async function compositionWorld(t, { node = scriptedNode(), input = {} } = {}) {
  setPurchaseAdmission('testnet-tp1');
  const directory = mkdtempSync(join(tmpdir(), 'authority-composition-')), touched = [];
  const journal = openDurableWalletJournal({ path: join(directory, 'journal.sqlite'), mode: 'create' });
  const watched = new Proxy(journal, { get: (target, name) => { touched.push(name); return Reflect.get(target, name); } });
  const owner = queuedOwner({ fetchImpl: node.fetch }), key = input.key ?? mnemonicBytes();
  const world = { node, owner, key, touched, composition: undefined,
    input: { owner, journal: watched, approve: async () => true, clock: { now: () => T0 }, identityRecord: record,
      listings: { isRegistered: () => false }, purchases: { findByJobId: () => null }, participantImplementations: { entriesFor: () => [] },
      stopped: async () => false, feeCeilingOs: '50000000000', ...input, key },
    async build() { world.composition = await api.composeNodeWalletSession(world.input); return world.composition; } };
  t.after(async () => { setPurchaseAdmission('held'); await world.composition?.close(); await owner.close(); journal.close(); rmSync(directory, { recursive: true, force: true }); });
  return world;
}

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

const savedSellerStatuses = ['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified'];

// The recorded TP-1 node replies: the four-field block-zero error, then blocks one and two; the string "0" read gets the recorded genesis.
const OBSERVATIONS = new URL('../../../conformance/', import.meta.url);
const recordedBody = file => JSON.parse(JSON.parse(readFileSync(new URL(file, OBSERVATIONS))).body);
const RECORDED_BLOCKS = ['tp1-node-observations/block0-2026-10-20.json', 'tp1-node-observations/block1-2026-10-20.json',
  'tp1-node-observations-2026-11-08/block2-2026-11-08.json'].map(recordedBody);
const RECORDED_GENESIS = recordedBody('tp1-node-observations/genesis-string-zero-2026-10-20.json');
// A node intercept that answers identity reads with the recorded replies, each first changed by `mutate(answer, height)`.
const recordedNode = (mutate = () => {}) => row => {
  const call = row.body.params[0];
  if (call.message !== 'getBlockByNumber') return undefined;
  const height = call.data.blockNumber, answer = structuredClone(height === '0' ? RECORDED_GENESIS : RECORDED_BLOCKS[height]);
  mutate(answer, height);
  return jsonResponse(JSON.stringify(answer));
};
