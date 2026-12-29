// The passive read of a purchase's own Agreement CREATE: `verified` only for the exact signed CREATE this purchase claimed, executed and
// included; every doubt is `unavailable`, and nothing is signed, sent or saved. The purchase store and the wallet journal are real SQLite
// files. One run of the wallet leaves a copy of both files at each point where the process can stop (helpers/agreement-create-world.mjs),
// and the tests open those copies. Changed purchase rows are rolled back; changed journal rows replace what the journal reads back.
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { withTransaction } from '../src/dacs/transfer-record.mjs';
import { agreementCreateWorld } from './helpers/agreement-create-world.mjs';
import { loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';
import { nodeTransactionAnswer, unprovedReferenceBlocks } from '../../../test/helpers/node-transaction-answer.mjs';

const { setPurchaseAdmission } = await loadAdmissionDouble();
const { createPurchaseService, verifyDealPassive, OperationError } = await import('../src/index.mjs');
const { bindHostStop } = await import('../src/host-stop.mjs');
const { createDemosSr2WalletBridge, createPathOf, readClaimedAgreementCreate } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');

const IDENTITY = 'f'.repeat(64), NONCE = 7, CLAIMED = 'protocol_wallet_anchor_claimed', LIMIT = 46_999_999_999n, GAS = 1_000_000_000n;
const BEFORE_INCLUSION = ['intent', 'claim', 'handoff', 'signed'], MAY_BE_SENT = ['confirm-started', 'lane-record', 'broadcast', 'accepted', 'agreement'];
const READS = ['getBlockByNumber', 'getNetworkInfo', 'getTransactionStatus', 'getTxByHash', 'searchStoragePrograms', 'storage-program'];
const ADMISSION = { binding: {}, currentLocal: () => ({}) };
const sha = (value) => createHash('sha256').update(value).digest('hex');
const isPlan = (key) => key.startsWith('sr2/adapter/'), isSigned = (key) => key.startsWith('eb/') && key.endsWith('/signed');
const signedBytes = (record) => JSON.parse(Buffer.from(record.bytes, 'base64').toString('utf8'));
const quiet = () => new Promise((resolve) => setTimeout(resolve, 60));

const cleanups = [];
let world, opened;
after(() => { for (const clean of cleanups) clean(); });
beforeEach(() => setPurchaseAdmission('testnet-tp1'));

// One purchase whose CREATE went all the way, with an image of both files at every point.
async function run() {
  const w = agreementCreateWorld({ after: (clean) => cleanups.push(clean) }), id = w.purchase(), images = {};
  const keep = (point) => { images[point] = w.image(); };
  Object.assign(w, { id, images, at: keep });
  w.host.answer = () => { keep('intent'); return true; };
  w.onPut = (key, value) => { if (isPlan(key) && value.stage === 'handoff-issued') keep('claim'); };
  await w.submit(id);
  keep('agreement');
  assert.deepEqual(Object.keys(images), [...BEFORE_INCLUSION, ...MAY_BE_SENT]);
  Object.assign(w, { at: undefined, onPut: undefined, sent: w.node.created[0], bridgeFor: () => assert.fail('the read builds no wallet bridge') });
  return w;
}
// The world as a process that stopped at `point` left it, with the node, the chain and the journal as the run left them.
async function stoppedAt(point = 'agreement') {
  world ??= await run();
  if (opened !== point) { world.reopen(world.images[point]); opened = point; }
  world.rows = undefined;
  Object.assign(world.node, { created: [world.sent], hidden: false, status: 'confirmed', listed: true, before: undefined });
  return world;
}

const verified = (w, hash = w.sent.hash, operationId = w.id) => ({ status: 'verified', stage: 'anchor', operationId, evidence: { txHash: hash, nonce: NONCE, chainIdentity: IDENTITY } });
const unavailable = (w, operationId = w.id) => ({ status: 'unavailable', stage: 'anchor', operationId });

// Every saved row of both files, except the count the journal's lock moves on.
function savedRows(w) {
  const journal = new DatabaseSync(join(w.directory, 'journal.sqlite'), { readOnly: true });
  const dump = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(({ name }) => [name, db.prepare(`SELECT * FROM ${name}`).all().filter((row) => row.key !== 'fence')]);
  try { return JSON.stringify([dump(w.db), dump(journal)]); } finally { journal.close(); }
}
// Asks for the anchor. Every ask also proves that the read saved, signed and sent nothing and took only the source's read lock.
async function ask(w, { id = w.id, service = w.service, ...extra } = {}) {
  const effects = () => [w.wallet.requests, w.node.broadcasts, w.host.questions, w.sellerCalls], rows = savedRows(w), before = effects();
  w.locks.length = 0; w.node.calls.length = 0;
  const answer = await service.verifyDealPassive({ accountId: w.accountId, operationId: id, stage: 'anchor', ...extra });
  // An aborted read answers at once; its lock row goes when the read under it ends.
  for (let tries = 0; tries < 50 && w.journal.inspectLocks().some(({ key }) => key.startsWith('devnet/source-read/')); tries += 1) await quiet();
  assert.ok(savedRows(w) === rows, 'the read changed a saved row');
  assert.deepEqual(effects(), before, 'the read asked the wallet, the host or the seller');
  assert.deepEqual([w.node.calls.filter((name) => !READS.includes(name)), w.locks.filter((key) => !key.startsWith('devnet/source-read/'))], [[], []]);
  return answer;
}
// Asks over purchase rows as `change` leaves them, then puts them back.
async function over(w, change, options) {
  w.db.exec('BEGIN');
  try { change(); return await ask(w, options); } finally { w.db.exec('ROLLBACK'); }
}
function editRow(w, edit, id = w.id) {
  const saved = w.db.prepare('SELECT terms, state FROM operations WHERE id = ?').get(id), terms = JSON.parse(saved.terms), state = JSON.parse(saved.state);
  edit({ terms, protocol: state.protocol });
  w.db.prepare('UPDATE operations SET terms = ?, state = ? WHERE id = ?').run(JSON.stringify(terms), JSON.stringify(state), id);
}
const editClaim = (w, edit, id = w.id) => w.db.prepare('UPDATE operation_events SET data = ? WHERE operation_id = ? AND type = ?').run(JSON.stringify(edit(w.events(id, CLAIMED)[0])), id, CLAIMED);
// Reads the journal back with each row `change(key, value)` answers for replaced by the rows it gives.
const journalAs = (w, change) => { w.rows = (rows) => rows.flatMap(([key, value]) => change(key, structuredClone(value)) ?? [[key, value]]); };
const planAs = (w, edit) => journalAs(w, (key, plan) => { if (isPlan(key)) { edit(plan); return [[key, plan]]; } return undefined; });
// The history row of the signed bytes `text`, in the form of the wallet's own `record`.
const historyRow = (record, text) => [`eb/${encodeURIComponent(record.lane)}/${sha(text)}/p1/signed`, { ...record, artifactHash: sha(text), bytes: Buffer.from(text).toString('base64') }];
// Another CREATE than the one sent: signed, in the wallet's history instead of it, and included by the node. Each record of the wallet's
// pass names the artifact, so the ones after the signed bytes follow it.
function signedInstead(w, options, plan = () => {}) {
  const other = w.signCreate(w.sent.content, options), text = JSON.stringify(other);
  journalAs(w, (key, value) => {
    if (isPlan(key)) { plan(value); return [[key, value]]; }
    if (isSigned(key)) return [historyRow(value, text)];
    return key.startsWith('eb/') ? [[key.replace(value.artifactHash, sha(text)), { ...value, artifactHash: sha(text) }]] : undefined;
  });
  w.node.created = [other];
  return other;
}
const later = (content) => { content.timestamp += 1; };

test('the anchor is verified after a restart from every stop that let the signed CREATE out', async () => {
  for (const point of MAY_BE_SENT) {
    const w = await stoppedAt(point), history = (await w.journal.entries()).filter(([key]) => isSigned(key)).map(([, record]) => signedBytes(record).hash);
    const service = createPurchaseService({ ...w.options, admission: ADMISSION });
    const answers = [await ask(w), await verifyDealPassive({ service, accountId: w.accountId, operationId: w.id, stage: 'anchor' })];
    assert.deepEqual(answers, [verified(w, history[0]), verified(w, history[0])], point);
    assert.match(answers[0].evidence.txHash, /^[0-9a-f]{64}$/);
    assert.ok(answers.every((answer) => Object.isFrozen(answer) && Object.isFrozen(answer.evidence)), point);
  }
  // A later purchase status and a wallet record that is already read back change nothing.
  const w = await stoppedAt();
  for (const status of ['broadcast_reported', 'settled_verified']) {
    assert.deepEqual(await over(w, () => w.db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, w.id)), verified(w), status);
  }
  journalAs(w, (key, value) => (key.startsWith('devnet/native-') ? [[key, { ...value, stage: 'observed' }]] : undefined));
  assert.deepEqual(await ask(w), verified(w), 'observed');
});

test('the anchor is unavailable from every stop before the signed CREATE is included', async () => {
  for (const point of BEFORE_INCLUSION) {
    const w = await stoppedAt(point), { chain } = w.options, { networkIdentity } = chain;
    let identityReads = 0;
    chain.networkIdentity = (...args) => { identityReads += 1; return networkIdentity(...args); };
    w.node.hidden = true;
    assert.deepEqual(await ask(w), unavailable(w), point);
    assert.equal(w.node.calls.length > 0, point === 'signed', `${point}: ${w.node.calls}`);
    assert.equal(identityReads, 0, point);
    assert.equal(w.events(w.id, CLAIMED).length, point === 'intent' ? 0 : 1, point);
  }
});

test('the wallet history record of a real CREATE is the one the anchor reads', async (t) => {
  const { finalizedWorld } = await import('./helpers/finalized-node-world.mjs'), { agreementRequest } = await import('./helpers/tp1-node-fixture.mjs');
  const real = await finalizedWorld(t);
  await real.build();
  const [raw] = (await agreementRequest(real, { complete: true })).params, source = real.session.transport, address = real.session.wallet.getPublicAccount().address, claims = [];
  const config = { rpcUrl: source.pins.endpoint, network: source.pins.network, journal: real.journal, sourceCapability: source };
  const intent = { logicalAddress: raw.logicalAddress, artifact: raw.transaction.content.data[1].data, writer: raw.owner, artifactKind: 'Agreement', jobId: raw.jobId, receiptContentHash: raw.contentHash };
  const bridge = createDemosSr2WalletBridge({ ...config, walletFactory: (options) => ({ ...real.session.walletFactory(options), enforcesFeeCeiling: true }), fetchImpl: real.node.fetch, now: real.clock.now });
  const sent = await createPathOf(bridge).anchor(intent, (create) => claims.push(create), String(LIMIT));
  assert.equal(sent.status, 'native-read-visible', JSON.stringify(sent));
  const w = await stoppedAt(), form = (record, pins, owner) => ({ lane: record.lane === nativeWalletLaneKey(pins, owner), kind: record.kind, pin: record.pinVersion === pins.pinVersion, state: record.state, pass: record.passId,
    hash: sha(Buffer.from(record.bytes, 'base64')) === record.artifactHash, members: Object.keys(signedBytes(record).content).filter((name) => name !== 'reference_block').sort(),
    edits: signedBytes(record).content.gcr_edits.map((edit) => [edit.type, edit.operation, Object.keys(edit).sort()]) });
  // A real session also keeps the signature of its own connection message, in a lane of its own.
  const signed = (records) => records.filter(([key, { kind }]) => isSigned(key) && kind !== 'signature').map(([, record]) => record), [record, ...passes] = signed(await real.journal.entries());
  assert.deepEqual(passes.map(({ passId, artifactHash }) => [passId, artifactHash]), [['p2', record.artifactHash]], 'two passes over the same bytes');
  assert.deepEqual(form(record, source.pins, address), form(signed(await w.journal.entries())[0], w.source.pins, w.buyer.address));
  assert.deepEqual(await readClaimedAgreementCreate(config, intent, claims[0], { now: real.clock.now }), { txHash: signedBytes(record).hash, nonce: claims[0].nonce });
});

test("another account, another purchase and another purchase's claim never verify", async (t) => {
  const w = agreementCreateWorld(t), first = w.purchase(), second = w.purchase();
  for (const id of [first, second]) await w.submit(id);
  const [one, two] = w.node.created, answer = (id, { hash, content }) => ({ ...verified(w, hash, id), evidence: { txHash: hash, nonce: content.nonce, chainIdentity: IDENTITY } });
  w.bridgeFor = () => assert.fail('the read builds no wallet bridge');
  assert.deepEqual([await ask(w, { id: first }), await ask(w, { id: second })], [answer(first, one), answer(second, two)]);
  assert.notEqual(one.hash, two.hash);
  await assert.rejects(ask(w, { id: first, accountId: `local:${w.seller.address}` }), (error) => error instanceof OperationError && error.code === 'not_found');
  // Without the saved Agreement no saved receipt names the transaction either.
  const unread = (claimOf) => over(w, () => { editRow(w, ({ protocol }) => { delete protocol.agreement; }, second); editClaim(w, () => w.events(claimOf, CLAIMED)[0], second); }, { id: second });
  assert.deepEqual([await unread(second), await unread(first)], [answer(second, two), unavailable(w, second)]);
});

test("the anchor is bound to the purchase's Agreement hash and terms", async () => {
  const w = await stoppedAt();
  const changes = { nothing: () => {}, 'planned hash': ({ protocol }) => { protocol.planned.plan.agreementHash = 'd'.repeat(64); }, payee: ({ terms }) => { terms.seller.payee = w.buyer.address; },
    price: ({ terms }) => { terms.price.amountOs = '2000000000'; }, 'seller claim': ({ terms }) => { terms.seller.claim = w.buyer.claim; } };
  for (const [name, change] of Object.entries(changes)) assert.deepEqual(await over(w, () => editRow(w, change)), name === 'nothing' ? verified(w) : unavailable(w), name);
});

test("the anchor is bound to the seller's signature", async () => {
  const w = await stoppedAt();
  assert.deepEqual(await over(w, () => editRow(w, ({ protocol }) => {
    protocol.walletAnchor.artifact.signatures.find(({ party }) => party === w.seller.claim).value = w.seller.signBytes(Buffer.from('TEST other terms')).toString('base64url');
  })), unavailable(w));
});

test('a saved commitment by another signer makes the anchor unavailable', async () => {
  const w = await stoppedAt(), committed = (signer, agreement = true) => over(w, () => editRow(w, ({ protocol }) => { protocol.commitment = { signer }; if (!agreement) delete protocol.agreement; }));
  assert.deepEqual([await committed(w.seller.claim), await committed(w.buyer.claim), await committed(w.seller.claim, false)], [verified(w), unavailable(w), unavailable(w)]);
  assert.deepEqual(await over(w, () => editRow(w, ({ protocol }) => { protocol.agreement.hash = 'd'.repeat(64); })), unavailable(w), 'a saved Agreement with another hash');
});

test('the anchor is bound to the claimed request', async () => {
  // Before the plan is adopted, only the claim's request hash tells the claimed CREATE from another one that fits a changed plan.
  const w = await stoppedAt('broadcast');
  signedInstead(w, { change: later }, (plan) => later(plan.payload.content));
  assert.deepEqual(await ask(w), unavailable(w));
});

test('the anchor is bound to the exact signed CREATE', async () => {
  // Before the plan is adopted, only the wallet's history names the signed bytes.
  const w = await stoppedAt('broadcast'), unread = (change) => over(w, () => { editRow(w, ({ protocol }) => { delete protocol.agreement; }); change?.(); });
  journalAs(w, (key, value) => (isSigned(key) ? [[key, { ...value, bytes: Buffer.from(` ${Buffer.from(value.bytes, 'base64')}`).toString('base64') }]] : undefined));
  assert.deepEqual(await unread(), unavailable(w), 'one more space under the old hash');
  signedInstead(w, { change: later });
  assert.deepEqual(await unread(), unavailable(w), 'another timestamp than the plan');
  const edits = [(edit) => { edit.amount = '2000000000'; }, (edit) => { edit.context.sender = w.seller.address; }, (edit) => { edit.amount = '2000000000'; }, (edit) => { edit.amount = 2; }];
  for (const [at, change] of edits.entries()) {
    signedInstead(w, { change: (content) => change(content.gcr_edits[at]) });
    assert.deepEqual(await unread(), unavailable(w), `edit ${at}`);
  }
  for (const [over_, expected] of [[0n, verified], [1n, unavailable]]) {
    const other = signedInstead(w, { change: (content) => { content.transaction_fee.network_fee = String(LIMIT - GAS + over_); } });
    assert.deepEqual(await unread(), expected === verified ? verified(w, other.hash) : unavailable(w), `${over_} over the limit`);
  }
  w.rows = undefined; w.node.created = [w.sent];
  assert.deepEqual(await unread(() => editClaim(w, (claim) => { const copy = { ...claim }; delete copy.feeCeilingOs; return copy; })), unavailable(w), 'a claim without a limit');
  assert.deepEqual(await unread(), verified(w));
  // An adopted plan holds its own signed CREATE, so another one within the limit is refused too.
  await stoppedAt();
  signedInstead(w, { change: (content) => { content.transaction_fee.network_fee = '2'; } });
  assert.deepEqual(await unread(), unavailable(w), 'another CREATE than the adopted one');
});

test('the anchor is bound to its signer', async () => {
  // An adopted plan holds its own signature and would refuse this one too, so the process stops before that.
  const w = await stoppedAt('broadcast'), other = signedInstead(w, { by: w.seller });
  assert.equal(other.hash, w.sent.hash);
  assert.deepEqual(await ask(w), unavailable(w));
});

test('another CREATE with the same signer and nonce never verifies', async () => {
  const w = await stoppedAt('broadcast'), other = w.signCreate(w.sent.content, { change: later });
  w.node.created = [other];
  assert.deepEqual(await ask(w), unavailable(w), 'the chain has the other one');
  w.node.created = [w.sent];
  // The second one differs from the plan, and then only in a fee the plan and the limit allow.
  for (const second of [other, w.signCreate(w.sent.content, { change: (content) => { content.transaction_fee.network_fee = '2'; } })]) {
    journalAs(w, (key, value) => (isSigned(key) ? [[key, value], historyRow(value, JSON.stringify(second))] : undefined));
    assert.deepEqual(await ask(w), unavailable(w), 'the history has both');
  }
  journalAs(w, (key, value) => (isSigned(key) ? [[key, value], [key.replace('/p1/', '/p2/'), { ...value, passId: 'p2' }]] : undefined));
  assert.deepEqual(await ask(w), verified(w), 'two passes over the same bytes are one CREATE');
});

test('another chain never verifies', async () => {
  const w = await stoppedAt(), { chain } = w.options, pinned = { ...chain }, other = 'e'.repeat(64);
  const elsewhere = { networkIdentity: async () => ({ identity: other, mode: 'public-chain-read' }) };
  try {
    Object.assign(chain, elsewhere);
    assert.deepEqual(await ask(w), unavailable(w), 'the chain of the service');
    Object.assign(chain, { ...elsewhere, pinnedIdentity: other });
    assert.deepEqual(await over(w, () => editRow(w, ({ terms }) => { terms.domain.chainIdentity = other; })), unavailable(w), 'terms and chain that are not the source');
  } finally { Object.assign(chain, pinned); }
  assert.deepEqual(await over(w, () => editRow(w, ({ terms }) => { terms.protocol.transportBinding.bindingId = 'TEST-other'; })), unavailable(w), 'another transport binding');
  // The protocol's own reader refuses other terms before the service compares its chain.
  const member = (edit) => { const row = structuredClone(w.row(w.id)); edit(row.terms); return w.protocol.readClaimedCreate(row); };
  assert.deepEqual([await member(() => {}), await member((terms) => { terms.network = 'TEST-other'; }), await member((terms) => { terms.domain.mode = 'TEST-other'; })], [{ txHash: w.sent.hash, nonce: NONCE }, null, null]);
  journalAs(w, (key, value) => (isSigned(key) ? [[key, { ...value, pinVersion: 'TEST-other' }]] : undefined));
  assert.deepEqual(await ask(w), unavailable(w), 'a record under another pin version');
});

test('a CREATE that failed or is not included yet is unavailable', async () => {
  const w = await stoppedAt('broadcast');
  for (const state of [{ hidden: true }, { status: 'failed' }, { status: 'pending' }, { listed: false }]) {
    Object.assign(w.node, { hidden: false, status: 'confirmed', listed: true, ...state });
    assert.deepEqual(await ask(w), unavailable(w), JSON.stringify(state));
  }
  Object.assign(w.node, { listed: true });
  w.node.before = (name) => { if (name === 'getTransactionStatus') throw new Error('TEST status not readable'); };
  assert.deepEqual(await ask(w), unavailable(w), 'the status cannot be read');
  assert.ok(w.node.calls.includes('getTransactionStatus'));
  w.node.before = undefined;
  assert.deepEqual(await ask(w), verified(w));
});

test('a CREATE whose signed reference block the node returns only in attrs verifies, and is unavailable when that value is not proven', async () => {
  const w = await stoppedAt('broadcast'), signed = signedInstead(w, { change: (content) => { Object.assign(content, { amount: '0', reference_block: 5 }); } });
  const served = nodeTransactionAnswer(signed, { blockNumber: 7 });
  assert.deepEqual([Object.hasOwn(served.content, 'reference_block'), served.attrs.reference_block], [false, 5]);
  w.node.created = [served];
  assert.deepEqual(await ask(w), verified(w, signed.hash));
  for (const [name, answer] of Object.entries(unprovedReferenceBlocks(served, 5))) {
    w.node.created = [{ ...served, ...answer }];
    assert.deepEqual(await ask(w), unavailable(w, w.id), name);
  }
});

test('unreadable or conflicting records are unavailable', async () => {
  const w = await stoppedAt('broadcast'), row = w.row(w.id), [claim] = w.events(w.id, CLAIMED);
  const rows = { 'bytes that are no JSON': (key, value) => (isSigned(key) ? [[key, value], historyRow(value, 'TEST not JSON')] : undefined),
    'a history row that differs from its key': (key, value) => (key.endsWith('/confirm-started') ? [[key, { ...value, passId: 'p9' }]] : undefined) };
  for (const [name, change] of Object.entries(rows)) { journalAs(w, change); assert.deepEqual(await ask(w), unavailable(w), name); }
  planAs(w, (plan) => { plan.stage = 'denied-unsigned'; });
  assert.deepEqual(await ask(w), unavailable(w), 'a retired plan');
  w.rows = undefined;
  const { protocol: { walletAnchor } } = row.state, config = { rpcUrl: w.source.pins.endpoint, network: 'testnet', journal: w.journal, sourceCapability: w.source };
  const beside = (entries) => readClaimedAgreementCreate({ ...config, journal: { ...w.journal, entries } }, walletAnchor, claim, {});
  assert.deepEqual(await beside(async () => []), { txHash: w.sent.hash, nonce: NONCE }, "the source's own journal is read too");
  await assert.rejects(beside(async () => { throw new Error('TEST unreadable journal'); }), { code: 'eb_history_unavailable' });
  const secondClaim = () => w.db.prepare('INSERT INTO operation_events (operation_id, seq, at, type, data) SELECT operation_id, 9999, at, type, data FROM operation_events WHERE operation_id = ? AND type = ?').run(w.id, CLAIMED);
  const changes = { nothing: () => {}, 'a second claim': secondClaim, 'the nonce of the claim': () => editClaim(w, (data) => ({ ...data, nonce: NONCE + 1 })),
    'the address of the claim': () => editClaim(w, (data) => ({ ...data, nativeAddress: `stor-${'1'.repeat(40)}` })), 'a claim the purchase does not name': () => editRow(w, ({ protocol }) => { delete protocol.walletAnchorClaimed; }),
    'a receipt of another transaction': () => editRow(w, ({ protocol }) => { protocol.walletAnchorReceipt = { transactionRef: { value: 'd'.repeat(64) } }; }) };
  for (const [name, change] of Object.entries(changes)) assert.deepEqual(await over(w, change), name === 'nothing' ? verified(w) : unavailable(w), name);
  const saved = await stoppedAt();
  assert.deepEqual(await over(saved, () => editRow(saved, ({ protocol }) => { protocol.agreement.anchorReceipt.transactionRef.value = 'd'.repeat(64); })), unavailable(saved), 'a saved Agreement of another transaction');
  // This plan still holds the included CREATE, so only its stage is wrong.
  planAs(saved, (plan) => { plan.stage = 'denied-unsigned'; });
  assert.deepEqual(await ask(saved), unavailable(saved), 'an adopted plan at a retired stage');
});

test('an abort, a deadline, a hold and a changed row are unavailable', async () => {
  const w = await stoppedAt('broadcast'), during = (work) => { let done = false; w.node.before = (name) => { if (name === 'getTxByHash' && !done) { done = true; return work(); } return undefined; }; };
  assert.deepEqual(await ask(w, { signal: AbortSignal.abort() }), unavailable(w), 'aborted before');
  assert.deepEqual(w.node.calls, []);
  const controller = new AbortController();
  during(() => controller.abort());
  assert.deepEqual(await ask(w, { signal: controller.signal }), unavailable(w), 'aborted during');
  await quiet();
  assert.equal(w.node.calls.at(-1), 'getTxByHash', `no node call starts after the abort: ${w.node.calls}`);
  during(() => new Promise(() => {}));
  assert.deepEqual(await ask(w, { service: createPurchaseService({ ...w.options, chainReadTimeoutMs: 400, admission: ADMISSION }) }), unavailable(w), 'the deadline');
  await quiet();
  assert.deepEqual([w.node.calls.at(-1), w.journal.inspectLocks().filter(({ key }) => key.startsWith('devnet/'))], ['getTxByHash', []]);
  during(() => setPurchaseAdmission('held'));
  assert.deepEqual(await ask(w, { service: createPurchaseService({ ...w.options, admission: ADMISSION }) }), unavailable(w), 'a hold');
  setPurchaseAdmission('testnet-tp1');
  w.db.exec('BEGIN');
  try {
    during(() => { w.db.prepare("UPDATE operations SET status = 'cancelled' WHERE id = ?").run(w.id); });
    assert.deepEqual(await w.service.verifyDealPassive({ accountId: w.accountId, operationId: w.id, stage: 'anchor' }), unavailable(w), 'a changed row');
    assert.equal(w.row(w.id).status, 'cancelled');
  } finally { w.db.exec('ROLLBACK'); }
  w.node.before = undefined;
  assert.deepEqual(await ask(w), verified(w));
});

test('a per-call timeoutMs bounds only its own anchor read, refuses malformed values with zero node calls and yields to signal', async (t) => {
  const w = await stoppedAt('broadcast');
  const service = createPurchaseService({ ...w.options, chainReadTimeoutMs: 150, admission: ADMISSION });
  const request = { accountId: w.accountId, operationId: w.id, stage: 'anchor' };
  const badRequest = (error) => error instanceof TypeError && error.message === 'passive_request_invalid';
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const holdAt = (target) => {
    let release, reached;
    const arrived = new Promise((resolve) => { reached = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    let held = false;
    w.node.before = (name) => { if (name === target && !held) { held = true; reached(); return gate; } return undefined; };
    return { arrived, release };
  };
  const drainLocks = async () => {
    for (let tries = 0; tries < 50 && w.journal.inspectLocks().some(({ key }) => key.startsWith('devnet/source-read/')); tries += 1) await quiet();
  };

  await t.test('malformed timeoutMs values and accessors are refused with zero node calls', async () => {
    w.node.calls.length = 0;
    let getterCalls = 0;
    for (const timeoutMs of [0, -1, 1.5, '60000', 60001, Number.NaN, null]) {
      await assert.rejects(service.verifyDealPassive({ ...request, timeoutMs }), badRequest, `service ${String(timeoutMs)}`);
      await assert.rejects(verifyDealPassive({ service, ...request, timeoutMs }), badRequest, `root ${String(timeoutMs)}`);
    }
    await assert.rejects(service.verifyDealPassive({ ...request, get timeoutMs() { getterCalls += 1; return 5000; } }), badRequest, 'service own getter');
    await assert.rejects(verifyDealPassive({ service, ...request, get timeoutMs() { getterCalls += 1; return 5000; } }), badRequest, 'root own getter');
    await assert.rejects(verifyDealPassive(Object.assign(Object.create({ get timeoutMs() { getterCalls += 1; return 5000; } }), { service, ...request })), badRequest, 'root inherited getter');
    assert.equal(getterCalls, 0);
    assert.deepEqual(w.node.calls, []);
  });

  await t.test('a shorter timeoutMs ends before the service limit and starts no further node call', async () => {
    const slowService = createPurchaseService({ ...w.options, chainReadTimeoutMs: 3000, admission: ADMISSION });
    const hold = holdAt('getTxByHash');
    const rowsBefore = savedRows(w);
    w.node.calls.length = 0;
    const started = Date.now();
    assert.deepEqual(await slowService.verifyDealPassive({ ...request, timeoutMs: 400 }), unavailable(w), 'shorter timeoutMs ends early');
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1500, `shorter limit ended well before service limit (${elapsed} ms)`);
    hold.release();
    await drainLocks();
    assert.equal(w.node.calls.at(-1), 'getTxByHash', `no node call starts after shorter deadline: ${w.node.calls}`);
    assert.equal(savedRows(w), rowsBefore, 'shorter timeoutMs leaves saved rows unchanged');
  });

  const awaitGate = (hold, pending) => Promise.race([hold.arrived, pending.then((value) => { throw new Error(`call settled before reaching node gate: ${JSON.stringify(value)}`); })]);

  await t.test('a longer timeoutMs waits past the service limit and the next call without it ends at the service limit', async () => {
    const longHold = holdAt('getTxByHash');
    let settled = false;
    const longCall = verifyDealPassive({ service, ...request, timeoutMs: 2000 });
    longCall.finally(() => { settled = true; });
    try {
      await awaitGate(longHold, longCall);
      await delay(250);
      assert.equal(settled, false, 'longer timeoutMs still waits past 150 ms service limit');
    } finally { longHold.release(); }
    assert.deepEqual(await longCall, verified(w), 'longer timeoutMs verifies past service limit');

    const nextHold = holdAt('getTxByHash');
    const started = Date.now();
    try {
      assert.deepEqual(await service.verifyDealPassive(request), unavailable(w), 'next call without timeoutMs ends at service limit');
    } finally { nextHold.release(); await drainLocks(); }
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1500, `next call ended at service limit (${elapsed} ms)`);
  });

  await t.test('two concurrent calls keep their own limits', async () => {
    let release, firstArrived;
    const gate = new Promise((resolve) => { release = resolve; });
    const arrived = new Promise((resolve) => { firstArrived = resolve; });
    let reached = false;
    w.node.before = (name) => {
      if (name !== 'getTxByHash') return undefined;
      if (!reached) { reached = true; firstArrived(); }
      return gate;
    };
    const longCall = service.verifyDealPassive({ ...request, timeoutMs: 2000 });
    let longSettled = false;
    longCall.finally(() => { longSettled = true; });
    try {
      await Promise.race([arrived, longCall.then((v) => { throw new Error(`long settled early: ${JSON.stringify(v)}`); })]);
      const defaultCall = service.verifyDealPassive(request);
      assert.deepEqual(await defaultCall, unavailable(w), 'concurrent default call ends at service limit');
      assert.equal(longSettled, false, 'concurrent longer call still waits after default call timed out');
    } finally { release(); w.node.before = undefined; }
    assert.deepEqual(await longCall, verified(w), 'concurrent longer call verifies after release');
    await drainLocks();
  });

  await t.test('the caller signal ends a long call at once past the service limit with no further node call', async () => {
    const sigHold = holdAt('getTxByHash');
    const rowsBefore = savedRows(w);
    w.node.calls.length = 0;
    const controller = new AbortController();
    const longSignalled = service.verifyDealPassive({ ...request, timeoutMs: 60000, signal: controller.signal });
    let sigSettled = false;
    longSignalled.finally(() => { sigSettled = true; });
    try {
      await awaitGate(sigHold, longSignalled);
      await delay(250);
      assert.equal(sigSettled, false, '60,000 ms anchor call still waits past 150 ms service limit');
      controller.abort();
      assert.deepEqual(await longSignalled, unavailable(w), 'caller signal ends long anchor call at once');
    } finally { sigHold.release(); await drainLocks(); }
    assert.equal(w.node.calls.at(-1), 'getTxByHash', `no node call starts after caller abort: ${w.node.calls}`);
    assert.equal(savedRows(w), rowsBefore, 'signalled long call leaves saved rows unchanged');
  });

  await t.test('a late readClaimedCreate answer after abort starts no networkIdentity read', async () => {
    let settle, reached;
    const arrived = new Promise((resolve) => { reached = resolve; });
    let identityReads = 0;
    const lateService = createPurchaseService({
      ...w.options,
      protocol: bindHostStop({ ...w.protocol, readClaimedCreate: () => { reached(); return new Promise((resolve) => { settle = resolve; }); } }, w.options.stopped),
      chain: { ...w.options.chain, networkIdentity: (...args) => { identityReads += 1; return w.options.chain.networkIdentity(...args); } },
      admission: ADMISSION,
    });
    const controller = new AbortController();
    const answer = lateService.verifyDealPassive({ ...request, signal: controller.signal });
    await arrived;
    controller.abort();
    assert.deepEqual(await answer, unavailable(w), 'aborted during readClaimedCreate');
    settle({ txHash: w.sent.hash, nonce: NONCE });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(identityReads, 0, 'a late readClaimedCreate answer starts no networkIdentity read');
  });

  w.node.before = undefined;
  assert.deepEqual(await ask(w, { service, timeoutMs: 8000 }), verified(w));
});

test('the anchor read changes, signs and sends nothing', async () => {
  for (const [point, state, expected] of [...MAY_BE_SENT.map((at) => [at, {}, verified]), ['broadcast', { status: 'failed' }, unavailable], ['broadcast', { hidden: true }, unavailable]]) {
    const w = await stoppedAt(point), plans = (await w.journal.entries()).filter(([key]) => isPlan(key)).map(([, { stage }]) => stage);
    Object.assign(w.node, state);
    assert.deepEqual(await ask(w), expected(w), point);
    assert.ok(w.node.calls.length > 0 && w.locks.length > 0, 'the read reached the node under the source lock');
    assert.deepEqual((await w.journal.entries()).filter(([key]) => isPlan(key)).map(([, { stage }]) => stage), plans, 'an issued plan stays issued');
  }
});

test('the payment stage answers as before beside a claimed anchor', async () => {
  const w = await stoppedAt();
  w.reopen(w.image()); opened = undefined;
  const paid = 'a'.repeat(64), taker = '9'.repeat(64), { chain } = w.options, calls = [], wallet = w.buyer.address, payee = w.seller.address, amountOs = '1000000000';
  w.coordinates.save({ operationId: w.id, kind: 'native-dem-transfer', network: 'testnet', from: wallet, nonceFence: 7, expectedNonce: 8, target: payee, amountOs, payload: {} });
  w.coordinates.reportHash(w.id, paid);
  const transfer = (hash, to) => ({ seen: { status: 'included', execution: 'executed', nonce: 8, txHash: hash, payer: wallet, payee: to, amountOs, blockNumber: 9, sourceDisposition: 'included' },
    body: { hash, status: 'confirmed', blockNumber: 9, content: { type: 'native', from: wallet, from_ed25519_address: wallet, to, amount: amountOs, nonce: 8 } } });
  let chainHas = {};
  // Like the source reader, one observation reads the transaction once and keeps that body with its answer.
  const observe = async (hash) => (chainHas[hash] ? withTransaction({ ...chainHas[hash].seen }, await chain.getTransaction(hash)) : { status: 'not-found' });
  const reads = { networkIdentity: chain.networkIdentity, observePassiveTransfer: observe, getTransaction: async (hash) => chainHas[hash]?.body ?? null,
    getAddressNonce: async () => 8, findTransferAtNonce: async () => (chainHas[taker] ? { status: 'found', hash: taker } : { status: 'not-found' }) };
  for (const [name, read] of Object.entries(reads)) chain[name] = (...args) => { calls.push(name); return read(...args); };
  const protocol = bindHostStop({ ...w.protocol, readClaimedCreate: () => assert.fail('the payment stage never reads the anchor') }, w.options.stopped);
  const service = createPurchaseService({ ...w.options, protocol, config: { ...w.options.config, nonceSlotProof: 'account' }, admission: ADMISSION });
  const answers = async () => {
    const seen = [];
    for (chainHas of [{ [paid]: transfer(paid, payee) }, { [taker]: transfer(taker, `0x${'6'.repeat(64)}`) }, {}]) {
      calls.length = 0;
      seen.push([await ask(w, { service, stage: 'payment' }), [...calls]]);
    }
    return seen;
  };
  const beside = await answers();
  assert.deepEqual(beside.map(([{ status }]) => status), ['verified', 'unavailable', 'unavailable']);
  assert.deepEqual(beside[0], [{ status: 'verified', stage: 'payment', operationId: w.id, evidence: { txHash: paid, nonce: 8, chainIdentity: IDENTITY } }, ['networkIdentity', 'observePassiveTransfer', 'getTransaction', 'getTransaction']]);
  w.db.prepare('DELETE FROM operation_events WHERE operation_id = ? AND type = ?').run(w.id, CLAIMED);
  editRow(w, ({ protocol: saved }) => { for (const name of ['walletAnchor', 'walletAnchorClaimed', 'agreement']) delete saved[name]; });
  assert.deepEqual(await answers(), beside);
});
