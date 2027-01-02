import { api, mnemonicBytes, scriptedNode, setPurchaseAdmission, T0 } from './helpers/tp1-node-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

test("two RPC endpoints on the same chain both verify, also in the client SR-2 adapter; changing the buyer's own endpoint invalidates only the buyer's authorization", async t => {
  const authority = createAuthorityFixture(), a = ownLocal;
  const b = { ...a, endpoint: 'https://identity-b.invalid/', transportAuthority: 'TEST-other-owner', connectionId: 'TEST-other-connection' };
  const first = await bindTp1Profile({ record, local: a, readAuthority: authority.read });
  const second = await bindTp1Profile({ record, local: b, readAuthority: authority.read });
  await assertTp1Binding(first, a); await assertTp1Binding(second, b);
  await assert.rejects(assertTp1Binding(first, { ...a, endpoint: b.endpoint }), { code: 'tp1_local_binding_changed' });
  await assertTp1Binding(second, b);
  for (const endpoint of [a.endpoint, b.endpoint]) {
    const adapter = adapterAt(t, endpoint), result = await adapter.read();
    assert.equal(result.status, 'present');
    assert.equal(await adapter.verify(result.receipt), 'valid');
  }
  for (const pins of [{ network: 'another-testnet' }, { chainIdentity: 'c'.repeat(64) }, { pinVersion: 'TEST-retired-pin' }]) {
    await assert.rejects(adapterAt(t, b.endpoint, pins).read(), { code: 'invalid' });
  }
});

test("a fresh observation from the buyer's RPC is compared with the record and never authorizes", async () => {
  const authority = createAuthorityFixture();
  const binding = await bindTp1Profile({ record, local: ownLocal, readAuthority: authority.read });
  const observation = await shared().binder.bind();
  assert.equal(observation.chainIdentity, record.chainIdentity);
  await assert.rejects(assertTp1Binding(observation, ownLocal), { code: 'tp1_binding_required' });
  authority.state.chainIdentity = 'c'.repeat(64);
  await assert.rejects(assertTp1Binding(binding, ownLocal), { code: 'tp1_connection_unverified' });
  const wrong = shared({ getBlock: () => ({ number: 0, status: 'confirmed', hash: 'c'.repeat(64) }) });
  await assert.rejects(wrong.binder.bind(), { code: 'identity_mismatch' });
});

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

test('the production reader takes no fence, lock or signature, also while the effect boundary holds the transport fence, and two overlapping initial checks both finish', async t => {
  const w = readerWorld(t);
  const fence = createEffectFence({ acquire: () => w.owner.acquireConnectionFence(), currentLocal: () => 'TEST-digest' });
  const [first, second] = await Promise.all([w.bind(), w.bind()]);
  assert.notEqual(first, second, 'each overlapping initial check finished with its own binding');
  assert.equal(w.owner.acquisitions(), 0, 'the initial checks took no fence');
  await fence.withFence('TEST-operation', async () => {
    assert.equal(w.owner.acquisitions(), 1, 'the effect boundary owns the real transport fence');
    await Promise.all([assertTp1Binding(first, w.owner.currentLocal()), w.bind()]);
    assert.equal(w.owner.acquisitions(), 1, 'the reader added no fence acquisition while the boundary held it');
  });
  assert.deepEqual([...new Set(w.node.calls.map(row => row.body.params[0].message))], ['getBlockByNumber'], 'only identity reads: no execute, so no signature');
  // The composition's own reader, counted at the real owner and the real journal.
  const c = await compositionWorld(t), { binding } = await c.build();
  const before = { fences: c.owner.acquisitions(), journal: c.touched.length };
  await Promise.all([assertTp1Binding(binding, c.owner.currentLocal()), assertTp1Binding(binding, c.owner.currentLocal())]);
  assert.deepEqual({ fences: c.owner.acquisitions(), journal: c.touched.length }, before, 'the composed reader took no fence and touched no journal');
});

test('the production reader serves discovery and job checks from registered Listings, saved purchases and current enrollment; unregistered, changed or unknown scopes refuse and sign nothing; a missing input throws TypeError', async t => {
  const w = readerWorld(t), signer = countingSigner(BUYER);
  const binding = await w.bind(), current = w.owner.currentLocal();
  await assertTp1Authority(binding, current, [SELLER], DISCOVERY);
  for (const jobId of [JOB, SECOND_JOB]) assert.equal((await signSellerSessionDelegation(delegationPayload(BUYER, jobId), signer, binding, current)).payload.jobId, jobId);
  assert.equal(signer.signs, 2);
  const restarted = readerWorld(t);
  await assertTp1Authority(await restarted.bind(), restarted.owner.currentLocal(), [BUYER, SELLER], JOB);
  signer.signs = 0;
  w.registered.delete(SELLER);
  await assert.rejects(assertTp1Authority(binding, current, [SELLER], DISCOVERY), mismatch);
  w.wallet.claim = OTHER_BUYER;
  await assert.rejects(signSellerSessionDelegation(delegationPayload(BUYER, JOB), signer, binding, current), mismatch);
  w.wallet.claim = BUYER;
  await assert.rejects(signSellerSessionDelegation(delegationPayload(BUYER, UNKNOWN_JOB), signer, binding, current), mismatch);
  w.enrolled.set(OTHER_SELLER, [enrollment(OTHER_SELLER)]);
  await assert.rejects(signSellerSessionDelegation({ ...delegationPayload(BUYER, JOB), seller: OTHER_SELLER }, signer, binding, current), mismatch, 'an enrolled claim the row does not name answers nothing');
  w.rows.set(UNKNOWN_JOB, purchaseRow(JOB));
  await assert.rejects(signSellerSessionDelegation(delegationPayload(BUYER, UNKNOWN_JOB), signer, binding, current), mismatch, 'a row saved for another job answers nothing');
  assert.equal(signer.signs, 0, 'no refused case reached the signer');
  for (const name of Object.keys(w.sources)) assert.throws(() => createAuthorityReader({ ...w.sources, [name]: undefined }), TypeError, name);
});

const savedSellerStatuses = ['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified'];

test('the payment handoff keeps the saved seller across enrollment changes and a buyer restart', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'purchase-authority-')), path = join(directory, 'rows.json');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const unavailable = new Error('enrollment unavailable');
  const paidJobs = savedSellerStatuses.map((status, i) => [JOB.slice(0, -1) + i, status]);
  for (const entries of [[], [enrollment(SELLER, { revoked: true })], [enrollment(SELLER), enrollment(SELLER)], unavailable]) {
    const first = readerWorld(t);
    first.rows.get(JOB).status = 'approved';
    for (const [id, status] of paidJobs) first.rows.set(id, { ...purchaseRow(id), status });
    const initial = await first.bind();
    await assertTp1Authority(initial, first.owner.currentLocal(), [BUYER, SELLER], JOB);
    writeFileSync(path, JSON.stringify([...first.rows]));
    for (const w of [first, readerWorld(t)]) {
      if (w !== first) for (const [id, row] of JSON.parse(readFileSync(path, 'utf8'))) w.rows.set(id, row);
      const binding = w === first ? initial : await w.bind(), local = w.owner.currentLocal();
      let reads = 0;
      w.sources.participantImplementations.entriesFor = () => {
        reads++;
        if (entries === unavailable) throw unavailable;
        return entries;
      };
      const refusal = entries === unavailable ? error => error === unavailable : mismatch;
      await assert.rejects(assertTp1Authority(binding, local, [BUYER, SELLER], JOB), refusal);
      await assert.rejects(assertTp1Authority(binding, local, [SELLER], DISCOVERY), refusal);
      assert.equal(reads, 2);
      for (const [id] of paidJobs) await assertTp1Authority(binding, local, [BUYER, SELLER], id);
      assert.equal(reads, 2);
    }
  }
});

test('all other purchase statuses require one current enrollment and paid jobs stay with their buyer and seller', async t => {
  const w = readerWorld(t), binding = await w.bind(), local = w.owner.currentLocal();
  const check = () => assertTp1Authority(binding, local, [BUYER, SELLER], JOB);
  for (const status of [...Object.keys(PURCHASE_STATUS_HELP), 'unknown', undefined]) {
    if (savedSellerStatuses.includes(status)) continue;
    const row = purchaseRow(JOB);
    if (status !== undefined) row.status = status;
    w.rows.set(JOB, row);
    w.enrolled.clear();
    await assert.rejects(check(), mismatch, status);
    w.enrolled.set(SELLER, [enrollment(SELLER)]);
    await check();
  }
  const scope = { local, sessionId: JOB, participants: [BUYER, SELLER] };
  for (const row of [purchaseRow(JOB, SELLER, OTHER_BUYER), purchaseRow(SECOND_JOB), purchaseRow(JOB, OTHER_SELLER)]) {
    w.rows.set(JOB, { ...row, status: 'settled_verified' });
    assert.deepEqual((await w.reader(scope)).participants, []);
  }
  assert.deepEqual((await w.reader({ ...scope, sessionId: UNKNOWN_JOB })).participants, []);
});

test('a settled job accepts only the saved seller key and the bound profile on a signed response', async t => {
  const w = readerWorld(t), seller = createEphemeralWallet(), binding = await w.bind();
  w.rows.set(JOB, { ...purchaseRow(JOB, seller.claim), status: 'settled_verified' });
  w.enrolled.clear();
  const open = (profile, signer = seller) => {
    const payload = { version: '1', kind: 'response', method: 'POST', path: DACS_SELLER_HTTP_PATHS.payments,
      jobId: JOB, buyer: BUYER, seller: seller.claim, listingPin: delegationPayload(BUYER, JOB).listingPin,
      bodyHash: 'a'.repeat(64), requestHash: 'b'.repeat(64), agreementHash: 'c'.repeat(64),
      nonce: Buffer.alloc(16, 1).toString('base64url'), expiresAt: T0 + 30000, status: 200, profile };
    const signature = signer.signBytes(wireEnvelopeSigningBytes(payload)).toString('base64url');
    return openWireEnvelope(Buffer.from(canonicalize({ payload, signature })).toString('base64url'), 'response',
      { binding, local: w.owner.currentLocal(), purchaseProfile: binding.profile, principal: seller.claim });
  };
  assert.equal((await open(binding.profile)).payload.seller, seller.claim);
  await assert.rejects(open({ ...binding.profile, pinVersion: 'TEST-other-pin' }), { code: 'tp1_profile_mismatch' });
  await assert.rejects(open(binding.profile, createEphemeralWallet()), { code: 'peer_signature_invalid' });
  assert.equal(w.reads.enrollment, 0);
});

test("the reader refuses a job whose saved purchase belongs to another buyer wallet or names no valid buyer, and no delegation is signed for it", async t => {
  const w = readerWorld(t), signer = countingSigner(BUYER), binding = await w.bind(), current = w.owner.currentLocal();
  const foreign = '01M5YKPJG0248H248H248H248M', noBuyer = '01M5YKPJG0248H248H248H248N', badBuyer = '01M5YKPJG0248H248H248H248P', noSeller = '01M5YKPJG0248H248H248H248Q';
  w.rows.set(foreign, purchaseRow(foreign, SELLER, OTHER_BUYER));
  w.rows.set(noBuyer, { ...purchaseRow(noBuyer), terms: { ...purchaseRow(noBuyer).terms, buyer: undefined } });
  w.rows.set(badBuyer, { ...purchaseRow(badBuyer), terms: { ...purchaseRow(badBuyer).terms, buyer: { accountId: 'TEST-account', wallet: 'not-an-address' } } });
  // A row that names no seller: its Listing has none, and its terms name none either.
  const { terms, state } = purchaseRow(noSeller);
  w.rows.set(noSeller, { terms: { ...terms, seller: undefined }, state: { protocol: { ...state.protocol, listing: {} } } });
  for (const jobId of [foreign, noBuyer, badBuyer, noSeller]) {
    await assert.rejects(assertTp1Authority(binding, current, [BUYER, SELLER], jobId), mismatch, jobId);
    await assert.rejects(assertTp1Authority(binding, current, [BUYER], jobId), mismatch, `${jobId}: the wallet alone is not vouched for either`);
    // The wire asks a job scope with two participants, so the wallet alone is checked at the reader itself.
    assert.deepEqual((await w.reader({ local: { ...current }, sessionId: jobId, participants: [BUYER] })).participants, [], `${jobId}: the reader answers no participants for the wallet alone`);
    await assert.rejects(signSellerSessionDelegation(delegationPayload(BUYER, jobId), signer, binding, current), mismatch, jobId);
  }
  assert.equal(signer.signs, 0, 'no refused case reached the signer');
  await assertTp1Authority(binding, current, [BUYER, SELLER], JOB);
});

test('a purchase as the purchase service saves it, with its Listing in the protocol state, authorizes its enrolled seller for its job', async t => {
  const { row, jobId, buyer, seller } = savedPurchase();
  const w = readerWorld(t);
  w.wallet.claim = buyer;
  w.rows.set(jobId, row);
  w.enrolled.set(seller, [enrollment(seller)]);
  const binding = await w.bind(), current = w.owner.currentLocal();
  assert.deepEqual((await w.reader({ local: { ...current }, sessionId: jobId, participants: [buyer, seller] })).participants.map(entry => entry.claim), [buyer, seller]);
  await assertTp1Authority(binding, current, [buyer, seller], jobId);
});

test("a saved purchase of another buyer gives no participants for a job, even with an enrolled seller", async t => {
  const w = readerWorld(t), current = w.owner.currentLocal();
  w.rows.set(JOB, purchaseRow(JOB, SELLER, OTHER_BUYER));
  for (const participants of [[BUYER, SELLER], [SELLER], [OTHER_BUYER, SELLER]]) {
    assert.deepEqual((await w.reader({ local: { ...current }, sessionId: JOB, participants })).participants, [], participants.join(' '));
  }
  const { row, jobId, seller } = savedPurchase();
  w.rows.set(jobId, row);
  w.enrolled.set(seller, [enrollment(seller)]);
  for (const participants of [[BUYER, seller], [seller]]) {
    assert.deepEqual((await w.reader({ local: { ...current }, sessionId: jobId, participants })).participants, [], 'a saved row of another wallet');
  }
  assert.equal(w.reads.enrollment, 0, "no enrollment was read for another buyer's row");
});

test("a direct wire signing call for another buyer's saved purchase is refused and produces no signature", async t => {
  const w = readerWorld(t), signer = countingSigner(BUYER), binding = await w.bind(), current = w.owner.currentLocal();
  w.rows.set(JOB, purchaseRow(JOB, SELLER, OTHER_BUYER));
  await assert.rejects(signSellerSessionDelegation(delegationPayload(BUYER, JOB), signer, binding, current), mismatch);
  assert.equal(signer.signs, 0, 'the signer was never reached');
});

test("the current buyer's own saved purchase authorizes its enrolled seller, with the wallet written in each accepted form", async t => {
  const { row, jobId, buyer, seller } = savedPurchase(), hex = buyer.slice(-64);
  const w = readerWorld(t), signer = countingSigner(buyer);
  w.wallet.claim = buyer;
  w.enrolled.set(seller, [enrollment(seller)]);
  const binding = await w.bind(), current = w.owner.currentLocal();
  for (const wallet of ['0x' + hex, hex, '0X' + hex.toUpperCase(), ' 0x' + hex + ' ']) {
    w.rows.set(jobId, { ...row, terms: { ...row.terms, buyer: { ...row.terms.buyer, wallet } } });
    assert.equal((await w.reader({ local: { ...current }, sessionId: jobId, participants: [buyer, seller] })).participants.length, 2, wallet);
  }
  w.rows.set(jobId, row);
  assert.equal((await signSellerSessionDelegation({ ...delegationPayload(buyer, jobId), seller }, signer, binding, current)).payload.jobId, jobId);
  assert.equal(signer.signs, 1);
});

test('a saved purchase whose buyer wallet is missing or malformed gives no participants', async t => {
  const w = readerWorld(t), current = w.owner.currentLocal(), row = purchaseRow(JOB);
  const terms = [undefined, 7, '', '0x' + '4'.repeat(63), '0x' + 'g'.repeat(64), BUYER].map(wallet => ({ ...row.terms, buyer: { ...row.terms.buyer, wallet } }));
  terms.push({ ...row.terms, buyer: undefined }, { ...row.terms, buyer: null });
  for (const changed of terms) {
    w.rows.set(JOB, { ...row, terms: changed });
    assert.deepEqual((await w.reader({ local: { ...current }, sessionId: JOB, participants: [BUYER, SELLER] })).participants, [], String(changed.buyer?.wallet));
  }
});

test('while held, every action refuses profile_not_admitted before any read, and direct reader calls sign and send nothing', async t => {
  const c = await compositionWorld(t), w = readerWorld(t), { Demos } = await (await import('../src/wallet/node-demos-loading.mjs')).loadNodeDemos();
  let signs = 0;
  for (const name of ['sign', 'signMessage']) t.mock.method(Demos.prototype, name, async () => { signs++; throw new Error('TEST-held-signer-called'); });
  const composition = await c.build(), address = composition.wallet.getPublicAccount().address;
  const request = { method: 'sendTransaction', params: [buildNativeTransferPayload({ from: address, to: '0x' + '2'.repeat(64), amountOs: '2500000000', nonce: 1, timestamp: T0, encoding: 'os-string' })] };
  setPurchaseAdmission('held');
  const reads = c.node.calls.length;
  await assert.rejects(composition.wallet.request(request), error => error.code === 'profile_not_admitted');
  assert.equal(c.node.calls.length, reads, 'the refusal came before any read');
  const decision = await w.reader({ local: { ...w.owner.currentLocal() }, sessionId: null, participants: [] });
  assert.equal(decision.chainIdentity, CHAIN);
  assert.equal(signs, 0);
  assert.deepEqual([c.node.confirms.length + w.node.confirms.length, c.node.broadcasts.length + w.node.broadcasts.length], [0, 0]);
  assert.deepEqual(Object.keys(w.authority).filter(name => /sign|send|broadcast/i.test(name)), [], 'the stage-one capability has no sign or send');
});

test("a seam reply over the byte bound, a list over its bound, and a stalled or late seam read refuse with their causes inside the caller's deadline", async t => {
  const replies = [], w = readerWorld(t, { fetchImpl: async () => replies.shift() });
  for (const declared of [true, false]) {
    replies.push(sizedReply(4 * MIB + 1, { declared }));
    await assert.rejects(w.authority.authorityRpc(RPC_BLOCK(0)), error => error.code === 'authority_reply_too_large' && error.cause?.kind === 'invalid'
      && error.cause.code === 'response_byte_limit' && /exceeds byte limit/.test(error.cause.message), `declared ${declared}`);
  }
  replies.push(jsonResponse(JSON.stringify(ok({ rows: new Array(LIST_LIMIT + 1).fill(0) }))));
  await assert.rejects(w.authority.authorityRpc(RPC_BLOCK(0)), { code: 'authority_list_too_large' });
  replies.push(jsonResponse(JSON.stringify(ok({ rows: new Array(LIST_LIMIT).fill(0) }))));
  assert.equal((await w.authority.authorityRpc(RPC_BLOCK(0))).response.rows.length, LIST_LIMIT, 'a list at its bound is admitted');
  // A wide object under the byte bound (300,000 fields) is refused like a long list, not by the stack.
  const wide = JSON.stringify(ok(Object.fromEntries(Array.from({ length: 300000 }, (_, index) => [index, 0]))));
  assert.ok(wide.length < 4 * MIB);
  replies.push(jsonResponse(wide));
  await assert.rejects(w.authority.authorityRpc(RPC_BLOCK(0)), { code: 'authority_list_too_large' });
  replies.push(jsonResponse(JSON.stringify(ok(Object.fromEntries(Array.from({ length: LIST_LIMIT }, (_, index) => [index, 0]))))));
  assert.equal(Object.keys((await w.authority.authorityRpc(RPC_BLOCK(0))).response).length, LIST_LIMIT, 'an object at its bound is admitted');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = deferred();
  replies.push(late.promise);
  const stalled = w.authority.authorityRpc(RPC_BLOCK(0)).then(() => 'authorized', error => error);
  t.mock.timers.tick(AUTHORITY_READ_DEADLINE_MS);
  const refusal = await stalled;
  assert.equal(refusal.code, 'tp1_authority_timeout');
  assert.equal(refusal.cause.kind, 'timeout');
  late.resolve(jsonResponse(JSON.stringify(ok({ rows: [] }))));
  await new Promise(resolve => setImmediate(resolve));
  for (const message of ['getTxByHash', 'getAddressNonce', 'execute', undefined]) {
    await assert.rejects(w.authority.authorityRpc({ method: 'nodeCall', params: [{ message, data: {} }] }), { code: 'readonly_only' }, String(message));
  }
  assert.equal(replies.length, 0, 'every read was one fetch and a refused message made none');
});

test('the seam runs at most four reads at once, starts the next queued read when one finishes, and never starts a read still queued at the deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gates = [], flush = () => new Promise(resolve => setImmediate(resolve));
  const w = readerWorld(t, { fetchImpl: () => { const gate = deferred(); gates.push(gate); return gate.promise; } });
  const reads = Array.from({ length: 6 }, () => w.authority.authorityRpc(RPC_BLOCK(0)).then(() => 'answered', error => error));
  await flush();
  assert.equal(gates.length, 4, 'only four reads are on the transport');
  gates[0].resolve(jsonResponse(JSON.stringify(ok({ rows: [] }))));
  await flush();
  assert.equal(gates.length, 5, 'a finished read lets the next queued read start');
  t.mock.timers.tick(AUTHORITY_READ_DEADLINE_MS);
  const outcomes = await Promise.all(reads);
  assert.equal(outcomes[0], 'answered');
  assert.deepEqual(outcomes.slice(1).map(error => error.code), Array(5).fill('tp1_authority_timeout'));
  await flush();
  assert.equal(gates.length, 5, 'the read queued at the deadline never started');
});

test('failures injected through fetch, the response body and cancellation keep their identity in the cause chain through the production reader and the composition; late, malformed and oversized replies give distinct failures', async t => {
  const fetchFailure = new Error('TEST-fetch-failure'), bodyFailure = new Error('TEST-body-failure'), cancelled = new Error('TEST-cancel-reason');
  const failingBody = () => new Response(new ReadableStream({ pull() { throw bodyFailure; } }), { headers: { 'content-type': 'application/json' } });
  for (const [cause, fetchImpl] of [[fetchFailure, async () => { throw fetchFailure; }], [bodyFailure, async () => failingBody()]]) {
    const w = readerWorld(t, { fetchImpl });
    await assert.rejects(w.bind(), error => causesOf(error).includes(cause), cause.message + ' through the production reader');
    await assert.rejects(w.reader({ local: { ...w.owner.currentLocal() }, sessionId: null, participants: [] }), error => causesOf(error).includes(cause));
  }
  const node = scriptedNode();
  node.intercept = () => { throw fetchFailure; };
  await assert.rejects((await compositionWorld(t, { node })).build(), error => causesOf(error).includes(fetchFailure), 'through the client composition');
  const started = deferred(), hung = readerWorld(t, { fetchImpl: () => { started.resolve(); return new Promise(() => {}); } }), controller = new AbortController();
  const pending = hung.authority.authorityRpc(RPC_BLOCK(0), { signal: controller.signal });
  await started.promise;
  controller.abort(cancelled);
  await assert.rejects(pending, error => error === cancelled);
  const outcome = async fetchImpl => readerWorld(t, { fetchImpl }).authority.authorityRpc(RPC_BLOCK(0)).then(() => 'authorized', error => error);
  const malformed = await outcome(async () => jsonResponse('{not json')), oversized = await outcome(async () => sizedReply(4 * MIB + 1, { declared: true }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stalled = outcome(() => new Promise(() => {}));
  t.mock.timers.tick(AUTHORITY_READ_DEADLINE_MS);
  const lateFailure = await stalled;
  assert.equal(lateFailure.code, 'tp1_authority_timeout');
  assert.equal(oversized.code, 'authority_reply_too_large');
  assert.match(oversized.cause.message, /exceeds byte limit/);
  assert.notEqual(malformed.message, oversized.message, 'a malformed reply is not an oversized one');
  assert.equal(new Set([malformed, oversized, lateFailure].map(error => `${error.code ?? error.kind}:${error.message}`)).size, 3, 'malformed, oversized and late are three distinct failures');
});

test('a removed, revoked, duplicated or changed enrollment refuses with a participant mismatch and no signature, a seller declaration alone never enrolls, a reader with no decision gives tp1_connection_unverified, and a transport failure keeps its original error', async t => {
  const w = readerWorld(t), signer = countingSigner(BUYER), binding = await w.bind(), current = w.owner.currentLocal();
  const ask = () => signSellerSessionDelegation(delegationPayload(BUYER, JOB), signer, binding, current);
  await ask();
  signer.signs = 0;
  const changed = [['removed', []], ['revoked', [enrollment(SELLER, { revoked: true })]], ['duplicated', [enrollment(SELLER), enrollment(SELLER)]],
    ['profile member', [enrollment(SELLER, { profile: { ...OWN_PROFILE, pinVersion: 'TEST-other-pin' } })]],
    ['module member', [enrollment(SELLER, { modules: { ...TESTNET_PROFILE_TP1.tuple, CORE: '9.9' } })]]];
  for (const [name, entries] of changed) {
    w.enrolled.set(SELLER, entries);
    await assert.rejects(ask(), mismatch, name);
  }
  const asked = { local: { ...current }, sessionId: JOB, participants: [BUYER, SELLER] };
  w.enrolled.set(SELLER, changed[3][1]);
  assert.equal((await w.reader(asked)).participants[1].profile.pinVersion, 'TEST-other-pin', 'an enrolled tuple that differs is returned as enrolled');
  w.enrolled.set(SELLER, []);
  w.rows.set(JOB, { ...purchaseRow(JOB), declaredProfile: { ...OWN_PROFILE }, declaredModules: { ...TESTNET_PROFILE_TP1.tuple } });
  await assert.rejects(ask(), mismatch, 'a declaration carried with the row enrolls nobody');
  assert.deepEqual((await w.reader(asked)).participants, [], 'missing evidence returns the connection decision with no participants');
  assert.equal(signer.signs, 0, 'no refused case signed');
  const reads = w.reads.enrollment;
  w.enrolled.set(SELLER, [enrollment(SELLER)]);
  await ask();
  assert.ok(w.reads.enrollment > reads, 'the enrollment is read again on every call');
  const wrongChain = readerWorld(t);
  wrongChain.node.intercept = otherChainBlock;
  await assert.rejects(wrongChain.bind(), { code: 'tp1_connection_unverified' });
  const failure = new Error('TEST-transport-failure'), failing = readerWorld(t, { fetchImpl: async () => { throw failure; } });
  await assert.rejects(failing.bind(), error => causesOf(error).includes(failure));
});

test('the client composition builds in stages with the production reader and the effect boundary: the connection read comes first, nothing effect-capable exists before the last stage, and each failed stage leaves no composition and a consumed key', async t => {
  const hold = deferred(), started = deferred(), ordered = await compositionWorld(t);
  ordered.node.intercept = () => { started.resolve(); return hold.promise; };
  const building = ordered.build().then(value => value, error => error);
  await started.promise;
  assert.equal(ordered.node.calls[0].body.params[0].message, 'getBlockByNumber', "the composition's first act is the reader's connection read");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ordered.composition, undefined, 'nothing effect-capable exists before the binding returns');
  assert.ok(ordered.key.some(byte => byte !== 0), 'the session has not been finalized, so the key is not consumed');
  assert.deepEqual(ordered.touched, [], 'the journal is untouched before finalization');
  hold.resolve();
  const composition = await building;
  assert.equal(typeof composition.effectBoundary.signPass, 'function');
  assert.ok(composition.wallet.getPublicAccount().address, 'finalized');
  assert.ok(ordered.key.every(byte => byte === 0), 'finalization consumed the key');
  const failing = [['stage one', { owner: {} }, TypeError], ['the reader', { listings: undefined }, TypeError],
    ['the binding', {}, { code: 'tp1_connection_unverified' }], ['the boundary', { stopped: undefined }, { name: 'TypeError', message: /needs stopped/ }],
    ['finalization', { key: new Uint8Array([255, 255]) }, { code: 'invalid_mnemonic' }]];
  for (const [stage, input, expected] of failing) {
    const w = await compositionWorld(t, { input });
    if (stage === 'the binding') w.node.intercept = otherChainBlock;
    await assert.rejects(w.build(), expected, stage);
    assert.equal(w.composition, undefined, `${stage}: no effect capability`);
    assert.ok(w.key.every(byte => byte === 0), `${stage}: the key is consumed`);
    assert.deepEqual([w.node.confirms.length, w.node.broadcasts.length], [0, 0]);
    assert.equal(w.owner.currentLocal().endpoint, 'https://rpc.example.invalid/', `${stage}: the host's owner stays open`);
  }
});

test('a composition whose connection is another one at the route check is refused before the key is opened', async t => {
  const w = await compositionWorld(t);
  w.owner.loseRoute();
  await assert.rejects(w.build(), error => causesOf(error).some(cause => cause.message === 'The proof connection changed'));
  assert.equal(w.composition, undefined, 'no effect capability');
  assert.ok(w.key.every(byte => byte === 0), 'the key is consumed');
  assert.deepEqual(w.touched, [], 'the journal is untouched');
  assert.deepEqual([w.node.confirms.length, w.node.broadcasts.length], [0, 0]);
});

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

test('the production reader and the composition bind the recorded TP-1 replies with their four-field block-zero error; a reply the reviewed policy refuses still refuses', async t => {
  const w = readerWorld(t);
  w.node.intercept = recordedNode();
  assert.equal((await w.bind()).profile.chainIdentity, record.chainIdentity);
  const c = await compositionWorld(t);
  c.node.intercept = recordedNode();
  assert.equal((await c.build()).binding.profile.chainIdentity, record.chainIdentity);
  // Each change and the cause the binding is refused with.
  const refused = {
    'the two-field block-zero error': [(answer, height) => { if (height === 0) { delete answer.extra; delete answer.require_reply; } }, 'malformed_observation'],
    'another block-zero error': [(answer, height) => { if (height === 0) answer.extra = 'Unknown block'; }, 'malformed_observation'],
    'another block-two hash': [(answer, height) => { if (height === 2) answer.response.hash = 'f'.repeat(64); }, 'identity_mismatch'],
  };
  for (const [label, [mutate, cause]] of Object.entries(refused)) {
    const r = readerWorld(t);
    r.node.intercept = recordedNode(mutate);
    await assert.rejects(r.bind(), error => error.code === 'unavailable' && causesOf(error).some(link => link.code === cause), label);
  }
});

test('the composed reader answers for the finalized wallet: its own claim is the session wallet and a peer comes only from the registered purchase and enrollment', async t => {
  const rows = new Map(), enrolled = new Map();
  const w = await compositionWorld(t, { input: { purchases: { findByJobId: jobId => rows.get(jobId) ?? null }, participantImplementations: { entriesFor: claim => enrolled.get(claim) ?? [] } } });
  const composition = await w.build(), address = composition.wallet.getPublicAccount().address, claim = 'did:demos:agent:' + address.slice(2);
  rows.set(JOB, purchaseRow(JOB, SELLER, claim));
  enrolled.set(SELLER, [enrollment(SELLER)]);
  const { binding } = composition;
  assert.equal(binding.profile.chainIdentity, CHAIN);
  await assertTp1Authority(binding, w.owner.currentLocal(), [claim, SELLER], JOB);
  rows.set(JOB, purchaseRow(JOB, SELLER, OTHER_BUYER));
  await assert.rejects(assertTp1Authority(binding, w.owner.currentLocal(), [claim, SELLER], JOB), mismatch, "another buyer's saved purchase");
  rows.set(JOB, purchaseRow(JOB, SELLER, claim));
  enrolled.delete(SELLER);
  await assert.rejects(assertTp1Authority(binding, w.owner.currentLocal(), [claim, SELLER], JOB), mismatch);
});
