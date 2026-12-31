import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, contentHash, credentialWords, sha256Hex } from '@kynesyslabs/dacs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
const { vetKey } = await import('@kynesyslabs/dacs');
const admission = await loadAdmissionDouble();
admission.setPurchaseAdmission('testnet-tp1');
const { OperationError, NotWiredError } = await import('../src/client-errors.mjs');
const { TWO_SIDED_PURCHASE_SCHEMA: PURCHASE_STATE_SCHEMA } = await import('../src/purchase-state-schema.mjs');
const { DIRECTED_VET_MARK, DIRECTED_VET_TABLE } = await import('../src/dacs/buyer-directed-vet.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { createPurchaseOperations } = await import('../src/host/purchase-ops.mjs');
const { claimForAddress } = await import('../src/signatures.mjs');
const { UNAVAILABLE_DISPLAY } = await import('../src/dacs/purchase-display.mjs');
const { NO_PAYMENT_REQUEST } = await import('../src/dacs/unpaid-closing.mjs');
const { OWN_LIST_TABLE } = await import('../src/host/own-list-store.mjs');
const { paymentFeeCeilingOs } = await import('../src/public-admission.mjs');
const { createPublicPurchaseService, approvalBinding, displaySnapshot, purchaseNext } = await import('../src/purchases.mjs');
const { buildReviewPrompt, readDisplayFacts } = await import('../src/dacs/purchase-display-facts.mjs');

const accountId = 'local-buyer', wallet = '0x' + '1'.repeat(64), payee = '0x' + '2'.repeat(64);
const buyer = claimForAddress(wallet), seller = claimForAddress(payee), jobId = '01MAQVMWTV5KAR0H50655FG71K';
const txHash = '3'.repeat(64), network = 'demos-testnet';
const { binding: { profile } } = await bindFixture();
const { chainIdentity } = profile;
const requirement = { requirementVersion: '1', required: [], preferredPresentation: 'any' };
const requirementHash = sha256Hex(canonicalize(requirement));
const feeCeilingOs = '5000000000', amountOs = '100';
const broken = () => { throw new Error('unreadable'); };
const secret = 'private-test-value';
const refused = e => e instanceof OperationError && e.code === 'not_found' && e.message === 'purchase not found for this account' && e.details === undefined;

function fixture(t, { twoSided = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'display-')), file = join(dir, 'purchase.db');
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec('PRAGMA journal_mode=WAL');
  db.exec(PURCHASE_STATE_SCHEMA);
  db.exec(DIRECTED_VET_TABLE);
  if (!db.prepare('PRAGMA table_info(operations)').all().some(c => c.name === 'vet_operation_id')) db.exec('ALTER TABLE operations ADD COLUMN ' + DIRECTED_VET_MARK);
  db.exec(`CREATE TEMP TABLE identity_challenges (operation_id TEXT, position INTEGER PRIMARY KEY, state TEXT, why TEXT);
    ${OWN_LIST_TABLE};
    CREATE TEMP TABLE credential_reads (value TEXT);`);
  db.prepare('INSERT INTO accounts VALUES (?, ?, ?, NULL, ?)').run(accountId, 'issuer', 'owner', new Date().toISOString());
  const nowMs = Date.now(), now = () => nowMs, expiresAt = new Date(nowMs + 3600000).toISOString();
  const store = createSqlitePurchaseStore();
  const operations = db => createPurchaseOperations({ db, store, handoffSecret: 'fixture'.repeat(6), handoffTtlMs: 3600000, now });
  const ops = operations(db);
  const terms = {
    buyer: { accountId, wallet }, seller: { claim: seller, payee }, domain: { chainIdentity, mode: 'public-chain-read' },
    listing: { listingId: 'listing', version: 1, contentHash: txHash }, price: { amountOs, amount: '0.0000001' },
    approvalExpiresAt: expiresAt, network, rail: 'DEM', protocol: {
      jobId, ...(twoSided && { wireProfile: profile, partyCheck: 'two-sided', requirement, requirementHash }),
    },
  };
  const initial = {
    stage: 'identity', paymentRequest: NO_PAYMENT_REQUEST, listing: { title: 'Report', buyerRequirement: requirement },
    versionAdmission: { jobId, role: 'seller', party: seller, pin: { base: profile.base, revision: profile.revision } },
    challenge: { sessionNonce: secret },
  };
  const { operation, handoffToken } = ops.createIdempotent({
    accountId, jobId, terms, termsHash: contentHash(terms), state: { protocol: initial }, kind: 'purchase',
    request: {}, idempotencyKey: 'one', status: 'agreement_pending', expiresAt,
  });
  const id = operation.id, p = operation.state.protocol;
  const data = { coords: null, operation, p, id, handoffToken, db, file, ops, operations, nowMs };
  const save = () => db.prepare('UPDATE operations SET status=?, terms=?, state=?, expires_at=? WHERE id=?')
    .run(operation.status, JSON.stringify(operation.terms), JSON.stringify(operation.state), operation.expiresAt, id);
  const event = (type, details) => db.prepare('INSERT INTO operation_events VALUES (?, ?, ?, ?, ?)').run(id, ops.history(id).length + 1, expiresAt, type, JSON.stringify(details));
  db.prepare('INSERT INTO own_list VALUES (?, ?, ?, ?)').run(accountId, seller, JSON.stringify(p.versionAdmission.pin), nowMs);
  const checks = {
    currentProfile: profile, provenUnpaid: () => true, requirementOf: op => op.terms.protocol.requirementHash === requirementHash ? op.terms.protocol.requirement : null,
    credentialsOf: () => {
      const row = db.prepare('SELECT value FROM credential_reads').get();
      return row ? JSON.parse(row.value) : null;
    },
    admission: () => {
      try {
        const entry = db.prepare('SELECT pin FROM own_list WHERE account_id=? AND party=?').get(accountId, seller);
        if (!entry) return { status: 'ended', code: 'ADMISSION-NOT-LISTED' };
        return JSON.parse(entry.pin).revision === profile.revision ? { status: 'ok' } : { status: 'ended', code: 'ADMISSION-OTHER-VERSION' };
      } catch { return { status: 'unknown', code: 'ADMISSION-LIST-UNREADABLE' }; }
    },
  };
  const accounts = { listWallets: () => [{ address: wallet }] };
  const options = { db, now, store, ops, accounts, coordinates: { get: () => data.coords }, config: {}, chain: {},
    purposes: { APPROVE_PURCHASE: 'approve' }, feeCeilingOs, paymentInclusionMarginMs: 180000, purchaseChecks: checks };
  const service = extra => createPublicPurchaseService({ ...options, ...extra });
  const show = extra => service(extra).status(accountId, id, extra?.passiveOnly ? handoffToken : undefined, 'display');
  const facts = extra => displaySnapshot(db, () => readDisplayFacts({ db, operation, coords: data.coords, history: ops.history(id), view: p,
    nowMs, feeCeilingOs, purchaseChecks: checks, approvalBinding, ...extra }));
  const keep = (key, value) => db.prepare('INSERT OR REPLACE INTO directed_vet_rows VALUES (?, ?)').run(key, JSON.stringify(value));
  const body = (evaluatedParty, overallDecision) => ({ jobId, evaluatedParty, overallDecision, requirementHash });
  function own(decision, signed = true) {
    const record = body(seller, decision), signature = signed ? { signer: buyer, value: secret } : null;
    const operationId = 'vet-signature-' + sha256Hex('dacs-composite:v1:' + contentHash(record));
    const receipt = { writer: buyer, contentHash: contentHash({ ...record, signature }) };
    keep(vetKey(buyer, jobId), { operationId, body: record, signature, receipt });
    db.prepare('UPDATE operations SET vet_operation_id=?').run(operationId);
  }
  function pay() {
    own('pass');
    const key = vetKey(seller, jobId) + '/copies', copy = { ...body(buyer, 'pass'), signature: { signer: seller, value: secret } };
    const content = contentHash(copy);
    keep(key, { proven: [{ id: txHash, content, receipt: { writer: seller, contentHash: content } }], unproven: [], notKept: [], leftOut: false });
    keep(key + '/' + txHash, copy);
    operation.status = 'awaiting_approval';
    p.stage = 'seller-committed';
    p.commitment = { signer: seller, contentHash: txHash };
    p.versionAdmission.admittedAt = nowMs;
    const edit = { type: 'balance', operation: 'remove', account: wallet, amount: '500000000' };
    const create = { from: wallet, gcr_edits: [edit, edit], transaction_fee: { network_fee: '200000000', rpc_fee: '0', additional_fee: '0' } };
    const hash = sha256Hex(JSON.stringify(create));
    p.agreement = { artifact: { terms: { deadline: Date.parse(expiresAt) } }, hash, signedProjection: { hash, content: create }, anchorReceipt: { transactionRef: { value: hash } } };
    save();
  }
  function paid() {
    pay();
    operation.status = 'settled_verified';
    p.stage = 'completed';
    p.transfer = { txHash, blockNumber: 8 };
    const report = { text: secret }, payloadHash = contentHash(report);
    p.delivery = { status: 'delivered', report, payloadHash, deliverableRef: { contentHash: payloadHash }, anchorReceipt: { contentHash: payloadHash, writer: seller } };
    p.bundle = { buyerCopyReadBack: true, bundleHash: txHash, buyerSignature: secret, buyerCopyRef: {}, sellerCopyRef: {} };
    data.coords = { operationId: id, verifiedAt: expiresAt, reportedTxHash: txHash, nonceFence: 0, expectedNonce: 1, from: wallet, target: payee, amountOs, network,
      observation: { txHash, chainMode: 'public-chain-read', txStatus: 'confirmed', txNonce: 1, slotConsumed: true, mismatches: [],
        observation: { status: 'included', txHash, blockNumber: 8, payer: wallet, payee, amountOs } } };
    event('broadcast_reported', { txHash, source: 'portal' });
    save();
  }
  return Object.assign(data, { save, event, checks, accounts, service, show, facts, own, keep, pay, paid });
}

test('assembles Start and Pay with matching review hashes and the remaining fee allowance', t => {
  const f = fixture(t);
  const prompt = (d, step) => buildReviewPrompt(f.operation, { step, revision: d.revision, buyer, profile: d.profile,
    network, feeCapOs: d.payment.feeCapOs, maximumDebitOs: d.payment.maximumDebitOs, expiresAt: f.operation.expiresAt, approvalBinding });
  const start = f.show();
  assert.deepEqual(start.actions, ['review Start']);
  assert.equal(start.review.hash, prompt(start, 'Start').hash);
  assert.equal(start.payment.feeCapOs, null);
  f.event('progress', {});
  assert.equal(f.show().review.hash, start.review.hash);
  f.p.signatures = { agreement: secret };
  f.save();
  assert.equal(f.show().review, null);
  f.pay();
  const pay = f.show();
  assert.deepEqual(pay.actions, ['review Pay']);
  assert.equal(pay.buyerAboutSeller.checked, 'nothing');
  assert.equal(pay.payment.feeCapOs, paymentFeeCeilingOs(f.operation, feeCeilingOs));
  assert.equal(pay.payment.feeCapOs, '3800000000');
  assert.equal(pay.payment.maximumDebitOs, '3800000100');
  assert.equal(pay.review.hash, prompt(pay, 'Pay').hash);
  assert.equal(f.show({ feeCeilingOs: undefined }).review, null);
  assert.equal(f.show({ stopped: () => true }).review, null);
  f.p.listing.title = secret;
  f.save();
  assert.equal(f.show().review, null);
});

test('keeps verified payment and delivery independent of list, credential and evaluation reads', t => {
  const f = fixture(t);
  f.paid();
  f.db.exec('DROP TABLE credential_reads; DROP TABLE own_list; DROP TABLE directed_vet_rows');
  const d = f.show();
  assert.equal(d.payment.state, 'paid');
  assert.equal(d.versionMatch.state, 'matched');
  assert.equal(d.credentials.state, 'unknown');
  assert.equal(d.buyerAboutSeller.state, 'unavailable');
  assert.equal(d.delivery, 'verified');
  assert.equal(d.payloadHash, f.p.delivery.payloadHash);
  assert.equal(d.audit, 'verified');
  assert.deepEqual(d.actions, ['check status', 'fetch delivery']);
  assert.ok(Object.isFrozen(d.payment));
  for (const word of [secret, f.handoffToken, 'signature', 'challenge', 'report', 'history', 'approvalUrl', 'operation"']) assert.ok(!JSON.stringify(d).includes(word), word);
  assert.equal(f.show({ passiveOnly: true, purchaseChecks: undefined }).payment.state, 'paid');
});

test('requires a current report and accepted delivery evidence', t => {
  const f = fixture(t);
  f.paid();
  f.p.delivery.report.text = 'changed';
  assert.equal(f.facts().delivery, 'due');
  f.p.delivery.report.text = secret;
  f.p.delivery.evidenceHold = { status: 'rejected' };
  f.save();
  assert.equal(f.show().delivery, 'due');
  assert.equal(f.show().payloadHash, null);
});

test('requires confirmed public evidence, matching coordinates, block and source for payment', t => {
  const f = fixture(t);
  f.paid();
  const obs = f.coords.observation, inner = obs.observation;
  for (const [obj, name, value] of [
    [obs, 'chainMode', 'simulated-fixture'], [obs, 'txStatus', 'pending'], [obs, 'mismatches', ['amount']],
    [obs, 'txNonce', 2], [obs, 'slotConsumed', false], [inner, 'payee', wallet], [inner, 'amountOs', '1'],
    [inner, 'blockNumber', 9], [inner, 'sourceDisposition', 'rejected'], [f.coords, 'network', 'other'],
  ]) {
    const saved = obj[name];
    obj[name] = value;
    assert.equal(f.facts().paymentFinal, false, name);
    assert.equal(f.show().payment.state, 'possible', name);
    assert.ok(f.show().next.includes(f.id));
    if (saved === undefined) delete obj[name];
    else obj[name] = saved;
  }
  f.db.exec("DELETE FROM operation_events WHERE type='broadcast_reported'");
  assert.equal(f.facts().paymentFinal, false);
  assert.equal(f.show().payment.state, 'possible');
});

test('holds open purchases without exact unpaid proof even beyond expiry and reads ended proof locally', t => {
  const f = fixture(t);
  for (const status of ['agreement_pending', 'awaiting_approval', 'approved']) {
    f.operation.status = status;
    f.save();
    f.checks.provenUnpaid = () => true;
    assert.equal(f.show().payment.state, 'not started');
    for (const proof of [() => false, () => undefined, broken, undefined]) {
      f.checks.provenUnpaid = proof;
      assert.equal(f.facts().paymentHeld, true);
      const d = f.show({ now: () => f.nowMs + 7200000 });
      assert.equal(d.payment.state, 'unknown');
      assert.ok(d.next.includes(f.id));
      assert.doesNotMatch(d.next, /new purchase/i);
      assert.equal(d.review, null);
    }
  }
  let calls = 0;
  f.checks.provenUnpaid = () => { calls++; return broken(); };
  f.operation.status = 'cancelled';
  f.save();
  assert.equal(f.show().payment.state, 'not started');
  f.event('cancelled', { reason: 'cancelled by account owner' });
  assert.equal(f.show().payment.state, 'unpaid');
  assert.equal(f.show().delivery, 'not due');
  assert.equal(calls, 0);
});

test('non-two-sided status and portalEvidence use the expiry time without asking provenUnpaid', t => {
  const f = fixture(t, { twoSided: false });
  f.operation.expiresAt = new Date(f.nowMs - 1000).toISOString();
  for (const status of ['agreement_pending', 'awaiting_approval']) {
    f.operation.status = status;
    f.save();
    for (const [label, proof] of [
      ['false', () => false],
      ['throws', broken],
      ['true', () => true],
    ]) {
      let calls = 0;
      f.checks.provenUnpaid = () => { calls++; return proof(); };
      const svc = f.service();
      const read = svc.status(accountId, f.id);
      assert.equal(read.operation.status, 'expired');
      assert.equal(calls, 0, `${status} status calls ${label}`);
      calls = 0;
      const evidence = svc.portalEvidence(f.id, f.handoffToken);
      assert.equal(evidence.actionable, false);
      assert.equal(calls, 0, `${status} portalEvidence calls ${label}`);
    }
  }
});

test('uses one purchase status for the deadline, payment, audit, credentials and version', t => {
  const f = fixture(t), record = f.p.versionAdmission;
  const waiting = ['agreement_pending', 'awaiting_approval'];
  const exposed = ['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified', 'payment_failed', 'payment_mismatch'];
  const ended = ['expired', 'terms_changed', 'cancelled', 'superseded', 'agreement_rejected'];
  for (const status of [...waiting, 'approved', ...exposed, ...ended]) {
    const open = waiting.includes(status) || status === 'approved';
    for (const handoff of ['none', 'present', 'unknown']) for (const saved of [true, false]) {
      f.operation.status = status;
      f.p.versionAdmission = saved ? record : undefined;
      f.p.paymentRequest = handoff === 'unknown' ? undefined : NO_PAYMENT_REQUEST;
      f.p.nativePaymentLaneIssued = handoff === 'present';
      f.save();
      for (const elapsed of [true, false]) for (const coords of [false, true]) {
        f.operation.expiresAt = new Date(elapsed ? f.nowMs : f.nowMs + 3600000).toISOString();
        f.save();
        f.coords = coords ? { operationId: f.id } : null;
        const clear = handoff === 'none' && !coords;
        for (const proof of [true, false, 'true', undefined]) for (const readers of [true, false]) {
          let proofs = 0, admissions = 0, clocks = 0;
          const seen = [];
          const checks = readers ? {
            currentProfile: profile, requirementOf: f.checks.requirementOf,
            admission: () => { admissions++; return { status: 'ok' }; },
            credentialsOf: op => { seen.push(op.status); return null; },
          } : {};
          if (proof !== undefined) checks.provenUnpaid = () => { proofs++; return proof; };
          const d = f.show({
            now: () => { clocks++; return f.nowMs; },
            purchaseChecks: readers || proof !== undefined ? checks : undefined,
          });
          const label = JSON.stringify({ status, elapsed, handoff, coords, saved, proof, readers });
          const expires = waiting.includes(status) && elapsed && clear && proof === true;
          const current = expires ? 'expired' : status, stillOpen = open && !expires;
          const askList = stillOpen && clear;
          const payment = exposed.includes(status) ? 'possible' : clear && (!open || proof === true) ? 'not started' : 'unknown';
          assert.equal(d.status, current, label);
          assert.equal(d.payment.state, payment, label);
          assert.equal(d.audit, stillOpen && payment === 'not started' ? 'pending' : 'unknown', label);
          assert.equal(d.delivery, payment === 'not started' ? 'not due' : 'unknown', label);
          assert.equal(d.credentials.state, readers && stillOpen ? 'not yet' : 'unknown', label);
          assert.equal(d.versionMatch.state, saved ? (askList && !readers ? 'unknown' : 'expected') : (askList ? 'ended' : 'unknown'), label);
          assert.deepEqual(seen, readers ? [current] : [], label);
          assert.equal(admissions, Number(askList && readers && saved), label);
          assert.equal(proofs, Number(open && proof !== undefined), label);
          assert.equal(clocks, 1, label);
          if (expires) {
            assert.equal(d.reason, 'Approval expired', label);
            assert.equal(d.problem, null, label);
            assert.equal(d.review, null, label);
          }
          if (payment !== 'not started') {
            assert.equal(d.review, null, label);
            assert.deepEqual(d.actions, ['check status'], label);
            assert.ok(d.next.includes(f.id), label);
            assert.doesNotMatch(d.reason + d.next, /Approval expired|new purchase|Nothing was paid/i, label);
          }
        }
      }
    }
  }
});

test('restarts from the saved approval window with the same read-only display', t => {
  const f = fixture(t);
  for (const status of ['agreement_pending', 'awaiting_approval']) {
    f.operation.status = status;
    f.save();
    const before = f.ops.history(f.id);
    for (const unpaid of [true, false]) {
      const read = () => {
        const child = spawnSync(process.execPath, ['helpers/display-restart.mjs', f.file, f.id, String(unpaid)], {
          cwd: new URL('.', import.meta.url), encoding: 'utf8',
        });
        assert.equal(child.signal, 'SIGKILL', child.stderr);
        return JSON.parse(child.stdout);
      };
      const display = read();
      assert.deepEqual(read(), display);
      assert.equal(display.status, unpaid ? 'expired' : status);
      assert.equal(display.audit, 'unknown');
      assert.equal(display.credentials.state, unpaid ? 'unknown' : 'not yet');
      assert.equal(display.payment.state, unpaid ? 'not started' : 'unknown');
      assert.equal(display.review, null);
    }
    assert.equal(f.ops.get(accountId, f.id).status, status);
    assert.deepEqual(f.ops.history(f.id), before);
  }
});

test('checks the saved seller, role and job against the own list only before handout', t => {
  const f = fixture(t), record = f.p.versionAdmission;
  assert.equal(f.show().versionMatch.state, 'expected');
  for (const [key, other] of [['jobId', 'other'], ['role', 'buyer'], ['party', buyer]]) {
    f.p.versionAdmission = { ...record, [key]: other };
    assert.equal(f.facts().version.why, 'ADMISSION-MISSING');
  }
  delete f.p.versionAdmission;
  assert.equal(f.facts().version.why, 'ADMISSION-MISSING');
  f.p.versionAdmission = record;
  f.db.prepare('UPDATE own_list SET pin=?').run(JSON.stringify({ revision: 'other' }));
  assert.equal(f.show().versionMatch.why, 'ADMISSION-OTHER-VERSION');
  f.db.exec('DELETE FROM own_list');
  assert.equal(f.show().versionMatch.why, 'ADMISSION-NOT-LISTED');
  f.db.exec('DROP TABLE own_list');
  assert.equal(f.show().versionMatch.why, 'ADMISSION-LIST-UNREADABLE');
  let calls = 0;
  f.checks.admission = () => { calls++; return broken(); };
  f.paid();
  assert.equal(f.show().versionMatch.state, 'matched');
  f.operation.status = 'payment_handoff';
  f.save();
  assert.equal(f.show().versionMatch.state, 'matched');
  assert.equal(calls, 0);
});

test('uses saved credential decisions, dates and limits at the time of this check', t => {
  const f = fixture(t), day = 86400000, judgedAt = f.nowMs;
  const domain = (age, limit) => ({
    claim: 'domain:example.org', standing: 'checked', controlled: true, reason: 'authenticated', decision: 'pass',
    verifiedAt: judgedAt - age * day, validUntil: judgedAt + 300 * day, limitSec: limit * 86400,
    countsUntil: judgedAt + (limit - age) * day, fetchedAt: judgedAt - day, readFor: 'earlier',
    rules: { source: 'in-code', signedBy: null, version: 1 },
  });
  const credentials = [domain(90, 90), domain(91, 90), domain(91, 180),
    ...['error', 'indeterminate', 'fail'].map(decision => ({ ...domain(1, 90), decision, reason: 'claim-malformed' })),
    ...['listed', 'not-listed', 'not-read'].map(note => ({ standing: 'claimed', claim: 'social:example', note }))];
  assert.equal(f.show().credentials.state, 'not yet');
  f.db.prepare('INSERT INTO credential_reads VALUES (?)').run(JSON.stringify({ judgedAt, credentials, notGiven: [] }));
  const items = f.facts().credentials.items;
  assert.deepEqual(items.map(c => c.result), ['pass', 'fail', 'pass', 'error', 'indeterminate', 'fail', null, null, null]);
  assert.equal(items[1].reason, 'older-than-limit');
  assert.equal(items[1].validUntil, new Date(judgedAt - day).toISOString());
  for (const [i, c] of credentials.entries()) assert.equal(items[i].words, credentialWords(c, 'seller', judgedAt).words);
  f.paid();
  assert.deepEqual(f.facts({ nowMs: judgedAt + 365 * day }).credentials.items, items);
  f.db.exec('DELETE FROM credential_reads');
  assert.equal(f.show().credentials.state, 'unknown');
  f.checks.credentialsOf = broken;
  assert.equal(f.facts().credentials, null);
});

test('distinguishes no additional requirement from an unreadable one', t => {
  const f = fixture(t);
  assert.deepEqual(f.show().required, []);
  f.checks.requirementOf = () => ({ ...requirement, primaryClaimSelector: 'domain' });
  assert.match(f.facts().required[0], /seller/);
  f.checks.requirementOf = broken;
  assert.equal(f.show().required, null);
  assert.equal(f.show().review, null);
  assert.equal(f.facts({ purchaseChecks: null }).required, null);
});

test('offers Start only for a retryable unsigned evaluation and keeps inconclusive results unknown', t => {
  const f = fixture(t);
  for (const [decision, state] of [['pass', 'absent'], ['fail', 'failed-unsigned'], ['error', 'unavailable'], ['indeterminate', 'unavailable']]) {
    f.own(decision, false);
    assert.equal(f.show().buyerAboutSeller.state, state);
  }
  f.own('fail', false);
  assert.equal(f.show().review.step, 'Start');
  f.own('fail');
  assert.equal(f.facts().eligible, null);
  f.pay();
  f.own('fail', false);
  assert.equal(f.facts().eligible, null);
});

test('keeps an inconsistent buyer mark separate from conflicting seller copies', t => {
  const f = fixture(t);
  f.pay();
  f.db.exec("UPDATE operations SET vet_operation_id='other'");
  assert.equal(f.show().buyerAboutSeller.state, 'unavailable');
  assert.equal(f.show().sellerAboutBuyer.result, 'passed');
  f.keep(vetKey(seller, jobId) + '/copies', { proven: [{}, {}], unproven: [], notKept: [], leftOut: false });
  assert.equal(f.show().sellerAboutBuyer.state, 'undecided');
  assert.equal(f.show().review, null);
});

test('uses only the most recent challenge of this purchase', t => {
  const f = fixture(t);
  assert.equal(f.show().buyerAboutSeller.state, 'absent');
  const insert = f.db.prepare('INSERT INTO identity_challenges(operation_id, state, why) VALUES (?, ?, ?)');
  for (const [state, why, result] of [['failed', 'late', 'refused'], ['issued', null, 'absent'], ['failed', 'wrong-sender', 'refused'],
    ['attempted', null, 'unavailable'], ['failed', 'job-stopped', 'unavailable'], ['failed', 'check-lost', 'unavailable'], ['accepted', null, 'absent']]) {
    insert.run(f.id, state, why);
    assert.equal(f.show().buyerAboutSeller.state, result);
  }
  assert.equal(f.show().buyerAboutSeller.control, 'proved');
});

test('preserves paid delivery across profile changes and suppresses unsupported reviews', t => {
  const f = fixture(t);
  assert.equal(f.facts({ purchaseChecks: undefined }).eligible, null);
  f.operation.terms.protocol.wireProfile.revision = 'other';
  f.save();
  assert.equal(f.show().reason, 'Verification unavailable');
  f.paid();
  assert.equal(f.show().reason, 'PROFILE-JOB-HELD');
  assert.equal(f.show().next, 'Read delivery.');
  assert.equal(f.show({ purchaseChecks: null }).delivery, 'verified');
  delete f.p.delivery;
  f.save();
  assert.deepEqual(f.show().actions, ['check status']);
  f.p.buyerBundle = { presentedBy: seller };
  f.save();
  assert.deepEqual(f.show(), UNAVAILABLE_DISPLAY);
});

test('checks exact display arguments, ownership and the linked buyer before returning facts', t => {
  const f = fixture(t);
  let reads = 0;
  const { status } = f.service({ ops: { ...f.ops, get(...args) { reads++; return f.ops.get(...args); } } });
  for (const args of [[accountId, f.id, undefined, 'display', undefined], [accountId, f.id, undefined, 'raw'],
    ...['', 'a ', 'a'.repeat(257), '\ud800', 1].map(a => [a, f.id, undefined, 'display']),
    [accountId, 'order-1', undefined, 'display'], ...['', null, 0, false, ' padded', '\ud800'].map(v => [accountId, f.id, v, 'display'])]) {
    assert.throws(() => status(...args), refused);
  }
  assert.equal(reads, 0);
  assert.throws(() => status('foreign', f.id, undefined, 'display'), refused);
  assert.equal(status(accountId, f.id, undefined, 'display').operationId, f.id);
  assert.equal(status(accountId, f.id).operation.id, f.id);
  assert.equal(status(accountId, f.id, undefined).operation.id, f.id);
  f.accounts.listWallets = () => [];
  assert.throws(() => f.show(), refused);
  f.accounts.listWallets = () => [{ address: wallet }];
  f.operation.terms.buyer.accountId = 'foreign';
  f.save();
  assert.throws(() => f.show(), refused);
});

test('requires a valid page capability and buyer access while allowing independent account reads', t => {
  const f = fixture(t);
  let checks = 0;
  const { status } = f.service({ protocol: { assertBuyerAccess(address) { assert.equal(address, wallet); checks++; } } });
  assert.equal(status(accountId, f.id, f.handoffToken, 'display').jobId, jobId);
  assert.equal(checks, 1);
  assert.throws(() => status(accountId, f.id, 'wrong', 'display'), refused);
  const foreign = f.service({ ops: { ...f.ops, getByHandoff: () => ({ ...f.operation, id: 'foreign' }) } });
  assert.throws(() => foreign.status(accountId, f.id, f.handoffToken, 'display'), refused);
  const passive = f.service({ passiveOnly: true });
  assert.throws(() => passive.status(accountId, f.id, undefined, 'display'), refused);
  assert.throws(() => passive.status(accountId, f.id, 'wrong', 'display'), refused);
});

// The stored expiry must lie after the creation time, so the order is moved into the past as a whole.
const endLink = f => f.db.exec("UPDATE operations SET created_at='2000-01-01T00:00:00.000Z', handoff_expires_at='2000-01-01T01:00:00.000Z'");

test('shows the saved state behind an expired link without offering a review', t => {
  const f = fixture(t);
  f.pay();
  const { status } = f.service();
  assert.deepEqual(status(accountId, f.id, f.handoffToken, 'display').actions, ['review Pay']);
  endLink(f);
  const saved = f.db.prepare('SELECT * FROM operations').get(), events = f.ops.history(f.id);
  const ended = status(accountId, f.id, f.handoffToken, 'display');
  assert.equal(ended.operationId, f.id);
  assert.equal(ended.status, 'awaiting_approval');
  assert.equal(ended.review, null);
  assert.ok(!ended.actions.some(a => a.startsWith('review')));
  assert.deepEqual(f.db.prepare('SELECT * FROM operations').get(), saved);
  assert.deepEqual(f.ops.history(f.id), events);
  // The account's own read does not depend on the link and answers as before.
  assert.deepEqual(status(accountId, f.id, undefined, 'display').actions, ['review Pay']);
  f.paid();
  assert.equal(status(accountId, f.id, f.handoffToken, 'display').delivery, 'verified');
});

test('an expired link still approves nothing and a wrong one still shows nothing', async t => {
  const f = fixture(t);
  f.pay();
  endLink(f);
  const service = f.service();
  assert.equal(service.status(accountId, f.id, f.handoffToken, 'display').operationId, f.id);
  assert.throws(() => service.status(accountId, f.id, 'wrong', 'display'), refused);
  assert.throws(() => service.status('foreign', f.id, f.handoffToken, 'display'), refused);
  const link = { operationId: f.id, token: f.handoffToken }, events = f.ops.history(f.id);
  for (const call of [() => service.issueApprovalChallenge(link), () => service.approve(link), () => service.prepareHandoff(link)]) {
    await assert.rejects(async () => call(), e => e instanceof OperationError && e.code === 'not_found' && e.message === 'unknown or invalid approval link');
  }
  assert.throws(() => service.portalOperation(link), e => e instanceof OperationError && e.code === 'not_found');
  assert.equal(f.ops.get(accountId, f.id).status, 'awaiting_approval');
  assert.deepEqual(f.ops.history(f.id), events);
});

test('keeps stopped reads distinct from historical reads', t => {
  const f = fixture(t);
  assert.equal(f.show({ passiveOnly: true }).reason, 'Purchase stopped');
  f.pay();
  assert.equal(f.show({ passiveOnly: true }).review, null);
  f.paid();
  f.p.delivery.report.text = 'z'.repeat(9000);
  const hash = contentHash(f.p.delivery.report);
  f.p.delivery.payloadHash = f.p.delivery.deliverableRef.contentHash = f.p.delivery.anchorReceipt.contentHash = hash;
  f.save();
  assert.equal(f.show({ passiveOnly: true }).delivery, 'verified');
  admission.setPurchaseAdmission('held');
  t.after(() => admission.setPurchaseAdmission('testnet-tp1'));
  const service = f.service();
  assert.throws(() => service.status(accountId, f.id, undefined, 'display'), refused);
  const d = service.status(accountId, f.id, f.handoffToken, 'display');
  assert.equal(d.reason, 'Historical purchase');
  assert.equal(d.payment.state, 'unknown');
  assert.equal(d.payment.txHash, null);
  assert.equal(d.delivery, 'unknown');
  assert.equal(d.review, null);
  assert.ok(!JSON.stringify(d).includes(txHash));
});

test('reads older purchase rows on a read-only connection without changing the file', t => {
  const f = fixture(t);
  f.paid();
  f.db.exec('DROP TABLE directed_vet_rows; ALTER TABLE operations DROP COLUMN vet_operation_id');
  for (const status of ['settled_verified', 'payment_uncertain']) {
    f.operation.status = status;
    f.save();
    f.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const before = readFileSync(f.file);
    const db = new DatabaseSync(f.file, { readOnly: true });
    try {
      const d = f.show({ db, ops: f.operations(db), passiveOnly: true, purchaseChecks: undefined });
      assert.equal(d.payment.state, status === 'settled_verified' ? 'paid' : 'possible');
      assert.notEqual(d.reason, 'PROFILE-JOB-HELD');
      if (status === 'settled_verified') assert.equal(d.delivery, 'verified');
      else assert.ok(d.next.includes(f.id));
    } finally { db.close(); }
    assert.deepEqual(readFileSync(f.file), before);
  }
});

test('reads a single committed revision while a second connection records a handout', t => {
  const f = fixture(t);
  f.operation.status = 'approved';
  f.save();
  const writer = new DatabaseSync(f.file);
  t.after(() => writer.close());
  const changes = () => f.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes(), seq = f.ops.history(f.id).at(-1).seq;
  const d = f.show({ coordinates: { get() {
    writer.exec("BEGIN IMMEDIATE; UPDATE operations SET status='payment_handoff'");
    writer.prepare('INSERT INTO operation_events VALUES (?, ?, ?, ?, ?)').run(f.id, seq + 1, f.operation.expiresAt, 'payment_handoff', '{}');
    writer.exec('COMMIT');
    return null;
  } } });
  assert.equal(d.status, 'approved');
  assert.equal(d.revision, seq);
  assert.equal(d.payment.state, 'not started');
  assert.equal(d.review, null);
  const after = f.show();
  assert.equal(after.revision, seq + 1);
  assert.equal(after.payment.state, 'possible');
  assert.ok(after.next.includes(f.id));
  assert.equal(changes(), before);
});

test('leaves outer transactions alone and releases its snapshot on return and throw', t => {
  const { db } = fixture(t), connection = { exec: sql => db.exec(sql) };
  db.exec('BEGIN IMMEDIATE; DELETE FROM own_list');
  assert.equal(displaySnapshot(connection, broken), UNAVAILABLE_DISPLAY);
  db.exec('ROLLBACK');
  assert.ok(db.prepare('SELECT 1 FROM own_list').get());
  assert.equal(displaySnapshot(connection, () => 1), 1);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
  assert.throws(() => displaySnapshot(connection, () => { throw new OperationError('not_found', 'missing'); }), OperationError);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
});

test('rejects mixed, unsaved and unreadable rows while preserving wiring errors', t => {
  const f = fixture(t);
  const fault = new NotWiredError('reader'), unwired = () => { throw fault; };
  assert.throws(() => f.show({ ops: { ...f.ops, get: unwired } }), e => e === fault);
  assert.throws(() => f.show({ coordinates: { get: unwired } }), e => e === fault);
  assert.throws(() => f.show({ accounts: { listWallets() { throw new OperationError('foreign', secret, { secret }); } } }), refused);
  assert.equal(f.show({ coordinates: { get: broken } }), UNAVAILABLE_DISPLAY);
  f.db.exec('BEGIN IMMEDIATE; ROLLBACK');
  assert.equal(f.show({ ops: { ...f.ops, history: () => [] } }), UNAVAILABLE_DISPLAY);
  f.p.notSaved = true;
  f.save();
  assert.equal(f.show(), UNAVAILABLE_DISPLAY);
  delete f.p.notSaved;
  f.save();
  f.db.exec("UPDATE operations SET job_id='other'");
  assert.equal(f.show(), UNAVAILABLE_DISPLAY);
});

test('uses display guidance and only the matching network name', t => {
  const f = fixture(t);
  assert.equal(purchaseNext(f.operation, null, { next: 'Check status.' }), 'Check status.');
  assert.equal(purchaseNext(f.operation, null, { next: '' }), purchaseNext(f.operation, null));
  assert.equal(f.show().network, network);
  assert.equal(f.show({ networkName: 'testnet' }).network, 'testnet');
  assert.equal(f.show({ networkName: 'mainnet' }), UNAVAILABLE_DISPLAY);
  f.operation.terms.network = 'demos-devnet';
  f.save();
  assert.equal(f.show({ networkName: 'testnet' }), UNAVAILABLE_DISPLAY);
});

test('prepares the display queries against the purchase schema', t => {
  const { db } = fixture(t);
  const source = readFileSync(new URL('../src/dacs/purchase-display-facts.mjs', import.meta.url), 'utf8');
  const statements = [...source.matchAll(/db\.prepare\('([^']+)'\)/g)];
  assert.ok(statements.length >= 5);
  for (const [, sql] of statements) db.prepare(sql);
});

test('only an unpaid unused seller challenge with a saved end offers start again', t => {
  const f = fixture(t), sessionNonce = 'a'.repeat(64);
  f.operation.status = 'agreement_rejected';
  Object.assign(f.p, { stage: 'bootstrap-failed', bootstrapEnd: { kind: 'failed-bootstrap', code: 'context_challenge_expired', local: true },
    challenge: { sessionNonce, expiresAt: f.nowMs }, identity: { bundle: { sessionNonce } }, sessionBegin: { approvalSnapshot: { approved: null } } });
  f.save();
  assert.deepEqual(f.show().actions, ['check status']);
  f.event('protocol_agreement-context', { stage: 'bootstrap-failed', outcome: 'rejected' });
  const shown = f.show();
  assert.equal(shown.payment.state, 'unpaid');
  assert.equal(shown.next, "The seller's challenge expired. Nothing was paid. Start a new purchase when you are ready.");
  assert.deepEqual(shown.actions, ['start again']);
  assert.equal(shown.review, null);
  f.coords = { operationId: f.id };
  assert.deepEqual(f.show().actions, ['check status']);
  assert.doesNotMatch(f.service().status(f.operation.accountId, f.id).next, /nothing was paid/i);
  f.coords = null;
  f.p.signatures = { agreement: 'TEST' };
  f.save();
  assert.deepEqual(f.show().actions, ['check status']);
  assert.doesNotMatch(f.show().next, /nothing was paid/i);
});
