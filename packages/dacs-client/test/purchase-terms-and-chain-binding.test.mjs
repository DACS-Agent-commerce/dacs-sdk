// A purchase pays only the terms and the chain its buyer approved, once. Prepare saves verified terms and nothing else; a changed
// Listing, an elapsed approval, another chain or a missing chain binding hands the wallet nothing; and handoffs that race share
// one payload and one nonce. The purchase service, stores, protocol, Listing verifier and chain reader are the real ones over the
// worlds in helpers/; only the node, the Directory, the seller and the clock are stand-ins.
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { contentHash } from '@kynesyslabs/dacs';
import { setPurchaseAdmission } from './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { fixtureListing, fixtureLocator, summaryFor } from './fixtures/listings.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { jsonResponse } from './helpers/public-demos-reader-node.mjs';

const standIns = installRetainedReadbackStandIns();
// The Listing verifier reads the DEM rail as disabled, so no payable Listing passes it. Here it gets the client's own rail definition
// without that mark; every check and verdict stays the verifier's.
const dacsSource = (name) => new URL(`../src/dacs/${name}.mjs`, import.meta.url).href;
const railDefined = `export * from '${dacsSource('listing')}'; import { validateListing as validate, displayRailResolution as loadRailResolution } from '${dacsSource('listing-read-only')}';
  export const validateListing = (listing, options) => validate(listing, { ...options, loadRailResolution });`;
registerHooks({ resolve: (specifier, context, next) => (context.parentURL === dacsSource('verification') && specifier === './listing.mjs'
  ? { url: `data:text/javascript,${encodeURIComponent(railDefined)}`, shortCircuit: true } : next(specifier, context)) });
const { withTransaction } = await import('../src/dacs/transfer-record.mjs');
const { retainedLaneWorld, transferContent, NOW, IDENTITY } = await import('./helpers/retained-native-lane-world.mjs');
const { compositionWorld, OFFLINE_AGREEMENT_MODE } = await import('./helpers/public-composition-world.mjs');
const { createLocalPurchaseAccount, createPurchaseChallenges, createSqlitePurchaseStore, PAID_WRITE_FEE_CEILING_OS } = await import('../src/index.mjs');
const { BLOCKS_PURCHASE, PURCHASE_STATUS_HELP, createPurchaseService, purchaseCommitment } = await import('../src/purchases.mjs');
const { createListingVerifier } = await import('../src/dacs/verification.mjs');
const { createDemosChainReader } = await import('../src/dacs/chain.mjs');

const ORIGIN = 'https://portal.example.invalid', PURPOSE = 'approve-purchase', RPC = 'https://rpc.invalid';
const OTHER_CHAIN = '9'.repeat(64), PAID = 'a1'.repeat(32), PAID_NEXT = 'b2'.repeat(32), MINUTE = 60_000;
const LISTING = { listingId: 'TEST-listing', version: 1 }, LISTING_HASH = 'e'.repeat(64);
const iso = (ms) => new Date(ms).toISOString();
const code = (expected) => (error) => error?.code === expected;
const elapsed = { code: 'invalid_state', message: 'purchase is expired' };
const count = (w, table) => w.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
const idOf = ({ operationId, token }) => ({ operationId, token });
const ofType = (w, p, type) => w.history(p).filter((event) => event.type === type);
const walletBlocked = (w) => w.coordinates.unresolvedForSender(w.wallet.address, '', BLOCKS_PURCHASE).length > 0;

// The real service over a world's own database, stores and chain, with another Listing verifier or protocol.
function serviceOver(w, { verifier, protocol, ops = w.ops }) {
  const store = createSqlitePurchaseStore(), now = () => NOW;
  return createPurchaseService({ db: w.db, ops, coordinates: w.coordinates, store, verifier, chain: w.chain, protocol, now, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
    accounts: createLocalPurchaseAccount({ db: w.db, store, wallet: w.wallet.address, now }), purposes: { APPROVE_PURCHASE: PURPOSE },
    challenges: createPurchaseChallenges({ db: w.db, store, origin: ORIGIN, purpose: PURPOSE, ttlMs: 5 * MINUTE, now }), config: { demAmountEncoding: 'os-string', publicOrigin: ORIGIN } });
}

// The chain reader over a node whose answers to the reads of blocks 0 and 1 are `blocks`; `asked` lists the blocks it was asked for.
function nodeReader(blocks) {
  const asked = [];
  const fetchImpl = async (_url, init) => {
    const { message, data } = JSON.parse(init.body).params[0];
    assert.equal(message, 'getBlockByNumber');
    asked.push(data.blockNumber);
    return jsonResponse(blocks[data.blockNumber]);
  };
  return { asked, reader: createDemosChainReader({ rpcUrl: RPC, network: 'testnet', pinnedIdentity: IDENTITY, fetchImpl }) };
}
const ok = (response) => ({ result: 200, response });
const NO_BLOCK = { result: 500, response: 'no block' };
const genesis = (fields) => ok({ number: 0, hash: IDENTITY, ...fields });
const blockOne = (fields) => ok({ number: 1, status: 'confirmed', hash: 'd'.repeat(64), content: { previousHash: IDENTITY }, ...fields });

// A buyer ready to prepare: one signed Listing in a Directory and on the chain, read by the real verifier, and a node that reports
// the pinned chain. `source` holds what the Directory, the Listing's storage program and the node answer.
async function prepareWorld(t) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const w = await compositionWorld(t, { shippedAdapters: true }), seller = createEphemeralWallet();
  const listed = fixtureListing(seller, { ...LISTING, now: NOW }), locator = fixtureLocator('TEST-listing');
  const blocks = { 0: genesis(), 1: blockOne() };
  const source = { summary: summaryFor(listed, locator, { observedAt: NOW }), detail: listed, stored: { status: 'found', data: listed, owner: seller.address } };
  w.chain.networkIdentity = nodeReader(blocks).reader.networkIdentity;
  const verifier = createListingVerifier({ now: () => NOW, chain: { readStorageProgram: async () => source.stored },
    directory: { findSummary: async () => source.summary, getListingDetail: async () => source.detail } });
  const service = serviceOver(w, { verifier, protocol: w.protocol });
  const prepare = () => service.prepare({ accountId: w.accountId, ...LISTING, seller: seller.claim, idempotencyKey: 'TEST-key', walletAddress: w.wallet.address, protocol: OFFLINE_AGREEMENT_MODE });
  return { w, seller, listed, locator, source, blocks, service, prepare };
}

test('prepare saves the exact verified terms on the pinned chain, with no approval, payment slot, nonce use or chain write', async (t) => {
  const { w, seller, listed, locator, service, prepare } = await prepareWorld(t);
  const { operation, created } = await prepare();
  const { protocol, ...terms } = w.ops.get(w.accountId, operation.id).terms;
  assert.equal(created, true);
  assert.deepEqual(terms, { profile: 'dacs-chatgpt-plugin/fixed-price-dem-purchase/v1', operation: 'purchase', network: 'testnet', rail: 'demos-native:DEM',
    domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: IDENTITY },
    buyer: { accountId: w.accountId, wallet: w.wallet.address }, seller: { claim: seller.claim, payee: seller.address },
    listing: { ...LISTING, contentHash: contentHash(listed), anchor: { kind: 'storage-program', locator } },
    price: { amount: '2.5', currency: 'DEM', amountOs: '2500000000' }, preparedAt: iso(NOW), approvalExpiresAt: iso(NOW + 30 * MINUTE) });
  assert.equal(operation.termsHash, contentHash({ ...terms, protocol }), 'the hash covers every saved term');
  assert.equal(operation.status, 'agreement_pending');
  const { approval, coordinates } = service.status(w.accountId, operation.id, w.ops.handoffTokenFor(operation.id));
  assert.deepEqual({ approval, coordinates }, { approval: null, coordinates: null });
  for (const table of ['approvals', 'challenges', 'write_coordinates', 'wallet_nonce_consumptions']) assert.equal(count(w, table), 0, table);
  assert.deepEqual([w.chain.broadcasts, w.native.writes, walletBlocked(w)], [0, [], false]);
});

test('prepare refuses a Listing that was altered or cannot be verified, naming the failed check, and saves no purchase', async (t) => {
  const { w, seller, listed, source, prepare } = await prepareWorld(t);
  const forged = { ...listed, pricing: { kind: 'fixed', price: { amount: '9.5', currency: 'DEM' } } };
  const cases = [
    ['price changed after signing, in the Directory and on the chain alike', { summary: summaryFor(forged, source.summary.anchor.locator, { observedAt: NOW }), detail: forged, stored: { ...source.stored, data: forged } }, ['standard-reader-verified']],
    ['the chain holds another signed price than the Directory shows', { stored: { ...source.stored, data: fixtureListing(seller, { ...LISTING, now: NOW, price: '9.5' }) } }, ['chain-readback-equals-directory-detail']],
    ['the anchor belongs to another key', { stored: { ...source.stored, owner: w.wallet.address } }, ['chain-anchor-owner-is-seller']],
    ['the catalog observation is too old', { summary: { ...source.summary, catalogObservedAt: NOW - 25 * 60 * MINUTE } }, ['catalog-observation-fresh', 'standard-reader-verified']],
    ['the chain does not return the Listing', { stored: { status: 'indeterminate' } }, ['chain-anchor-present', 'chain-readback-equals-directory-detail', 'chain-anchor-owner-is-seller']],
    ['the Directory does not list it', { summary: null }, ['directory-summary']],
  ];
  const good = { ...source }, before = w.rows();
  for (const [name, change, failed] of cases) {
    Object.assign(source, good, change);
    await assert.rejects(prepare(), (error) => {
      assert.equal(error.code, 'listing_not_transactable', name);
      assert.deepEqual(error.details.checks.filter((check) => !check.ok).map((check) => check.name), failed, name);
      return true;
    }, name);
    assert.equal(w.rows(), before, name);
  }
  Object.assign(source, good);
  assert.equal((await prepare()).created, true, 'the unaltered Listing is prepared');
});

test('prepare refuses an unpinned network, another chain and a node without a chain identity, and saves no purchase', async (t) => {
  const { w, blocks, prepare } = await prepareWorld(t);
  const before = w.rows();
  const cases = [
    ['no pinned identity', () => { w.chain.pinnedIdentity = null; }, 'network_identity_unpinned', { network: 'testnet' }],
    ['another chain', () => { blocks[0] = genesis({ hash: OTHER_CHAIN }); }, 'network_identity_mismatch', { network: 'testnet', pinned: IDENTITY, observed: OTHER_CHAIN }],
    ['no chain identity', () => { blocks[0] = blocks[1] = NO_BLOCK; }, 'network_identity_unverified', undefined],
  ];
  for (const [name, arrange, expected, details] of cases) {
    arrange();
    await assert.rejects(prepare(), (error) => { assert.deepEqual([error.code, error.details], [expected, details], name); return true; }, name);
    assert.equal(w.rows(), before, name);
    w.chain.pinnedIdentity = IDENTITY;
    Object.assign(blocks, { 0: genesis(), 1: blockOne() });
  }
  assert.equal((await prepare()).created, true, 'the pinned chain is prepared');
});

test('the chain identity is the block 0 hash, else the predecessor of a confirmed block 1, and every other node answer is refused', async () => {
  const identified = [
    ['block 0', genesis(), NO_BLOCK, [0]], ['block 0 without a number', genesis({ number: undefined }), NO_BLOCK, [0]],
    ['block 0 with a prefixed upper-case hash', genesis({ hash: `0x${IDENTITY.toUpperCase()}` }), NO_BLOCK, [0]],
    ...[['an error', NO_BLOCK], ['no block', ok(null)], ['a list', ok([])], ['another block', genesis({ number: 3, hash: OTHER_CHAIN })], ['another block id', genesis({ number: undefined, id: 3, hash: OTHER_CHAIN })],
      ['a text number', genesis({ number: '0', hash: OTHER_CHAIN })], ['a short hash', genesis({ hash: OTHER_CHAIN.slice(1) })], ['no hash', genesis({ hash: undefined })],
      ['a failed result', { ...genesis({ hash: OTHER_CHAIN }), result: 400 }]].map(([name, answer]) => [`block 1 after ${name} for block 0`, answer, blockOne(), [0, 1]]),
  ];
  for (const [name, zero, one, blocks] of identified) {
    const { reader, asked } = nodeReader([zero, one]);
    assert.deepEqual(await reader.networkIdentity(), { mode: 'public-chain-read', identity: IDENTITY }, name);
    assert.deepEqual(asked, blocks, name);
  }
  const refused = [['an error', NO_BLOCK], ['no block', ok(null)], ['another block', blockOne({ number: 2 })], ['a text number', blockOne({ number: '1' })], ['no number', blockOne({ number: undefined })],
    ['an unconfirmed block', blockOne({ status: 'pending' })], ['no block hash', blockOne({ hash: undefined })], ['a blank block hash', blockOne({ hash: ' ' })], ['no content', blockOne({ content: null })],
    ['no predecessor', blockOne({ content: {} })], ['a short predecessor', blockOne({ content: { previousHash: IDENTITY.slice(1) } })], ['a list as predecessor', blockOne({ content: { previousHash: [IDENTITY] } })],
    ['a failed result', { ...blockOne(), result: 400 }]];
  for (const [name, one] of refused) {
    await assert.rejects(nodeReader([NO_BLOCK, one]).reader.networkIdentity(), { kind: 'invalid', message: /no genesis chain identity/ }, name);
  }
});

const challengeFor = (w, p, service = w.service) => service.issueApprovalChallenge({ ...idOf(p), address: w.wallet.address });
// The buyer's genuine signature over the purchase's own approval text.
async function signedApproval(w, p, service) {
  const { challengeId, message } = await challengeFor(w, p, service);
  return { ...idOf(p), challengeId, signature: w.wallet.signHex(message) };
}
// A purchase the buyer approved while the node could not answer the nonce read, so nothing was handed out yet.
async function approvedPurchase(w, key) {
  const p = await w.seedCommitted(key), approval = await signedApproval(w, p), read = w.chain.getAddressNonce;
  w.chain.getAddressNonce = async () => { throw new Error('TEST-node-down'); };
  await assert.rejects(w.service.approve(approval), /TEST-node-down/);
  w.chain.getAddressNonce = read;
  assert.deepEqual([w.operation(p).status, count(w, 'approvals'), w.coordinates.get(p.operationId)], ['approved', 1, null]);
  return p;
}
// The node reports `hash` as the included transfer of the purchase's saved payment.
function paymentLands(w, p, hash) {
  const coords = w.coordinates.get(p.operationId);
  const body = { hash, status: 'confirmed', blockNumber: 7, content: transferContent(coords) };
  const observation = withTransaction({ status: 'included', execution: 'executed', nonce: coords.expectedNonce,
    txHash: hash, payer: coords.from, payee: coords.target, amountOs: coords.amountOs, blockNumber: 7 }, body);
  w.node.answer(hash, { observation, body });
}
// The verifier's answer for the Listing a handed-off purchase of the lane world was prepared from.
const listingAnswer = (w) => ({ transactable: true, payee: w.seller.address, price: { amount: '2.5', amountOs: '2500000000' }, contentHash: LISTING_HASH, checks: [], evidence: { chainMode: 'public-chain-read' } });
const verify = (w, p, txHash) => w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, ...(txHash ? { txHash } : {}) });

test('a stop during the network identity read keeps the purchase pending for a fresh approval check', async (t) => {
  const w = await retainedLaneWorld(t, standIns), p = await w.seedCommitted('TEST-stop-network');
  const identity = w.chain.networkIdentity, before = w.history(p).length;
  w.chain.networkIdentity = async () => {
    w.stop = true;
    return { identity: OTHER_CHAIN, mode: 'public-chain-read' };
  };
  await assert.rejects(challengeFor(w, p), { code: 'writes_stopped' });
  assert.equal(w.operation(p).status, 'awaiting_approval');
  assert.deepEqual(w.history(p).slice(before).map(event => event.type), ['seller_suspended']);
  w.chain.networkIdentity = identity;
  w.stop = false;
  assert.ok((await challengeFor(w, p)).challengeId);
});

for (const [name, change] of [['content', { contentHash: 'd'.repeat(64) }], ['price', { price: { amount: '9.5', amountOs: '9500000000' } }],
  ['payee', { payee: `0x${'5'.repeat(64)}` }]]) {
  test(`a Listing whose ${name} changed after the buyer signed hands the wallet nothing, ends the purchase and leaves the wallet free`, async (t) => {
    const w = await retainedLaneWorld(t, standIns), p = await w.seedCommitted('TEST-changed');
    let current = listingAnswer(w);
    const service = serviceOver(w, { verifier: { verify: async () => current }, protocol: w.compose({ withStop: false }).protocol });
    const approval = await signedApproval(w, p, service);
    current = { ...current, ...change };
    const { operation, payload } = await service.approve(approval);
    assert.deepEqual([payload, operation.status, w.operation(p).status], [null, 'terms_changed', 'terms_changed']);
    assert.deepEqual([count(w, 'approvals'), w.coordinates.get(p.operationId), ofType(w, p, 'payment_handoff').length], [1, null, 0], 'the approval was real and nothing was handed over');
    await assert.rejects(service.prepareHandoff(idOf(p)), { code: 'invalid_state', message: 'purchase is terms_changed' });
    assert.deepEqual([w.sends(), walletBlocked(w)], [0, false]);
  });
}

test('without the protocol reader, delegated approval checks the purchase status and records expiry', async (t) => {
  const w = await retainedLaneWorld(t, standIns);
  const wrapped = { ...w.compose({ withStop: false }).protocol };
  for (const protocol of [null, wrapped]) {
    const service = w.serviceWith(protocol, { withStop: false });
    const key = protocol ? 'TEST-wrapped' : 'TEST-absent';
    const p = await w.seedCommitted(key);
    w.db.prepare(`UPDATE operations SET terms = json_set(terms, '$.protocol.sellerTransport', json('{"delegation":{}}')) WHERE id = ?`).run(p.operationId);
    for (const status of Object.keys(PURCHASE_STATUS_HELP)) {
      w.db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, p.operationId);
      const refusal = status === 'awaiting_approval'
        ? { code: 'approval_scope_changed', message: 'this purchase was approved under other values than this program has, or it was saved without them, so no payment was started; nothing was signed or sent. Cancel it and prepare a new purchase' }
        : { code: 'invalid_state', message: `purchase is ${status}` };
      await assert.rejects(service.approve(idOf(p)), refusal, `${key} ${status}`);
      assert.equal(w.operation(p).status, status, key);
    }
    w.db.prepare("UPDATE operations SET status = 'awaiting_approval', expires_at = ? WHERE id = ?").run(iso(NOW), p.operationId);
    await assert.rejects(service.approve(idOf(p)), elapsed, key);
    assert.equal(w.operation(p).status, 'expired', key);
  }
  assert.deepEqual([count(w, 'approvals'), w.sends()], [0, 0]);
});

test('after restart the service checks the saved terms under the write lock and accepts one approval without delegation', async (t) => {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true }), p = await w.seedCommitted('TEST-payment-approval');
  const approval = await signedApproval(w, p);
  await w.restart();
  const writer = new DatabaseSync(w.db.location());
  t.after(() => writer.close());
  const change = writer.prepare(`UPDATE operations SET terms = json_set(terms, '$.protocol.sellerTransport', json('{"delegation":{}}')) WHERE id = ?`);
  const original = w.operation(p).terms, unused = w.table('challenges');
  change.run(p.operationId);
  await assert.rejects(w.service.approve(approval), { code: 'approval_scope_changed' });
  assert.equal(w.table('challenges'), unused);
  assert.deepEqual([w.operation(p).status, count(w, 'approvals')], ['awaiting_approval', 0]);
  writer.prepare('UPDATE operations SET terms = ? WHERE id = ?').run(JSON.stringify(original), p.operationId);

  // Try the same edit from a second connection as the approval reads the saved delegation.
  let checked = false;
  const ops = { ...w.ops, getByHandoff(...args) {
    const row = w.ops.getByHandoff(...args);
    if (row.status === 'awaiting_approval') {
      const protocol = row.terms.protocol;
      row.terms.protocol = { ...protocol, get sellerTransport() {
        const saved = protocol.sellerTransport;
        assert.throws(() => change.run(p.operationId), { errcode: 5 }); // SQLITE_BUSY
        checked = true;
        return saved;
      } };
    }
    return row;
  } };
  const service = serviceOver(w, { ops, verifier: w.verifier, protocol: w.compose({ withStop: false }).protocol });
  const { operation, payload } = await service.approve(approval);
  assert.equal(checked, true);
  assert.deepEqual(w.operation(p).terms, original);
  assert.equal(operation.status, 'payment_handoff');
  assert.ok(payload);
  await assert.rejects(w.service.approve(approval), { code: 'invalid_state' });
  assert.deepEqual([count(w, 'approvals'), ofType(w, p, 'payment_handoff').length], [1, 1]);
});

test('status gives an approval link only while its stored lifetime lets the portal accept it', async (t) => {
  const w = await retainedLaneWorld(t, standIns);
  const p = await w.seedCommitted('TEST-link');
  const read = () => w.service.status(w.accountId, p.operationId, p.token);
  const lifetime = (value) => w.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(value, p.operationId);
  const { handoff_expires_at: stored } = w.db.prepare('SELECT handoff_expires_at FROM operations WHERE id = ?').get(p.operationId);
  lifetime(iso(NOW + 60_000));
  assert.match(read().approvalUrl, new RegExp(`/portal/purchase/${p.operationId}#t=`));
  // The owner's own read needs no lifetime, so only the link goes.
  for (const value of [null, '', 'TEST-malformed-time', iso(NOW)]) {
    lifetime(value);
    const { approvalUrl, operation } = read();
    assert.deepEqual([approvalUrl, operation.id], [null, p.operationId], String(value));
  }
  lifetime(stored);
});

test('a repeated prepare gives an approval link only while its stored lifetime lets the portal accept it', async (t) => {
  const { w, prepare } = await prepareWorld(t);
  const { operation: { id } } = await prepare();
  // The link is given only once the purchase waits for its approval.
  w.db.prepare("UPDATE operations SET status = 'awaiting_approval' WHERE id = ?").run(id);
  const lifetime = (value) => w.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(value, id);
  lifetime(iso(NOW + 60_000));
  assert.match((await prepare()).approvalUrl, new RegExp(`/portal/purchase/${id}#t=`));
  for (const value of [null, '', 'TEST-malformed-time', iso(NOW)]) {
    lifetime(value);
    const { approvalUrl, operation, created } = await prepare();
    assert.deepEqual([approvalUrl, operation.id, created], [null, id, false], String(value));
  }
});

test('from the end of the approval window no challenge is issued, a signature given in time approves nothing, and a read shows expired without saving it', async (t) => {
  const w = await retainedLaneWorld(t, standIns);
  const late = await w.seedCommitted('TEST-late', { expiresAt: iso(NOW) }), before = w.rows();
  const read = w.service.status(w.accountId, late.operationId, late.token);
  assert.deepEqual([read.operation.status, read.approvalUrl], ['expired', null]);
  assert.equal(w.rows(), before, 'the read saved nothing');
  await assert.rejects(challengeFor(w, late), elapsed);
  assert.deepEqual([count(w, 'challenges'), w.operation(late).status], [0, 'expired']);
  const end = NOW + 7 * MINUTE, open = await w.seedCommitted('TEST-open', { expiresAt: iso(end) }), approval = await signedApproval(w, open);
  t.mock.method(Date, 'now', () => end);
  await assert.rejects(w.service.approve(approval), elapsed);
  assert.deepEqual([count(w, 'approvals'), w.coordinates.get(open.operationId), w.operation(open).status, walletBlocked(w)], [0, null, 'expired', false]);
});

// The service without the payer lock around a handoff, so that only its own checks decide.
const withoutPayerLock = (w) => serviceOver(w, { verifier: { verify: async () => listingAnswer(w) },
  protocol: { ...w.compose({ withStop: false }).protocol, withNativePaymentLane: (_operation, work) => work() } });

for (const [name, readbacks, servicesFor] of [['', 2, (w) => [w.service, w.compose().service, w.compose().service]],
  [' even when the payer lock does not hold them apart', 0, (w) => [withoutPayerLock(w), withoutPayerLock(w), withoutPayerLock(w)]]]) {
  test(`handoffs of one approved purchase that run at once give out one payload and save one nonce${name}`, async (t) => {
    const w = await retainedLaneWorld(t, standIns), p = await approvedPurchase(w, 'TEST-race'), services = servicesFor(w);
    const answers = await Promise.all(services.map((service) => service.prepareHandoff(idOf(p))));
    const given = answers.filter(({ payload }) => payload !== null), saved = w.coordinates.get(p.operationId);
    assert.equal(given.length, 1, 'one caller got a payload');
    assert.deepEqual(given[0].payload, saved.payload, 'the payload given out is the saved one');
    assert.deepEqual([given[0].payload.content.nonce, saved.nonceFence, saved.expectedNonce], [p.createNonce + 1, p.createNonce, p.createNonce + 1]);
    assert.deepEqual([count(w, 'write_coordinates'), ofType(w, p, 'payment_handoff').length, ofType(w, p, 'handoff_readback_only').length], [1, 1, readbacks]);
    for (const service of services) assert.equal((await service.prepareHandoff(idOf(p))).payload, null, 'a later handoff gets no payload');
    assert.deepEqual([w.coordinates.get(p.operationId), w.operation(p).status, w.sends(), walletBlocked(w)], [saved, 'payment_handoff', 0, true]);
  });
}

// Ways a purchase stops being on the chain the service reads; each returns its undo.
const setDomain = (w, p, domain) => w.db.prepare('UPDATE operations SET terms = ? WHERE id = ?').run(JSON.stringify({ ...w.operation(p).terms, domain }), p.operationId);
const DETACHED = [
  ['the node reports another chain', (w) => { w.observedIdentity = OTHER_CHAIN; return () => { w.observedIdentity = IDENTITY; }; }],
  ['the node and the pin moved to another chain', (w) => { w.observedIdentity = w.chain.pinnedIdentity = OTHER_CHAIN; return () => { w.observedIdentity = w.chain.pinnedIdentity = IDENTITY; }; }],
  ['the purchase was stored without a chain', (w, p) => { const { domain } = w.operation(p).terms; setDomain(w, p, undefined); return () => setDomain(w, p, domain); }],
];
const mismatch = code('network_identity_mismatch');
const STEPS = [
  ['the approval text is not issued', (w) => w.seedCommitted('TEST-detached'), async (w, p) => {
    await assert.rejects(challengeFor(w, p), mismatch);
    assert.deepEqual([count(w, 'challenges'), w.operation(p).status, walletBlocked(w)], [0, 'terms_changed', false]);
  }],
  ['an approved payment is not handed out', (w) => approvedPurchase(w, 'TEST-detached'), async (w, p) => {
    // Without the payer lock the service's own check decides on a purchase that was stored without a chain.
    const service = w.operation(p).terms.domain ? w.service : withoutPayerLock(w);
    const { payload, operation } = await service.prepareHandoff(idOf(p));
    assert.deepEqual([payload, operation.status], [null, 'terms_changed']);
    assert.deepEqual([w.coordinates.get(p.operationId), ofType(w, p, 'payment_handoff').length, walletBlocked(w)], [null, 0, false]);
  }],
  ['the one-time wallet guard is not issued', (w) => w.handOff('TEST-detached'), async (w, p) => {
    const before = w.rows();
    await assert.rejects(w.service.nativePaymentLane({ ...idOf(p), key: p.key }), mismatch);
    assert.deepEqual([w.rows() === before, ofType(w, p, 'protocol_native_wallet_guard_issued').length], [true, 0]);
  }],
  ['a moved nonce says nothing about the handed-out payment', (w) => w.handOff('TEST-detached'), async (w, p) => {
    w.chainNonce += 1;
    const before = w.rows(), { verification } = await verify(w, p);
    assert.equal(verification.outcome, 'network_identity_mismatch');
    assert.deepEqual([w.rows() === before, walletBlocked(w)], [true, true]);
  }],
  ['cancel does not free the wallet', (w) => w.handOff('TEST-detached'), async (w, p) => {
    const before = w.rows(), writes = w.native.writes.length;
    await assert.rejects(w.service.cancel({ accountId: w.accountId, operationId: p.operationId }), mismatch);
    assert.deepEqual([w.rows() === before, w.native.writes.length, walletBlocked(w)], [true, writes, true]);
  }],
  ['a reported transfer does not count as paid until the chain is the bound one again', (w) => w.issue('TEST-detached'), async (w, p, attach) => {
    paymentLands(w, p, PAID);
    for (const report of [() => w.reportPortal(p, PAID), () => verify(w, p, PAID)]) {
      assert.equal((await report()).verification.outcome, 'network_identity_mismatch');
      const { verifiedAt, reportedTxHash } = w.coordinates.get(p.operationId);
      assert.deepEqual([w.operation(p).status, verifiedAt, reportedTxHash, count(w, 'wallet_nonce_consumptions'), walletBlocked(w)], ['broadcast_reported', null, PAID, 0, true]);
    }
    attach();
    assert.equal((await verify(w, p)).operation.status, 'settled_verified');
  }],
];
for (const [state, detach] of DETACHED) {
  for (const [name, start, step] of STEPS) {
    test(`when ${state}, ${name}`, async (t) => {
      const w = await retainedLaneWorld(t, standIns), p = await start(w);
      await step(w, p, detach(w, p));
      assert.equal(w.sends(), 0);
    });
  }
}

test('the approval text names its own purchase commitment, and a signature for one purchase does not approve another with the same terms', async (t) => {
  const w = await retainedLaneWorld(t, standIns), first = await w.seedCommitted('TEST-first'), second = await w.seedCommitted('TEST-second');
  const { challengeId, message } = await challengeFor(w, first), operation = w.operation(first), commitment = purchaseCommitment(operation);
  for (const value of [commitment, operation.id, operation.termsHash, IDENTITY, w.seller.address, '2500000000']) assert.ok(message.includes(value), value);
  assert.notEqual(purchaseCommitment({ ...w.operation(second), termsHash: operation.termsHash }), commitment, 'the same terms in another purchase have another commitment');
  await assert.rejects(w.service.approve({ ...idOf(second), challengeId, signature: w.wallet.signHex(message) }), code('binding_mismatch'));
  assert.deepEqual([count(w, 'approvals'), w.operation(second).status, w.coordinates.get(second.operationId)], [0, 'awaiting_approval', null]);
});

test('a transfer that paid one purchase is not accepted for the next one with the same terms, which is paid only by its own transfer', async (t) => {
  const w = await retainedLaneWorld(t, standIns), first = await w.issue('TEST-first');
  paymentLands(w, first, PAID);
  assert.equal((await verify(w, first, PAID)).operation.status, 'settled_verified');
  const second = await w.issue('TEST-second', { createNonce: first.expectedNonce + 1 }, first);
  for (const claim of [() => w.reportPortal(second, PAID), () => verify(w, second, PAID)]) {
    const { verification } = await claim(), { verifiedAt, reportedTxHash } = w.coordinates.get(second.operationId);
    assert.deepEqual([verification.outcome, w.operation(second).status, verifiedAt, reportedTxHash, walletBlocked(w)], ['pointer_rejected', 'payment_uncertain', null, null, true]);
  }
  assert.equal(count(w, 'wallet_nonce_consumptions'), 1, 'only the first payment used a nonce');
  paymentLands(w, second, PAID_NEXT);
  assert.equal((await verify(w, second, PAID_NEXT)).operation.status, 'settled_verified');
  assert.deepEqual([w.coordinates.get(first.operationId).reportedTxHash, w.coordinates.get(second.operationId).reportedTxHash, w.sends(), walletBlocked(w)], [PAID, PAID_NEXT, 0, false]);
});
