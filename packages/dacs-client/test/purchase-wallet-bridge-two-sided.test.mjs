import { fixtureApproval, offlineBinding, seedApproval } from './helpers/approval-reader.mjs';
// The public purchase wallet bridge over the real storage-anchor bridge, the real Node wallet session, the durable
// wallet journal and a scripted node; the purchase service test replaces only its seller exchange and readers.
// The release of an unsent Agreement CREATE for orders whose saved terms ask for the two-sided check. The answers are those of the ordinary
// orders in purchase-wallet-bridge.test.mjs: a two-sided order asks the same proofs and, before it ends, the proof that nothing was paid.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { registerHooks } from 'node:module';

import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

import { join } from 'node:path';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';

import { agreementConfiguration, agreementInput, LISTED_CLOSING_BUILD, listedBuild, readableNode, SECOND_JOB } from './helpers/agreement-bridge-world.mjs';
import { finalizedWorld } from './helpers/finalized-node-world.mjs';

import { hostDelivery } from './helpers/host-delivery.mjs';
import { T0 } from './helpers/tp1-node-fixture.mjs';

import { resolve } from './helpers/stored-request-flow-loader.mjs';

// The purchase-admission test hook (installed by the fixtures above) must see every src module, so these load after it.
registerHooks({ resolve });
const { openDatabase, transaction, isUniqueViolation } = await import('./helpers/purchase-integrity-database.mjs');
const { createOperationStore } = await import('./helpers/purchase-integrity-operations.mjs');

const { createLocalPurchaseAccount } = await import('../src/host/local-account.mjs');
const { NATIVE_AGREEMENT_PAYMENT, nativeAgreementPaymentConfig } = await import('../src/dacs/native-agreement-payment-consumer.mjs');
const localBuyer = (db, wallet) => createLocalPurchaseAccount({ db, store: { transaction, isUniqueViolation }, wallet, now: () => T0 });
const { createPurchaseService } = await import('../src/purchases.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');

const { OperationError } = await import('../src/client-errors.mjs');
const { DemosSr2Error } = await import('../src/dacs/demos-sr2-adapter.mjs');
const { walletLane, walletLaneKey, DurableWalletJournalError } = await import('../src/wallet/durable-journal.mjs');
const { createWalletLaneView } = await import('../src/wallet/wallet-lane.mjs');

const { nonceLock } = await import('../src/wallet/key-calls.mjs');
const { createPurchaseWalletBridge } = await import('@kynesyslabs/dacs-client/purchase/wallet-bridge');
const { registerCreatePath, DemosSr2BridgeError } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
const { createDevnetNativeCommitmentCapability, DEVNET_NATIVE_COMMITMENT_MARKER } = await import('../src/devnet-demo/commitment-consumer.mjs');
const { createProtocolPurchases, OFFLINE_AGREEMENT_PROFILE, unpaidProofOf } = await import('../src/dacs/protocol-purchases.mjs?wallet-flow');
const { createSourceDemoSellerTransport } = await import('../src/dacs/source-demo-seller-transport.mjs');
const { readOnlyBoundary } = await import('./helpers/read-only-boundary.mjs');

const { buildCountingSigns, inPlainPass, keystoreDir, keystoreWorld } = await import('./helpers/keystore-world.mjs');
const { agreementRequestHash, PAID_WRITE_FEE_CEILING_OS } = await import('../src/index.mjs');

const { OPERATOR_CLOSING } = await import('../src/devnet-demo/operator-approval.mjs');

const bridgeCode = code => error => error instanceof DemosSr2BridgeError && error.code === code;

// A buyer whose wallet session has no paid-write members. Its key signatures are counted; `input` adds to the session's options.
async function walletWorld(t, input) {
  const w = await finalizedWorld(t, { input }), counts = await buildCountingSigns(t, w);
  const reads = readableNode(w.node, w.session.transport.pins.chainIdentity);
  return { w, counts, reads, walletAgreement: agreementConfiguration(w) };
}

// A buyer whose wallet session is opened from a keystore, so its views carry the paid-write members. Key signatures and the
// host's approve calls are counted.
async function paidWalletWorld(t, input = {}, options, file = keystoreDir(t).file()) {
  const approvals = [];
  const w = await keystoreWorld(t, file, { approve: async request => { approvals.push(request.method); return true; }, ...input }, options);
  const counts = await buildCountingSigns(t, w);
  const reads = readableNode(w.node, w.session.transport.pins.chainIdentity);
  return { w, counts, approvals, reads, walletAgreement: agreementConfiguration(w) };
}

// The packaged wallet one operation's bridge requests. It records each request with the options passed beside it and forwards
// every argument. With `loseAnswer` the node takes the CREATE but the answer is lost; with `withholdSend` the answer is unknown,
// nothing reaches the wallet and `saveRequest`, when given, takes the request; with `inPass` the request runs in a plain effect pass
// at `passCeilingOs`, by default the exported paid-write ceiling. `respond(send, input)` makes the answer, by default the wallet's own.
function recordingWallet(w, operation, { loseAnswer = false, withholdSend = false, saveRequest, inPass = false, passCeilingOs = () => PAID_WRITE_FEE_CEILING_OS, respond = send => send(), ...members } = {}) {
  return options => {
    const wallet = w.session.walletFactory(options);
    const own = { ...wallet, ...members, request: async (input, ...rest) => {
      operation.requests.push(input);
      operation.options.push(rest);
      const send = () => wallet.request(input, ...rest);
      operation.sends.push(() => inPlainPass(w, send, passCeilingOs()));
      if (withholdSend) {
        saveRequest?.(input);
        return { success: false, error: { code: 'outcome_unknown' } };
      }
      const answer = await respond(() => (inPass ? inPlainPass(w, send, passCeilingOs()) : send()), input);
      return loseAnswer && answer.success ? { success: false, error: { code: 'outcome_unknown' } } : answer;
    } };
    operation.wallets.push(own);
    return own;
  };
}

// `sends` holds, for each request, the wallet's own send of it with the same permit in a plain effect pass.
const newOperation = () => ({ requests: [], options: [], configurations: [], wallets: [], sends: [] });

// One operation's bridge over a recording wallet; `extra` adds members to the configuration its factory returns.
function operationBridge(w, walletAgreement, { extra = {}, ...sending } = {}) {
  const operation = newOperation();
  operation.bridge = createPurchaseWalletBridge({ walletFactory: () => {
    const configuration = { ...walletAgreement, ...extra, requestWallet: recordingWallet(w, operation, sending) };
    operation.configurations.push(configuration);
    return configuration;
  } });
  return operation;
}

// A host paid-write callback. `answer(approve, request, members)` decides what it returns; `approve(approved = request)` previews
// `approved` through the given members at the limit they carry, or at the exported paid-write ceiling when they carry none, and
// authorizes the complete preview content. `host.ceilingOs()` is that limit, for the pass the send runs in.
function paidHost(answer = approve => approve()) {
  const host = { calls: [], previews: [], permits: [], ceilingOs: () => host.calls.at(-1)?.members.feeCeilingOs ?? PAID_WRITE_FEE_CEILING_OS };
  host.obtain = (request, members) => {
    host.calls.push({ request, members });
    const approve = async (approved = request) => {
      const preview = await members.preparePaidWrite(approved, { feeCeilingOs: host.ceilingOs() });
      host.previews.push(preview);
      const permit = await members.authorizePaidWrite(preview.prepared, preview.content);
      host.permits.push(permit);
      return permit;
    };
    return answer(approve, request, members);
  };
  return host;
}

const paidBridge = (w, walletAgreement, host, sending = {}) => operationBridge(w, walletAgreement, { inPass: true, ...(host ? { passCeilingOs: host.ceilingOs, extra: { obtainPaidWritePermit: host.obtain } } : {}), ...sending });
const planOf = async (w, input) => (await w.journal.entries()).find(([key, value]) => key.startsWith('sr2/adapter/') && value.logicalAddress === input.logicalAddress)?.[1];
// The execute effects the node saw; the readback's storage-program reads carry no body.
const executed = w => w.node.calls.filter(row => row.body?.method === 'execute').map(row => row.body.params[0].extra);
const sendMarks = (w, counts, operation) => ({ requests: operation.requests.length, signed: counts.inSign, effects: executed(w), broadcasts: w.node.broadcasts.length });
const NOTHING_SENT = Object.freeze({ requests: 0, signed: 0, effects: [], broadcasts: 0 });

// A purchase row for the Agreement in `input`, and the purchase service over `walletAgreement` whose seller exchange
// anchors through the service's own anchor adapter and then reads the CREATE back through it. `share` (the `share` of an
// earlier call) reads that call's row instead of creating one. `allowRefusal` hands an anchor answer other than `submitted`
// back to the service; `reconcileFirst` reads the anchor back before anchoring, as the SDK exchange does, and hands any answer
// other than `absent` back. `feeCeilingOs` is the purchase's fee limit and `quotedFeeOs` the fee it reads for one write.
// `feeReads()` counts the service's fee reads.
function purchaseService(t, walletAgreement, input, { share, store, allowRefusal = false, reconcileFirst = false, expiresAt, buyerAccess = { assertWallet() {} }, feeCeilingOs = '50000000000', quotedFeeOs = 1n, native = false } = {}) {
  const { artifact, logicalAddress } = input, agreementHash = contentHash(artifact);
  // The exchange below stands in for the seller, and the seller command client answers the commit command offline.
  const sessionKey = 'a'.repeat(64);
  const sellerTransport = createSourceDemoSellerTransport({ authority: 'TEST-wallet-bridge', delegatedCommandsFor: () => ({ endpoint: 'https://seller.invalid', approval }), sessionPolicyFor: () => ({}), endpointProofFor: () => ({}), effectBoundary: readOnlyBoundary });
  share ??= purchaseRow(t, walletAgreement, input, sellerTransport, sessionKey, expiresAt, store, native);
  const { db, ops, op } = share, coordinates = createCoordinateStore({ db });
  const handBack = (answer, stage) => ({ disposition: answer.disposition, stage, reason: answer.reason });
  let feeReads = 0;
  globalThis[Symbol.for('TEST-wallet-protocol-flow')] = {
    payment: native ? nativeAgreementPaymentConfig(walletAgreement.sourceCapability, { walletConfig: walletAgreement,
      sellerSr2Commitment: { publicProjection: true }, ops, coordinates, now: () => T0 }) : null,
    evidence: null, chain: { readCommitment: async () => ({ status: 'indeterminate', reason: 'TEST-readback-pending' }) },
    answer: async () => { throw new Error('TEST-seller-offline'); },
    async exchange({ anchorAdapter }) {
      const anchorInput = { artifact, agreementHash, logicalAddress };
      if (reconcileFirst) {
        const seen = await anchorAdapter.reconcileAgreementAnchor(anchorInput);
        if (seen.disposition !== 'absent') return handBack(seen, 'reconcile');
      }
      const submitted = await anchorAdapter.anchorAgreement(anchorInput);
      if (allowRefusal && submitted.disposition !== 'submitted') return handBack(submitted, 'anchor');
      assert.equal(submitted.disposition, 'submitted');
      const anchored = await anchorAdapter.reconcileAgreementAnchor(anchorInput);
      assert.equal(anchored.disposition, 'present');
      return { disposition: 'anchored', result: { agreement: artifact, agreementHash, agreementRef: anchored.value.ref, anchorReceipt: anchored.value.anchorReceipt } };
    },
  };
  const authority = 'TEST-RUN-bridge00000';
  const nativeSellerCommitment = createDevnetNativeCommitmentCapability({ authority });
  // The seller session delegation this admission would scope is never reached: the exchange above stands in for the seller.
  const admission = { binding: offlineBinding, currentLocal: () => ({}) };
  const approval = fixtureApproval({ db, binding: admission.binding, approvedAt: T0 });
  // The exchange above also stands in for the Listing reads: none is made.
  const listingVerifier = { verify: () => assert.fail('no Listing read') };
  const limits = native ? { receiptFeeCeilings: { payFeeCeilingOs: '1000', anchorFeeCeilingOs: '2000' }, buyerMandateCapOs: '100000000000' } : {};
  const service = createProtocolPurchases({ db, ops, admission, coordinates, ...limits, dacsProtocol: { walletAgreement, nativeSellerCommitment, sellerTransport,
    ...(native ? { nativeAgreementPayment: walletAgreement.sourceCapability } : {}) },
    listingVerifier, service: { kind: 'fixed-text' }, store: { transaction, isUniqueViolation }, buyerAccess, now: () => T0, feeCeilingOs, chain: { getTransactionFees: async () => { feeReads += 1; return quotedFeeOs; } } });
  return { service, ops, share, coordinates, feeReads: () => feeReads, get: () => ops.get(op.accountId, op.id) };
}

// The purchase row for `input` in a new database, which closes when the test ends. By default the purchase stays inside
// its approval window on the wall clock as well as on the T0 service clock.
function purchaseRow(t, walletAgreement, input, sellerTransport, sessionKey, expiresAt = new Date(Math.max(T0, Date.now()) + 3600000).toISOString(), store, native = false) {
  if (!store) {
    const directory = mkdtempSync(join(tmpdir(), 'purchase-wallet-bridge-'));
    store = openPurchase(t, join(directory, 'state.sqlite'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    store.db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('TEST-buyer', 'TEST', 'TEST-buyer', new Date(T0).toISOString());
  }
  const { db, ops, path } = store;
  const { artifact, logicalAddress } = input, agreementHash = contentHash(artifact);
  const seller = artifact.parties.find(party => party.role === 'seller').primaryClaim, payout = artifact.terms.payoutBindings[0];
  const terms = { approvalExpiresAt: expiresAt, buyer: { wallet: '0x' + input.writer.slice('did:demos:agent:'.length) }, seller: { claim: seller, payee: payout.payeeAddress },
    price: { amountOs: '1000000000' }, listing: { ...artifact.listingRef }, network: walletAgreement.network, rail: payout.railId,
    protocol: { transportBinding: walletAgreement.sourceCapability.transportBinding, jobId: artifact.jobId, profile: OFFLINE_AGREEMENT_PROFILE, wireProfile: 'TEST-wire-profile',
      sellerAgent: 'https://seller.invalid', sellerCommitment: DEVNET_NATIVE_COMMITMENT_MARKER, sellerAgreementProjection: 'public-signed-create', sellerTransport: sellerTransport.declaration } };
  // The retained Listing names the seller endpoint the seller client is built for.
  const protocol = { stage: 'agreement-signing', signatures: { agreement: 'TEST-retained-signature' }, planned: { plan: { agreementHash }, draft: artifact, anchorAddress: logicalAddress },
    sessionDelegation: { payload: { sessionPublicKey: sessionKey, expiresAt: T0 + 1_800_000 }, signature: 'TEST-delegation' },
    listing: { seller: { publicEndpoint: 'https://seller.invalid' } },
    sessionCommandCapability: { token: 'TEST-session-capability', scope: {}, generation: 1, expiresAt: T0 + 1_800_000 },
    sessionBegin: { scope: { jobId: artifact.jobId, buyer: input.writer, seller, listingPin: { ...artifact.listingRef }, contextScopeHash: 'c'.repeat(64),
      agreementHash: null, route: '/dacs/v1/sessions/begin', expiresAt: T0 + 1_800_000 } }, agreementBinding: { agreementHash } };
  const accounts = native ? localBuyer(db, terms.buyer.wallet) : null;
  if (native) {
    terms.price.amount = '1';
    terms.domain = { network: terms.network, rail: terms.rail, mode: 'public-chain-read', chainIdentity: walletAgreement.sourceCapability.pins.chainIdentity };
    terms.protocol.nativePayment = NATIVE_AGREEMENT_PAYMENT;
  }
  const op = ops.createIdempotent({ accountId: accounts?.accountId ?? 'TEST-buyer', kind: 'purchase', idempotencyKey: store.op ? artifact.jobId : 'TEST', request: {}, status: 'agreement_pending', terms, termsHash: agreementHash,
    state: { protocol }, expiresAt, jobId: artifact.jobId }).operation;
  seedApproval(db, op, offlineBinding, T0);
  // The portal checks both the fixture clock and the wall clock.
  if (native) db.prepare('UPDATE operations SET handoff_expires_at = expires_at WHERE id = ?').run(op.id);
  return { db, ops, op, path, accounts };
}

function openPurchase(t, path) {
  const db = openDatabase(path, { twoSided: true });
  t.after(() => { if (db.isOpen) db.close(); });
  const ops = createOperationStore({ db, handoffSecret: 'TEST-only-wallet-bridge-secret-000000000', now: () => T0 });
  return { db, ops, path };
}

// Makes the saved order of `purchase` a two-sided one after its CREATE went out: its end and the release of its plan then follow the
// two-sided rules. The check itself needs both parties' records, which no order here has, so it cannot run before.
function markTwoSided({ share: { db }, get }) {
  const { id, terms, state } = get();
  if (terms.protocol.partyCheck === 'two-sided') return;
  terms.protocol.partyCheck = 'two-sided';
  state.protocol.paymentRequest = 'no payment request yet';
  db.prepare('UPDATE operations SET terms = ?, state = ? WHERE id = ?').run(JSON.stringify(terms), JSON.stringify(state), id);
  assert.equal(get().terms.protocol.partyCheck, 'two-sided');
}

const CREATE_LIMIT = '2000000000', NEXT_LIMIT = '3000000000';
// The refusals that come after the handoff and before the signature. Only a wallet without permits asks its buyer at that point.
const REFUSALS = [
  { path: 'with a permit', permit: true, code: 'write-fee-cap' },
  { path: 'with a permit, the fee rose after the approval', permit: true, code: 'paid_approval_mismatch' },
  { path: 'direct', permit: false, code: 'write-fee-cap' },
  { path: 'direct, the buyer declines', permit: false, code: 'user_rejected' },
];

// A wallet that refuses a CREATE limited to CREATE_LIMIT as the row says from `refuse()` on. After `relent()` nothing but its limit can
// refuse a CREATE, at the network fee given or the one before. `answer` is the part of the host that approves with a permit.
async function refusingWallet(t, { permit, code }) {
  const buyer = { declines: false, lateFee: false };
  const world = await (permit ? paidWalletWorld(t) : walletWorld(t, { approve: async () => !buyer.declines })), { reads } = world;
  const refuse = () => {
    reads.networkFee = code === 'write-fee-cap' ? 2 : 1;
    buyer.lateFee = code === 'paid_approval_mismatch';
    buyer.declines = code === 'user_rejected';
  };
  const relent = (networkFee = reads.networkFee) => { reads.networkFee = networkFee; buyer.lateFee = buyer.declines = false; };
  const answer = async approve => {
    const given = await approve();
    if (buyer.lateFee) reads.networkFee = 2;
    return given;
  };
  return { ...world, refuse, relent, answer };
}

// That wallet with the CREATE of a first Agreement to refuse. `bridge(sending)` is a new bridge of the buyer, `next()` anchors the
// CREATE of a second Agreement through one, and `left()` is what the key, the node and the journal have seen of all of them.
async function refusingBuyer(t, refusal) {
  const world = await refusingWallet(t, refusal), { w, counts, walletAgreement } = world;
  const input = await agreementInput(w), nextInput = await agreementInput(w, SECOND_JOB), host = paidHost(world.answer);
  const bridge = sending => (refusal.permit ? paidBridge(w, walletAgreement, host, sending) : operationBridge(w, walletAgreement, sending));
  const next = () => { world.relent(); return bridge().bridge.anchor(nextInput, NEXT_LIMIT); };
  const left = async () => ({ signed: counts.inSign, effects: executed(w), broadcasts: w.node.broadcasts.length,
    kept: new Set((await w.journal.entries()).flatMap(([, value]) => value?.signedTransaction?.hash ?? [])).size });
  world.refuse();
  return { ...world, host, input, nextInput, bridge, next, left, plan: () => planOf(w, input) };
}
const NOTHING_LEFT = Object.freeze({ signed: 0, effects: [], broadcasts: 0, kept: 0 });

const refusalAnswer = code => ({ success: false, error: { code } });
// The SDK's own bridge, with the retirement a host calls after a denial.

// A program with the name of this buyer's Agreement, by default one of another owner, at another address.

// The other refusals the wallet raises only before its key is called.

// From this call until the returned one, `answer(row)` stands in for the node's answer to `message`.

// The events that dropped this purchase's retained CREATE intent, by reason.
const droppedIntents = (purchase, row) => purchase.ops.history(row.id).filter(event => event.type === 'protocol_wallet_anchor_not_issued').map(event => event.data.reason);

// The wallet journal with a lock that holds nothing: the purchase lock of a call that never returns is not waited on.
const withoutLocks = journal => ({ get: key => journal.get(key), put: (key, value) => journal.put(key, value), entries: () => journal.entries(), withWalletLock: (_key, work) => work() });

// A host whose approval prompt never settles, as when its process is killed while the prompt is open. `asked` resolves once it is entered.

const retired = { retired: true };
const retiredPlan = (plan, reason = 'purchase-ended-before-handoff') => ({ ...plan, stage: 'denied-unsigned', retirement: { reason } });

// The protocol is loaded under a second name here, so the service cannot look its no-payment proof up and is given it.
function purchasesFor({ share: { db, ops }, coordinates, service: protocol }, now = () => T0) {
  return createPurchaseService({ db, ops, coordinates, protocol, purchaseChecks: { provenUnpaid: unpaidProofOf(protocol) }, config: {}, store: { transaction, isUniqueViolation },
    purposes: { APPROVE_PURCHASE: 'TEST' }, now });
}

// `direct` lets the service build its own bridge; `unpaid` gives it a bridge without the host's part, for a wallet that takes no permits;
// `unlocked` gives it the journal without its locks and `bridge` supplies a replacement bridge.
async function endablePurchase(t, world, { jobId, store, answer = () => null, sending, expired, direct, unpaid, unlocked, feeCeilingOs, bridge } = {}) {
  const { w, walletAgreement } = world, host = paidHost(answer), input = await agreementInput(w, jobId);
  const operation = direct ? newOperation() : unpaid ? operationBridge(w, walletAgreement, sending) : paidBridge(w, walletAgreement, host, sending);
  let bridges = 0;
  const config = direct
    ? { ...walletAgreement, walletFactory: recordingWallet(w, operation), obtainPaidWritePermit: host.obtain }
    : { ...walletAgreement, ...(unlocked ? { journal: withoutLocks(w.journal) } : {}), bridgeFor: () => { bridges++; return bridge ?? operation.bridge; } };
  const purchase = purchaseService(t, config, input, { store, allowRefusal: true, expiresAt: new Date(expired ? T0 : 8e12).toISOString(), feeCeilingOs });
  const service = purchasesFor(purchase);
  const { accountId, id: operationId } = purchase.get(), request = { accountId, operationId };
  const submit = () => purchase.service.submitAgreement(purchase.get());
  const cancel = () => { markTwoSided(purchase); return service.cancel(request); };
  const plan = () => planOf(w, input);
  const snapshot = async () => canonicalize([purchase.get(), purchase.ops.history(operationId), await w.journal.entries()]);
  const marks = () => ({ ...sendMarks(w, world.counts, operation), nodes: w.node.calls.length, fees: purchase.feeReads(),
    bridges, wallets: operation.wallets.length, captures: host.calls.length });
  const retire = (call = () => service.retireUnsentAgreementPlan(request)) => withoutEffects(marks, call);
  // `byPlan` is false for a refusal the purchase's own records or the host's delivery record decide, not the saved plan.
  const refused = async (code, call, check = () => {}, byPlan = code.startsWith('agreement_') && code !== 'agreement_anchor_unproven') => {
    const before = await snapshot();
    await assert.rejects(retire(call), error => {
      assert.equal(error.code, code, error.stack);
      if (!code.startsWith('journal-')) assert.ok(error instanceof OperationError);
      if (byPlan) assert.ok(error.cause instanceof DemosSr2Error);
      check(error);
      return true;
    });
    assert.equal(await snapshot(), before);
  };
  return { ...world, purchase, input, request, config, operation, service, submit, cancel, plan, snapshot, marks, retire, refused, host };
}

async function withoutEffects(marks, call) {
  const before = marks();
  try { return await call(); } finally { assert.deepEqual(marks(), before); }
}

async function secondCapture(t, first, fenced = false) {
  const second = await endablePurchase(t, first, { jobId: SECOND_JOB });
  if (fenced) {
    await second.submit();
    assert.deepEqual(droppedIntents(second.purchase, second.purchase.get()), ['wallet-fenced']);
    assert.equal(second.host.calls.length, 0);
    assert.equal(await second.plan(), undefined);
  }
  return async () => {
    await second.submit();
    assert.deepEqual(second.host.calls.map(c => c.request.params[0].logicalAddress), [second.input.logicalAddress]);
    assert.deepEqual(sendMarks(second.w, second.counts, second.operation), NOTHING_SENT);
  };
}

// The same page, but its host was killed before an answer, so nothing after the question ran. Retirement runs on the locked journal.

const planKey = plan => 'sr2/adapter/' + plan.planId;
const laneFor = (p, plan) => walletLaneKey(walletLane({ network: p.config.network,
  chainIdentity: p.config.sourceCapability.pins.chainIdentity, address: plan.owner }));

// Another Agreement plan of the wallet behind `p`, written by the adapter itself into rows of its own. With `handedOut` its handoff is issued too.

// Saves the end of such a handed-out plan: the wallet's closed row of its own request, and then the plan.

// The wallet's record of another Agreement CREATE that it signed at `nonce` and sent: the exact signed bytes with their hash and signature,
// and the terms it approved.

// The child process `helpers/<file>`; `answer()` is its next message.
function childProcess(t, file, args = []) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = fork(new URL('./helpers/' + file, import.meta.url), args, { env, execArgv: [] });
  t.after(() => { if (child.connected) child.kill(); });
  const answer = () => new Promise((resolve, reject) => {
    const exited = code => reject(new Error(file + ' exited with code ' + code));
    child.once('exit', exited);
    child.once('message', value => { child.off('exit', exited); resolve(value); });
  });
  return { child, answer };
}

// A child process with its own openers. Each call opens the stores of `p` in it and returns the start of its one call on them.

const END_STATUSES = ['cancelled', 'expired', 'agreement_rejected', 'terms_changed'];

// A purchase whose approved Agreement request went into the host's delivery, not to the wallet. `retirer(read, config)` is the release of
// a service whose host gives `read` as its delivery record. With `saved: false` the host stopped before it saved its row.
async function deliveredPurchase(t, { world, saved = true } = {}) {
  let delivery;
  const p = await endablePurchase(t, world ?? await paidWalletWorld(t), { answer: approve => approve(),
    sending: { withholdSend: true, saveRequest: request => { if (saved) delivery.save(request); } } });
  delivery = hostDelivery(p.purchase.share);
  await p.submit();
  assert.equal((await p.plan()).stage, 'handoff-issued');
  const end = status => { markTwoSided(p.purchase); return status === 'cancelled' ? p.cancel() : p.purchase.ops.transition(p.request.operationId, 'agreement_pending', status); };
  const retirer = (readAgreementDelivery = delivery.read, config = p.config) => {
    const hosted = purchaseService(t, { ...config, readAgreementDelivery }, p.input, { share: p.purchase.share });
    return async () => {
      try { return await purchasesFor(hosted).retireUnsentAgreementPlan(p.request); } finally { assert.equal(hosted.feeReads(), 0); }
    };
  };
  const refusedByRecord = (code, call, check) => p.refused(code, call, check, false);
  return { ...p, delivery, end, retirer, refusedByRecord };
}

// The same purchase after a restart of its host: both stores are opened again, and a release that reached a wallet would fail.

// A copy of a store none of whose openers is in a transaction.

// Closes the wallet session as the node takes the `at` call of the Agreement CREATE, so the wallet's lease release, which
// follows the send, is refused `transport_closed`. The close is not awaited: it waits for the request in flight.

// What the Agreement CREATE came to before the wallet session closed, and the answer the wallet must still give.

// A buyer of its own process over the journal file of \`w\`, with its own node. \`run(message)\` sends it one message and is its next answer.

// The wallet's own record of one CREATE: `request-taken` before the wallet is entered, `key-called` before the key, `key-closed` for good.
const keyRowKey = (p, plan, nativeAddress = plan.nativeAddress) => 'sr2/wallet/' + JSON.stringify([p.walletAgreement.network, p.walletAgreement.sourceCapability.pins.chainIdentity, plan.owner, nativeAddress]);
const keyRow = async p => (await p.w.journal.get(keyRowKey(p, await p.plan()))) ?? null;

const requestHashOf = request => agreementRequestHash(request.params[0]);
const NONE = [0, [], 0];

const countsOf = p => [p.counts.inSign, executed(p.w), p.w.node.broadcasts.length];
const eventsOf = p => droppedIntents(p.purchase, p.purchase.get());

// The release of `p` by a host with the delivery record `read`, or with none.
function hostedRetire(t, p, read, config = p.config) {
  markTwoSided(p.purchase);
  const hosted = purchaseService(t, { ...config, ...(read ? { readAgreementDelivery: read } : {}) }, p.input, { share: p.purchase.share });
  return () => purchasesFor(hosted).retireUnsentAgreementPlan(p.request);
}
// The four things a host's record can say of the request with `requestHash`. `reads()` counts how often a host was asked.
function hostRecords(requestHash) {
  let reads = 0;
  const answers = delivery => ({ operationId }) => { reads++; return { operationId, complete: true, delivery }; };
  return { reads: () => reads, none: undefined, neverFetched: answers({ state: 'issued', requestHash }), claimed: answers({ state: 'claimed', requestHash }),
    unreadable: () => { reads++; throw new Error('the delivery store cannot be read'); } };
}
const HOSTS = ['neverFetched', 'claimed', 'unreadable'];
// The answer of a host that gave the request with `requestHash` to this wallet alone. `reads()` counts how often it was asked.

// A new permit of this process for `request`, through the wallet view the bridge uses; returns the code of its one send.
async function sendWithNewPermit(p, request) {
  const wallet = p.w.session.walletFactory({ anchorJournal: createWalletLaneView({ journal: p.w.journal }) }), feeCeilingOs = PAID_WRITE_FEE_CEILING_OS;
  const { prepared, content } = await wallet.preparePaidWrite(request, { feeCeilingOs }), paidApproval = await wallet.authorizePaidWrite(prepared, content);
  const answer = await inPlainPass(p.w, () => wallet.request(request, { paidApproval }), feeCeilingOs);
  return answer.success ? 'sent' : answer.error.code;
}
const heldPermitCode = async p => { const answer = await p.operation.sends[0](); return answer.success ? 'sent' : answer.error.code; };

// A cancelled purchase whose CREATE a buyer in another process anchors over the same journal, up to the point `at` of `issued-handoff-child.mjs`.
// There the other process dies or waits; `go(message)` lets it go on and returns how it ended. This process signs and sends nothing itself.
async function childPurchase(t, at, then) {
  const world = await paidWalletWorld(t), seen = [];
  Object.assign(world.w.node, listedBuild);
  const { child } = childProcess(t, 'issued-handoff-child.mjs', [world.w.path, '0', keystoreDir(t).file(), world.w.session.wallet.getPublicAccount().address, at]);
  const gone = once(child, 'exit');
  child.on('message', message => seen.push(message));
  const event = async name => {
    for (;;) {
      const found = seen.find(message => message.event === name);
      if (found) return found;
      assert.ok(!seen.some(message => message.event === 'done'), `the child finished before ${at}`);
      await Promise.race([once(child, 'message'), gone.then(exit => assert.fail(`the other process ended at ${JSON.stringify(exit)} before ${name}`))]);
    }
  };
  await event('ready');
  const anchor = async () => {
    child.send({ op: 'anchor', at, then });
    if (then === 'die') assert.equal((await gone)[1], 'SIGKILL');
    else await event('at');
    return { status: 'indeterminate', code: 'outcome_unknown' };
  };
  // The purchase enters the child process through the registered CREATE path. Only the child runs the wallet bridge.
  const bridge = { anchor, resume: anchor };
  registerCreatePath(bridge, { anchor, observe: bridge.resume });
  const p = await endablePurchase(t, world, { bridge });
  await p.submit();
  const { request } = await event('asked');
  assert.equal(seen.some(message => message.event === 'done'), false);
  await p.refused('invalid_state');
  assert.equal((await p.cancel()).cancelled, true);
  const reached = seen.find(message => message.event === 'at')?.counts;
  return { ...p, createRequest: request, reached, requestHash: requestHashOf(request), go: async (message = {}) => { child.send({ op: 'go', ...message }); return event('done'); } };
}

// A purchase that is approved and sent through a bridge whose journal can be changed: `journal.<method>` replaces a method and gets the
// real one last. `enter(send, world)` runs in the place of the one send, which runs in a pass with `checks`.
async function hookedPurchase(t, { enter = send => send(), checks = [] } = {}) {
  const world = await paidWalletWorld(t), hooks = {}, real = world.w.journal;
  Object.assign(world.w.node, listedBuild);
  const hooked = Object.fromEntries(['get', 'put', 'withWalletLock'].map(name => [name, (...args) => (hooks[name] ?? ((...rest) => rest.pop()(...rest)))(...args, real[name])]));
  const walletAgreement = { ...world.walletAgreement, journal: { ...real, ...hooked } };
  const isKeyRow = key => key.startsWith('sr2/wallet/') && JSON.parse(key.slice('sr2/wallet/'.length)).length === 4;
  const p = await endablePurchase(t, { ...world, walletAgreement }, { answer: approve => approve(),
    sending: { inPass: false, respond: send => enter(() => inPlainPass(world.w, send, p.host.ceilingOs(), checks), { w: world.w, hooks, isKeyRow }) } });
  return { ...p, hooks, isKeyRow, config: { ...p.config, journal: real }, requestHash: () => requestHashOf(p.operation.requests[0]) };
}

// The session looks up each purchase in the same store as the service. A restart opens both files again.

// The local signer can close its call, at the earliest with the last block that can run the signed request. A host delivery record cannot
// establish which block its signer used.

// A cancelled purchase whose CREATE never entered this wallet, with `row(requestHash)` as the wallet's own row of it.

// An ended purchase that saved the host's outcome before its plan was handed out, with `row(requestHash)` as the wallet's own row, if any. The plan
// is the prepared one: the handoff alone adds the network, the chain identity and the wallet's profile.

test('every other answer of the wallet keeps the handoff issued and starts no retirement', async t => {
  const p = await refusingBuyer(t, REFUSALS[2]), { w } = p, thrown = new Error('TEST-wallet-threw');
  await assert.rejects(p.bridge({ enforcesFeeCeiling: undefined }).bridge.anchor(p.input, CREATE_LIMIT), bridgeCode('paid-write-limit-unsupported'));
  const prepared = await p.plan();
  assert.equal(prepared.stage, 'prepared');
  const codes = ['payload_mismatch', 'sdk_error', 'locked', 'confirm_rejected', 'upstream_unavailable', 'outcome_unknown', OPERATOR_CLOSING,
    'paid_approval_used', 'paid_approval_required', 'journal_error', 'internal_error', 'TEST-unknown', undefined];
  const rows = [...codes.map(code => [`the code ${code}`, () => refusalAnswer(code)]), ['no answer', () => undefined], ['a null answer', () => null], ['an empty answer', () => ({})],
    ['a refusal without an error', () => ({ success: false })], ['a thrown error', () => { throw thrown; }]];
  for (const [label, answer] of rows) {
    await w.journal.put(planKey(prepared), prepared);
    const seen = async () => canonicalize([w.node.calls.length, await w.journal.entries()]);
    let before;
    const { bridge } = p.bridge({ respond: async () => { before = await seen(); return answer(); } });
    const outcome = await bridge.anchor(p.input, CREATE_LIMIT).then(({ status }) => status, error => { assert.equal(error, thrown, label); return 'thrown'; });
    assert.notEqual(outcome, 'native-read-visible', label);
    assert.equal((await p.plan()).stage, 'handoff-issued', label);
    assert.equal(await seen(), before, label + ': no node read and no journal write after the answer');
  }
  await assert.rejects(p.next(), { code: 'wallet-fenced' });
  assert.deepEqual(await p.left(), NOTHING_LEFT);
});

test('an ended purchase whose Agreement request was never fetched frees the wallet with an issued record, and keeps it held with none', async t => {
  for (const status of END_STATUSES) {
    for (const saved of [true, false]) {
      const p = await deliveredPurchase(t, { saved }), before = await p.plan(), label = status + ', saved: ' + saved;
      assert.deepEqual(p.delivery.read(p.request).delivery, saved
        ? { state: 'issued', requestHash: sha256Hex(canonicalize(p.operation.requests[0].params[0])) } : null, label);
      await secondCapture(t, p, true);
      await p.refusedByRecord('invalid_state', p.retirer());
      await p.end(status);
      const steps = [], { db } = p.purchase.share;
      const journal = { ...p.w.journal, withWalletLock: (key, work) => p.w.journal.withWalletLock(key, async () => {
        steps.push('lock ' + key);
        try { return await work(); } finally { steps.push('release ' + key); }
      }) };
      const read = request => {
        steps.push('read');
        assert.deepEqual(request, p.request);
        assert.throws(() => db.exec('BEGIN'), /within a transaction/);
        return p.delivery.read(request);
      };
      const attempt = p.retirer(read, { ...p.config, journal });
      if (saved) assert.deepEqual(await p.retire(attempt), retired, label);
      else await p.refusedByRecord('agreement_delivery_unproven', attempt);
      const purchaseLock = 'plugin/agreement/' + p.request.operationId, lane = laneFor(p, before);
      const number = nonceLock(p.config.sourceCapability.pins, { from: before.owner, nonce: before.nonce });
      assert.deepEqual(steps, ['lock ' + purchaseLock, 'lock ' + lane, 'lock ' + number, 'read', 'release ' + number, 'release ' + lane, 'release ' + purchaseLock], label);
      if (!saved) {
        assert.deepEqual(await p.plan(), before, label);
        assert.equal(p.purchase.get().status, status);
        assert.ok(p.purchase.get().state.protocol.walletAnchor, label);
        assert.deepEqual(droppedIntents(p.purchase, p.purchase.get()), [], label);
        await secondCapture(t, p, true);
        continue;
      }
      assert.deepEqual(await p.plan(), retiredPlan(before, 'purchase-ended-before-fetch'), label);
      assert.equal(p.purchase.get().status, status);
      assert.equal(p.purchase.get().state.protocol.walletAnchor, null, label);
      assert.deepEqual(droppedIntents(p.purchase, p.purchase.get()), ['request-not-fetched'], label);
      const after = await p.snapshot(), readOnly = { ...p.config, journal: { ...p.w.journal, put: () => assert.fail('a repeat wrote to the journal') } };
      for (const repeat of [p.retirer(p.delivery.read, readOnly), p.retirer(() => assert.fail('a repeat needs no record'), readOnly), undefined]) {
        assert.deepEqual(await p.retire(repeat), retired, label);
        assert.equal(await p.snapshot(), after, label);
      }
      await (await secondCapture(t, p))();
    }
  }
});

test('a process killed after key-called was saved frees nothing', async t => {
  for (const at of ['key-called', 'key']) {
    const p = await childPurchase(t, at, 'die'), host = hostRecords(p.requestHash);
    assert.deepEqual([(await p.plan()).stage, (await keyRow(p))?.stage], ['handoff-issued', 'key-called'], at);
    if (at === 'key-called') assert.deepEqual(p.reached, NONE);
    // A record that cannot be read is named as the cause itself.
    for (const name of HOSTS) await p.refused('agreement_handoff_issued', hostedRetire(t, p, host[name]), undefined, name !== 'unreadable');
    assert.equal(host.reads(), 3, at);
    assert.equal(await sendWithNewPermit(p, p.createRequest), 'paid_approval_used', at);
    // Without a host's record the node is asked and the closing block is saved in the wallet's row. That alone frees nothing.
    const row = await keyRow(p), key = keyRowKey(p, await p.plan()), before = p.purchase.get(), entries = await p.w.journal.entries();
    p.w.node.head = row.referenceBlock + 11;
    const closing = { build: LISTED_CLOSING_BUILD, block: { number: p.w.node.head, hash: p.w.node.blockHash(p.w.node.head) } };
    await assert.rejects(hostedRetire(t, p)(), { code: 'agreement_handoff_issued', message: /closing block is saved/ }, at);
    assert.deepEqual(p.purchase.get(), before, at);
    assert.deepEqual(await p.w.journal.entries(), entries.map(([id, value]) => [id, id === key ? { ...value, closing } : value]), at);
    assert.equal((await p.plan()).stage, 'handoff-issued', at);
    assert.deepEqual(countsOf(p), NONE, at);
    await secondCapture(t, p, true);
  }
});

test('a first row that cannot be saved signs nothing and frees the wallet', async t => {
  const failure = code => { throw new DurableWalletJournalError(code, 'TEST'); };
  const rows = [
    ['the lock is busy', 'journal-busy', p => { p.hooks.withWalletLock = (key, work, lock) => (key.startsWith('sr2/wallet/') ? failure('journal-busy') : lock(key, work)); }],
    ['the read fails', 'journal-error', p => { p.hooks.get = (key, get) => (p.isKeyRow(key) ? failure('journal-error') : get(key)); }],
    ['the write fails', 'journal-error', p => { p.hooks.put = (key, value, put) => (p.isKeyRow(key) ? failure('journal-error') : put(key, value)); }],
    ['the readback differs', 'journal-error', p => { let written = false;
      p.hooks.put = async (key, value, put) => { if (p.isKeyRow(key)) written = true; else await put(key, value); };
      p.hooks.get = async (key, get) => (written && p.isKeyRow(key) ? { stage: 'request-taken' } : get(key)); }],
    ['the write is saved and then fails', 'journal-error', p => { p.hooks.put = async (key, value, put) => { await put(key, value); if (p.isKeyRow(key)) failure('journal-error'); }; }],
  ];
  for (const [label, code, fault] of rows) {
    let answer, reads;
    const p = await hookedPurchase(t, { enter: async (send, own) => {
      fault(own);
      const before = own.w.node.calls.filter(row => row.body?.params?.[0]?.message !== 'getBlockByNumber').length;
      answer = await send();
      reads = own.w.node.calls.filter(row => row.body?.params?.[0]?.message !== 'getBlockByNumber').length - before;
      for (const name of ['get', 'put', 'withWalletLock']) own.hooks[name] = undefined;
      return answer;
    } });
    await p.submit();
    // The one read is the admission's genesis check, which comes before the wallet is entered.
    assert.deepEqual([answer.error?.code, reads, (await p.plan()).stage, (await keyRow(p))?.stage], [code, 0, 'denied-unsigned', 'key-closed'], label);
    assert.equal(p.purchase.get().status, 'agreement_rejected', label);
    assert.equal(await heldPermitCode(p), 'paid_approval_used', label);
    assert.deepEqual(await p.retire(hostedRetire(t, p)), retired, label);
    assert.deepEqual([countsOf(p), eventsOf(p)], [NONE, ['handoff-never-signed']], label);
    await (await secondCapture(t, p))();
  }
});
