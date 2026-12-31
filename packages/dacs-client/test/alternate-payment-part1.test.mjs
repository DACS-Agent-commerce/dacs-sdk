// Part 1: confirmed unapproved transfers keep their full hash in state.alternatePayment,
// report a clear message on status and recheck (including after a real process kill and restart),
// say "signed by another key" only when the signer was read and differed, keep the pointer rule
// intact so a later approved transfer settles and shows both hashes, and open older files cleanly.
import '../../../test/wire/privateProfile.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

await import('./helpers/wire-client-fixture.mjs');
const { ageLimits, BASE_REQUIREMENT, contentHash, DEFAULT_AGES, requiredStanding, requirementHash, sha256Hex } = await import('@kynesyslabs/dacs');
const { admitParticipant, expectParticipant, stillAdmitted } = await import('@kynesyslabs/dacs/ingress/v1');
const { TESTNET_PROFILE_TP1 } = await import('@kynesyslabs/dacs/wire');
const { LOCAL } = await import('./fixtures/tp1-authority-reader.mjs');
const { withTransaction } = await import('../src/dacs/transfer-record.mjs');
const { installRetainedReadbackStandIns } = await import('./helpers/retained-native-readback-stand-ins.mjs');

const standIns = installRetainedReadbackStandIns();
const { BOUND_PIN_VERSION, NOW, signPayment } = await import('./helpers/native-payment-relay.mjs');
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { walletPaymentContent } = await import('./helpers/signed-transfer.mjs');
const { paymentResults } = await import('../../../test/kit-client/payment-results.mjs');
const { bindIssuanceLane } = await import('../src/dacs/purchase-issuance.mjs');
const { bindPaymentStore } = await import('../src/wallet/payment-time.mjs');
const { advanceStart } = await import('../../../dist/substrate/evidence/start.js');
const { bindBuyerPayments } = await import('../src/dacs/wallet-release-reader.mjs');
const { createOwnListStore, OWN_LIST_TABLE } = await import('../src/host/own-list-store.mjs');
const { bindHostStop, hostStopSourceOf } = await import('../src/host-stop.mjs');
const { registerPlanFlightReader, unpaidProofOf } = await import('../src/dacs/protocol-purchases.mjs');
const client = await import('../src/index.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');
const { BLOCKS_PURCHASE, purchaseNext } = await import('../src/purchases.mjs');

const CHILD = fileURLToPath(new URL('./fixtures/alternate-payment-child.mjs', import.meta.url));
const verify = (w, p, txHash) => w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, ...(txHash ? { txHash } : {}) });
const status = (w, p) => w.service.status(w.accountId, p.operationId);
const laneOf = (w) => nativeWalletLaneKey(w.native.source.pins, w.wallet.address);
const intentOf = (hash) => `devnet/native-transfer/${hash}`;
const blocksWallet = (w, p) => w.coordinates.unresolvedForSender(w.wallet.address, '', BLOCKS_PURCHASE).some((row) => row.operationId === p.operationId);

// Supply the two-sided host reads around the retained world's real challenge, approval,
// handoff and guard. No seller calls, proof of payment or release are supplied here.
function twoSidedHost(w, results, { walletReader = false } = {}) {
  const { db, accountId, ops, coordinates, verifier, chain } = w;
  const store = client.createSqlitePurchaseStore(), now = () => w.clock;
  db.exec(OWN_LIST_TABLE);
  const list = createOwnListStore({ db, accountId });
  list.add(w.seller.claim, now());
  const entries = () => list.read(accountId), pin = entries()[0].pin;
  const seller = row => ({ jobId: row.terms.protocol.jobId, party: row.terms.seller.claim, role: 'seller' });
  const unused = () => assert.fail('unexpected vet or closing action');
  const checks = {
    provenUnpaid: unpaidProofOf(w.protocol),
    admission: row => ({ status: stillAdmitted(row.state.protocol.versionAdmission, entries(), pin, seller(row)).ok ? 'ok' : 'ended' }),
    requiredCredentials: (row, time) => requiredStanding(row.terms.protocol.requirement, null, time),
    finalResultFrom: 'not-active',
    proofStart() {
      const checkpoint = { height: 6, hash: 'c'.repeat(64) };
      return advanceStart({ chain: { genesisHash: chain.pinnedIdentity }, checkpoint }, [{ number: 6, hash: checkpoint.hash }]);
    },
    provePayment: () => ({ state: 'not-checked', reason: 'evidence-unavailable' }),
    ...results, walletFactsSync: unused, closeUnpaid: unused, closingText: unused,
  };
  const stopped = hostStopSourceOf(w.protocol);
  let clock;
  const protocol = bindHostStop({ ...w.protocol, vetStep: unused, usePaymentClock(fn) { clock = fn; },
    refreshCredentials: (row, { signal }) => !signal.aborted && checks.requiredCredentials(row, clock()) === 'current',
    twoSidedStep: (row, save, { signal }) => store.transaction(db, () => {
      signal.throwIfAborted();
      assert.equal(checks.provenUnpaid(row), true);
      assert.equal(checks.admission(row).status, 'ok');
      assert.equal(checks.requiredCredentials(row, clock()), 'current');
      return save();
    }),
  }, stopped);
  registerPlanFlightReader(protocol, w.protocol);
  let purchaseChecks = checks;
  if (walletReader) {
    bindIssuanceLane(protocol, w.native.source, db, false, true);
    const node = async (message, data, signal) => {
      const reply = await w.native.source.readRpc('/', { method: 'nodeCall', params: [{ message, data }] }, { signal });
      return reply?.result === 200 ? reply.response : null;
    };
    purchaseChecks = bindBuyerPayments(chain, checks, node, accountId, { chainIdentity: chain.pinnedIdentity, network: chain.network });
  }
  const origin = 'https://portal.example.invalid', purpose = 'approve-purchase';
  w.service = client.createPurchaseService({ db, ops, coordinates, verifier, chain, store, now, stopped, protocol, purchaseChecks,
    admission: { binding: w.binding, currentLocal: () => ({ ...LOCAL }) },
    accounts: client.createLocalPurchaseAccount({ db, store, wallet: w.wallet.address, now }),
    challenges: client.createPurchaseChallenges({ db, store, origin, purpose, ttlMs: 300_000, now }),
    purposes: { APPROVE_PURCHASE: purpose }, config: { demAmountEncoding: 'os-string', publicOrigin: origin },
    paymentInclusionMarginMs: 180_000, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS });
  return row => {
    const party = seller(row), expected = expectParticipant(entries(), pin, party);
    const admitted = admitParticipant(expected.value, party, now());
    assert.equal(admitted.ok, true);
    Object.assign(row.terms.protocol, { partyCheck: 'two-sided', requirement: BASE_REQUIREMENT,
      requirementHash: requirementHash(BASE_REQUIREMENT), credentialLimits: ageLimits(DEFAULT_AGES) });
    Object.assign(row.state.protocol, { versionAdmission: admitted.value, recipeSnapshotHash: null, session: 'settle-pending', attempts: [] });
  };
}

async function issued(t, name, { twoSided = true } = {}) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
  const prepare = twoSided && twoSidedHost(w);
  // Complete the seeded order before approval so the signed challenge, approval,
  // handoff commitment and guard all refer to the same stored terms.
  const seed = w.seedCommitted;
  w.seedCommitted = async (...args) => {
    const purchase = await seed(...args);
    const row = w.ops.get(w.accountId, purchase.operationId);
    row.terms.protocol.wireProfile.modules = TESTNET_PROFILE_TP1.tuple;
    row.terms.protocol.wireProfile.recordWrites = 'before-agreement/v1';
    if (twoSided) prepare(row);
    w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ? WHERE id = ?')
      .run(JSON.stringify(row.terms), contentHash(row.terms), JSON.stringify(row.state), row.id);
    return purchase;
  };
  const p = await w.issue(name);
  const handoff = w.ops.history(p.operationId).find(event => event.type === 'payment_handoff');
  assert.equal(Object.hasOwn(handoff.data, 'proofStart'), twoSided);
  return { w, p };
}

async function putIntent(w, request, stage = 'broadcast-accepted') {
  const row = {
    stage,
    hash: request.hash,
    nonce: request.tx.content.nonce,
    signedTransaction: request.tx,
    networkBinding: { ...await w.native.source.observeBinding(), pinVersion: BOUND_PIN_VERSION },
  };
  await w.durable.put(intentOf(request.hash), row);
  await w.durable.put(laneOf(w), row);
}

function variantTx(w, p, { from = w.wallet.address, sign = w.wallet.signHex, change = {} } = {}) {
  const base = w.coordinates.get(p.operationId).payload.content;
  const content = {
    ...walletPaymentContent(base),
    from,
    from_ed25519_address: w.wallet.address,
    ...change,
  };
  const hash = sha256Hex(JSON.stringify(content));
  return { hash, tx: { hash, content, signature: { type: 'ed25519', data: sign(hash) }, status: '', blockNumber: null } };
}

function nodeAnswerFor(w, p, hash, content, { amountOs, payer, payee, blockNumber = 7, signature } = {}) {
  const coords = w.coordinates.get(p.operationId);
  const body = { hash, status: 'confirmed', blockNumber, content, ...(signature !== undefined ? { signature } : {}) };
  return {
    observation: withTransaction({
      status: 'included',
      execution: 'executed',
      nonce: content.nonce,
      txHash: hash,
      payer: payer ?? coords.from,
      payee: payee ?? coords.target,
      amountOs: amountOs ?? coords.amountOs,
      blockNumber,
      includedAt: NOW,
      sourceDisposition: 'included',
    }, body),
    body,
  };
}

function killAfterVerify(w, p, txHash, nodeAnswer) {
  const child = spawnSync(process.execPath, [...process.execArgv, CHILD, JSON.stringify({
    directory: w.directory,
    wallet: { address: w.wallet.address },
    seller: { address: w.seller.address, claim: w.seller.claim },
    operationId: p.operationId,
    txHash,
    nodeAnswer,
    chainNonce: p.expectedNonce,
    killAfter: true,
  })], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' } });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
}

test('another key signing the transfer saves the hash, clears the pointer, keeps the wallet held, and survives SIGKILL restart', async (t) => {
  const { w, p } = await issued(t, 'TEST-other-key');
  const alt = variantTx(w, p, { from: w.seller.address, sign: w.seller.signHex });
  const answer = nodeAnswerFor(w, p, alt.hash, alt.tx.content, { signature: alt.tx.signature });

  killAfterVerify(w, p, alt.hash, answer);
  await w.restart();

  const coords = w.coordinates.get(p.operationId);
  assert.equal(coords.reportedTxHash, null);
  assert.equal(blocksWallet(w, p), true);
  assert.equal(w.sends(), 0);

  const s = status(w, p);
  assert.equal(s.operation.status, 'payment_uncertain');
  assert.equal(s.alternatePayment.txHash, alt.hash);
  assert.equal(s.alternatePayment.signerDiffers, true);
  assert.equal(s.alternatePayment.eligible, true);
  assert.match(s.next, new RegExp(alt.hash));
  assert.match(s.next, /signed by another key/);
  assert.match(s.next, /not the payment approved here/);
  assert.match(s.next, /stays open/);
  assert.match(s.next, /wallet stays held/);
  assert.match(s.next, /nothing new is paid or signed/i);
  assert.match(s.next, /do not pay again/i);
  assert.equal(purchaseNext(s.operation), s.next);

  const recheck = await verify(w, p);
  assert.equal(recheck.operation.status, 'payment_uncertain');
  assert.equal(recheck.verification.outcome, 'hash_required');
  assert.equal(recheck.verification.alternatePayment.txHash, alt.hash);
  assert.equal(recheck.verification.message, s.next);
  assert.equal(w.sends(), 0);
});

test('ordinary order settles the matching transfer from another key as in phase 0', async (t) => {
  const { w, p } = await issued(t, 'TEST-ordinary-other-key', { twoSided: false });
  const alt = variantTx(w, p, { from: w.seller.address, sign: w.seller.signHex });
  w.chainNonce = p.expectedNonce;
  w.node.answer(alt.hash, nodeAnswerFor(w, p, alt.hash, alt.tx.content, { signature: alt.tx.signature }));

  const result = await verify(w, p, alt.hash);
  assert.equal(result.operation.terms.protocol.partyCheck, undefined);
  assert.equal(result.operation.status, 'settled_verified');
  assert.equal(result.verification.outcome, 'verified');
  assert.equal(result.verification.signedByAlternateKey, true);
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, alt.hash);
  assert.equal(result.operation.state.alternatePayment, undefined);
  assert.equal(status(w, p).alternatePayment, undefined);
  assert.equal(blocksWallet(w, p), false);
  assert.equal(w.sends(), 0);
});

test('unreadable signer omits "signed by another key" and says only "not the payment approved here"', async (t) => {
  const { w, p } = await issued(t, 'TEST-unread-signer');
  const alt = variantTx(w, p, { from: 'not-a-valid-address' });
  w.chainNonce = p.expectedNonce;
  w.node.answer(alt.hash, nodeAnswerFor(w, p, alt.hash, alt.tx.content, { signature: alt.tx.signature }));

  const res = await verify(w, p, alt.hash);
  assert.equal(res.operation.status, 'payment_uncertain');
  assert.equal(res.verification.outcome, 'mismatch_unproven');
  assert.equal(res.verification.alternatePayment.txHash, alt.hash);
  assert.equal(res.verification.alternatePayment.signerDiffers, false);
  assert.match(res.verification.message, new RegExp(alt.hash));
  assert.match(res.verification.message, /not the payment approved here/);
  assert.doesNotMatch(res.verification.message, /signed by another key/i);

  const s = status(w, p);
  assert.equal(s.next, res.verification.message);
  assert.equal(blocksWallet(w, p), true);
  assert.equal(w.sends(), 0);
});

test('same key with other bytes saves the hash without saying "signed by another key" and keeps broadcast_reported', async (t) => {
  const { w, p } = await issued(t, 'TEST-same-key-other-bytes');
  const base = w.coordinates.get(p.operationId).payload.content;
  const alt = variantTx(w, p, { change: { timestamp: base.timestamp + 5 } });
  await putIntent(w, alt);
  w.chainNonce = p.expectedNonce;
  w.node.answer(alt.hash, nodeAnswerFor(w, p, alt.hash, alt.tx.content, { signature: alt.tx.signature }));

  const res = await verify(w, p, alt.hash);
  assert.equal(res.operation.status, 'broadcast_reported');
  assert.equal(res.verification.outcome, 'transaction_unconfirmed');
  assert.equal(res.verification.alternatePayment.txHash, alt.hash);
  assert.equal(res.verification.alternatePayment.signerDiffers, false);
  assert.match(res.verification.message, new RegExp(alt.hash));
  assert.match(res.verification.message, /not the payment approved here/);
  assert.doesNotMatch(res.verification.message, /signed by another key/i);
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, alt.hash);
  assert.equal(status(w, p).next, res.verification.message);
  assert.equal(w.sends(), 0);
});

test('empty journal for the real approved payment keeps alternatePayment empty', async (t) => {
  const { w, p } = await issued(t, 'TEST-empty-journal');
  const approved = await signPayment(w, p);
  w.chainNonce = p.expectedNonce;
  w.node.set(p, { hash: approved.hash, mode: 'executed', content: approved.tx.content, signature: approved.tx.signature });

  const res = await verify(w, p, approved.hash);
  assert.equal(res.operation.status, 'broadcast_reported');
  assert.equal(res.verification.outcome, 'transaction_unconfirmed');
  assert.equal(res.verification.alternatePayment, undefined);
  assert.equal(status(w, p).alternatePayment, undefined);
  assert.doesNotMatch(status(w, p).next, /not the payment approved here/i);
});

test('reported hash never signed by the wallet is refused as hash_conflict, and later approved payment shows both hashes', async (t) => {
  const { w, p } = await issued(t, 'TEST-both-land');
  const alt = variantTx(w, p, { from: w.seller.address, sign: w.seller.signHex });
  const neverSigned = sha256Hex('TEST-never-signed');
  const approved = await signPayment(w, p);

  w.chainNonce = p.expectedNonce;
  w.node.answer(alt.hash, nodeAnswerFor(w, p, alt.hash, alt.tx.content, { signature: alt.tx.signature }));
  const first = await verify(w, p, alt.hash);
  assert.equal(first.operation.status, 'payment_uncertain');
  assert.equal(first.operation.state.alternatePayment.txHash, alt.hash);
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, null);

  await assert.rejects(() => verify(w, p, neverSigned), { code: 'hash_conflict' });
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, null);
  assert.equal(status(w, p).alternatePayment.txHash, alt.hash);

  await putIntent(w, approved, 'observed');
  w.node.set(p, { hash: approved.hash, mode: 'executed', content: approved.tx.content, signature: approved.tx.signature });
  w.node.answer(approved.hash, nodeAnswerFor(w, p, approved.hash, approved.tx.content, { signature: approved.tx.signature }));
  const proof = await paymentResults(t, approved.hash);
  proof.answer = 'confirmed';
  const listed = await proof.checks.provePayment({ txHash: approved.hash, blockNumber: w.native.block.number });
  assert.equal(listed.state, 'listed');
  w.native.block.hash = listed.block.hash;
  twoSidedHost(w, {
    provePayment({ txHash, blockNumber }) {
      assert.equal(txHash, listed.txHash);
      assert.equal(blockNumber, listed.block.height);
      return listed;
    },
  }, { walletReader: true });
  const settled = await verify(w, p, approved.hash);
  assert.equal(settled.operation.status, 'settled_verified');
  assert.equal(settled.verification.outcome, 'verified');
  assert.equal(settled.verification.bothPaymentsLanded, true);
  assert.equal(settled.verification.approvedTxHash, approved.hash);
  assert.equal(settled.verification.alternatePayment.txHash, alt.hash);
  assert.match(settled.verification.message, new RegExp(approved.hash));
  assert.match(settled.verification.message, new RegExp(alt.hash));
  assert.match(settled.verification.message, /Both payments landed/);

  await w.restart();
  const s = status(w, p);
  assert.equal(s.bothPaymentsLanded, true);
  assert.equal(s.approvedTxHash, approved.hash);
  assert.equal(s.alternatePayment.txHash, alt.hash);
  assert.match(s.next, new RegExp(approved.hash));
  assert.match(s.next, new RegExp(alt.hash));
  assert.equal(w.sends(), 0);
});

test('wrong amount from another key saves hash with eligible false and keeps wallet held', async (t) => {
  const { w, p } = await issued(t, 'TEST-wrong-amount');
  const alt = variantTx(w, p, { from: w.seller.address, sign: w.seller.signHex });
  w.chainNonce = p.expectedNonce;
  w.node.answer(alt.hash, nodeAnswerFor(w, p, alt.hash, alt.tx.content, { amountOs: '1', signature: alt.tx.signature }));

  const res = await verify(w, p, alt.hash);
  assert.equal(res.operation.status, 'payment_uncertain');
  assert.equal(res.verification.outcome, 'mismatch_unproven');
  assert.equal(res.verification.alternatePayment.txHash, alt.hash);
  assert.equal(res.verification.alternatePayment.eligible, undefined);
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, null);
  assert.equal(blocksWallet(w, p), true);
  assert.match(status(w, p).next, new RegExp(alt.hash));
});

test('an older stored purchase without state.alternatePayment opens cleanly', async (t) => {
  const { w, p } = await issued(t, 'TEST-older-db', { twoSided: false });
  const row = w.db.prepare('SELECT state FROM operations WHERE id = ?').get(p.operationId);
  const state = JSON.parse(row.state);
  assert.equal(Object.hasOwn(state, 'alternatePayment'), false);
  w.db.prepare('UPDATE operations SET status = ?, state = ? WHERE id = ?').run('payment_uncertain', JSON.stringify(state), p.operationId);
  await w.restart();

  const s = status(w, p);
  assert.equal(s.operation.status, 'payment_uncertain');
  assert.equal(s.alternatePayment, undefined);
  assert.equal(s.bothPaymentsLanded, undefined);
  assert.doesNotMatch(s.next, /not the payment approved here/i);
  assert.equal(blocksWallet(w, p), true);
});

test('another key named in content.from without a verified signature omits "signed by another key"', async (t) => {
  const cases = [
    ['missing signature', (w, alt) => ({ content: alt.tx.content }), null],
    ['wrong signature bytes', (w, alt) => ({ content: alt.tx.content, signature: { type: 'ed25519', data: w.wallet.signHex(alt.hash) } }), null],
    ['content bytes differ from hash', (w, alt) => ({ content: { ...alt.tx.content, timestamp: alt.tx.content.timestamp + 1 }, signature: alt.tx.signature }), null],
    ['network signature domain unavailable', (w, alt) => ({ content: alt.tx.content, signature: alt.tx.signature }), (w) => { w.networkInfo = null; }],
  ];
  for (const [label, bodyOf, setup] of cases) {
    const { w, p } = await issued(t, `TEST-unverified-${label.replaceAll(' ', '-')}`);
    if (setup) setup(w);
    const alt = variantTx(w, p, { from: w.seller.address, sign: w.seller.signHex });
    const { content, signature } = bodyOf(w, alt);
    w.chainNonce = p.expectedNonce;
    w.node.answer(alt.hash, nodeAnswerFor(w, p, alt.hash, content, { signature }));
    const res = await verify(w, p, alt.hash);
    assert.equal(res.operation.status, 'payment_uncertain', label);
    assert.equal(res.verification.alternatePayment.txHash, alt.hash, label);
    assert.equal(res.verification.alternatePayment.signerDiffers, false, label);
    assert.match(res.verification.message, /not the payment approved here/, label);
    assert.doesNotMatch(res.verification.message, /signed by another key/i, label);
    assert.equal(w.sends(), 0, label);
  }
});

test('mismatch_unproven without a saved alternate payment writes no second event on recheck', async (t) => {
  const { w, p } = await issued(t, 'TEST-no-alt-repeat');
  const alt = variantTx(w, p, { from: w.seller.address, sign: w.seller.signHex });
  w.chainNonce = p.expectedNonce;
  const answer = nodeAnswerFor(w, p, alt.hash, alt.tx.content, { signature: alt.tx.signature, payer: w.seller.address });
  w.node.answer(alt.hash, answer);

  const first = await verify(w, p, alt.hash);
  assert.equal(first.operation.status, 'payment_uncertain');
  assert.equal(first.verification.outcome, 'mismatch_unproven');
  assert.equal(first.operation.state.alternatePayment, undefined);
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, null);
  const eventsAfterFirst = w.db.prepare("SELECT COUNT(*) AS n FROM operation_events WHERE operation_id = ? AND type = 'payment_uncertain'").get(p.operationId).n;
  assert.equal(eventsAfterFirst, 1);

  w.db.prepare('UPDATE write_coordinates SET reported_tx_hash = ? WHERE operation_id = ?').run(alt.hash, p.operationId);
  const second = await verify(w, p);
  assert.equal(second.operation.status, 'payment_uncertain');
  assert.equal(second.verification.outcome, 'mismatch_unproven');
  assert.equal(second.operation.state.alternatePayment, undefined);
  const eventsAfterSecond = w.db.prepare("SELECT COUNT(*) AS n FROM operation_events WHERE operation_id = ? AND type = 'payment_uncertain'").get(p.operationId).n;
  assert.equal(eventsAfterSecond, 1);
  assert.equal(w.sends(), 0);
});

for (const stage of ['before approval', 'after approval', 'after guard']) {
  test(`two-sided restart ${stage} uses the saved approval and signs once`, async t => {
    t.mock.method(performance, 'now', () => 0);
    const { openPaymentRelay, releasePayment } = await import('./helpers/native-payment-relay.mjs');
    const { nativePayloadDigest } = await import('../src/wallet/payload-helpers.mjs');
    const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
    const prepare = twoSidedHost(w);
    const p = await w.seedCommitted('TEST-clock-' + stage);
    const row = w.operation(p);
    row.terms.protocol.wireProfile.modules = TESTNET_PROFILE_TP1.tuple;
    row.terms.protocol.wireProfile.recordWrites = 'before-agreement/v1';
    prepare(row);
    w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ? WHERE id = ?')
      .run(JSON.stringify(row.terms), contentHash(row.terms), JSON.stringify(row.state), row.id);
    const sign = t.mock.fn(() => signPayment(w, p));
    const guard = () => w.service.nativePaymentLane({ operationId: p.operationId, key: p.key, token: p.token });
    if (stage !== 'before approval') await w.approve(p);
    if (stage === 'after guard') await guard();
    await w.restart();
    if (stage === 'before approval') { twoSidedHost(w); await w.approve(p); }
    if (stage !== 'after guard') await guard();
    await assert.rejects(guard(), { code: 'native_payment_already_issued' });
    assert.equal(sign.mock.callCount(), 0);
    const { from: address, target, amountOs, expectedNonce, payload } = w.coordinates.get(p.operationId);
    const transfer = { nonce: expectedNonce, to: target, amountOs, payloadDigest: await nativePayloadDigest(payload.content) };
    const relay = openPaymentRelay(w.native.source.journal, { nonce: () => w.chainNonce, onWrite: null });
    t.after(() => relay.transport.close());
    const lease = async () => {
      const { binding } = await relay.transport.binding({ phase: 'bind', address });
      return relay.transport.binding({ phase: 'signature', binding, address, transfer });
    };
    const approved = w.db.prepare('SELECT approved_at FROM approvals WHERE operation_id = ?').get(p.operationId);
    const change = time => w.db.prepare('UPDATE approvals SET approved_at = ? WHERE operation_id = ?').run(time, p.operationId);
    change('unreadable');
    await assert.rejects(lease(), { code: 'pay_time_over' });
    assert.equal(sign.mock.callCount(), 0);
    change(approved.approved_at);
    const grant = await lease();
    assert.ok(grant.signWithinMs > 0 && grant.signWithinMs <= 30_000);
    await sign();
    await releasePayment(relay, { address }, grant.leaseId);
    assert.equal(sign.mock.callCount(), 1);
    assert.equal(w.sends(), 0);
  });
}

test('results: buyer holds a listed transfer before settlement and rechecks saved rows', async t => {
  const { w, p } = await issued(t, 'TEST-payment-result');
  const approved = await signPayment(w, p);
  await putIntent(w, approved);
  const proof = await paymentResults(t, approved.hash);
  const retained = () => w.service.settleRetainedPayment({ accountId: w.accountId, operationId: p.operationId });
  w.chainNonce = p.expectedNonce;
  for (const saved of [false, true]) {
    for (const restart of [false, true]) {
      if (restart) await w.restart();
      twoSidedHost(w, proof.checks);
      w.node.answer(approved.hash, nodeAnswerFor(w, p, approved.hash, approved.tx.content, { signature: approved.tx.signature }));
      for (const answer of ['failed', 404, 409, ...(saved ? ['confirmed'] : [])]) {
        proof.answer = answer;
        proof.calls.length = 0;
        const result = saved ? await retained() : await verify(w, p, approved.hash);
        assert.equal(result.verification.outcome, answer === 'confirmed' ? 'verified' : 'transaction_unconfirmed');
        assert.equal(result.operation.status === 'settled_verified', saved);
        assert.equal(proof.calls.filter(m => m === 'getTransactionProof').length, 1);
      }
    }
    proof.answer = 'confirmed';
    if (!saved) {
      // The separate, unbound wallet reader still leaves the public payment basis open.
      const settled = await verify(w, p, approved.hash);
      assert.equal(settled.operation.status, 'settled_verified');
      assert.equal(settled.verification.outcome, 'not-proven');
      assert.ok(w.coordinates.get(p.operationId).verifiedAt);
    }
    assert.equal((await retained()).verification.outcome, 'verified');
  }
  for (const from of [8, 'not-active']) {
    proof.from = from;
    twoSidedHost(w, proof.checks);
    proof.calls.length = 0;
    assert.equal((await retained()).verification.outcome, 'verified');
    assert.deepEqual(proof.calls, []);
  }
});

test('a two-sided handoff requires its transfer before and after restart, including the next purchase', async t => {
  t.mock.method(performance, 'now', () => 0);
  const { openPaymentRelay, releasePayment } = await import('./helpers/native-payment-relay.mjs');
  const { nativePayloadDigest } = await import('../src/wallet/payload-helpers.mjs');
  const { w, p } = await issued(t, 'TEST-missing-transfer');
  async function check(purchase) {
    // The retained world's ordinary protocol does not bind the two-sided wallet clock.
    bindPaymentStore(w.native.source.journal, w.db);
    const { from: address, target, amountOs, expectedNonce, payload } = w.coordinates.get(purchase.operationId);
    const relay = openPaymentRelay(w.native.source.journal, { nonce: () => w.chainNonce, onWrite: null });
    t.after(() => relay.transport.close());
    const { binding } = await relay.transport.binding({ phase: 'bind', address });
    const request = { phase: 'signature', binding, address };
    for (let i = 0; i < 2; i++) await assert.rejects(relay.transport.binding(request), { code: 'pay_time_over' });
    const transfer = { nonce: expectedNonce, to: target, amountOs, payloadDigest: await nativePayloadDigest(payload.content) };
    const grant = await relay.transport.binding({ ...request, transfer });
    assert.ok(grant.signWithinMs > 0);
    await releasePayment(relay, { address }, grant.leaseId);
    assert.equal(w.operation(purchase).status, 'payment_handoff');
    assert.equal(w.sends(), 0);
  }
  await check(p);
  assert.equal((await w.service.cancel({ accountId: w.accountId, operationId: p.operationId })).cancelled, true);
  // A checked cancellation leaves no open paid order to acknowledge.
  assert.equal(w.ops.history(p.operationId).at(-2).type, 'payment_close_checked');
  const next = await w.issue('TEST-after-missing-transfer', { createNonce: p.expectedNonce });
  await w.restart();
  await check(next);
  w.clock += 900_000;
  const { from: address } = w.coordinates.get(next.operationId);
  const relay = openPaymentRelay(w.native.source.journal, { nonce: () => w.chainNonce, onWrite: null });
  t.after(() => relay.transport.close());
  const { binding } = await relay.transport.binding({ phase: 'bind', address });
  await assert.rejects(relay.transport.binding({ phase: 'signature', binding, address }), { code: 'pay_time_over' });
  assert.equal(w.operation(next).status, 'payment_handoff');
  assert.equal(w.sends(), 0);
});
