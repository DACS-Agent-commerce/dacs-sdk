// Exercise the service writers against SQLite in memory. The CREATE and the
// wallet records are the offline issuance fixture's, with no wallet file.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { paymentPairWriter } from './payment-pair-writer.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
const { setPurchaseAdmission } = await loadAdmissionDouble();
setPurchaseAdmission('testnet-tp1');
const { issuanceWorld } = await import('./purchase-issuance-world.mjs');
const { openDatabase } = await import('./purchase-integrity-database.mjs');
const { createPurchaseOperations } = await import('../../src/host/purchase-ops.mjs');
const { createPurchaseService } = await import('../../src/purchases.mjs');
const { registerPlanFlightReader } = await import('../../src/dacs/protocol-purchases.mjs');
const { canonicalize, contentHash, sha256Hex } = await import('@kynesyslabs/dacs');
const { createProtocolPurchases, createCoordinateStore, readPurchaseIssuance } = await import('../../src/index.mjs');
const { journalHolders, registerDurableJournal } = await import('../../src/wallet/journal-identity.mjs');
const { paymentLane } = await import('../../src/wallet/payment-key-end.mjs');
const { matchesPaymentPair, nativeWalletLaneKey } = await import('../../src/wallet/effect-history.mjs');

const tables = ['accounts', 'challenges', 'operations', 'operation_events', 'approvals', 'write_coordinates'];
const snapshot = db => tables.map(name => db.prepare('SELECT * FROM ' + name).all());

export async function savedPurchase(t, { session = false, recheckCommitment = async () => {} } = {}) {
  const w = await issuanceWorld(t, { restored: true });
  const { terms, accountId, expiresAt, state } = w.operation;
  const { store, now, dacsProtocol: { nativeAgreementPayment: source } } = w.config;
  const { journal } = source;
  const { network, domain, buyer, seller, price, listing, protocol: { jobId } } = terms;
  const chain = { ...w.config.chain, network, pinnedIdentity: domain.chainIdentity,
    networkIdentity: async () => ({ mode: domain.mode, identity: domain.chainIdentity }), getAddressNonce: async () => w.node.nonce };
  const secret = 'TEST-issuance-handoff-00000000000000';
  let db, ops, coordinates, protocol, service, portal, preparing = false;
  const current = () => ops.get(accountId, portal.operationId);
  const coords = () => coordinates.get(portal.operationId);
  const events = () => ops.history(portal.operationId);
  const key = () => paymentLane(source, coords().payload.content).key;
  const locks = new Map(), held = new AsyncLocalStorage();
  const owns = name => held.getStore()?.has(locks.get(name));
  journal.withWalletLock = async (name, work) => {
    if (locks.has(name)) throw Object.assign(new Error('held'), { code: 'journal-busy' });
    const owner = {};
    locks.set(name, owner);
    try { return await held.run(new Set(held.getStore()).add(owner), work, owner); }
    finally { locks.delete(name); }
  };
  journal.withOwnedOrAcquiredLane = (name, work) => owns(name) ? work(locks.get(name)) : journal.withWalletLock(name, work);
  const writePair = paymentPairWriter(w.rows, nativeWalletLaneKey, undefined, { has: owns });
  journal.putPaymentPair = async (lane, intent, row, expected) => {
    try {
      assert.ok(matchesPaymentPair(lane, intent, row));
      assert.ok(!locks.has(intent) || owns(intent));
      await writePair(lane, intent, row, expected);
    } catch (cause) {
      throw Object.assign(new Error('payment pair rejected', { cause }), { code: 'journal-fenced' });
    }
  };
  journalHolders.set(journal, { holder: journal, peers: [journal] });
  registerDurableJournal(journal, { maxKeyBytes: 4096, walletEntries: journal.entries });
  journal.put = async (name, row) => {
    assert.ok(preparing && name === key() && row.stage === 'prepared');
    w.rows.set(name, structuredClone(row));
    w.afterPrepare?.();
  };

  function open(saved) {
    db = openDatabase(':memory:');
    saved?.forEach((rows, i) => {
      for (const row of rows) db.prepare('INSERT INTO ' + tables[i] + ' VALUES (' + Object.keys(row).map(() => '?').join() + ')').run(...Object.values(row));
    });
    ops = createPurchaseOperations({ db, store, now, handoffSecret: secret, handoffTtlMs: 86400000 });
    coordinates = createCoordinateStore({ db, now });
    const options = { ...w.config, db, ops, coordinates, chain };
    protocol = createProtocolPurchases({ ...options, stopped: () => Boolean(w.stop) });
    // Stand in for the seller and challenge verifier, but keep the native
    // payment lane, payment checks and error recovery in the client.
    const serviceProtocol = { ...protocol, available: true, recheckCommitment };
    registerPlanFlightReader(serviceProtocol, protocol);
    service = createPurchaseService({ ...options, protocol: serviceProtocol,
      config: { demAmountEncoding: 'os-string' }, purposes: { APPROVE_PURCHASE: 'TEST-approve' },
      challenges: { verifyAndConsume: () => ({ address: buyer.wallet, challengeId: 'challenge' }) },
      verifier: { verify: async () => w.unavailable ? { transactable: false } : { transactable: true,
        payee: seller.payee, price, contentHash: listing.contentHash, evidence: { chainMode: domain.mode } } } });
  }
  open();
  t.after(() => db.close());
  const at = new Date().toISOString();
  db.prepare('INSERT INTO accounts VALUES (?, ?, ?, NULL, ?)').run(accountId, 'test', buyer.wallet, at);
  db.prepare('INSERT INTO challenges VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)')
    .run('challenge', 'nonce', 'TEST-approve', accountId, '{}', 'test', at, expiresAt);
  state.preparedVerification = { evidence: { chainMode: domain.mode } };
  if (session) {
    const end = Date.parse(expiresAt);
    terms.protocol.sellerTransport = { delegation: true };
    state.protocol.sessionBegin = { scope: { expiresAt: end }, approvalSnapshot: {
      bindingDigest: sha256Hex(canonicalize(w.config.admission.binding)), originalDeadline: end, currentDeadline: end, expiresAt: end } };
    state.protocol.sessionDelegation = { payload: { expiresAt: end } };
  }
  const { operation: { id }, handoffToken } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: jobId, request: { jobId },
    status: 'agreement_pending', terms, termsHash: contentHash(terms), state, expiresAt, jobId });
  portal = { operationId: id, token: handoffToken };
  for (const { type, data } of w.events.slice(1, -1)) ops.record(id, type, data);
  const last = w.events.at(-1);
  ops.transition(id, 'agreement_pending', 'awaiting_approval', { event: last.type, data: last.data });
  w.gate.records[0].operationId = w.gate.records[0].purchaseId = id;

  async function approve(unavailable = false) {
    w.unavailable = unavailable;
    const answer = await service.approve({ ...portal, challengeId: 'challenge', signature: 'TEST-verified' });
    w.unavailable = false;
    assert.equal(answer.operation.status, unavailable ? 'approved' : 'payment_handoff');
    return answer;
  }
  async function prepareGuard(afterPrepare) {
    preparing = true;
    w.afterPrepare = afterPrepare;
    try { await service.nativePaymentLane({ ...portal, key: w.rows.get(w.walletKey).lane }); }
    finally { preparing = false; }
  }
  async function check(status, pay = Boolean(status)) {
    const saved = snapshot(db), rows = structuredClone(w.rows);
    for (const reopen of [false, true]) {
      if (reopen) {
        db.close();
        w.rows.clear();
        for (const [k, v] of structuredClone(rows)) w.rows.set(k, v);
        open(saved);
      }
      const result = await readPurchaseIssuance({ protocol, accountId, operationId: id });
      assert.deepEqual(result, status ? { ...w.proof, payment: { status } } : null);
      assert.deepEqual(await protocol.readIssued(current(), { forPayment: true }), pay ? w.gate : null);
      assert.deepEqual(snapshot(db), saved);
      assert.deepEqual(w.rows, rows);
      assert.equal(w.node.broadcasts, 0);
    }
  }
  return Object.assign(w, { approve, prepareGuard, check, current, coords, events, key,
    handoff: () => service.prepareHandoff(portal),
    report: walletErrorCode => service.reportWalletResult({ ...portal, walletError: 'declined', walletErrorCode }),
    record: (type, data) => ops.record(id, type, data),
    edit: (sql, ...args) => db.prepare(sql).run(...args) });
}
