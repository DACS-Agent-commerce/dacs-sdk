import { fixtureApproval, offlineBinding, seedApproval } from './helpers/approval-reader.mjs';
// The public purchase wallet bridge over the real storage-anchor bridge, the real Node wallet session, the durable
// wallet journal and a scripted node; the purchase service test replaces only its seller exchange and readers.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { join } from 'node:path';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { scriptedNode as agreementNode } from './helpers/agreement-create-node.mjs';
import { agreementConfiguration, agreementInput, listedBuild, readableNode, reply, SECOND_JOB } from './helpers/agreement-bridge-world.mjs';
import { finalizedWorld } from './helpers/finalized-node-world.mjs';
import { gateWorld } from './helpers/effect-gate-world.mjs';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';
import { hostDelivery, keylessSource } from './helpers/host-delivery.mjs';
import { agreementRequest, ok, T0 } from './helpers/tp1-node-fixture.mjs';
import { installPackedPair } from './helpers/packed-install.mjs';
import { resolve } from './helpers/stored-request-flow-loader.mjs';
import { nodeTransactionAnswer, signedCreateContent, unprovedReferenceBlocks } from '../../../test/helpers/node-transaction-answer.mjs';

// The purchase-admission test hook (installed by the fixtures above) must see every src module, so these load after it.
registerHooks({ resolve });
const { openDatabase, transaction, isUniqueViolation } = await import('./helpers/purchase-integrity-database.mjs');
const { createOperationStore } = await import('./helpers/purchase-integrity-operations.mjs');
const { BARE_HASH_DOMAIN } = await import('../src/dacs/transaction-signature-domain.mjs');
const { createLocalPurchaseAccount } = await import('../src/host/local-account.mjs');
const { NATIVE_AGREEMENT_PAYMENT, nativeAgreementPaymentConfig } = await import('../src/dacs/native-agreement-payment-consumer.mjs');
const localBuyer = (db, wallet) => createLocalPurchaseAccount({ db, store: { transaction, isUniqueViolation }, wallet, now: () => T0 });
const { createPurchaseService } = await import('../src/purchases.mjs');
const { createCoordinateStore, deriveStorageAddress } = await import('../src/dacs/wallet-transactions.mjs');
const { planRequestHash } = await import('../src/dacs/agreement-create-delivery.mjs');
const { verifyDemosSignature } = await import('../src/signatures.mjs');
const { OperationError } = await import('../src/client-errors.mjs');
const { createDemosSr2Adapter, DemosSr2Error } = await import('../src/dacs/demos-sr2-adapter.mjs');
const { openDurableWalletJournal, walletLane, walletLaneKey, DurableWalletJournalError } = await import('../src/wallet/durable-journal.mjs');
const { createWalletLaneView, keyCallLane } = await import('../src/wallet/wallet-lane.mjs');
const { nonceLock } = await import('../src/wallet/key-calls.mjs');
const { PAID_APPROVAL_MS } = await import('../src/wallet/paid-approval.mjs');
const { createPurchaseWalletBridge } = await import('@kynesyslabs/dacs-client/purchase/wallet-bridge');
const { createPathOf, registerCreatePath, DemosSr2BridgeError, createDemosSr2WalletBridge } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
const { createDevnetNativeCommitmentCapability, DEVNET_NATIVE_COMMITMENT_MARKER } = await import('../src/devnet-demo/commitment-consumer.mjs');
const { createProtocolPurchases, OFFLINE_AGREEMENT_PROFILE } = await import('../src/dacs/protocol-purchases.mjs?wallet-flow');
const { createSourceDemoSellerTransport } = await import('../src/dacs/source-demo-seller-transport.mjs');
const { readOnlyBoundary } = await import('./helpers/read-only-boundary.mjs');
const { causeChain } = await import('./helpers/node-wallet-signing-spy.mjs');
const { buildCountingSigns, inPlainPass, keystoreDir, keystoreWorld } = await import('./helpers/keystore-world.mjs');
const { agreementRequestHash, PAID_WRITE_FEE_CEILING_OS } = await import('../src/index.mjs');
const { bindRequestFeeCeiling, requestFeeCeilingOf } = await import('../src/wallet/signed-write-fees.mjs');
const { createEffectHistory, nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
const { OPERATOR_CLOSING } = await import('../src/devnet-demo/operator-approval.mjs');
const { DEVNET_DELIVERY_POLICY } = await import('../src/wallet/devnet-native-transport.mjs');

const bridgeCode = code => error => error instanceof DemosSr2BridgeError && error.code === code;
const walletRequired = bridgeCode('wallet-required');
const isDeeplyFrozen = value => value === null || typeof value !== 'object' || (Object.isFrozen(value) && Object.values(value).every(isDeeplyFrozen));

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

const receiptCheck = (input, receipt, changes = {}) => ({ receipt, logicalAddress: input.logicalAddress, artifact: input.artifact, expectedWriter: input.writer, artifactKind: 'Agreement', ...changes });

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
  const db = openDatabase(path);
  t.after(() => { if (db.isOpen) db.close(); });
  const ops = createOperationStore({ db, handoffSecret: 'TEST-only-wallet-bridge-secret-000000000', now: () => T0 });
  return { db, ops, path };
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
const ONE_SENT = Object.freeze({ signed: 1, effects: ['confirmTx', 'broadcastTx'], broadcasts: 1, kept: 1 });
const answerOf = ({ status, code }) => [status, code];
const refusalAnswer = code => ({ success: false, error: { code } });
// The SDK's own bridge, with the retirement a host calls after a denial.
const ownBridge = ({ w, walletAgreement }) => createDemosSr2WalletBridge({ ...walletAgreement, walletFactory: options => w.session.walletFactory(options) });

const LATE_APPROVAL_REFUSALS = ['node_window_unknown', 'paid_approval_stale'];

// A program with the name of this buyer's Agreement, by default one of another owner, at another address.
async function sameName({ w, plan }, changes = {}) {
  const hash = 'd'.repeat(64), { content } = (await plan()).payload;
  w.node.applied.set(hash, { hash, content: { ...content, from: '0x' + 'e'.repeat(64), to: 'stor-' + 'f'.repeat(40), ...changes } });
}

// The other refusals the wallet raises only before its key is called.
const WINDOW_REFUSALS = ['payment_window_elapsed', 'session_key_expired', 'approval_unreadable', 'approval_scope_changed'];
const EARLY_REFUSALS = [...WINDOW_REFUSALS, 'stale_plan', 'unsupported', 'not_configured', 'wrong_wallet', 'held_for_review'];
// From this call until the returned one, `answer(row)` stands in for the node's answer to `message`.
function insteadOf({ node }, message, answer) {
  const prior = node.intercept;
  node.intercept = row => (row.body?.params?.[0]?.message === message ? answer(row) : prior(row));
  return () => { node.intercept = prior; };
}
const noAnswer = () => { throw new Error('TEST-node-silent'); };

// The events that dropped this purchase's retained CREATE intent, by reason.
const droppedIntents = (purchase, row) => purchase.ops.history(row.id).filter(event => event.type === 'protocol_wallet_anchor_not_issued').map(event => event.data.reason);

// The wallet journal with a lock that holds nothing: the purchase lock of a call that never returns is not waited on.
const withoutLocks = journal => ({ get: key => journal.get(key), put: (key, value) => journal.put(key, value), entries: () => journal.entries(), withWalletLock: (_key, work) => work() });

// A host whose approval prompt never settles, as when its process is killed while the prompt is open. `asked` resolves once it is entered.
function openPrompt() {
  let entered;
  const asked = new Promise(resolve => { entered = resolve; });
  return { asked, obtain: () => { entered(); return new Promise(() => {}); } };
}

const retired = { retired: true };
const retiredPlan = (plan, reason = 'purchase-ended-before-handoff') => ({ ...plan, stage: 'denied-unsigned', retirement: { reason } });

function purchasesFor({ share: { db, ops }, coordinates, service: protocol }, now = () => T0) {
  return createPurchaseService({ db, ops, coordinates, protocol, config: {}, store: { transaction, isUniqueViolation },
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
  const cancel = () => service.cancel(request);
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

async function declined(t, options) {
  const p = await endablePurchase(t, await paidWalletWorld(t), options);
  await p.submit();
  assert.deepEqual(droppedIntents(p.purchase, p.purchase.get()), ['paid-write-permit-required']);
  assert.deepEqual(sendMarks(p.w, p.counts, p.operation), NOTHING_SENT);
  return p;
}

async function cancelled(t, options) {
  const p = await declined(t, options);
  assert.equal((await p.cancel()).cancelled, true);
  return p;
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

async function cancelOpenPage(t, approve = false) {
  const entered = Promise.withResolvers(), answer = Promise.withResolvers();
  const p = await endablePurchase(t, await paidWalletWorld(t), {
    answer: async permit => { entered.resolve(); await answer.promise; return approve ? permit() : null; },
    sending: { loseAnswer: true },
  });
  const submission = p.submit();
  await Promise.race([entered.promise, submission.then(() => assert.fail('approval was skipped'))]);
  await p.cancel();
  const finish = async () => {
    answer.resolve();
    await assert.rejects(submission, { code: 'invalid_state', message: approve ? 'the purchase was already cancelled when the approval arrived, so nothing was sent' : 'the purchase is already cancelled, and nothing was sent' });
  };
  return { ...p, finish };
}

// The same page, but its host was killed before an answer, so nothing after the question ran. Retirement runs on the locked journal.
async function killedOpenPage(t, { expired = false } = {}) {
  const prompt = openPrompt(), p = await endablePurchase(t, await paidWalletWorld(t), { answer: prompt.obtain, unlocked: true, expired });
  // Never settles, as in the restart test above.
  void p.submit();
  await prompt.asked;
  if (!expired) await p.cancel();
  return { ...p, retire: (call = usingJournal(t, p, {})) => p.retire(call) };
}

function usingJournal(t, p, overrides) {
  const journal = { ...p.w.journal, ...overrides };
  const purchase = purchaseService(t, { ...p.config, journal }, p.input, { share: p.purchase.share });
  return () => purchasesFor(purchase).retireUnsentAgreementPlan(p.request);
}

const planKey = plan => 'sr2/adapter/' + plan.planId;
const laneFor = (p, plan) => walletLaneKey(walletLane({ network: p.config.network,
  chainIdentity: p.config.sourceCapability.pins.chainIdentity, address: plan.owner }));

function planAdapter(p, overrides = {}) {
  const { journal } = p.w;
  return createDemosSr2Adapter({ rpcUrl: p.config.rpcUrl, sourceCapability: p.config.sourceCapability, journal: {
    get: id => journal.get('sr2/adapter/' + id), put: value => journal.put(planKey(value), value),
    records: async () => (await journal.entries()).filter(([key]) => key.startsWith('sr2/adapter/')).map(([, value]) => value),
    withWalletLock: (key, work) => journal.withWalletLock(key, work), ...overrides,
  } });
}

const THIRD_JOB = '01M5YKPJG0248H248H248H249B';

// Another Agreement plan of the wallet behind `p`, written by the adapter itself into rows of its own. With `handedOut` its handoff is issued too.
async function secondPlan(p, handedOut = false) {
  const rows = new Map(), copy = value => value && structuredClone(value);
  const adapter = planAdapter(p, { get: async id => copy(rows.get(id)), put: async value => { rows.set(value.planId, copy(value)); },
    records: async () => [...rows.values()].map(copy) });
  const { planId } = await adapter.planWrite(await agreementInput(p.w, THIRD_JOB)), { owner } = rows.get(planId);
  if (handedOut) await adapter.takeStorageAnchorHandoff({ planId, walletAddress: owner, network: p.config.network });
  return copy(rows.get(planId));
}

// Saves the end of such a handed-out plan: the wallet's closed row of its own request, and then the plan.
async function endSecondPlan(p, plan) {
  await p.w.journal.put(keyRowKey(p, plan), closedRow(planRequestHash(p.config.network, plan)));
  await p.w.journal.put(planKey(plan), retiredPlan(plan, UNFETCHED));
}

// The wallet's record of another Agreement CREATE that it signed at `nonce` and sent: the exact signed bytes with their hash and signature,
// and the terms it approved.
async function sentRecord(p, nonce) {
  const { owner, programName, logicalAddress, payload } = await secondPlan(p, true);
  const to = deriveStorageAddress(owner, programName, nonce, ''), [kind, program] = payload.content.data;
  const content = signedCreateContent({ ...payload.content, to, nonce, data: [kind, { ...program, storageAddress: to }] }, { referenceBlock: 1 });
  const hash = sha256Hex(JSON.stringify(content));
  return { stage: 'broadcast-accepted', nonce, hash, signatureDomain: BARE_HASH_DOMAIN, signedTransaction: { hash, content, signature: { type: 'ed25519', data: await p.counts.signHex(hash) } },
    approved: { logicalAddress, storageAddress: to, nonce } };
}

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
function storeProcess(t) {
  const { child, answer: reply } = childProcess(t, 'unsent-plan-child.mjs');
  return async (p, { lockTimeoutMs, mode }) => {
    const ready = reply();
    child.send({ path: p.w.path, dbPath: p.purchase.share.path, expected: p.config.sourceCapability.pins, lockTimeoutMs, request: p.request, mode });
    assert.equal(await ready, 'ready');
    return async () => {
      const result = mode === 'stopBeforePlan' ? once(child, 'exit') : reply();
      child.send('go');
      return await result;
    };
  };
}

const openRetirer = (t, p, lockTimeoutMs = 0, mode = undefined) => storeProcess(t)(p, { lockTimeoutMs, mode });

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
  const end = status => status === 'cancelled' ? p.cancel() : p.purchase.ops.transition(p.request.operationId, 'agreement_pending', status);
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
async function restartedDelivery(t, p) {
  const { db, path, op } = p.purchase.share;
  db.close();
  const w = await p.w.restart(), share = { ...openPurchase(t, path), op }, delivery = hostDelivery(share);
  const config = { ...agreementConfiguration(w), readAgreementDelivery: delivery.read, bridgeFor: () => assert.fail('the release asked for a wallet') };
  const purchase = purchaseService(t, config, p.input, { share });
  const marks = () => ({ nodes: w.node.calls.length, broadcasts: w.node.broadcasts.length, fees: purchase.feeReads() });
  return { w, share, delivery, plan: () => planOf(w, p.input),
    retire: () => withoutEffects(marks, () => purchasesFor(purchase).retireUnsentAgreementPlan(p.request)) };
}

const hostRefusal = { code: 'purchase_ended' };

// A copy of a store none of whose openers is in a transaction.
function copyStore(from, to) {
  const db = new DatabaseSync(from);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
  copyFileSync(from, to);
  return to;
}

// Closes the wallet session as the node takes the `at` call of the Agreement CREATE, so the wallet's lease release, which
// follows the send, is refused `transport_closed`. The close is not awaited: it waits for the request in flight.
function closeDuring(w, at) {
  const reads = w.node.intercept;
  w.node.intercept = async row => {
    if (row.body?.params[0].extra === at) void w.session.close();
    return reads?.(row);
  };
}

// What the Agreement CREATE came to before the wallet session closed, and the answer the wallet must still give.
const settledCreates = [
  ['an accepted broadcast', 'accept', 'broadcastTx', { success: true, code: undefined, broadcasts: 1 }],
  ['a lost broadcast answer', 'drop', 'broadcastTx', { success: false, code: 'outcome_unknown', broadcasts: 1 }],
  ['a confirmation the node refused', 'confirm-refuse', 'confirmTx', { success: false, code: 'confirm_rejected', broadcasts: 0 }],
];

// A buyer of its own process over the journal file of \`w\`, with its own node. \`run(message)\` sends it one message and is its next answer.
async function buyerProcess(t, w, lockTimeoutMs = 0) {
  const { child, answer } = childProcess(t, 'refused-create-child.mjs', [w.path, String(lockTimeoutMs)]);
  assert.deepEqual(await answer(), { event: 'ready' });
  const run = message => { const next = answer(); child.send(message); return next; };
  const kill = async () => { const gone = once(child, 'exit'); child.kill('SIGKILL'); await gone; };
  return { run, kill };
}

// The wallet's own record of one CREATE: `request-taken` before the wallet is entered, `key-called` before the key, `key-closed` for good.
const keyRowKey = (p, plan, nativeAddress = plan.nativeAddress) => 'sr2/wallet/' + JSON.stringify([p.walletAgreement.network, p.walletAgreement.sourceCapability.pins.chainIdentity, plan.owner, nativeAddress]);
const keyRow = async p => (await p.w.journal.get(keyRowKey(p, await p.plan()))) ?? null;
const takenRow = requestHash => ({ stage: 'request-taken', requestHash, nonce: 1, requestId: 'TEST-request' });
const calledRow = requestHash => ({ stage: 'key-called', requestHash, requestId: 'TEST-request', hash: 'a'.repeat(64), nonce: 1, referenceBlock: 1 });
const closedRow = requestHash => ({ stage: 'key-closed', requestHash });
const requestHashOf = request => agreementRequestHash(request.params[0]);
const NONE = [0, [], 0], ONE_SEND = [1, ['confirmTx', 'broadcastTx'], 1], OTHER_HASH = 'b'.repeat(64);
const KEY_NEVER_CALLED = 'purchase-ended-key-never-called', UNFETCHED = 'purchase-ended-before-fetch';
const countsOf = p => [p.counts.inSign, executed(p.w), p.w.node.broadcasts.length];
const eventsOf = p => droppedIntents(p.purchase, p.purchase.get());
const attemptReason = p => p.purchase.get().state.protocol.attempts.at(-1).reason;

// The release of `p` by a host with the delivery record `read`, or with none.
function hostedRetire(t, p, read, config = p.config) {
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
const HOSTS = ['none', 'neverFetched', 'claimed', 'unreadable'];
// The answer of a host that gave the request with `requestHash` to this wallet alone. `reads()` counts how often it was asked.
function ownWalletDelivery(requestHash) {
  let reads = 0;
  return { reads: () => reads, read: ({ operationId }) => { reads++; return { operationId, complete: true, delivery: { state: 'own-wallet', requestHash } }; } };
}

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

const signingRefusals = {
  payment_window_elapsed(row) { row.expiresAt = new Date(T0).toISOString(); },
  session_key_expired(row) { row.state.protocol.sessionCommandCapability.expiresAt = T0; },
  approval_unreadable() { throw new Error('TEST purchase read unavailable'); },
};

// The session looks up each purchase in the same store as the service. A restart opens both files again.
async function purchaseAtKey(t, end, interrupt, blocker) {
  const file = keystoreDir(t).file();
  let stopped = false, store, answer, atKey = false;
  const refusal = signingRefusals[end];
  const purchases = { findByJobId(jobId) {
    const row = store.db.prepare('SELECT account_id, id FROM operations WHERE job_id = ?').get(jobId);
    const current = row ? store.ops.get(row.account_id, row.id) : null;
    if (atKey) refusal(current);
    return current;
  } };
  const input = { purchases, stopped: () => stopped };
  let world = await paidWalletWorld(t, input, {}, file);
  const { journal } = world.w;
  const hooked = { ...journal, put: async (key, value) => {
    if (interrupt === value.stage) throw new DurableWalletJournalError('journal-error', 'interrupted save');
    await journal.put(key, value);
    if (value.stage === 'key-called') {
      if (end === 'stop') stopped = true;
      if (refusal) atKey = true;
    }
  } };
  const first = await endablePurchase(t, { ...world, walletAgreement: { ...world.walletAgreement, journal: hooked } }, {
    answer: approve => approve(), sending: { respond: async send => {
      if (end === 'cancelled') await first.cancel();
      if (end === 'expired') await assert.rejects(purchasesFor(first.purchase, () => 8e12).cancel(first.request), { code: 'invalid_state' });
      answer = await send();
      return answer;
    } },
  });
  store = first.purchase.share;
  if (refusal || end === 'stop') await first.submit();
  else await assert.rejects(first.submit(), { code: 'invalid_state' });
  stopped = false;
  if (refusal) assert.equal(atKey, true);
  atKey = false;
  const status = refusal || end === 'stop' ? 'agreement_rejected' : end;
  assert.equal(first.host.permits.length, 1);
  assert.equal(answer.error.code, refusal ? end : end === 'stop' ? 'writes_stopped' : 'approval_scope_changed');
  assert.deepEqual([first.purchase.get().status, countsOf(first)], [status, NONE]);
  const plan = await first.plan();
  assert.equal(plan.stage, interrupt || end === 'stop' ? 'handoff-issued' : 'denied-unsigned');
  assert.equal((await keyRow(first)).stage, interrupt === 'key-closed' ? 'request-taken' : 'key-closed');
  if (interrupt) {
    store.db.close();
    await first.w.close();
    store = { ...openPurchase(t, store.path), op: store.op };
    world = await paidWalletWorld(t, input, { path: first.w.path }, file);
  }
  if (blocker === 'history') {
    const lane = nativeWalletLaneKey(world.w.session.transport.pins, plan.owner);
    const bytes = Buffer.from(JSON.stringify({ content: { to: plan.nativeAddress, nonce: plan.nonce } })).toString('base64');
    await createEffectHistory({ journal: world.w.journal }).append({ lane, artifactHash: 'a'.repeat(64), passId: 'TEST-pass', state: 'signed', bytes });
  } else if (blocker) {
    await world.w.journal.put(keyRowKey(world, plan), blocker(requestHashOf(first.operation.requests[0])));
  }
  const next = await endablePurchase(t, world, { jobId: SECOND_JOB, store, answer: approve => approve() });
  assert.equal(next.input.writer, first.input.writer);
  await next.submit();
  if (blocker) {
    assert.deepEqual([next.host.calls.length, countsOf(next), await planOf(next.w, first.input)], [0, NONE, plan]);
    return;
  }
  await next.submit();
  assert.deepEqual([next.operation.requests.length, countsOf(next), (await next.plan()).stage], [1, ONE_SEND, 'verified']);
  assert.equal((await planOf(next.w, first.input)).stage, 'denied-unsigned');
  assert.equal(store.ops.get(store.op.accountId, store.op.id).status, status);
}

async function exclusiveRetirement(t, p, requestHash, journal = p.w.journal, share = p.purchase.share) {
  const sourceCapability = await keylessSource(journal);
  t.after(() => sourceCapability.close());
  const readAgreementDelivery = ({ operationId }) => {
    assert.equal(inTransaction(share.db), true);
    return { operationId, complete: true, delivery: { state: 'own-wallet', requestHash } };
  };
  const purchase = purchaseService(t, { ...p.config, journal, sourceCapability, readAgreementDelivery }, p.input, { share });
  return () => purchasesFor(purchase).retireUnsentAgreementPlan(p.request);
}

// The local signer can close its call, at the earliest with the last block that can run the signed request. A host delivery record cannot
// establish which block its signer used.
async function heldKeyCall(t, p, host) {
  for (const name of ['neverFetched', 'claimed', 'unreadable']) {
    // A record that cannot be read is named as the cause itself.
    await p.refused('agreement_handoff_issued', hostedRetire(t, p, host[name]), undefined, name !== 'unreadable');
  }
  const row = await keyRow(p), key = keyRowKey(p, await p.plan());
  p.w.node.head = row.referenceBlock + 11;
  const before = p.marks(), closing = { build: listedBuild.version, block: { number: p.w.node.head, hash: p.w.node.blockHash(p.w.node.head) } };
  const expected = canonicalize([p.purchase.get(), p.purchase.ops.history(p.request.operationId),
    (await p.w.journal.entries()).map(([id, value]) => [id, id === key ? { ...value, closing } : value])]);
  await assert.rejects(hostedRetire(t, p, host.none)(), error => {
    assert.ok(error instanceof OperationError && error.cause instanceof DemosSr2Error);
    assert.equal(error.code, 'agreement_handoff_issued');
    assert.match(error.message, /closing block is saved/);
    return true;
  });
  assert.deepEqual(await keyRow(p), { ...row, closing });
  assert.equal(await p.snapshot(), expected);
  const reads = p.w.node.calls.slice(before.nodes).map(call => call.body.params[0]);
  assert.deepEqual(reads.filter(call => call.message !== 'getBlockByNumber' || Number(call.data.blockNumber) !== 0)
    .map(call => call.message), ['getLastBlockNumber', 'getNetworkInfo', 'getBlockByNumber', 'getNetworkInfo']);
  assert.deepEqual(p.marks(), { ...before, nodes: before.nodes + reads.length });
}

// A cancelled purchase whose CREATE never entered this wallet, with `row(requestHash)` as the wallet's own row of it.
async function endedWithRow(t, row) {
  const p = await deliveredPurchase(t), plan = await p.plan(), requestHash = requestHashOf(p.operation.requests[0]), key = keyRowKey(p, plan);
  await p.end('cancelled');
  if (row) await p.w.journal.put(key, row(requestHash));
  return { ...p, before: plan, requestHash, key, host: hostRecords(requestHash) };
}

function separateJournal(t) {
  const directory = mkdtempSync(join(tmpdir(), 'anchor-'));
  const journal = openDurableWalletJournal({ path: join(directory, 'wallet.sqlite'), mode: 'create', lockTimeoutMs: 0 });
  t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
  return journal;
}

// An ended purchase that saved the host's outcome before its plan was handed out, with `row(requestHash)` as the wallet's own row, if any. The plan
// is the prepared one: the handoff alone adds the network, the chain identity and the wallet's profile.
async function preparedOutcome(t, called) {
  const p = await endedWithRow(t, called), row = p.purchase.get();
  const prepared = structuredClone({ ...p.before, stage: 'prepared' });
  delete prepared.authorizationProfile;
  for (const name of ['network', 'chainIdentity']) delete prepared.payload.content[name];
  const event = { logicalAddress: prepared.logicalAddress, agreementHash: prepared.hash, reason: 'request-not-fetched' };
  p.purchase.ops.transition(row.id, row.status, row.status, {
    state: { protocol: { ...row.state.protocol, walletAnchorDelivery: true, walletAnchor: null } },
    event: 'protocol_wallet_anchor_not_issued', data: event,
  });
  await p.w.journal.put(planKey(prepared), prepared);
  return { ...p, prepared };
}




test('every other answer of the wallet keeps the handoff issued and starts no retirement', async t => {
  const p = await refusingBuyer(t, REFUSALS[2]), { w } = p, thrown = new Error('TEST-wallet-threw');
  await assert.rejects(p.bridge({ enforcesFeeCeiling: undefined }).bridge.anchor(p.input, CREATE_LIMIT), bridgeCode('paid-write-limit-unsupported'));
  const prepared = await p.plan();
  assert.equal(prepared.stage, 'prepared');
  const codes = ['payload_mismatch', 'sdk_error', 'locked', 'confirm_rejected', 'upstream_unavailable', 'outcome_unknown', OPERATOR_CLOSING, 'stale_plan',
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

test('an ended purchase whose Agreement request was never fetched frees the wallet, with an issued record and with none', async t => {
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
      assert.deepEqual(await p.retire(p.retirer(read, { ...p.config, journal })), retired, label);
      const purchaseLock = 'plugin/agreement/' + p.request.operationId, lane = laneFor(p, before);
      assert.deepEqual(steps, ['lock ' + purchaseLock, 'lock ' + lane, 'read', 'release ' + lane, 'release ' + purchaseLock], label);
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
    for (const name of HOSTS) await p.refused('agreement_handoff_issued', hostedRetire(t, p, host[name]));
    assert.equal(host.reads(), 0, at);
    assert.equal(await sendWithNewPermit(p, p.createRequest), 'paid_approval_used', at);
    await p.refused('agreement_handoff_issued');
    assert.deepEqual(countsOf(p), NONE, at);
    await secondCapture(t, p, true);
  }
});

test('a first row that cannot be saved signs nothing and frees nothing', async t => {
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
    const saved = label.startsWith('the write is saved');
    // The one read is the admission's genesis check, which comes before the wallet is entered.
    assert.deepEqual([answer.error?.code, reads, (await p.plan()).stage, (await keyRow(p))?.stage], [code, 0, 'handoff-issued', saved ? 'request-taken' : undefined], label);
    if (p.purchase.get().status === 'agreement_pending') await p.cancel();
    assert.equal(await heldPermitCode(p), 'paid_approval_used', label);
    const host = hostRecords(p.requestHash());
    if (!saved) await p.refused('agreement_handoff_issued', hostedRetire(t, p));
    assert.deepEqual(await p.retire(hostedRetire(t, p, saved ? undefined : host.neverFetched)), retired, label);
    assert.deepEqual([countsOf(p), eventsOf(p)], [NONE, [saved ? 'handoff-never-signed' : 'request-not-fetched']], label);
  }
});
