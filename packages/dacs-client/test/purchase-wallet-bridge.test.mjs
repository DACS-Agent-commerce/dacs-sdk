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
import { agreementConfiguration, agreementInput, readableNode, reply, SECOND_JOB } from './helpers/agreement-bridge-world.mjs';
import { finalizedWorld } from './helpers/finalized-node-world.mjs';
import { gateWorld } from './helpers/effect-gate-world.mjs';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';
import { hostDelivery, keylessSource } from './helpers/host-delivery.mjs';
import { agreementRequest, ok, T0 } from './helpers/tp1-node-fixture.mjs';
import { installPackedPair } from './helpers/packed-install.mjs';
import { resolve } from './helpers/stored-request-flow-loader.mjs';
import { nodeTransactionAnswer, signedCreateContent, unprovedReferenceBlocks } from '../../../test/helpers/node-transaction-answer.mjs';
import { RC35_COMMIT, RC35_VERSION } from '../../../test/helpers/rc35-node-answer.mjs';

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
const { withCheckedOperationHistory } = await import('../src/wallet/effect-history-public.mjs');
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

test('the installed purchase wallet bridge subpath exports createPurchaseWalletBridge', t => {
  const { app, run } = installPackedPair(t, { installedDependencyGraph: true });
  writeFileSync(join(app, 'pins.json'), JSON.stringify(JSON.parse(readFileSync(new URL('./fixtures/sr2-public-creates.json', import.meta.url))).pins));
  writeFileSync(join(app, 'bridge.mjs'), `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    const entry = await import('@kynesyslabs/dacs-client/purchase/wallet-bridge');
    assert.deepEqual(Object.keys(entry), ['createPurchaseWalletBridge']);
    assert.throws(() => entry.createPurchaseWalletBridge({}), { code: 'wallet-required' });
    const { createDevnetAgreementTransport } = await import('./node_modules/@kynesyslabs/dacs-client/src/wallet/devnet-native-transport.mjs');
    const pins = JSON.parse(readFileSync('pins.json', 'utf8')), refuse = () => { throw new Error('TEST-offline'); };
    const journal = { get: async () => null, put: refuse, entries: async () => [], withWalletLock: (_key, work) => work() };
    const sourceCapability = createDevnetAgreementTransport({ expected: pins, journal, now: () => 1, fetchImpl: refuse,
      boundary: { holdFence: refuse, withOperation: refuse, signPass: refuse, dispatchPass: refuse, signAuthentication: refuse, signerFor: refuse },
      transportOwner: { getContext: refuse, acquireConnectionFence: refuse } });
    const wallet = { request: refuse, getPublicAccount: refuse, getWriteProfile: refuse };
    const bridge = entry.createPurchaseWalletBridge({ walletFactory: () => ({ rpcUrl: pins.endpoint, network: pins.network, journal, sourceCapability, requestWallet: () => wallet }) });
    assert.deepEqual(Object.keys(bridge), ['keepsFeeLimit', 'anchor', 'resume', 'verifyReceipt']);
    assert.ok(Object.isFrozen(bridge));
  `);
  run(process.execPath, ['bridge.mjs'], app);
});

test('two purchases construct separate wallet bridges over one shared wallet journal', async t => {
  const { w, walletAgreement } = await walletWorld(t);
  const first = operationBridge(w, walletAgreement, { loseAnswer: true }), second = operationBridge(w, walletAgreement);
  const firstInput = await agreementInput(w), secondInput = await agreementInput(w, SECOND_JOB);
  assert.equal((await first.bridge.anchor(firstInput)).status, 'indeterminate');
  await assert.rejects(second.bridge.anchor(secondInput), { code: 'wallet-fenced' });
  assert.deepEqual([first.requests.length, second.requests.length], [1, 0], 'the unresolved first request fences the second on the same buyer lane');
  const firstResult = await first.bridge.resume(firstInput), secondResult = await second.bridge.anchor(secondInput);
  assert.deepEqual([firstResult.status, secondResult.status], ['native-read-visible', 'native-read-visible']);
  assert.deepEqual([first.requests.length, second.requests.length], [1, 1], 'each bridge reached only its own wallet');
  assert.equal(second.requests[0].params[0].jobId, SECOND_JOB);
  for (const operation of [first, second]) {
    assert.equal(operation.configurations.length, 1);
    assert.equal(operation.configurations[0].journal, walletAgreement.journal);
    assert.equal(operation.configurations[0].sourceCapability, walletAgreement.sourceCapability);
  }
  assert.notEqual(first.bridge, second.bridge);
  assert.notEqual(first.wallets[0], second.wallets[0]);
  assert.notEqual(firstResult.plan.planId, secondResult.plan.planId);
});

test('a missing or nonfunction wallet factory refuses wallet-required before any wallet call', () => {
  let touched = 0;
  const configuration = { get requestWallet() { touched += 1; return () => null; } };
  for (const options of [undefined, {}, { walletFactory: undefined }, { walletFactory: null }, { walletFactory: configuration }, { walletFactory: 'TEST-factory' }]) {
    assert.throws(() => createPurchaseWalletBridge(options), walletRequired);
  }
  assert.equal(touched, 0);
});

test('a factory without a configured SDK wallet bridge refuses wallet-required before delegation', async t => {
  const { w, walletAgreement } = await walletWorld(t);
  const calls = w.node.calls.length, entries = (await w.journal.entries()).length;
  let requested = 0;
  const requestOnly = { request: () => { requested += 1; } };
  for (const result of [null, undefined, 'TEST-configuration', requestOnly, { ...walletAgreement }, { ...walletAgreement, requestWallet: requestOnly }]) {
    assert.throws(() => createPurchaseWalletBridge({ walletFactory: () => result }), walletRequired);
  }
  assert.throws(() => createPurchaseWalletBridge({ walletFactory: () => ({ ...walletAgreement, requestWallet: () => { requested += 1; return null; } }) }), walletRequired);
  assert.throws(() => createPurchaseWalletBridge({ walletFactory: () => ({ ...walletAgreement, requestWallet: () => requestOnly }) }), walletRequired);
  assert.equal(requested, 1, 'only the configured request factory ran, once');
  assert.throws(() => createPurchaseWalletBridge({ walletFactory: () => ({ ...walletAgreement, sourceCapability: {}, requestWallet: () => requestOnly }) }), { code: 'profile-held' });
  assert.throws(() => createPurchaseWalletBridge({ walletFactory: () => ({ ...walletAgreement, journal: {}, requestWallet: () => requestOnly }) }), { code: 'journal-required' });
  const cause = new Error('TEST-configuration-cause'), sentinel = new Error('TEST-configuration-failed', { cause });
  assert.throws(() => createPurchaseWalletBridge({ walletFactory: () => { throw sentinel; } }), error => error === sentinel && error.cause === cause);
  assert.deepEqual([w.node.calls.length, (await w.journal.entries()).length], [calls, entries], 'no node read and no journal write');
});

test('anchor delegates the exact Agreement input only to its operation wallet', async t => {
  const { w, walletAgreement } = await walletWorld(t);
  const operation = operationBridge(w, walletAgreement), input = await agreementInput(w);
  await assert.rejects(operation.bridge.anchor({ ...input, logicalAddress: 'dacs3:agreement:' + SECOND_JOB }), error => error instanceof DemosSr2BridgeError && error.code === 'invalid');
  assert.equal(operation.requests.length, 0);
  const result = await operation.bridge.anchor(input);
  assert.equal(result.status, 'native-read-visible');
  assert.deepEqual([result.plan.logicalAddress, result.receipt.logicalAddress, result.receipt.contentHash], [input.logicalAddress, input.logicalAddress, contentHash(input.artifact)]);
  assert.equal(operation.requests.length, 1);
  const { method, params: [request] } = operation.requests[0];
  assert.equal(method, 'sendTransaction');
  assert.deepEqual([request.owner, request.artifactKind, request.jobId, request.logicalAddress, request.contentHash],
    [input.writer, 'Agreement', input.artifact.jobId, input.logicalAddress, contentHash(input.artifact)]);
  const keys = (await w.journal.entries()).map(([key]) => key);
  assert.deepEqual(keys.filter(key => !/^(?:sr2\/adapter\/|sr2\/wallet\/|eb\/|devnet\/native-)/.test(key)), [], 'only the inner bridge and the wallet wrote');
});

test('resume of a retained Agreement performs readback without a second wallet request', async t => {
  const { w, walletAgreement } = await walletWorld(t);
  const input = await agreementInput(w), lost = operationBridge(w, walletAgreement, { loseAnswer: true });
  const first = await lost.bridge.anchor(input);
  assert.equal(first.status, 'indeterminate');
  assert.equal(w.node.broadcasts.length, 1);
  const repeat = operationBridge(w, walletAgreement), result = await repeat.bridge.resume(input);
  assert.equal(result.status, 'native-read-visible');
  assert.equal(result.plan.planId, first.plan.planId);
  assert.deepEqual([lost.requests.length, repeat.requests.length, w.node.broadcasts.length], [1, 0, 1]);
  const never = operationBridge(w, walletAgreement);
  await assert.rejects(never.bridge.resume(await agreementInput(w, SECOND_JOB)), { code: 'handoff-not-issued' });
  assert.deepEqual([never.requests.length, w.node.broadcasts.length], [0, 1], 'resume never issues a wallet request');
});

test('verifyReceipt preserves valid invalid and indeterminate from the SDK verifier', async t => {
  const { w, reads, walletAgreement } = await walletWorld(t);
  const hostile = { verifyReceipt: () => 'valid', anchor: () => assert.fail('a host-supplied anchor must not run'), resume: () => assert.fail('a host-supplied resume must not run') };
  const operation = operationBridge(w, walletAgreement, { extra: hostile }), input = await agreementInput(w);
  const { receipt } = await operation.bridge.anchor(input);
  assert.equal(await operation.bridge.verifyReceipt(receiptCheck(input, receipt)), 'valid');
  assert.equal(await operation.bridge.verifyReceipt(receiptCheck(input, receipt, { artifactKind: 'SettlementEvidence' })), 'invalid', 'the authenticated CREATE binds another kind');
  assert.equal(await operation.bridge.verifyReceipt(receiptCheck(input, { ...receipt, contentHash: 'b'.repeat(64) })), 'indeterminate', 'a receipt that does not describe the artifact is no authenticated contradiction');
  reads.unavailable = true;
  assert.equal(await operation.bridge.verifyReceipt(receiptCheck(input, receipt)), 'indeterminate');
});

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

for (const mode of ['empty lane', 'older accepted CREATE', 'reopened stores', 'saved receipt']) {
  test(`an included Agreement at confirm-started permits one keystore payment with ${mode}`, async t => {
    const { createPurchaseService: purchaseWithApproval } = await import('../src/purchases.mjs?wallet-flow');
    const { cutHistory } = await import('./helpers/finalized-node-world.mjs');
    const { finalityCommitmentAddress } = await import('@kynesyslabs/dacs');
    const { createPurchaseChallenges } = await import('../src/host/purchase-challenges.mjs');
    const file = keystoreDir(t).file();
    let purchase, stopped = false;
    const purchases = { findByJobId: id => purchase?.get().terms.protocol.jobId === id ? purchase.get() : null };
    const journalWrap = cutHistory(record => {
      if (record.state === 'confirm-started' && !stopped) {
        stopped = true;
        throw new Error('TEST stop at confirm-started');
      }
    });
    let w = await keystoreWorld(t, file, { purchases }, { journalWrap });
    let counts = await buildCountingSigns(t, w);
    readableNode(w.node, w.session.transport.pins.chainIdentity);
    const input = await agreementInput(w, undefined, { deadline: T0 + 1_800_000 }), { jobId } = input.artifact;
    const address = w.session.wallet.getPublicAccount().address, { network, chainIdentity } = w.session.transport.pins;
    const lane = walletLane({ network, chainIdentity, address }), key = walletLaneKey(lane);
    const open = share => {
      const config = agreementConfiguration(w), { bridge } = paidBridge(w, config, paidHost());
      purchase = purchaseService(t, { ...config, bridgeFor: () => bridge }, input, { share, allowRefusal: true, native: true });
      const { accounts, db, ops, op } = purchase.share, { terms } = op;
      const store = { transaction, isUniqueViolation }, now = () => T0;
      const purpose = 'TEST-approve', origin = 'https://portal.invalid';
      const challenges = createPurchaseChallenges({ db, store, now, origin, purpose, ttlMs: 300000 });
      const verifier = { verify: async () => ({ transactable: true, contentHash: terms.listing.contentHash,
        price: terms.price, payee: terms.seller.payee, checks: [], evidence: { chainMode: 'public-chain-read' } }) };
      const chain = { network, pinnedIdentity: chainIdentity, networkIdentity: async () => ({ identity: chainIdentity, mode: 'public-chain-read' }),
        getAddressNonce: async () => w.node.nonce, getTransactionFees: async () => 1n };
      return purchaseWithApproval({ db, ops, accounts, coordinates: purchase.coordinates, protocol: purchase.service, verifier, chain, now, store,
        challenges, purposes: { APPROVE_PURCHASE: purpose }, config: { demAmountEncoding: 'os-string', publicOrigin: origin }, feeCeilingOs: '50000000000' });
    };
    if (mode === 'older accepted CREATE') {
      stopped = true;
      const previous = await agreementInput(w, SECOND_JOB);
      const { bridge } = paidBridge(w, agreementConfiguration(w), paidHost());
      assert.equal((await bridge.anchor(previous)).status, 'native-read-visible');
      assert.equal((await w.journal.get(key)).stage, 'broadcast-accepted');
      stopped = false;
    }
    let service = open();
    const { op } = purchase.share, request = { accountId: op.accountId, operationId: op.id };
    const before = counts.inSign;
    await purchase.service.submitAgreement(purchase.get());
    assert.equal(stopped, true);
    assert.equal(counts.inSign, before + 1);
    const records = await w.records();
    const retained = records.find(r => r.state === 'signed' && r.kind === 'create'
      && JSON.parse(Buffer.from(r.bytes, 'base64')).content.data[1].data.jobId === jobId);
    assert.ok(retained);
    assert.ok(records.some(r => r.state === 'confirm-started' && r.artifactHash === retained.artifactHash));
    const signed = JSON.parse(Buffer.from(retained.bytes, 'base64'));
    assert.equal(w.node.applied.has(signed.hash), false);
    w.node.applied.set(signed.hash, signed);
    w.node.nonce = signed.content.nonce;
    const settle = async () => assert.equal((await service.settleRetainedAgreement(request)).verification.outcome, 'verified');
    await settle();
    if (mode === 'saved receipt') {
      const record = await w.journal.get(key);
      delete record.lane;
      await w.journal.put(key, record);
      await settle();
      assert.deepEqual(await w.journal.get(key), { ...record, lane });
    }
    assert.equal(counts.inSign, before + 1);
    if (mode === 'reopened stores') {
      const { db, path } = purchase.share;
      db.close();
      await w.close();
      w = await keystoreWorld(t, file, { purchases }, { path: w.path });
      t.mock.restoreAll();
      counts = await buildCountingSigns(t, w);
      readableNode(w.node, chainIdentity);
      w.node.applied.set(signed.hash, signed);
      w.node.nonce = signed.content.nonce;
      const reopened = openPurchase(t, path);
      service = open({ ...reopened, op, accounts: localBuyer(reopened.db, address) });
    }
    const beforePayment = counts.inSign;
    assert.equal((await w.journal.get(key)).lane, lane);
    const flow = globalThis[Symbol.for('TEST-wallet-protocol-flow')], commitment = finalityCommitmentAddress(jobId);
    flow.answer = async () => ({ status: 'committed', address: commitment, resumed: false,
      publicSignedCreates: { [commitment]: { version: 'TEST-signed' } },
      sellerReceipt: { agreementHash: contentHash(input.artifact), reservedMaximumOs: '1000003000' } });
    flow.chain.readCommitment = async ({ signedProjection }) => ({ status: 'verified', address: commitment, anchored: { address: commitment }, chainSignedCreate: signedProjection,
      contentHash: 'e'.repeat(64), signer: op.terms.seller.claim, committedAt: new Date(T0).toISOString() });
    const committed = await purchase.service.recheck(purchase.get());
    assert.equal(committed.status, 'awaiting_approval');
    assert.equal(committed.state.protocol.sellerReceipt.agreementHash, contentHash(input.artifact));
    const page = { operationId: op.id, token: purchase.ops.handoffTokenFor(op.id) };
    const challenge = await service.issueApprovalChallenge({ ...page, address });
    const approval = await w.session.wallet.request({ method: 'sign', params: [challenge.message] });
    assert.equal(approval.success, true, approval.error?.code);
    const handoff = await service.approve({ ...page, challengeId: challenge.challengeId, signature: '0x' + approval.data.signature });
    assert.equal(handoff.operation.status, 'payment_handoff', handoff.refused);
    assert.equal((await service.nativePaymentLane({ ...page, key: lane })).record.hash, signed.hash);
    const payment = { method: 'sendTransaction', params: [handoff.payload] }, wallet = w.session.wallet;
    const feeCeilingOs = handoff.paymentFeeCeilingOs;
    bindRequestFeeCeiling(payment, feeCeilingOs);
    const preview = await wallet.preparePaidWrite(payment, { feeCeilingOs });
    const paidApproval = await wallet.authorizePaidWrite(preview.prepared, preview.content);
    const answer = await inPlainPass(w, () => wallet.request(payment, { paidApproval }), feeCeilingOs);
    assert.equal(answer.success, true, answer.error?.code);
    assert.equal((await service.prepareHandoff(page)).payload, null);
    assert.equal(counts.inSign, beforePayment + 1);
    assert.equal(w.node.broadcasts.filter(tx => tx.content.type === 'native').length, 1);
  });
}

test("protocol projection reads the verified CREATE from the bridge's shared walletAgreement journal", async t => {
  for (const shared of [true, false]) {
    const { w, walletAgreement } = await walletWorld(t);
    const input = await agreementInput(w), operation = operationBridge(w, walletAgreement);
    const otherJournal = { get: async () => undefined, put: () => assert.fail('no write'), entries: async () => [], withWalletLock: (_key, work) => work() };
    const purchase = purchaseService(t, { ...walletAgreement, ...(shared ? {} : { journal: otherJournal }), bridgeFor: () => operation.bridge }, input);
    await purchase.service.submitAgreement(purchase.get());
    const current = purchase.get(), events = purchase.ops.history(current.id).map(event => event.type);
    assert.equal(operation.requests.length, 1);
    assert.equal(current.status, 'agreement_pending', 'payment stays held');
    if (shared) {
      assert.ok(events.includes('protocol_agreement_public_projection_retained'));
      assert.equal(current.state.protocol.agreement.signedProjection.hash, current.state.protocol.agreement.anchorReceipt.transactionRef.value);
    } else {
      assert.ok(!events.includes('protocol_agreement_public_projection_retained'));
      assert.match(JSON.stringify(current.state.protocol), /the exact public signed CREATE is unavailable; payment remains held/);
    }
  }
});

test('an Agreement send through a paid-approval wallet reaches the host callback as the exact request that is sent, once', async t => {
  assert.equal(PAID_WRITE_FEE_CEILING_OS, '18000000000');
  const { w, counts, approvals, walletAgreement } = await paidWalletWorld(t);
  const input = await agreementInput(w), asked = approvals.length, host = paidHost(), operation = paidBridge(w, walletAgreement, host);
  const result = await operation.bridge.anchor(input);
  assert.equal(result.status, 'native-read-visible', JSON.stringify(result));
  assert.equal(result.plan.stage, 'verified');
  assert.deepEqual({ calls: host.calls.length, previews: host.previews.length, ...sendMarks(w, counts, operation) },
    { calls: 1, previews: 1, requests: 1, signed: 1, effects: ['confirmTx', 'broadcastTx'], broadcasts: 1 });
  const [{ request, members }] = host.calls;
  assert.equal(request, operation.requests[0], 'the callback is handed the object that is sent');
  assert.ok(isDeeplyFrozen(request));
  assert.equal(request.method, 'sendTransaction');
  assert.ok(Object.isFrozen(members));
  assert.deepEqual(members, { preparePaidWrite: operation.wallets[0].preparePaidWrite, authorizePaidWrite: operation.wallets[0].authorizePaidWrite });
  const [[option, ...more]] = operation.options;
  assert.deepEqual([Reflect.ownKeys(option), more], [['paidApproval'], []]);
  assert.equal(option.paidApproval, host.permits[0]);
  assert.equal(canonicalize(w.node.broadcasts[0].content), canonicalize(host.previews[0].signedContent));
  assert.equal(host.previews[0].content.content.feeCeilingOs, PAID_WRITE_FEE_CEILING_OS, 'the host approved the pass ceiling the send runs under');
  assert.equal(approvals.length, asked, 'the host approve callback is not asked for the scoped CREATE');
});

test('a purchase CREATE limit reaches the host callback, its approval and the pass: at the limit it is sent once, and a fee that rose above it, or a host that ignores it, signs and sends nothing', async t => {
  const limit = '2000000000';
  const cases = [
    { name: 'at the limit', networkFee: 1, sent: true },
    { name: 'the fee rose', networkFee: 2, code: 'write-fee-cap' },
    { name: 'the host approves at the full ceiling', networkFee: 1, ignore: true },
    { name: 'the pass runs at the full ceiling', networkFee: 1, passCeilingOs: () => PAID_WRITE_FEE_CEILING_OS, code: 'paid_approval_mismatch' },
  ];
  for (const { name, networkFee, sent, code, ignore, passCeilingOs } of cases) {
    const { w, counts, walletAgreement } = await paidWalletWorld(t), input = await agreementInput(w), prior = w.node.intercept;
    w.node.intercept = row => row.body?.params?.[0]?.message === 'getNetworkParameters' ? reply(ok({ networkFee, rpcFee: 0, additionalFee: 0 })) : prior(row);
    const paid = paidHost(ignore ? async (_approve, request, members) => {
      const preview = await members.preparePaidWrite(request, { feeCeilingOs: PAID_WRITE_FEE_CEILING_OS });
      return members.authorizePaidWrite(preview.prepared, preview.content);
    } : undefined);
    const operation = paidBridge(w, walletAgreement, paid, passCeilingOs ? { passCeilingOs } : {});
    if (ignore) {
      await assert.rejects(operation.bridge.anchor(input, limit), error => bridgeCode('paid-write-permit-required')(error) && error.cause?.code === 'paid_approval_mismatch', name);
    } else {
      const result = await operation.bridge.anchor(input, limit);
      assert.equal(paid.previews[0].content.content.feeCeilingOs, limit, name);
      if (sent) assert.equal(result.status, 'native-read-visible', JSON.stringify(result));
      else assert.equal(result.code, code, name);
    }
    assert.equal(paid.calls[0].members.feeCeilingOs, limit, name);
    assert.deepEqual({ signed: counts.inSign, broadcasts: w.node.broadcasts.length }, sent ? { signed: 1, broadcasts: 1 } : { signed: 0, broadcasts: 0 }, name);
  }
});

test('a wallet without a host callback refuses before the handoff, any signature or any send', async t => {
  const { w, counts, walletAgreement } = await paidWalletWorld(t);
  const input = await agreementInput(w), bare = paidBridge(w, walletAgreement);
  await assert.rejects(bare.bridge.anchor(input), bridgeCode('paid-write-callback-required'));
  assert.deepEqual(sendMarks(w, counts, bare), NOTHING_SENT);
  assert.equal((await planOf(w, input)).stage, 'prepared');
  // A plan an approving bridge completed is read back by a bridge with no callback, with no refusal and no request.
  assert.equal((await paidBridge(w, walletAgreement, paidHost()).bridge.anchor(input)).status, 'native-read-visible');
  const later = paidBridge(w, walletAgreement), readback = await later.bridge.anchor(input);
  assert.equal(readback.status, 'native-read-visible');
  assert.deepEqual([later.requests.length, w.node.broadcasts.length], [0, 1]);
});

test('a callback that throws or returns no permit refuses before the handoff, any signature or any send', async t => {
  const { w, counts, walletAgreement } = await paidWalletWorld(t);
  const input = await agreementInput(w), declined = new Error('TEST-host-declined');
  const rows = [
    ['throws', () => { throw declined; }, cause => cause === declined],
    ['returns undefined', () => undefined, cause => cause === undefined],
    ['returns null', () => null, cause => cause === undefined],
    ['returns a string', () => 'TEST-permit', cause => cause === undefined],
    ['returns a number', () => 7, cause => cause === undefined],
    ['has its own preview refused', (_approve, request, members) => members.preparePaidWrite(request, { feeCeilingOs: '50000000001' }), cause => cause?.code === 'fee_ceiling_above_session'],
  ];
  for (const [label, answer, causeKept] of rows) {
    const operation = paidBridge(w, walletAgreement, paidHost(answer));
    await assert.rejects(operation.bridge.anchor(input), error => bridgeCode('paid-write-permit-required')(error) && causeKept(error.cause), label);
    assert.deepEqual(sendMarks(w, counts, operation), NOTHING_SENT, label);
    assert.equal((await planOf(w, input)).stage, 'prepared', label);
  }
});

test('a refused permit leaves the plan unissued so a fresh preview and a fresh approval send once', async t => {
  const { w, counts, walletAgreement } = await paidWalletWorld(t);
  const input = await agreementInput(w);
  const host = paidHost(approve => (host.calls.length === 1 ? undefined : approve()));
  const refused = paidBridge(w, walletAgreement, host);
  await assert.rejects(refused.bridge.anchor(input), bridgeCode('paid-write-permit-required'));
  const fresh = paidBridge(w, walletAgreement, host), result = await fresh.bridge.anchor(input);
  assert.equal(result.status, 'native-read-visible', JSON.stringify(result));
  assert.deepEqual({ calls: host.calls.length, requests: refused.requests.length + fresh.requests.length, signed: counts.inSign, broadcasts: w.node.broadcasts.length },
    { calls: 2, requests: 1, signed: 1, broadcasts: 1 });
  assert.deepEqual(host.calls[1].request, host.calls[0].request, 'the fresh preview asks for the same request');
  assert.equal(fresh.requests[0], host.calls[1].request);
});

test('a request changed between the host\'s approval and the send is refused with zero signatures and zero sends', async t => {
  // Each row's host approves, then the named thing changes before the bridge sends.
  const laterTimestamp = request => { const copy = structuredClone(request); copy.params[0].transaction.content.timestamp += 1; return copy; };
  const rows = [
    ['an approval of a request with another timestamp', () => (approve, request) => approve(laterTimestamp(request)), { status: 'rejected', code: 'paid_approval_mismatch' }, 1],
    ['a network fee raised after the approval', ({ reads }) => async approve => { const permit = await approve(); reads.networkFee = 2; return permit; }, { status: 'rejected', code: 'paid_approval_mismatch' }, 1],
    ['a nonce moved while the host decided', ({ w }) => async approve => { const permit = await approve(); w.node.nonce += 1; return permit; }, { thrown: 'stale-plan' }, 0],
    ['a plan record altered while the host decided', ({ w }) => async (approve, request) => {
      const permit = await approve(), [key, plan] = (await w.journal.entries()).find(([name]) => name.startsWith('sr2/adapter/'));
      assert.equal(plan.logicalAddress, request.params[0].logicalAddress);
      plan.payload.content.timestamp += 1;
      await w.journal.put(key, plan);
      return permit;
    }, { thrown: 'paid-write-request-changed' }, 0],
  ];
  for (const [label, answerFor, expected, requests] of rows) {
    const world = await paidWalletWorld(t), { w, counts, walletAgreement } = world;
    const input = await agreementInput(w), operation = paidBridge(w, walletAgreement, paidHost(answerFor(world)));
    const outcome = await operation.bridge.anchor(input).then(result => ({ status: result.status, code: result.code }), error => ({ thrown: error.code }));
    assert.deepEqual(outcome, expected, label);
    assert.deepEqual(sendMarks(w, counts, operation), { ...NOTHING_SENT, requests }, label);
    if (expected.thrown === 'stale-plan') assert.equal((await planOf(w, input)).stage, 'prepared', label);
  }
});

test('an unknown send outcome is read back and never sent again without a new permit', async t => {
  const rows = [
    ['the answer is lost after the node took the CREATE', { loseAnswer: true }, { status: 'native-read-visible', code: undefined }, { signed: 1, broadcasts: 1 }],
    ['the answer is unknown and nothing was sent', { withholdSend: true }, { status: 'rejected', code: 'authorization-required' }, { signed: 0, broadcasts: 0 }],
  ];
  for (const [label, sending, readback, sent] of rows) {
    const { w, counts, walletAgreement } = await paidWalletWorld(t);
    const input = await agreementInput(w), first = paidHost(), unknown = paidBridge(w, walletAgreement, first, sending);
    const result = await unknown.bridge.anchor(input);
    assert.deepEqual([result.status, result.code], ['indeterminate', 'outcome_unknown'], label);
    const later = paidHost(), repeat = paidBridge(w, walletAgreement, later);
    for (const step of ['anchor', 'resume']) {
      const again = await repeat.bridge[step](input);
      assert.deepEqual({ status: again.status, code: again.code }, readback, `${label}: ${step}`);
    }
    assert.deepEqual({ calls: first.calls.length + later.calls.length, requests: unknown.requests.length + repeat.requests.length, signed: counts.inSign, broadcasts: w.node.broadcasts.length },
      { calls: 1, requests: 1, ...sent }, label);
  }
});

test('a wallet without paid approval keeps the purchase CREATE limit up to the signature, and one that does not say so is refused before the handoff', async t => {
  const limit = '2000000000';
  for (const networkFee of [1, 2]) {
    const { w, walletAgreement } = await walletWorld(t), prior = w.node.intercept;
    const input = await agreementInput(w), before = w.node.broadcasts.length;
    w.node.intercept = row => row.body?.params?.[0]?.message === 'getNetworkParameters' ? reply(ok({ networkFee, rpcFee: 0, additionalFee: 0 })) : prior(row);
    const silent = operationBridge(w, walletAgreement, { enforcesFeeCeiling: undefined });
    await assert.rejects(silent.bridge.anchor(input, limit), bridgeCode('paid-write-limit-unsupported'));
    assert.deepEqual([silent.requests.length, (await planOf(w, input)).stage], [0, 'prepared']);
    const operation = operationBridge(w, walletAgreement);
    const result = await operation.bridge.anchor(input, limit);
    assert.deepEqual(operation.options, [[{ feeCeilingOs: limit }]]);
    assert.equal(w.node.broadcasts.length - before, networkFee === 1 ? 1 : 0);
    if (networkFee === 1) assert.equal(result.status, 'native-read-visible', JSON.stringify(result));
    else {
      assert.equal(result.code, 'write-fee-cap');
      assert.deepEqual(executed(w), [], 'nothing reached the node');
      assert.equal((await w.journal.entries()).some(([, value]) => value?.signedTransaction), false, 'no signed bytes were kept');
    }
  }
});

test('the limit bound to the request holds when a host wallet gives another limit or drops it', async t => {
  const limit = '2000000000';
  for (const [networkFee, given, sent] of [[1, undefined, true], [2, undefined, false], [2, { feeCeilingOs: '18000000000' }, false], [1, { feeCeilingOs: '18000000000' }, false]]) {
    const { w, walletAgreement } = await walletWorld(t), prior = w.node.intercept, label = `${networkFee} DEM, ${JSON.stringify(given)}`;
    const input = await agreementInput(w), before = w.node.broadcasts.length;
    w.node.intercept = row => row.body?.params?.[0]?.message === 'getNetworkParameters' ? reply(ok({ networkFee, rpcFee: 0, additionalFee: 0 })) : prior(row);
    const bridge = createPurchaseWalletBridge({ walletFactory: () => ({ ...walletAgreement, requestWallet: options => {
      const wallet = w.session.walletFactory(options);
      return { ...wallet, request: request => (given ? wallet.request(request, given) : wallet.request(request)) };
    } }) });
    const result = await bridge.anchor(input, limit);
    assert.deepEqual([result.status, result.code], sent ? ['native-read-visible', undefined] : ['rejected', 'write-fee-cap'], label);
    assert.equal(w.node.broadcasts.length - before, sent ? 1 : 0, label);
    assert.equal((await w.journal.entries()).some(([, value]) => value?.signedTransaction), sent, label);
  }
});

test('a wallet that says it keeps the limit and signs above it cannot save the CREATE, so it is not sent', async t => {
  for (const [networkFee, limit, fits] of [[1, '2000000000', true], [1, '1999999999', false]]) {
    const { w, walletAgreement } = await walletWorld(t), prior = w.node.intercept;
    const input = await agreementInput(w), before = w.node.broadcasts.length;
    w.node.intercept = row => row.body?.params?.[0]?.message === 'getNetworkParameters' ? reply(ok({ networkFee, rpcFee: 0, additionalFee: 0 })) : prior(row);
    // This wallet copies the request and drops the limit, so nothing in the wallet itself knows it.
    const bridge = createPurchaseWalletBridge({ walletFactory: () => ({ ...walletAgreement, requestWallet: options => {
      const wallet = w.session.walletFactory(options);
      return { ...wallet, request: request => wallet.request(structuredClone(request)) };
    } }) });
    const result = await bridge.anchor(input, limit);
    assert.deepEqual([result.status, result.code], fits ? ['native-read-visible', undefined] : ['rejected', 'write-fee-cap']);
    assert.equal(w.node.broadcasts.length - before, fits ? 1 : 0);
    assert.equal((await w.journal.entries()).some(([key, value]) => key.startsWith('sr2/wallet/') && value?.signedTransaction), fits, 'a CREATE above its limit is not kept');
  }
});

test('a host bridge that passes on only the input still gives the wallet the limit bound to it', async t => {
  const { w, walletAgreement } = await walletWorld(t), input = await agreementInput(w), operation = operationBridge(w, walletAgreement);
  bindRequestFeeCeiling(input, '1999999999');
  const result = await operation.bridge.anchor(input);
  assert.deepEqual([result.status, result.code, operation.options], ['rejected', 'write-fee-cap', [[{ feeCeilingOs: '1999999999' }]]]);
});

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

test('an open direct CREATE refuses both handoff paths and matching inclusion lets the wallet buy once', async t => {
  for (const refusal of [REFUSALS[0], REFUSALS[2]]) {
    const p = await refusingBuyer(t, refusal);
    p.relent(1);
    const { network, sourceCapability: { pins: { chainIdentity } } } = p.walletAgreement;
    const payer = p.w.session.wallet.getPublicAccount().address, payee = 'stor-' + 'e'.repeat(40);
    const row = calledRow(OTHER_HASH);
    await p.w.journal.put(JSON.stringify([network, chainIdentity, payer, payee]), row);
    const attempt = p.bridge();
    await assert.rejects(attempt.bridge.anchor(p.input, CREATE_LIMIT), bridgeCode('create-handoff-blocked'));
    assert.equal((await p.plan()).stage, 'prepared');
    assert.equal(attempt.requests.length, 0);
    assert.deepEqual(await p.left(), NOTHING_LEFT);
    const { hash, nonce } = row;
    await p.w.journal.put('devnet/native-transfer/' + hash, { stage: 'observed', hash, nonce,
      receipt: { network, chainIdentity, payer, payee, hash, nonce, blockNumber: 12 } });
    assert.equal((await p.bridge().bridge.anchor(p.input, CREATE_LIMIT)).status, 'native-read-visible');
    assert.deepEqual(await p.left(), ONE_SENT);
  }
});

test('a purchase blocked before handoff can ask again and issue exactly one handoff after inclusion', async t => {
  const p = await endablePurchase(t, await paidWalletWorld(t), { answer: approve => approve() });
  const { network, chainIdentity } = p.w.session.transport.pins;
  const payer = p.w.session.wallet.getPublicAccount().address, payee = 'stor-' + 'e'.repeat(40);
  const row = calledRow(OTHER_HASH);
  await p.w.journal.put(JSON.stringify([network, chainIdentity, payer, payee]), row);
  await p.submit();
  assert.deepEqual(eventsOf(p), ['create-handoff-blocked']);
  assert.deepEqual([(await p.plan()).stage, p.operation.requests.length, countsOf(p)], ['prepared', 0, NONE]);
  const { hash, nonce } = row;
  await p.w.journal.put('devnet/native-transfer/' + hash, { stage: 'observed', hash, nonce,
    receipt: { network, chainIdentity, payer, payee, hash, nonce, blockNumber: 12 } });
  await p.submit();
  assert.deepEqual([p.host.calls.length, p.operation.requests.length, (await p.plan()).stage, countsOf(p)], [2, 1, 'verified', ONE_SEND]);
});

test('a direct call reaching its key during handoff closes only the unsigned Agreement', async t => {
  const world = await paidWalletWorld(t), { w } = world;
  const { network, chainIdentity } = w.session.transport.pins;
  const direct = JSON.stringify([network, chainIdentity, w.session.wallet.getPublicAccount().address, 'stor-' + 'e'.repeat(40)]);
  await w.journal.put(direct, takenRow(OTHER_HASH));
  const p = await endablePurchase(t, world, { answer: approve => approve(), sending: { respond: async send => {
    assert.equal((await p.plan()).stage, 'handoff-issued');
    await w.journal.put(direct, calledRow(OTHER_HASH));
    const result = await send();
    assert.equal(result.error.code, 'create_number_held');
    return result;
  } } });
  await p.submit();
  assert.deepEqual([p.purchase.get().status, (await p.plan()).stage, (await keyRow(p)).stage],
    ['agreement_rejected', 'denied-unsigned', 'key-closed']);
  assert.match(attemptReason(p), /create_number_held/);
  assert.deepEqual(await w.journal.get(direct), calledRow(OTHER_HASH));
  assert.deepEqual([p.operation.requests.length, countsOf(p), w.node.nonce], [1, NONE, 0]);
  assert.equal(await heldPermitCode(p), 'paid_approval_used');
  const next = await endablePurchase(t, world, { jobId: SECOND_JOB, answer: approve => approve() });
  await next.submit();
  assert.deepEqual([eventsOf(next), next.operation.requests.length, countsOf(next)], [['create-handoff-blocked'], 0, NONE]);
});

test('a CREATE refused before its signature keeps and sends nothing and frees the wallet for the next CREATE', async t => {
  for (const refusal of REFUSALS) {
    const p = await refusingBuyer(t, refusal), { path, code } = refusal, first = p.bridge();
    const result = await first.bridge.anchor(p.input, CREATE_LIMIT), freed = await p.plan();
    assert.deepEqual([...answerOf(result), freed.stage], ['rejected', code, 'denied-unsigned'], path);
    assert.deepEqual(freed.retirement, { reason: 'refused-before-signature', observedAccountNonce: 0 }, path);
    assert.deepEqual(await p.left(), NOTHING_LEFT, path);
    p.relent();
    for (const step of ['anchor', 'resume']) {
      assert.deepEqual(answerOf(await first.bridge[step](p.input, CREATE_LIMIT)), ['rejected', 'authorization-required'], `${path}: ${step}`);
    }
    assert.equal(first.requests.length, 1, path + ': the refused CREATE is not requested again');
    const sent = await p.next();
    assert.equal(sent.status, 'native-read-visible', path + ': ' + JSON.stringify(sent));
    assert.deepEqual(await p.left(), ONE_SENT, path + ': only the next CREATE was sent, once');
    assert.deepEqual(await p.plan(), freed, path);
  }
});

test('a wallet freed by a refusal is free after a restart', async t => {
  for (const refusal of REFUSALS.filter(({ code }) => code === 'write-fee-cap')) {
    const p = await refusingBuyer(t, refusal);
    assert.deepEqual(answerOf(await p.bridge().bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', refusal.code]);
    const w = await p.w.restart();
    const sent = await operationBridge(w, agreementConfiguration(w)).bridge.anchor(p.nextInput, NEXT_LIMIT);
    assert.equal(sent.status, 'native-read-visible', refusal.path + ': ' + JSON.stringify(sent));
    assert.deepEqual([executed(w), w.node.broadcasts.length], [['confirmTx', 'broadcastTx'], 1], refusal.path);
  }
});

test('a claimed CREATE refused before its signature keeps its one claim and frees the wallet, and after a restart it is only read back', async t => {
  const claimedOnce = () => assert.fail('a refused CREATE is claimed again');
  for (const refusal of REFUSALS) {
    const p = await refusingBuyer(t, refusal), { path, code } = refusal, claims = [];
    const claim = create => { claims.push(create); };
    const result = await createPathOf(p.bridge().bridge).anchor(p.input, claim, CREATE_LIMIT), freed = await p.plan();
    assert.deepEqual([...answerOf(result), result.plan.stage, freed.stage, freed.retirement.reason], ['rejected', code, 'denied-unsigned', 'denied-unsigned', 'refused-before-signature'], path);
    assert.deepEqual([claims.map(({ planId }) => planId), await p.left()], [[freed.planId], NOTHING_LEFT], path);
    const w = await p.w.restart(), restarted = operationBridge(w, agreementConfiguration(w)), create = createPathOf(restarted.bridge);
    assert.deepEqual(answerOf(await create.anchor(p.input, claimedOnce, CREATE_LIMIT)), ['rejected', 'authorization-required'], path);
    assert.deepEqual(answerOf(await create.observe(freed.planId, p.input)), ['rejected', 'authorization-required'], path);
    assert.deepEqual([restarted.requests, executed(w), await planOf(w, p.input)], [[], [], freed], path + ': nothing is asked for or sent again');
    const sent = await create.anchor(p.nextInput, claim, NEXT_LIMIT);
    assert.equal(sent.status, 'native-read-visible', path + ': ' + JSON.stringify(sent));
    assert.deepEqual([claims.length, executed(w), w.node.broadcasts.length], [2, ['confirmTx', 'broadcastTx'], 1], path + ': only the next CREATE was sent, once');
  }
});

test('the claimed CREATE is the request that is approved and sent, with its fee limit, also when only the input carries that limit', async t => {
  for (const [name, permit, given] of [['with a permit', true, true], ['direct', false, true], ['with a permit, input alone', true, false], ['direct, input alone', false, false]]) {
    const { w, walletAgreement } = await (permit ? paidWalletWorld(t) : walletWorld(t)), input = await agreementInput(w), host = paidHost(), claims = [];
    const operation = permit ? paidBridge(w, walletAgreement, host) : operationBridge(w, walletAgreement), create = createPathOf(operation.bridge);
    if (!given) bindRequestFeeCeiling(input, CREATE_LIMIT);
    const claim = (claimed) => { claims.push({ claimed, requests: operation.requests.length }); };
    const result = await (given ? create.anchor(input, claim, CREATE_LIMIT) : create.anchor(input, claim));
    assert.equal(result.status, 'native-read-visible', name + ': ' + JSON.stringify(result));
    const [request, ...more] = operation.requests, [{ claimed, requests }, ...again] = claims;
    assert.deepEqual([more, again, requests], [[], [], 0], name + ': claimed once, before the one request');
    assert.deepEqual([claimed.feeCeilingOs, requestFeeCeilingOf(request)], [CREATE_LIMIT, CREATE_LIMIT], name);
    assert.equal(claimed.requestHash, agreementRequestHash(request.params[0]), name);
    if (permit) assert.deepEqual([host.calls.length, host.calls[0].request === request, host.calls[0].members.feeCeilingOs], [1, true, CREATE_LIMIT], name);
    else assert.deepEqual(operation.options, [[{ feeCeilingOs: CREATE_LIMIT }]], name);
  }
});

const LATE_APPROVAL_REFUSALS = ['node_window_unknown', 'paid_approval_stale'];

test('without a saved request these direct wallet answers keep the handoff issued and the wallet held', async t => {
  const p = await refusingBuyer(t, REFUSALS[2]), { w } = p, thrown = new Error('TEST-wallet-threw');
  await assert.rejects(p.bridge({ enforcesFeeCeiling: undefined }).bridge.anchor(p.input, CREATE_LIMIT), bridgeCode('paid-write-limit-unsupported'));
  const prepared = await p.plan();
  assert.equal(prepared.stage, 'prepared');
  const codes = ['create_number_held', 'writes_stopped', 'payload_mismatch', 'sdk_error', 'locked', 'confirm_rejected', 'upstream_unavailable', 'network_binding_required', 'network_binding_unavailable', 'outcome_unknown', OPERATOR_CLOSING,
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
  assert.equal(await keyRow(p), null);
  await assert.rejects(p.next(), { code: 'wallet-fenced' });
  assert.deepEqual(await p.left(), NOTHING_LEFT);
});

for (const code of LATE_APPROVAL_REFUSALS) {
  test(`a direct wallet's ${code} after key-called leaves the handoff untouched`, async t => {
    const p = await refusingBuyer(t, REFUSALS[2]), { w } = p;
    const seen = async () => canonicalize([w.node.calls.length, await w.journal.entries()]);
    let before;
    const { bridge } = p.bridge({ respond: async (_send, request) => {
      await w.journal.put(keyRowKey(p, await p.plan()), calledRow(requestHashOf(request)));
      before = await seen();
      return refusalAnswer(code);
    } });
    assert.deepEqual(answerOf(await bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', code]);
    assert.equal((await p.plan()).stage, 'handoff-issued');
    assert.equal(await seen(), before, 'no node read and no journal write after the answer');
    await assert.rejects(p.next(), { code: 'wallet-fenced' });
    assert.deepEqual(await p.left(), NOTHING_LEFT);
  });
}

test('a refused Deliverable of a seller keeps its handoff issued until the seller retires it', async t => {
  const w = await gateWorld(t), { transport, wallet } = w.session, journal = w.journal(), jobId = SECOND_JOB, agreementHash = 'a'.repeat(64);
  readableNode(w.node, transport.pins.chainIdentity);
  const listing = { listingId: 'TEST-listing', version: 1, contentHash: 'c'.repeat(64) };
  const artifact = { reportVersion: '1', kind: 'dacs-chatgpt-plugin/fixture-test-report', jobId, agreementHash, listing, title: 'TEST-report', settlementId: 'TEST-settlement', body: ['TEST'] };
  const input = { writer: 'did:demos:agent:' + wallet.getPublicAccount().address.slice(2), artifactKind: 'Deliverable', logicalAddress: 'dacs4:deliverable:' + jobId, jobId, artifact,
    deliveryBinding: { version: '1', profile: DEVNET_DELIVERY_POLICY, jobId, phase: 'deliver-storage-program', phaseIndex: 3, listing, agreementHash, fulfilmentId: 'TEST-fulfilment',
      purchaseAmount: { amount: '1', currency: 'DEM' }, payloadHash: contentHash(artifact) } };
  const bridge = createDemosSr2WalletBridge({ rpcUrl: transport.pins.endpoint, network: transport.pins.network, journal, sourceCapability: transport,
    walletFactory: () => ({ ...wallet, request: async () => refusalAnswer('write-fee-cap') }) });
  assert.deepEqual(answerOf(await bridge.anchor(input)), ['rejected', 'write-fee-cap']);
  assert.equal((await planOf({ journal }, input)).stage, 'handoff-issued');
  await bridge.retireDenied(input);
  assert.deepEqual((await planOf({ journal }, input)).retirement, { reason: 'explicit-wallet-denial-without-signed-record', observedAccountNonce: 0 });
});

// A program with the name of this buyer's Agreement, by default one of another owner, at another address.
async function sameName({ w, plan }, changes = {}) {
  const hash = 'd'.repeat(64), { content } = (await plan()).payload;
  w.node.applied.set(hash, { hash, content: { ...content, from: '0x' + 'e'.repeat(64), to: 'stor-' + 'f'.repeat(40), ...changes } });
}

test('a program of the same name that belongs to another owner does not keep the wallet held after a refusal', async t => {
  for (const refusal of [REFUSALS[0], REFUSALS[2]]) {
    const p = await refusingBuyer(t, refusal);
    const { bridge } = p.bridge({ respond: async send => { const answer = await send(); await sameName(p); return answer; } });
    assert.deepEqual(answerOf(await bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', refusal.code], refusal.path);
    assert.deepEqual([(await p.plan()).stage, await p.left()], ['denied-unsigned', NOTHING_LEFT], refusal.path);
    assert.equal((await p.next()).status, 'native-read-visible', refusal.path);
    assert.deepEqual(await p.left(), ONE_SENT, refusal.path);
  }
});

test('a refusal whose retirement the node does not prove keeps the wallet held and is still the answer', async t => {
  const silent = message => ({ w }) => {
    const prior = w.node.intercept;
    w.node.intercept = row => { if (row.body?.params?.[0]?.message === message) throw new Error('TEST-node-silent'); return prior(row); };
  };
  const rows = [
    ['the name index does not answer', silent('searchStoragePrograms')],
    ['the account number is not answered', silent('getAddressNonce')],
    ['the account number has moved', ({ w }) => { w.node.nonce += 1; }],
    ['the program is already there', async ({ w, plan }) => { w.node.applied.set('a'.repeat(64), { hash: 'a'.repeat(64), content: (await plan()).payload.content }); }],
    ['this owner has a program of that name at another address', p => sameName(p, { from: p.input.writer.replace('did:demos:agent:', '0x') })],
    ['a program of that name names no exact owner', p => sameName(p, { from: 'TEST-owner' })],
    ['a program of that name cannot be read', async p => {
      await sameName(p);
      const prior = p.w.node.intercept;
      p.w.node.intercept = row => { if (row.body === null) throw new Error('TEST-node-silent'); return prior(row); };
    }],
  ];
  for (const [label, fault] of rows) {
    for (const refusal of [REFUSALS[0], REFUSALS[2]]) {
      const p = await refusingBuyer(t, refusal);
      let issued;
      const { bridge } = p.bridge({ respond: async send => { const answer = await send(); issued = await p.plan(); await fault(p); return answer; } });
      assert.deepEqual(answerOf(await bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', refusal.code], `${refusal.path}: ${label}`);
      assert.equal(issued.stage, 'handoff-issued');
      assert.deepEqual([await p.plan(), await p.left()], [issued, NOTHING_LEFT], `${refusal.path}: ${label}`);
    }
  }
});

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

test('each refusal that only comes before the signature frees the wallet, and one signature keeps it held', async t => {
  for (const code of EARLY_REFUSALS) {
    const p = await refusingBuyer(t, REFUSALS[2]);
    assert.deepEqual(answerOf(await p.bridge({ respond: async () => refusalAnswer(code) }).bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', code]);
    const { stage, retirement } = await p.plan();
    assert.deepEqual([stage, retirement, await p.left()], ['denied-unsigned', { reason: 'refused-before-signature', observedAccountNonce: 0 }, NOTHING_LEFT], code);

    const signed = await refusingBuyer(t, REFUSALS[2]);
    signed.relent(1);
    signed.w.node.mode = 'confirm-lost';
    const { bridge } = signed.bridge({ respond: async send => { await send(); return refusalAnswer(code); } });
    assert.deepEqual(answerOf(await bridge.anchor(signed.input, CREATE_LIMIT)), ['rejected', code]);
    await assert.rejects(signed.next(), { code: 'wallet-fenced' }, code);
    assert.deepEqual([(await signed.plan()).stage, (await signed.left()).signed], ['handoff-issued', 1], code);
  }
});

test('a wallet that reads another account number before its signature signs nothing and is free once the node confirms the planned one', async t => {
  for (const refusal of [REFUSALS[0], REFUSALS[2]]) {
    const p = await refusingBuyer(t, refusal);
    p.relent(1);
    const { bridge } = p.bridge({ respond: async send => {
      const restore = insteadOf(p.w, 'getAddressNonce', () => reply(ok(1)));
      try { return await send(); } finally { restore(); }
    } });
    assert.deepEqual(answerOf(await bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', 'stale_plan'], refusal.path);
    assert.deepEqual([(await p.plan()).stage, await p.left()], ['denied-unsigned', NOTHING_LEFT], refusal.path);
    assert.equal((await p.next()).status, 'native-read-visible', refusal.path);
  }
});

test('a refusal whose proof the node did not answer is proved by a later call of the same process, and by nothing else', async t => {
  // A buyer whose CREATE was refused while the node did not answer `message`; the node answers again.
  const unproved = async (refusal, message = 'searchStoragePrograms') => {
    const p = await refusingBuyer(t, refusal), claims = [];
    let restore;
    const first = p.bridge({ respond: async send => { const answer = await send(); restore = insteadOf(p.w, message, noAnswer); return answer; } });
    assert.deepEqual(answerOf(await createPathOf(first.bridge).anchor(p.input, create => { claims.push(create.planId); }, CREATE_LIMIT)), ['rejected', refusal.code]);
    assert.notEqual((await p.bridge().bridge.resume(p.input)).status, 'native-read-visible', 'the node is still silent');
    assert.equal((await p.plan()).stage, 'handoff-issued');
    restore();
    return { ...p, first, planId: claims[0] };
  };
  const later = {
    'the next CREATE': async p => assert.equal((await p.next()).status, 'native-read-visible'),
    resume: async p => assert.deepEqual(answerOf(await p.bridge().bridge.resume(p.input)), ['rejected', 'authorization-required']),
    anchor: async p => assert.deepEqual(answerOf(await p.bridge().bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', 'authorization-required']),
    observe: async p => assert.equal((await createPathOf(p.bridge().bridge).observe(p.planId, p.input)).plan.stage, 'denied-unsigned'),
  };
  for (const refusal of [REFUSALS[0], REFUSALS[2]]) {
    for (const name of refusal.permit ? Object.keys(later) : ['the next CREATE']) {
      const p = await unproved(refusal, name === 'resume' ? 'getAddressNonce' : undefined), label = `${refusal.path}: ${name}`;
      await later[name](p);
      const { stage, retirement } = await p.plan();
      assert.deepEqual([stage, retirement?.reason], ['denied-unsigned', 'refused-before-signature'], label);
      assert.deepEqual([p.first.requests.length, await p.left()], [1, name === 'the next CREATE' ? ONE_SENT : NOTHING_LEFT], label);
    }
    const signed = await unproved(refusal), { address } = signed.w.session.wallet.getPublicAccount();
    await createEffectHistory({ journal: signed.w.journal }).append({ lane: nativeWalletLaneKey(signed.w.session.transport.pins, address), artifactHash: 'a'.repeat(64), passId: 'TEST-pass',
      state: 'signed', bytes: Buffer.from(JSON.stringify({ content: { to: (await signed.plan()).nativeAddress, nonce: 1 } })).toString('base64') });
    await assert.rejects(signed.next(), { code: 'wallet-fenced' }, refusal.path);
    assert.equal((await signed.plan()).stage, 'handoff-issued', refusal.path);

    const p = await unproved(refusal), w = await p.w.restart();
    await assert.rejects(operationBridge(w, agreementConfiguration(w)).bridge.anchor(p.nextInput, NEXT_LIMIT), { code: 'wallet-fenced' }, refusal.path);
    assert.deepEqual([(await planOf(w, p.input)).stage, executed(w)], ['handoff-issued', []], refusal.path + ': a restart alone proves nothing');
  }
});

for (const code of ['upstream_unavailable', 'payload_mismatch', 'network_binding_required', 'network_binding_unavailable']) {
  test(`a direct ${code} waits for the saved request and a complete node answer`, async t => {
    const missing = await refusingBuyer(t, REFUSALS[2]);
    const direct = missing.bridge({ respond: () => refusalAnswer(code) });
    assert.deepEqual(answerOf(await direct.bridge.anchor(missing.input, CREATE_LIMIT)), ['rejected', code]);
    const held = await missing.plan();
    assert.deepEqual([held.stage, await keyRow(missing)], ['handoff-issued', null]);
    await assert.rejects(missing.next(), { code: 'wallet-fenced' });
    assert.deepEqual([await missing.plan(), await keyRow(missing), direct.requests.length, await missing.left()], [held, null, 1, NOTHING_LEFT]);

    const p = await refusingBuyer(t, REFUSALS[2]);
    let restore;
    const first = p.bridge({ respond: async send => {
      await send();
      restore = insteadOf(p.w, 'searchStoragePrograms', noAnswer);
      return refusalAnswer(code);
    } });
    assert.deepEqual(answerOf(await first.bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', code]);
    assert.deepEqual([(await p.plan()).stage, (await keyRow(p)).stage, await p.left()], ['handoff-issued', 'request-taken', NOTHING_LEFT]);
    restore();
    assert.deepEqual(answerOf(await p.bridge().bridge.resume(p.input)), ['rejected', 'authorization-required']);
    assert.deepEqual([await keyRow(p), (await p.plan()).stage, first.requests.length, await p.left()],
      [closedRow(requestHashOf(first.requests[0])), 'denied-unsigned', 1, NOTHING_LEFT]);
    assert.equal((await p.next()).status, 'native-read-visible');
    assert.deepEqual(await p.left(), ONE_SENT);
  });
}

test('a direct upstream refusal closes the exact unsigned request when the node answers', async t => {
  const world = await walletWorld(t);
  const p = await endablePurchase(t, world, { unpaid: true, sending: { respond: async send => {
    const restore = insteadOf(world.w, 'getNetworkParameters', noAnswer);
    try { return await send(); } finally { restore(); }
  } } });
  await p.submit();
  assert.match(attemptReason(p), /upstream_unavailable/);
  assert.deepEqual([p.purchase.get().status, (await p.plan()).stage, await keyRow(p), countsOf(p)],
    ['agreement_rejected', 'denied-unsigned', closedRow(requestHashOf(p.operation.requests[0])), NONE]);
});

test('a cancelled direct CREATE refused with upstream_unavailable retires before the next purchase sends once', async t => {
  const world = await walletWorld(t);
  let restore, answer;
  const p = await endablePurchase(t, world, { unpaid: true, sending: { respond: async send => {
    const parameters = insteadOf(world.w, 'getNetworkParameters', noAnswer);
    const index = insteadOf(world.w, 'searchStoragePrograms', noAnswer);
    restore = () => { index(); parameters(); };
    answer = await send();
    return answer;
  } } });
  await p.submit();
  assert.equal(answer.error.code, 'upstream_unavailable');
  const plan = await p.plan(), requestHash = requestHashOf(p.operation.requests[0]);
  assert.equal(plan.stage, 'handoff-issued');
  assert.equal((await p.cancel()).cancelled, true);
  restore();
  const row = await keyRow(p);
  assert.deepEqual(await p.retire(), retired);
  assert.deepEqual(row, { ...takenRow(requestHash), requestId: row.requestId });
  assert.ok(row.requestId);
  assert.deepEqual([await keyRow(p), await p.plan(), eventsOf(p), countsOf(p)],
    [closedRow(requestHash), retiredPlan(plan, KEY_NEVER_CALLED), ['handoff-never-signed'], NONE]);
  const next = await endablePurchase(t, world, { unpaid: true, jobId: SECOND_JOB });
  await next.submit();
  assert.deepEqual(countsOf(next), ONE_SEND);
});

test('only the latest holder of an identical direct CREATE can reach the key after a provider refusal', async t => {
  const world = await walletWorld(t), { w } = world, { journal } = w;
  const request = await agreementRequest(w, { complete: true });
  const { from, to } = request.params[0].transaction.content;
  const key = keyCallLane({ ...w.session.transport.pins, address: from, nativeAddress: to });
  let first, replacement, answer;
  // Pause the first holder after request entry, outside the wallet lock and before the provider.
  const store = { ...journal, async withWalletLock(lane, work) {
    const result = await journal.withWalletLock(lane, work);
    if (!first) {
      first = await journal.get(key);
      const restore = insteadOf(w, 'getNetworkParameters', noAnswer);
      try { answer = await w.session.wallet.request(structuredClone(request)); } finally { restore(); }
      replacement = await journal.get(key);
    }
    return result;
  } };
  const older = await w.session.walletFactory({ anchorJournal: store }).request(request);
  assert.equal(answer.error.code, 'upstream_unavailable');
  assert.equal(older.error.code, 'paid_approval_used');
  assert.deepEqual(first, { ...takenRow(requestHashOf(request)), requestId: first.requestId });
  assert.notEqual(replacement.requestId, first.requestId);
  assert.deepEqual(replacement, { ...first, requestId: replacement.requestId });
  const changed = structuredClone(request);
  changed.params[0].transaction.content.timestamp++;
  assert.equal((await w.session.wallet.request(changed)).error.code, 'paid_approval_used');
  assert.deepEqual([await journal.get(key), countsOf(world)], [replacement, NONE]);
  assert.equal((await w.session.wallet.request(request)).success, true);
  const called = await journal.get(key);
  assert.notEqual(called.requestId, replacement.requestId);
  assert.equal(called.stage, 'key-called');
  assert.equal((await w.session.wallet.request(request)).error.code, 'paid_approval_used');
  assert.deepEqual([await journal.get(key), countsOf(world)], [called, ONE_SEND]);
});

test('a direct CREATE needs the session address and a positive safe account number before request entry', async t => {
  const world = await walletWorld(t), { w } = world;
  const request = await agreementRequest(w, { complete: true });
  const before = await w.journal.entries();
  for (const change of [{ nonce: 0 }, { nonce: -1 }, { nonce: '1' }, { nonce: 1.5 }, { nonce: Number.MAX_SAFE_INTEGER + 1 }, { from: '0x' + '9'.repeat(64) }]) {
    const invalid = structuredClone(request);
    Object.assign(invalid.params[0].transaction.content, change);
    assert.equal((await w.session.wallet.request(invalid)).error.code, 'invalid_params');
    assert.deepEqual([await w.journal.entries(), countsOf(world)], [before, NONE]);
  }
  const next = await agreementRequest(w, { complete: true, jobId: SECOND_JOB });
  assert.equal((await w.session.wallet.request(next)).success, true);
  assert.deepEqual(countsOf(world), ONE_SEND);
});

test('two direct requests for one CREATE take one row and call the key once', async t => {
  const world = await walletWorld(t), { w } = world, request = await agreementRequest(w, { complete: true });
  const view = () => w.session.walletFactory({ anchorJournal: createWalletLaneView({ journal: w.journal }) });
  const answers = await Promise.all([view().request(request), view().request(structuredClone(request))]);
  assert.equal(answers.filter(answer => answer.success).length, 1);
  assert.deepEqual(countsOf(world), ONE_SEND);
  const { from, to } = request.params[0].transaction.content;
  const row = await w.journal.get(walletLaneKey(keyCallLane({ ...w.session.transport.pins, address: from, nativeAddress: to })));
  assert.deepEqual([row.stage, row.requestHash], ['key-called', requestHashOf(request)]);
});

test('a direct CREATE stopped at either save can retire only with the retained request and no key call', async t => {
  for (const stage of ['request-taken', 'key-called']) for (const retained of [false, true]) {
    const world = await walletWorld(t), { journal } = world.w, put = journal.put;
    let attempts = 0;
    journal.put = async (key, row) => {
      if (row.stage !== stage) return put(key, row);
      attempts++;
      if (!retained) return;
      await put(key, row);
      throw new DurableWalletJournalError('journal-error', 'interrupted after save');
    };
    const p = await endablePurchase(t, world, { unpaid: true });
    await p.submit();
    journal.put = put;
    assert.deepEqual([attempts, countsOf(p)], [1, NONE]);
    assert.equal((await p.cancel()).cancelled, true);
    const saved = retained ? stage : stage === 'key-called' ? 'request-taken' : undefined;
    assert.equal((await keyRow(p))?.stage, saved);
    if (saved === 'request-taken') {
      assert.deepEqual(await p.retire(), retired);
      assert.deepEqual(await keyRow(p), closedRow(requestHashOf(p.operation.requests[0])));
    } else {
      await assert.rejects(p.service.retireUnsentAgreementPlan(p.request), { code: 'agreement_handoff_issued' });
      assert.equal((await p.plan()).stage, 'handoff-issued');
      assert.equal((await keyRow(p))?.stage, saved);
    }
    assert.deepEqual(countsOf(p), NONE);
  }
});

test('a second process retires a cancelled direct request and the first cannot use it again', async t => {
  let declines = false, restore;
  const world = await walletWorld(t, { approve: async () => !declines });
  const p = await endablePurchase(t, world, { unpaid: true, sending: { respond: async send => {
    const answer = await send();
    assert.equal(answer.error.code, 'user_rejected');
    restore = insteadOf(world.w, 'searchStoragePrograms', noAnswer);
    return answer;
  } } });
  declines = true;
  await p.submit();
  restore();
  assert.equal((await keyRow(p)).stage, 'request-taken');
  assert.equal((await p.cancel()).cancelled, true);
  assert.deepEqual(await p.retire(await openRetirer(t, p)), { answer: retired, writes: 2 });
  const [request] = p.operation.requests;
  const wallet = p.w.session.walletFactory({ anchorJournal: createWalletLaneView({ journal: p.w.journal }) });
  assert.equal((await wallet.request(request)).error.code, 'paid_approval_used');
  assert.deepEqual([await keyRow(p), countsOf(p)], [closedRow(requestHashOf(request)), NONE]);
});

// The wallet approves 1 and the SDK finalizes with 2. Leave the node at the fee the SDK just cached.
function raiseNetworkFee({ w, reads }) {
  let fee = 0;
  const reset = insteadOf(w, 'getNetworkParameters', () => reply(ok({ networkFee: ++fee, rpcFee: 0, additionalFee: 0 })));
  return () => { reset(); reads.networkFee = fee; };
}

for (const code of ['upstream_unavailable', 'stale_plan', 'payload_mismatch', 'network_binding_required', 'network_binding_unavailable']) {
  test(`a purchase retries the unsigned proof after ${code} and only its successor sends`, async t => {
    const world = await walletWorld(t), { w } = world;
    let restore, answer;
    function refuse() {
      if (code.startsWith('network_binding_')) {
        const fence = t.mock.method(w.owner, 'acquireConnectionFence', async () => { throw Object.assign(new Error('TEST binding'), { code }); });
        return () => fence.mock.restore();
      }
      if (code === 'stale_plan') return insteadOf(w, 'getAddressNonce', () => reply(ok(1)));
      if (code === 'payload_mismatch') return raiseNetworkFee(world);
      return insteadOf(w, 'getNetworkParameters', noAnswer);
    }
    const p = await endablePurchase(t, world, { unpaid: true, sending: { respond: async send => {
      const reset = refuse();
      try { answer = await send(); } finally { reset(); }
      restore = insteadOf(w, 'searchStoragePrograms', noAnswer);
      return answer;
    } } });
    await p.submit();
    assert.equal(answer.error.code, code);
    const hash = requestHashOf(p.operation.requests[0]);
    assert.deepEqual([p.purchase.get().status, (await p.plan()).stage, (await keyRow(p)).stage, countsOf(p)],
      ['agreement_pending', 'handoff-issued', 'request-taken', NONE]);
    restore();
    await p.submit();
    assert.deepEqual([p.purchase.get().status, (await p.plan()).retirement?.reason, await keyRow(p), p.operation.requests.length, countsOf(p)],
      ['agreement_rejected', 'refused-before-signature', closedRow(hash), 1, NONE]);
    const next = await endablePurchase(t, world, { jobId: SECOND_JOB, unpaid: true, store: p.purchase.share });
    await next.submit();
    assert.deepEqual([next.operation.requests.length, countsOf(next)], [1, ONE_SEND]);
  });
}

test('when the fee falls back the wallet refuses another purchase until the SDK refreshes its fee', async t => {
  const world = await walletWorld(t);
  let now = Date.now(), answer;
  t.mock.method(Date, 'now', () => now);
  const p = await endablePurchase(t, world, { unpaid: true, sending: { respond: async send => {
    const reset = raiseNetworkFee(world);
    try { return await send(); } finally { reset(); }
  } } });
  await p.submit();
  assert.match(attemptReason(p), /payload_mismatch/);
  const store = p.purchase.share;
  world.reads.networkFee = 1;
  // The SDK reuses the signing fee for 30 seconds from its read, even across purchases.
  now += 29_999;
  const next = await endablePurchase(t, world, { jobId: SECOND_JOB, unpaid: true, store,
    sending: { respond: async send => { answer = await send(); return answer; } } });
  await next.submit();
  assert.equal(answer.error.code, 'payload_mismatch');
  assert.match(attemptReason(next), /payload_mismatch/);
  assert.deepEqual([next.purchase.get().status, await keyRow(next), countsOf(next)],
    ['agreement_rejected', closedRow(requestHashOf(next.operation.requests[0])), NONE]);
  now++;
  await assert.rejects(next.submit(), { code: 'invalid_state' });
  const fresh = await endablePurchase(t, world, { jobId: THIRD_JOB, unpaid: true, store });
  await fresh.submit();
  assert.deepEqual([p.operation.requests.length, next.operation.requests.length, fresh.operation.requests.length, countsOf(fresh)], [1, 1, 1, ONE_SEND]);
});

test('a purchase whose refused CREATE the node could not prove ends, and frees its wallet, once the node answers', async t => {
  const refusal = REFUSALS[3], world = await refusingWallet(t, refusal);
  let restore;
  const p = await endablePurchase(t, world, { answer: world.answer, unpaid: true, feeCeilingOs: '5000000001',
    sending: { respond: async send => { const answer = await send(); restore = insteadOf(world.w, 'searchStoragePrograms', noAnswer); return answer; } } });
  world.refuse();
  await p.submit();
  assert.deepEqual([p.purchase.get().status, (await p.plan()).stage], ['agreement_pending', 'handoff-issued']);
  restore();
  world.relent();
  await p.submit();
  assert.deepEqual([p.purchase.get().status, (await p.plan()).retirement?.reason], ['agreement_rejected', 'refused-before-signature']);
  assert.deepEqual(sendMarks(p.w, p.counts, p.operation), { ...NOTHING_SENT, requests: 1 });
  const second = await endablePurchase(t, world, { jobId: SECOND_JOB, answer: approve => approve(), unpaid: true });
  await second.submit();
  assert.equal(second.w.node.broadcasts.length, 1);
});

test('a signed CREATE whose save was refused keeps the wallet held, and nothing is sent anew', async t => {
  const p = await refusingBuyer(t, REFUSALS[2]), { w, walletAgreement } = p;
  p.relent(1);
  // This wallet copies the request and drops the limit, so it signs above it and only the save refuses.
  const { anchor } = createPurchaseWalletBridge({ walletFactory: () => ({ ...walletAgreement, requestWallet: options => {
    const wallet = w.session.walletFactory(options);
    return { ...wallet, request: request => wallet.request(structuredClone(request)) };
  } }) });
  assert.deepEqual(answerOf(await anchor(p.input, '1999999999')), ['rejected', 'write-fee-cap']);
  const held = await p.plan(), once = { signed: 1, effects: ['confirmTx'], broadcasts: 0, kept: 0 };
  assert.equal(held.stage, 'handoff-issued');
  assert.deepEqual(await p.left(), once);
  await assert.rejects(ownBridge(p).retireDenied(p.input), { code: 'authorization-required', message: 'a signed wallet record may exist for this handoff' });
  await assert.rejects(p.next(), { code: 'wallet-fenced' });
  assert.notEqual((await anchor(p.input, '1999999999')).status, 'native-read-visible');
  assert.deepEqual([await p.plan(), await p.left()], [held, once]);
});

test('a CREATE whose wallet refused its own signature holds the wallet until the chain proves that it can never be included', async t => {
  const { Demos } = await (await import('../src/wallet/node-demos-loading.mjs')).loadNodeDemos();
  // The buyer's wallet signs content that is not in the approved form and refuses it; the account number then stands at `nonce`.
  const selfRefused = async (refusal, nonce) => {
    const p = await refusingBuyer(t, refusal), { sign } = Demos.prototype;
    p.relent(1);
    const other = t.mock.method(Demos.prototype, 'sign', async function signOther(...args) {
      const signed = await Reflect.apply(sign, this, args);
      return { ...signed, content: { ...signed.content, amount: 0 } };
    });
    assert.deepEqual(answerOf(await p.bridge().bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', 'payload_mismatch'], refusal.path);
    other.mock.restore();
    const held = await p.plan();
    assert.deepEqual([held.stage, held.nonce, await p.left()], ['handoff-issued', 1, { ...NOTHING_LEFT, signed: 1 }], refusal.path);
    p.w.node.nonce = nonce;
    return { ...p, held };
  };
  const fenced = async (p, label) => {
    await assert.rejects(p.next(), { code: 'wallet-fenced' }, label);
    assert.deepEqual([await p.plan(), (await p.left()).signed], [p.held, 1], label);
  };
  const history = async (p, bytes) => createEffectHistory({ journal: p.w.journal }).append({ lane: nativeWalletLaneKey(p.w.session.transport.pins, p.held.owner), artifactHash: 'a'.repeat(64), passId: 'TEST-pass', state: 'signed', bytes });
  const forItsName = (p, answer) => {
    const prior = p.w.node.intercept;
    p.w.node.intercept = row => (row.body?.params?.[0]?.message === 'searchStoragePrograms' && row.body.params[0].data.query === p.held.programName ? answer() : prior(row));
  };
  const holds = [
    ['the program is there', p => p.w.node.applied.set('a'.repeat(64), { hash: 'a'.repeat(64), content: p.held.payload.content })],
    ['the name index does not answer', p => forItsName(p, noAnswer)],
    ['this owner has a program of that name at another address', p => sameName(p, { from: p.held.owner })],
    ['the history holds a signed copy', p => history(p, Buffer.from(JSON.stringify({ content: { to: p.held.nativeAddress, nonce: 1 } })).toString('base64'))],
    ['the history cannot be read', p => p.w.journal.put('eb/' + encodeURIComponent(nativeWalletLaneKey(p.w.session.transport.pins, p.held.owner)) + '/TEST', {})],
    ['the wallet record names its Agreement', p => p.w.journal.put(walletLaneKey(walletLane({ network: p.walletAgreement.network,
      chainIdentity: p.walletAgreement.sourceCapability.pins.chainIdentity, address: p.held.owner })), { approved: { logicalAddress: p.input.logicalAddress } })],
  ];
  for (const refusal of [REFUSALS[0], REFUSALS[2]]) {
    const p = await selfRefused(refusal, 0);
    await fenced(p, refusal.path + ': its number is still free');
    p.w.node.nonce = 1;
    await fenced(p, refusal.path + ': its number is the last one used');
    p.w.node.nonce = 2;
    if (refusal.permit) {
      await fenced(p, 'a called key requires the other transaction and the storage proof');
    } else {
      const evidence = agreementNode(), prior = p.w.node.intercept;
      await evidence.otherTransfer(p.walletAgreement.sourceCapability, p.held);
      p.w.node.intercept = row => {
        const answer = evidence.readSpend(row.body?.params?.[0]);
        return answer ? reply(ok(answer)) : prior(row);
      };
      await fenced(p, 'a direct key call needs explicit retirement even with a competing spend');
      assert.equal((await keyRow(p)).stage, 'key-called');
    }
    assert.notEqual((await p.bridge().bridge.anchor(p.input, CREATE_LIMIT)).status, 'native-read-visible');
    assert.equal(p.w.node.broadcasts.length, 0, refusal.path + ': the refused CREATE is never sent');
  }
  for (const [label, fault] of holds) {
    const p = await selfRefused(REFUSALS[0], 2);
    await fault(p);
    await fenced(p, label);
  }
  const p = await selfRefused(REFUSALS[0], 2), w = await p.w.restart();
  w.node.nonce = 2;
  await assert.rejects(operationBridge(w, agreementConfiguration(w)).bridge.anchor(p.nextInput, NEXT_LIMIT), { code: 'wallet-fenced' });
  assert.equal(w.node.broadcasts.length, 0);
});

test('a wallet that answers a refusal although it signed the CREATE keeps it held', async t => {
  for (const refusal of [REFUSALS[0], REFUSALS[2]]) {
    for (const code of ['write-fee-cap', 'paid_approval_mismatch', 'user_rejected']) {
      const p = await refusingBuyer(t, refusal), label = `${refusal.path}: ${code}`;
      p.relent(1);
      p.w.node.mode = 'confirm-lost';
      const { bridge } = p.bridge({ respond: async send => { assert.equal((await send()).success, false); return refusalAnswer(code); } });
      assert.deepEqual(answerOf(await bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', code], label);
      const held = await p.plan(), once = { signed: 1, effects: ['confirmTx'], broadcasts: 0, kept: 0 };
      assert.equal(held.stage, 'handoff-issued', label);
      await assert.rejects(ownBridge(p).retireDenied(p.input), { code: 'authorization-required' }, label);
      await assert.rejects(p.next(), { code: 'wallet-fenced' }, label);
      assert.deepEqual([await p.plan(), await p.left()], [held, once], label);
    }
  }
});

test('a sent CREATE whose answer does not prove its reference block is no refusal: it keeps the wallet held until it is proved', async t => {
  for (const refused of [false, true]) {
    const { w, counts, walletAgreement } = await walletWorld(t), input = await agreementInput(w), nextInput = await agreementInput(w, SECOND_JOB);
    let change = () => ({});
    const prior = w.node.intercept;
    w.node.intercept = async row => {
      const call = row.body?.params?.[0], tx = call?.message === 'getTxByHash' ? w.node.applied.get(call.data.hash) : undefined;
      return tx ? reply(ok({ ...nodeTransactionAnswer(tx, { blockNumber: 1 }), ...change(tx) })) : prior(row);
    };
    const answers = tx => unprovedReferenceBlocks(nodeTransactionAnswer(tx, { blockNumber: 1 }), tx.content.reference_block);
    change = tx => answers(tx)['no attrs'];
    // With `refused` the wallet also calls the CREATE it sent a refusal before its signature.
    const { bridge } = operationBridge(w, walletAgreement, { respond: async send => { const answer = await send(); return refused ? refusalAnswer('user_rejected') : answer; } });
    const first = await bridge.anchor(input), [tx] = w.node.applied.values();
    assert.ok(Number.isSafeInteger(tx.content.reference_block), 'the wallet signed a reference block');
    assert.equal(first.status, refused ? 'rejected' : 'indeterminate', JSON.stringify(first));
    const own = ownBridge({ w, walletAgreement });
    for (const name of Object.keys(answers(tx))) {
      change = sent => answers(sent)[name];
      assert.equal((await bridge.resume(input)).status, 'indeterminate', name);
      assert.notEqual((await planOf(w, input)).stage, 'denied-unsigned', name);
      await assert.rejects(own.retireDenied(input), name);
      await assert.rejects(operationBridge(w, walletAgreement).bridge.anchor(nextInput), { code: 'wallet-fenced' }, name);
      assert.deepEqual([counts.inSign, w.node.broadcasts.length], [1, 1], name);
    }
    change = () => ({});
    assert.equal((await bridge.resume(input)).status, 'native-read-visible', 'the same CREATE counts once the node returns the signed value');
    assert.equal((await operationBridge(w, walletAgreement).bridge.anchor(nextInput)).status, 'native-read-visible');
    assert.deepEqual([counts.inSign, w.node.broadcasts.length], [2, 2]);
  }
});

test('a refusal keeps the wallet held while the history or the permit cannot prove that nothing was signed', async t => {
  const lane = w => nativeWalletLaneKey(w.session.transport.pins, w.session.wallet.getPublicAccount().address);
  const signed = (w, bytes) => createEffectHistory({ journal: w.journal }).append({ lane: lane(w), artifactHash: 'a'.repeat(64), passId: 'TEST-pass', state: 'signed', bytes });
  const bytesOf = content => Buffer.from(JSON.stringify({ content })).toString('base64');
  // What a wallet that sends without the dispatch history leaves: its record in the wallet's lane, and nothing else.
  const walletRecord = async ({ w, walletAgreement, plan }, record) => w.journal.put(walletLaneKey(walletLane({ network: walletAgreement.network,
    chainIdentity: walletAgreement.sourceCapability.pins.chainIdentity, address: (await plan()).owner })), record);
  const rows = [
    ['a history record under a broken key', ({ w }) => w.journal.put('eb/' + encodeURIComponent(lane(w)) + '/TEST', {})],
    ['signed bytes that cannot be read', ({ w }) => signed(w, 'TEST')],
    ['signed bytes for its program', async ({ w, plan }) => signed(w, bytesOf({ to: (await plan()).nativeAddress, nonce: 9 }))],
    ['signed bytes for its Agreement', async ({ w, input }) => signed(w, bytesOf({ to: 'stor-' + '0'.repeat(40), nonce: 9, data: ['storageProgram', { metadata: { logicalAddress: input.logicalAddress } }] }))],
    ['signed bytes at its account number',async ({ w, plan }) => signed(w, bytesOf({ to: 'stor-' + '0'.repeat(40), nonce: (await plan()).nonce }))],
    ['only a wallet record for its Agreement', async p => walletRecord(p, { approved: { logicalAddress: p.input.logicalAddress } })],
    ['only a wallet record at its account number', async p => walletRecord(p, { nonce: (await p.plan()).nonce })],
    ['only a wallet record signed at its account number', async p => walletRecord(p, { signedTransaction: { content: { nonce: (await p.plan()).nonce } } })],
    ['a permit this wallet session did not make', () => {}, { extra: { obtainPaidWritePermit: () => Object.freeze({}) } }],
  ];
  for (const [label, afterRefusal, sending] of rows) {
    const p = await refusingBuyer(t, REFUSALS[2]);
    const { bridge } = p.bridge({ ...sending, respond: async send => { const answer = await send(); await afterRefusal(p); return answer; } });
    assert.deepEqual(answerOf(await bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', 'write-fee-cap'], label);
    assert.equal((await p.plan()).stage, 'handoff-issued', label);
    await assert.rejects(p.next(), { code: 'wallet-fenced' }, label);
    assert.deepEqual(await p.left(), NOTHING_LEFT, label);
  }
});

test('a refusal keeps the wallet held while the same session has signed the CREATE and not yet recorded it', async t => {
  const p = await refusingBuyer(t, REFUSALS[0]), { w, counts, host } = p, recorded = Promise.withResolvers();
  p.relent(1);
  w.node.mode = 'confirm-lost';
  let sending;
  // A second approved send of the same request, beside the bridge, has called the key when the bridge's own send is refused. Its record
  // and its unanswered confirmation come a moment later, so a proof that did not know of the key call would find nothing.
  const { bridge } = p.bridge({ respond: async (_send, request) => {
    const { prepared, content } = await w.session.wallet.preparePaidWrite(request, { feeCeilingOs: host.ceilingOs() });
    const permit = await w.session.wallet.authorizePaidWrite(prepared, content);
    counts.held = recorded.promise;
    sending = inPlainPass(w, () => w.session.wallet.request(request, { paidApproval: permit }), host.ceilingOs());
    while (counts.inSign === 0) await new Promise(setImmediate);
    globalThis.setTimeout(recorded.resolve, 200);
    return refusalAnswer('user_rejected');
  } });
  assert.deepEqual(answerOf(await bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', 'user_rejected']);
  assert.equal((await p.plan()).stage, 'handoff-issued');
  assert.equal((await sending).success, false);
  assert.deepEqual(await p.left(), { signed: 1, effects: ['confirmTx'], broadcasts: 0, kept: 0 });
});

test('no permit kept from before a retirement reaches the key, also while the next CREATE is planned', async t => {
  const later = request => { const copy = structuredClone(request); copy.params[0].transaction.content.timestamp += 1; return copy; };
  for (const nextPlanOpen of [false, true]) {
    const p = await refusingBuyer(t, REFUSALS[1]), { w, reads, walletAgreement } = p, kept = [];
    const operation = paidBridge(w, walletAgreement, paidHost(async (approve, request) => {
      const spent = await approve();
      kept.push(['the refused one', spent, request], ['a second one for the same request', await approve(), request]);
      const other = later(request);
      kept.push(['one for another timestamp', await approve(other), other]);
      reads.networkFee = 2;
      return spent;
    }));
    assert.deepEqual(answerOf(await operation.bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', 'paid_approval_mismatch']);
    assert.equal((await p.plan()).stage, 'denied-unsigned');
    // The fee is the approved one again, so nothing but the retirement keeps these permits from signing.
    p.relent(1);
    const [wallet] = operation.wallets, [request] = operation.requests, whole = w.session.wallet;
    for (const [name, view] of [['one approved after the retirement', wallet], ['one approved through another view of the session', whole]]) {
      const { prepared, content } = await view.preparePaidWrite(request, { feeCeilingOs: CREATE_LIMIT });
      kept.push([name, await view.authorizePaidWrite(prepared, content), request, view]);
    }
    const useAll = async () => {
      for (const [name, permit, own, view = wallet] of kept) {
        const send = () => view.request(own, { paidApproval: permit });
        const answer = await (view === whole ? inPlainPass(w, send, CREATE_LIMIT) : send());
        assert.deepEqual([answer.success, answer.error?.code], [false, 'paid_approval_used'], name);
      }
      assert.deepEqual(await p.left(), NOTHING_LEFT);
    };
    if (!nextPlanOpen) await useAll();
    const sent = await paidBridge(w, walletAgreement, paidHost(async approve => { if (nextPlanOpen) await useAll(); return approve(); })).bridge.anchor(p.nextInput, NEXT_LIMIT);
    assert.equal(sent.status, 'native-read-visible', JSON.stringify(sent));
    assert.deepEqual(await p.left(), ONE_SENT);
  }
});

test('the limit of a CREATE is not part of the request, so a release compares the same request hash with and without it', async t => {
  const { w, walletAgreement } = await paidWalletWorld(t), input = await agreementInput(w), requests = [];
  // Each host declines, so both see the one prepared plan.
  for (const limit of ['2000000000', undefined]) {
    const host = paidHost(() => null);
    await assert.rejects(paidBridge(w, walletAgreement, host).bridge.anchor(input, limit), bridgeCode('paid-write-permit-required'));
    assert.deepEqual([host.calls[0].members.feeCeilingOs, requestFeeCeilingOf(host.calls[0].request)], [limit, limit]);
    requests.push(host.calls[0].request.params[0]);
  }
  assert.equal(agreementRequestHash(requests[0]), agreementRequestHash(requests[1]));
});

test('a CREATE sent without a limit is read back through a wallet that keeps none, and the wallet is not asked again', async t => {
  const { w, walletAgreement } = await walletWorld(t);
  const input = await agreementInput(w), before = w.node.broadcasts.length;
  const sent = operationBridge(w, walletAgreement, { loseAnswer: true, enforcesFeeCeiling: undefined });
  const lost = await sent.bridge.anchor(input);
  assert.deepEqual([lost.status, lost.code], ['indeterminate', 'outcome_unknown']);
  const later = operationBridge(w, walletAgreement, { enforcesFeeCeiling: undefined });
  for (const read of [() => later.bridge.anchor(input, '2000000000'), () => later.bridge.resume(input)]) {
    const again = await read();
    assert.equal(again.status, 'native-read-visible', JSON.stringify(again));
  }
  assert.deepEqual([sent.requests.length, later.requests.length, w.node.broadcasts.length - before], [1, 0, 1]);
});

test('a wallet session without paid approval sends with one argument and needs no callback', async t => {
  const { w, walletAgreement } = await walletWorld(t);
  const nonceReads = () => w.node.calls.filter(row => row.body?.params?.[0]?.message === 'getAddressNonce').length;
  const input = await agreementInput(w), operation = operationBridge(w, walletAgreement), before = nonceReads();
  assert.equal((await operation.bridge.anchor(input)).status, 'native-read-visible');
  assert.deepEqual([operation.requests.length, operation.options], [1, [[]]], 'one request, passed alone');
  const keys = (await w.journal.entries()).map(([key]) => key);
  assert.deepEqual(keys.filter(key => !/^(?:sr2\/adapter\/|sr2\/wallet\/|eb\/|devnet\/native-)/.test(key)), [], 'only the inner bridge and the wallet wrote');
  // The same anchor with a callback configured previews the handoff first, one more nonce read; this view has no paid members.
  const plainReads = nonceReads() - before, host = paidHost(() => Object.freeze({}));
  const configured = operationBridge(w, walletAgreement, { extra: { obtainPaidWritePermit: host.obtain } }), second = await agreementInput(w, SECOND_JOB), mark = nonceReads();
  assert.equal((await configured.bridge.anchor(second)).status, 'native-read-visible');
  assert.equal(nonceReads() - mark, plainReads + 1, 'only the bridge with a callback previews');
  assert.deepEqual(host.calls[0].members, { preparePaidWrite: undefined, authorizePaidWrite: undefined });
});

// The events that dropped this purchase's retained CREATE intent, by reason.
const droppedIntents = (purchase, row) => purchase.ops.history(row.id).filter(event => event.type === 'protocol_wallet_anchor_not_issued').map(event => event.data.reason);

test('a purchase refused for a missing permit keeps no intent and a later submission anchors once', async t => {
  const { w, counts, walletAgreement } = await paidWalletWorld(t);
  const input = await agreementInput(w), declining = paidBridge(w, walletAgreement, paidHost(() => null));
  let current = declining;
  const purchase = purchaseService(t, { ...walletAgreement, bridgeFor: () => current.bridge }, input, { allowRefusal: true });
  await purchase.service.submitAgreement(purchase.get());
  const refused = purchase.get();
  assert.equal(refused.status, 'agreement_pending');
  assert.equal(refused.state.protocol.walletAnchor, null);
  assert.deepEqual(droppedIntents(purchase, refused), ['paid-write-permit-required']);
  assert.deepEqual(sendMarks(w, counts, declining), NOTHING_SENT);
  const host = paidHost();
  current = paidBridge(w, walletAgreement, host);
  await purchase.service.submitAgreement(purchase.get());
  assert.deepEqual({ calls: host.calls.length, ...sendMarks(w, counts, current) }, { calls: 1, requests: 1, signed: 1, effects: ['confirmTx', 'broadcastTx'], broadcasts: 1 });
  assert.equal((await planOf(w, input)).stage, 'verified');
});

test('the purchase service passes the callback in its wallet configuration to the bridge it builds', async t => {
  const { w, counts, walletAgreement } = await paidWalletWorld(t);
  const input = await agreementInput(w), host = paidHost(), operation = newOperation();
  const purchase = purchaseService(t, { ...walletAgreement, walletFactory: recordingWallet(w, operation, { inPass: true, passCeilingOs: host.ceilingOs }), obtainPaidWritePermit: host.obtain }, input);
  await purchase.service.submitAgreement(purchase.get());
  assert.deepEqual({ calls: host.calls.length, ...sendMarks(w, counts, operation) }, { calls: 1, requests: 1, signed: 1, effects: ['confirmTx', 'broadcastTx'], broadcasts: 1 });
  assert.equal(host.calls[0].request, operation.requests[0]);
});

test('a host callback that is not a function is refused at construction before any wallet call', async t => {
  const { w, walletAgreement } = await walletWorld(t);
  const entries = (await w.journal.entries()).length;
  let requested = 0;
  const configured = obtainPaidWritePermit => createPurchaseWalletBridge({ walletFactory: () => ({ ...walletAgreement, obtainPaidWritePermit,
    requestWallet: options => { requested += 1; return w.session.walletFactory(options); } }) });
  for (const value of [null, 'TEST-callback', {}, 7]) assert.throws(() => configured(value), bridgeCode('invalid'), String(value));
  assert.deepEqual([requested, (await w.journal.entries()).length], [0, entries], 'no wallet call and no journal write');
  configured(undefined);
  assert.equal(requested, 1);
});

// The wallet journal with a lock that holds nothing: the purchase lock of a call that never returns is not waited on.
const withoutLocks = journal => ({ get: key => journal.get(key), put: (key, value) => journal.put(key, value), entries: () => journal.entries(), withWalletLock: (_key, work) => work() });

// A host whose approval prompt never settles, as when its process is killed while the prompt is open. `asked` resolves once it is entered.
function openPrompt() {
  let entered;
  const asked = new Promise(resolve => { entered = resolve; });
  return { asked, obtain: () => { entered(); return new Promise(() => {}); } };
}

test('a purchase restarted while the host was approving drops its stale intent and then anchors once with a fresh approval', async t => {
  for (const reconcileFirst of [false, true]) {
    const label = reconcileFirst ? 'entered through reconcileAgreementAnchor' : 'entered through anchorAgreement';
    const { w, counts, walletAgreement } = await paidWalletWorld(t);
    const input = await agreementInput(w), prompt = openPrompt(), killed = paidBridge(w, walletAgreement, prompt);
    const first = purchaseService(t, { ...walletAgreement, journal: withoutLocks(w.journal), bridgeFor: () => killed.bridge }, input);
    // Never settles: the killed host's prompt never answers, and nothing releases it.
    void first.service.submitAgreement(first.get());
    await prompt.asked;
    assert.notEqual(first.get().state.protocol.walletAnchor, null, label);
    assert.deepEqual({ stage: (await planOf(w, input)).stage, requests: killed.requests.length, signed: counts.inSign }, { stage: 'prepared', requests: 0, signed: 0 }, label);
    // The restarted host: the same row, a new bridge and a working callback.
    const host = paidHost(), restarted = paidBridge(w, walletAgreement, host);
    const second = purchaseService(t, { ...walletAgreement, journal: withoutLocks(w.journal), bridgeFor: () => restarted.bridge }, input, { share: first.share, allowRefusal: true, reconcileFirst });
    const progress = async () => ({ calls: host.calls.length, requests: restarted.requests.length, signed: counts.inSign, broadcasts: w.node.broadcasts.length,
      stage: (await planOf(w, input)).stage, feeReads: second.feeReads() });
    await second.service.submitAgreement(second.get());
    const dropped = second.get();
    assert.equal(dropped.status, 'agreement_pending', label);
    assert.equal(dropped.state.protocol.walletAnchor, null, label);
    assert.deepEqual(droppedIntents(second, dropped), ['handoff-not-issued'], label);
    assert.deepEqual(await progress(), { calls: 0, requests: 0, signed: 0, broadcasts: 0, stage: 'prepared', feeReads: 0 }, label);
    await second.service.submitAgreement(second.get());
    assert.deepEqual(await progress(), { calls: 1, requests: 1, signed: 1, broadcasts: 1, stage: 'verified', feeReads: 1 }, label);
  }
});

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

for (const route of ['the bridge the service builds', "the host's bridge for each purchase"]) {
  test(`through ${route}, a fee that rises after the quote cannot take the CREATE above what the purchase has left`, async t => {
    t.mock.method(Date, 'now', () => T0);
    // Of 18 DEM, the quote keeps 3 for the payment's fee and 3 for storage, so 12 are left for the CREATE: its network fee and 1 DEM of gas.
    for (const [networkFee, sent] of [[2, true], [11, true], [12, false]]) {
      const { w, counts, reads, walletAgreement } = await paidWalletWorld(t), input = await agreementInput(w);
      const host = paidHost(approve => { reads.networkFee = networkFee; return approve(); });
      const operation = route.startsWith('the bridge') ? newOperation() : paidBridge(w, walletAgreement, host);
      const config = operation.bridge ? { bridgeFor: () => operation.bridge }
        : { walletFactory: recordingWallet(w, operation, { inPass: true, passCeilingOs: host.ceilingOs }), obtainPaidWritePermit: host.obtain };
      const purchase = purchaseService(t, { ...walletAgreement, ...config }, input, { allowRefusal: true, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, quotedFeeOs: 3_000_000_000n });
      await purchase.service.submitAgreement(purchase.get());
      const name = `network fee ${networkFee} DEM`, row = purchase.get();
      assert.equal(host.calls[0].members.feeCeilingOs, '12000000000', name);
      assert.equal(host.previews[0].content.content.feeCeilingOs, '12000000000', name);
      assert.deepEqual(sendMarks(w, counts, operation), sent
        ? { requests: 1, signed: 1, effects: ['confirmTx', 'broadcastTx'], broadcasts: 1 } : { ...NOTHING_SENT, requests: 1 }, name);
      if (sent) continue;
      assert.equal(row.status, 'agreement_pending');
      assert.match(row.state.protocol.attempts.at(-1).reason, /write-fee-cap/);
      const ended = await purchasesFor(purchase).cancel({ accountId: row.accountId, operationId: row.id });
      assert.equal(ended.cancelled, true, 'the refused purchase can still be cancelled');
    }
  });
}

test('a declined Agreement page frees the wallet once the purchase is cancelled, and a second purchase reaches its own capture', async t => {
  const p = await cancelled(t), before = await p.plan();
  const next = await secondCapture(t, p, true);
  p.reads.unavailable = true;
  assert.deepEqual(await p.retire(), retired);
  assert.deepEqual(await p.plan(), retiredPlan(before));
  p.reads.unavailable = false;
  await next();
});

test('an expired approval frees the wallet only after the expiry is saved', async t => {
  const p = await killedOpenPage(t, { expired: true });
  await p.refused('invalid_state', usingJournal(t, p, {}));
  await assert.rejects(p.cancel(), { code: 'invalid_state' });
  assert.equal(p.purchase.get().status, 'expired');
  assert.deepEqual(await p.retire(), retired);
  await (await secondCapture(t, p))();
});

test('a no after the approval window has passed saves the expiry, says that nothing was sent and frees the wallet', async t => {
  const p = await endablePurchase(t, await paidWalletWorld(t), { expired: true });
  await assert.rejects(p.submit(), { code: 'invalid_state', message: 'the purchase is already expired, and nothing was sent' });
  assert.equal(p.purchase.get().status, 'expired');
  assert.deepEqual(droppedIntents(p.purchase, p.purchase.get()), ['handoff-not-issued']);
  assert.equal((await p.plan()).stage, 'denied-unsigned');
  assert.deepEqual(sendMarks(p.w, p.counts, p.operation), NOTHING_SENT);
  const after = await p.snapshot();
  assert.deepEqual(await p.retire(), retired);
  assert.equal(await p.snapshot(), after);
  await (await secondCapture(t, p))();
});

test('a lost reply is answered by a repeat that writes nothing after both stores are reopened', async t => {
  const p = await cancelled(t), { db, path, op } = p.purchase.share;
  await p.retire();
  const prior = await p.snapshot();
  db.close();
  const w = await p.w.restart(), share = { ...openPurchase(t, path), op };
  const fail = () => assert.fail('repeat attempted a write or wallet call');
  const journal = { ...w.journal, put: fail };
  const purchase = purchaseService(t, { ...agreementConfiguration(w), journal, bridgeFor: fail }, p.input, { share });
  const service = purchasesFor(purchase);
  assert.deepEqual(await p.retire(() => service.retireUnsentAgreementPlan(p.request)), retired);
  assert.equal(canonicalize([purchase.get(), share.ops.history(op.id), await journal.entries()]), prior);
});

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

test('a purchase cancelled while its approval page was open is freed when the page answers, and a retirement then changes nothing', async t => {
  for (const approve of [false, true]) {
    const p = await cancelOpenPage(t, approve), plan = await p.plan();
    assert.equal(plan.stage, 'prepared');
    await p.finish();
    assert.equal(p.purchase.get().status, 'cancelled');
    assert.equal(p.purchase.get().state.protocol.walletAnchor, null);
    assert.deepEqual(droppedIntents(p.purchase, p.purchase.get()), ['handoff-not-issued']);
    assert.deepEqual(await p.plan(), retiredPlan(plan));
    assert.deepEqual(sendMarks(p.w, p.counts, p.operation), NOTHING_SENT);
    const after = await p.snapshot();
    assert.deepEqual(await p.retire(), retired);
    assert.equal(await p.snapshot(), after);
  }
});

test('a purchase cancelled while its approval page was open is settled and freed by one call', async t => {
  const p = await killedOpenPage(t);
  assert.ok(p.purchase.get().state.protocol.walletAnchor);
  assert.equal((await p.plan()).stage, 'prepared');
  assert.deepEqual(await p.retire(), retired);
  assert.equal(p.purchase.get().state.protocol.walletAnchor, null);
  assert.deepEqual(droppedIntents(p.purchase, p.purchase.get()), ['handoff-not-issued']);
  assert.equal((await p.plan()).stage, 'denied-unsigned');
});

function usingJournal(t, p, overrides) {
  const journal = { ...p.w.journal, ...overrides };
  const purchase = purchaseService(t, { ...p.config, journal }, p.input, { share: p.purchase.share });
  return () => purchasesFor(purchase).retireUnsentAgreementPlan(p.request);
}

test('a stop between the purchase record and the plan write is finished by a repeat', async t => {
  const p = await killedOpenPage(t);
  const before = await p.snapshot(), { db } = p.purchase.share;
  db.exec("CREATE TRIGGER stop_record BEFORE INSERT ON operation_events BEGIN SELECT RAISE(ABORT, 'record failed'); END");
  await assert.rejects(p.retire(), /record failed/);
  assert.equal(await p.snapshot(), before);
  db.exec('DROP TRIGGER stop_record');
  const failure = new DurableWalletJournalError('journal-error', 'plan write failed');
  await assert.rejects(p.retire(usingJournal(t, p, { put: async () => { throw failure; } })), error => error === failure);
  assert.equal(p.purchase.get().state.protocol.walletAnchor, null);
  assert.deepEqual(droppedIntents(p.purchase, p.purchase.get()), ['handoff-not-issued']);
  assert.equal((await p.plan()).stage, 'prepared');
  const stale = await p.w.journal.entries();
  await assert.rejects(p.retire(usingJournal(t, p, { entries: async () => stale })), { code: 'journal-error' });
  assert.equal((await p.plan()).stage, 'denied-unsigned');
  assert.deepEqual(await p.retire(), retired);
  assert.deepEqual(droppedIntents(p.purchase, p.purchase.get()), ['handoff-not-issued']);
});

test('an open purchase, another account, closed buyer access and a missing protocol are refused and change nothing', async t => {
  const p = await declined(t);
  await p.refused('invalid_state', undefined, error => {
    assert.equal(error.details.status, 'agreement_pending');
    assert.equal(error.message, 'retirement requires cancellation, expiry, changed terms or Agreement rejection');
  });
  await p.cancel();
  for (const key of ['accountId', 'operationId']) {
    for (const invalid of [undefined, '', 1, 'unknown']) {
      await p.refused('not_found', () => p.service.retireUnsentAgreementPlan({ ...p.request, [key]: invalid }));
    }
  }
  const closed = purchaseService(t, p.config, p.input, { share: p.purchase.share, buyerAccess: null });
  await p.refused('buyer_access_closed', () => purchasesFor(closed).retireUnsentAgreementPlan(p.request));
  const missing = purchasesFor({ ...p.purchase, service: null });
  await p.refused('dacs_protocol_unavailable', () => missing.retireUnsentAgreementPlan(p.request));
  for (const config of [null, { ...p.config, sourceCapability: null }, { ...p.config, network: 'other' }, { ...p.config, rpcUrl: 'https://other.invalid' }]) {
    const noSource = purchaseService(t, config, p.input, { share: p.purchase.share });
    await p.refused('dacs_protocol_unavailable', () => purchasesFor(noSource).retireUnsentAgreementPlan(p.request));
  }
});

test('protocol retirement refuses missing and unknown operations and trusts only the stored purchase', async t => {
  const p = await declined(t), row = p.purchase.get();
  const call = operation => () => p.purchase.service.retireUnsentAgreementPlan(operation);
  for (const value of [undefined, null, {}, { ...row, id: 2 }, { ...row, id: 'unknown' }, { ...row, accountId: 'other' }]) {
    await p.refused('not_found', call(value));
  }
  await p.refused('invalid_state', call({ ...row, status: 'cancelled' }));
  p.purchase.ops.transition(row.id, row.status, 'agreement_rejected');
  assert.deepEqual(await p.retire(call(row)), retired);
});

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

test("an issued or denied handoff, a signed record, another wallet's plan, changed Agreement bytes and another plan in the lane are refused and change nothing", async t => {
  for (const denied of [false, true]) {
    const issued = await endablePurchase(t, await paidWalletWorld(t), { answer: approve => approve(), sending: { loseAnswer: true, withholdSend: denied } });
    await issued.submit();
    await issued.cancel();
    const plan = await issued.plan();
    assert.equal(plan.stage, 'handoff-issued');
    assert.equal(issued.marks().broadcasts, denied ? 0 : 1);
    if (denied) await planAdapter(issued).retireDeniedHandoff({ ...issued.input, walletAddress: plan.owner, provesUnsigned: async () => true });
    if (denied) await issued.refused('agreement_handoff_issued');
    else {
      // The node took the signed CREATE. Retirement checks its fate but must change nothing.
      const before = issued.marks(), snapshot = await issued.snapshot();
      await assert.rejects(issued.service.retireUnsentAgreementPlan(issued.request), error => {
        assert.ok(error instanceof OperationError && error.cause instanceof DemosSr2Error);
        assert.equal(error.code, 'agreement_handoff_issued');
        assert.match(error.message, /settleRetainedAgreement/);
        return true;
      });
      const reads = issued.w.node.calls.slice(before.nodes);
      assert.equal(reads.length, 9);
      assert.deepEqual(reads.map(row => row.body?.params?.[0]?.message ?? 'storage'), [
        'getBlockByNumber', 'getBlockByNumber', 'getNetworkInfo', 'getBlockByNumber', 'getBlockByNumber',
        'getTransactionStatus', 'getTxByHash', 'getBlockByNumber', 'storage',
      ]);
      assert.ok(reads.some(call => call.body?.params?.[0]?.message === 'getTransactionStatus'));
      assert.ok(reads.every(call => call.body === null || call.body.method === 'nodeCall'));
      assert.deepEqual(issued.marks(), { ...before, nodes: before.nodes + reads.length });
      assert.equal(await issued.snapshot(), snapshot);
    }
  }
  const p = await cancelled(t), plan = await p.plan(), journal = p.w.journal;
  for (const change of [{ writer: 'another' }, { hash: 'b'.repeat(64) }, { artifactKind: 'Deliverable' },
    { artifact: { ...plan.artifact, jobId: SECOND_JOB } }]) {
    await journal.put(planKey(plan), { ...plan, ...change });
    await p.refused('agreement_plan_missing');
  }
  await journal.put(planKey(plan), plan);
  const other = await finalizedWorld(t);
  await p.refused('agreement_plan_missing', usingJournal(t, p, other.journal));
  const lane = laneFor(p, plan);
  for (const record of [{ approved: { logicalAddress: plan.logicalAddress } }, { signedTransaction: { content: { to: plan.nativeAddress } } }]) {
    await journal.put(lane, record);
    await p.refused('agreement_signed_record_present');
  }
  await journal.put(lane, await sentRecord(p, plan.nonce));
  const held = await secondPlan(p, true);
  await journal.put(planKey(held), held);
  await p.refused('agreement_lane_held');
});

test('missing, foreign or contradictory anchor records are refused and change nothing', async t => {
  const p = await cancelled(t), { db, op } = p.purchase.share;
  const events = db.prepare('SELECT * FROM operation_events WHERE operation_id=? AND type LIKE ? ORDER BY seq').all(op.id, 'protocol_wallet_anchor_%');
  const [intent, record] = events;
  const change = (seq, event) => db.prepare('UPDATE operation_events SET type=?, data=? WHERE seq=?').run(event.type, event.data, seq);
  const hide = { type: 'other', data: '{}' };
  change(record.seq, hide);
  await p.refused('agreement_anchor_unproven');
  change(intent.seq, hide);
  await p.refused('agreement_anchor_unproven');
  change(record.seq, record);
  for (const key of ['logicalAddress', 'agreementHash']) {
    change(intent.seq, { ...intent, data: JSON.stringify({ ...JSON.parse(intent.data), [key]: 'other' }) });
    await p.refused('agreement_anchor_unproven');
  }
  change(intent.seq, intent);
  const row = p.purchase.get();
  const protocol = { ...row.state.protocol, walletAnchor: { logicalAddress: p.input.logicalAddress, receiptContentHash: contentHash(p.input.artifact) } };
  p.purchase.ops.transition(row.id, row.status, row.status, { state: { protocol } });
  await p.refused('agreement_anchor_unproven');
  change(record.seq, hide);
  for (const key of ['logicalAddress', 'receiptContentHash']) {
    const walletAnchor = { ...protocol.walletAnchor, [key]: 'other' };
    p.purchase.ops.transition(row.id, row.status, row.status, { state: { protocol: { ...protocol, walletAnchor } } });
    await p.refused('agreement_anchor_unproven');
  }
});

test('a retired plan is never handed out, adopted or sent again', async t => {
  const p = await cancelled(t), plan = await p.plan();
  await p.w.journal.put(planKey(plan), retiredPlan(plan));
  const host = paidHost(), retry = paidBridge(p.w, p.walletAgreement, host), before = await p.snapshot();
  const result = await retry.bridge.anchor(p.input);
  assert.equal(result.status, 'rejected');
  assert.equal(result.code, 'authorization-required');
  assert.equal(host.calls.length, 0);
  assert.deepEqual(sendMarks(p.w, p.counts, retry), NOTHING_SENT);
  assert.equal(await p.snapshot(), before);
});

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

test('a retirement and an open approval page in two processes never both win', async t => {
  for (const approve of [false, true]) {
    const p = await cancelOpenPage(t, approve), before = await p.snapshot();
    assert.equal((await p.retire(await openRetirer(t, p))).code, 'journal-busy');
    assert.equal(await p.snapshot(), before);
    // The purchase closed first, so the page's answer issues nothing, a yes included, and the plan is already retired.
    await p.finish();
    assert.equal(p.marks().requests, 0);
    const after = await p.snapshot();
    assert.deepEqual(await p.retire(await openRetirer(t, p)), { answer: retired, writes: 0 });
    assert.equal(await p.snapshot(), after);
  }
  // The page's yes came first: its handoff is issued, and the other process is refused.
  const issued = await endablePurchase(t, await paidWalletWorld(t), { answer: permit => permit(), sending: { loseAnswer: true } });
  await issued.submit();
  assert.equal(issued.marks().requests, 1);
  await issued.cancel();
  const kept = await issued.snapshot();
  assert.equal((await issued.retire(await openRetirer(t, issued))).code, 'agreement_handoff_issued');
  assert.equal(await issued.snapshot(), kept);
  // The page never answered: the other process retires the plan.
  const killed = await killedOpenPage(t);
  assert.deepEqual(await killed.retire(await openRetirer(t, killed)), { answer: retired, writes: 1 });
  const p = await cancelled(t), before = await p.snapshot(), retire = await openRetirer(t, p);
  await p.w.journal.withWalletLock(laneFor(p, await p.plan()), async () => {
    assert.equal((await p.retire(retire)).code, 'journal-busy');
  });
  assert.equal(await p.snapshot(), before);
});

test('a yes and a cancel from another process at nearly the same moment: exactly one wins', async t => {
  // First each order on purpose, then the cancel started up to 30 ms before the yes or up to 30 ms after it.
  const wins = { yes: 0, cancel: 0 }, gaps = [-30, -20, -12, -8, -5, -3, -2, -1, 0, 0, 1, 2, 3, 5, 8, 12, 20, 30];
  for (const order of ['cancel first', 'yes first', ...gaps]) {
    const entered = Promise.withResolvers(), answer = Promise.withResolvers();
    const p = await endablePurchase(t, await paidWalletWorld(t), {
      answer: async permit => { entered.resolve(); await answer.promise; return permit(); }, sending: { loseAnswer: true },
    });
    const outcome = p.submit().then(() => null, error => error);
    await Promise.race([entered.promise, outcome.then(() => assert.fail('approval was skipped'))]);
    const cancel = await openRetirer(t, p, 0, 'cancel');
    let ended;
    if (order === 'cancel first') { ended = await cancel(); answer.resolve(); }
    else if (order === 'yes first') { answer.resolve(); await outcome; ended = await cancel(); }
    else {
      if (order > 0) { answer.resolve(); await setTimeout(order); }
      const running = cancel();
      if (order <= 0) { await setTimeout(-order); answer.resolve(); }
      ended = await running;
    }
    const error = await outcome, { requests } = p.marks(), plan = await p.plan();
    assert.equal(ended.answer?.cancelled, true, `${order}: ${ended.code} ${ended.message}`);
    assert.equal(p.purchase.get().status, 'cancelled');
    if (requests === 0) {
      wins.cancel++;
      assert.deepEqual(sendMarks(p.w, p.counts, p.operation), NOTHING_SENT, String(order));
      assert.equal(plan.stage, 'denied-unsigned', String(order));
      assert.deepEqual([error.code, error.message], ['invalid_state', 'the purchase was already cancelled when the approval arrived, so nothing was sent']);
    } else {
      wins.yes++;
      assert.equal(requests, 1, String(order));
      assert.notEqual(plan.stage, 'denied-unsigned', String(order));
      assert.doesNotMatch(error?.message ?? '', /nothing was sent/);
      const kept = await p.snapshot();
      assert.equal((await p.retire(await openRetirer(t, p))).code, 'agreement_handoff_issued', String(order));
      assert.equal(await p.snapshot(), kept);
    }
    if (order === 'cancel first') assert.deepEqual(wins, { yes: 0, cancel: 1 });
    if (order === 'yes first') assert.deepEqual(wins, { yes: 1, cancel: 1 });
  }
  t.diagnostic(`the yes won ${wins.yes} and the cancel ${wins.cancel} of ${gaps.length + 2}`);
});

test('retirement inside the purchase lock refuses re-entry without changing the plan', async t => {
  const p = await cancelled(t);
  await p.w.journal.withWalletLock('plugin/agreement/' + p.request.operationId, () => p.refused('journal-reentrant'));
});

test('two processes that retire one plan both resolve and leave one retirement', async t => {
  const p = await cancelled(t), plan = await p.plan(), events = p.purchase.ops.history(p.request.operationId);
  const contenders = await Promise.all([openRetirer(t, p, 30000), openRetirer(t, p, 30000)]);
  const results = await p.retire(() => Promise.all(contenders.map(start => start())));
  assert.deepEqual(results.map(r => r.answer), [retired, retired]);
  assert.equal(results[0].writes + results[1].writes, 1);
  assert.deepEqual(await p.plan(), retiredPlan(plan));
  assert.deepEqual(p.purchase.ops.history(p.request.operationId), events);
});

test('a service that builds its own bridge retires the plan without asking its wallet again', async t => {
  const p = await cancelled(t, { direct: true });
  assert.equal(p.operation.wallets.length, 1);
  assert.deepEqual(await p.retire(), retired);
});

test('a plan frees the wallet only when its saved record proves that nothing was handed out', async t => {
  const p = await cancelled(t), plan = await p.plan(), key = planKey(plan), journal = p.w.journal;
  const second = await endablePurchase(t, p, { jobId: SECOND_JOB });
  const fenced = async () => {
    await assert.rejects(second.operation.bridge.anchor(second.input), { code: 'wallet-fenced' });
    assert.equal(await second.plan(), undefined);
  };
  const error = new DurableWalletJournalError('journal-error', 'unreadable plan');
  await p.refused(error.code, usingJournal(t, p, { get: async () => { throw error; }, entries: async () => { throw error; } }),
    response => assert.equal(response, error));
  await fenced();
  for (const change of [{ stage: 'handoff-issued' }, { stage: 'authorization-issued' }, { stage: 'verified' },
    { authorizationProfile: 'embedded-storage-anchor-create' }, { authorizedTransaction: {} }]) {
    await journal.put(key, { ...plan, ...change });
    await p.refused('agreement_handoff_issued');
    if (change.stage !== 'verified') await fenced();
  }
  for (const change of [{ stage: undefined }, { stage: 'unknown' }, { handoffMark: undefined }, { handoffMark: 0 }, { handoffMark: 2 }, { handoffMark: '1' }]) {
    await journal.put(key, JSON.parse(JSON.stringify({ ...plan, ...change })));
    await p.refused('agreement_handoff_unproven');
    await fenced();
  }
  await journal.put(key, plan);
  assert.equal(plan.handoffMark, 1);
  assert.deepEqual(await p.retire(), retired);
  const absent = await cancelOpenPage(t);
  await absent.finish();
  const missing = await absent.plan();
  await absent.refused('agreement_plan_missing', usingJournal(t, absent, {
    get: async () => null, entries: async () => (await absent.w.journal.entries()).filter(([k]) => k !== planKey(missing)),
  }));
});

test('both handoff paths save the mark before anything leaves', async t => {
  const p = await declined(t), plan = await p.plan(), journal = p.w.journal;
  for (const method of ['takeWalletHandoff', 'takeStorageAnchorHandoff']) {
    for (const fault of ['write', 'readback', null]) {
      const order = [];
      await journal.put(planKey(plan), plan);
      const adapter = planAdapter(p, {
        async put(value) {
          assert.equal(value.stage, 'handoff-issued');
          if (fault === 'write') throw new Error('write failed');
          await journal.put(planKey(value), value);
          order.push('written');
        },
        async get(id) {
          const saved = await journal.get('sr2/adapter/' + id);
          if (saved.stage === 'handoff-issued') {
            order.push('read');
            if (fault === 'readback') return plan;
          }
          return saved;
        },
      });
      const call = adapter[method]({ planId: plan.planId, walletAddress: plan.owner, network: p.config.network })
        .then(value => { order.push('returned'); return value; });
      if (fault) await assert.rejects(call, fault === 'write' ? /write failed/ : { code: 'journal-error' });
      else assert.ok((await call).unsignedTransaction);
      assert.deepEqual(order, fault === 'write' ? [] : fault ? ['written', 'read'] : ['written', 'read', 'returned']);
      assert.deepEqual(sendMarks(p.w, p.counts, p.operation), NOTHING_SENT);
    }
  }
});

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

test('an ended purchase needs the issued Agreement record to prove the request was never fetched', async t => {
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
        for (const repeat of [p.retirer(), p.retirer()]) await p.refusedByRecord('agreement_delivery_unproven', repeat);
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

test('a fetched Agreement request keeps the wallet locked, whatever ended its purchase', async t => {
  for (const status of END_STATUSES) {
    const p = await deliveredPurchase(t);
    assert.equal(canonicalize(p.delivery.fetch(p.request.operationId)), canonicalize(p.operation.requests[0]));
    await p.end(status);
    await p.refusedByRecord('agreement_handoff_issued', p.retirer());
    await secondCapture(t, p, true);
  }
});

test('a delivery record of another purchase or request, or one that is incomplete or unreadable, frees nothing', async t => {
  const p = await deliveredPurchase(t);
  await p.end('cancelled');
  const record = p.delivery.read(p.request), { operationId, delivery } = record;
  const failure = new Error('the delivery store cannot be read');
  for (const answer of [{ ...record, operationId: 'other' }, { ...record, delivery: { ...delivery, requestHash: 'b'.repeat(64) } },
    { ...record, complete: false }, { ...record, complete: false, delivery: null }, { ...record, complete: 1 },
    { operationId, delivery }, { operationId, complete: true }, { ...record, delivery: undefined }, { ...record, delivery: { state: 'issued' } }, { ...record, delivery: { ...delivery, state: 'stored' } },
    { ...record, more: 1 }, { ...record, delivery: { ...delivery, more: 1 } }, undefined, null, {}, [], 'issued']) {
    await p.refusedByRecord('agreement_delivery_unproven', p.retirer(() => answer), error => assert.equal(error.cause, undefined));
  }
  // A Promise is refused whatever it holds, and one that rejects leaves no unhandled rejection behind.
  for (const read of [async () => record, async () => { throw failure; }]) {
    await p.refusedByRecord('agreement_delivery_unproven', p.retirer(read), error => assert.equal(error.cause, undefined));
  }
  // An unhandled rejection is reported on the next turn of the event loop, so the test is still open for it.
  await new Promise(resolve => setImmediate(resolve));
  await p.refusedByRecord('agreement_delivery_unproven', p.retirer(() => { throw failure; }), error => assert.equal(error.cause, failure));
  assert.deepEqual(await p.retire(p.retirer()), retired);
});

test('a plan that is not the one behind the saved Agreement request frees nothing', async t => {
  const p = await deliveredPurchase(t), plan = await p.plan(), { journal } = p.w, lane = laneFor(p, plan);
  await p.end('cancelled');
  const nonce = plan.payload.content.nonce + 1;
  const put = change => journal.put(planKey(plan), JSON.parse(JSON.stringify({ ...plan, ...change })));
  for (const [code, ...changes] of [
    ['agreement_plan_missing', { hash: 'b'.repeat(64) }, { writer: 'another' }, { artifact: { ...plan.artifact, jobId: SECOND_JOB } }],
    ['agreement_handoff_unproven', { handoffMark: undefined }, { handoffMark: 2 }],
    ['agreement_handoff_issued', { authorizedTransaction: {} }, { stage: 'authorization-issued' }, { stage: 'verified' }, { stage: 'unknown' },
      { authorizationProfile: undefined }],
  ]) {
    for (const change of changes) {
      await put(change);
      await p.refused(code, p.retirer());
    }
  }
  await put({ nonce, payload: { ...plan.payload, content: { ...plan.payload.content, nonce } } });
  await p.refusedByRecord('agreement_delivery_unproven', p.retirer());
  await put({});
  await journal.put(lane, { approved: { logicalAddress: plan.logicalAddress } });
  await p.refused('agreement_signed_record_present', p.retirer());
  await journal.put(lane, await sentRecord(p, plan.nonce));
  assert.deepEqual(await p.retire(p.retirer()), retired);
});

// A copy of a store none of whose openers is in a transaction.
function copyStore(from, to) {
  const db = new DatabaseSync(from);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
  copyFileSync(from, to);
  return to;
}

test('ending a purchase and fetching its Agreement request in two processes never both win', async t => {
  const ROUNDS = 40, p = await deliveredPurchase(t), directory = mkdtempSync(join(tmpdir(), 'agreement-race-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const openers = { end: storeProcess(t), fetch: storeProcess(t) };
  let endings = 0;
  for (let round = 0; round < ROUNDS; round++) {
    const path = copyStore(p.w.path, join(directory, round + '-wallet.sqlite')), dbPath = copyStore(p.purchase.share.path, join(directory, round + '-state.sqlite'));
    // Held open here for the whole round, so neither child is the first opener or the last closer of a store.
    const { db, ops } = openPurchase(t, dbPath), journal = openDurableWalletJournal({ path, mode: 'open' });
    const stores = { ...p, w: { path }, purchase: { share: { path: dbPath } } };
    // Each side is told to go first in half of the rounds.
    const modes = round % 2 ? ['fetch', 'end'] : ['end', 'fetch'];
    const contenders = await Promise.all(modes.map(mode => openers[mode](stores, { lockTimeoutMs: 30000, mode })));
    const results = await p.retire(() => Promise.all(contenders.map(start => start())));
    const ended = results[modes.indexOf('end')], fetched = results[modes.indexOf('fetch')], label = 'round ' + round;
    const plan = await planOf({ journal }, p.input), { state } = hostDelivery({ db }).read(p.request).delivery;
    assert.equal(ops.get(p.request.accountId, p.request.operationId).status, 'cancelled', label);
    if (fetched.won) assert.deepEqual([ended.won, ended.code, plan.stage, state], [false, 'agreement_handoff_issued', 'handoff-issued', 'claimed'], label);
    else assert.deepEqual([ended.won, fetched.code, plan.stage, state], [true, 'purchase_ended', 'denied-unsigned', 'issued'], label);
    if (ended.won) endings++;
    journal.close();
    db.close();
  }
  t.diagnostic(`the end won ${endings} of ${ROUNDS} rounds`);
});

test('a stop after the purchase ended, or inside the release, is finished by a repeat that reads the delivery again', async t => {
  for (const releaseFirst of [true, false]) {
    const p = await deliveredPurchase(t);
    await p.end('cancelled');
    const next = await restartedDelivery(t, p), lateFetch = () => assert.throws(() => next.delivery.fetch(p.request.operationId), hostRefusal);
    if (!releaseFirst) lateFetch();
    assert.deepEqual(await next.retire(), retired);
    lateFetch();
    assert.equal((await next.plan()).stage, 'denied-unsigned');
  }
  const p = await deliveredPurchase(t), events = () => droppedIntents(p.purchase, p.purchase.get());
  await p.end('cancelled');
  const failure = new DurableWalletJournalError('journal-error', 'plan write failed');
  const stopped = { ...p.config, journal: { ...p.w.journal, put: async () => { throw failure; } } };
  await assert.rejects(p.retire(p.retirer(p.delivery.read, stopped)), error => error === failure);
  assert.deepEqual(events(), ['request-not-fetched']);
  assert.equal((await p.plan()).stage, 'handoff-issued');
  await p.refusedByRecord('agreement_delivery_unproven', p.retirer(() => { throw new Error('the delivery store cannot be read'); }));
  await p.refused('agreement_handoff_issued');
  assert.deepEqual(await p.retire(p.retirer()), retired);
  assert.deepEqual(events(), ['request-not-fetched']);
  assert.equal((await p.plan()).stage, 'denied-unsigned');
});

test('an Agreement request released before it was fetched is refused for good, also after a restart', async t => {
  const p = await deliveredPurchase(t), refusedByHost = delivery => {
    assert.throws(() => delivery.fetch(p.request.operationId), hostRefusal);
    assert.throws(() => delivery.save(p.operation.requests[0]), hostRefusal);
  };
  await p.end('cancelled');
  await p.retire(p.retirer());
  refusedByHost(p.delivery);
  const { w, delivery, plan } = await restartedDelivery(t, p), released = await plan();
  refusedByHost(delivery);
  const host = paidHost(), retry = paidBridge(w, agreementConfiguration(w), host), broadcasts = w.node.broadcasts.length;
  const answer = await retry.bridge.anchor(p.input);
  assert.deepEqual([answer.status, answer.code], ['rejected', 'authorization-required']);
  assert.deepEqual([host.calls.length, retry.requests.length, w.node.broadcasts.length], [0, 0, broadcasts]);
  assert.deepEqual(await plan(), released);
});

test('an unfetched Agreement request frees the wallet after the wallet has sent something else, but not beside another open plan', async t => {
  const p = await deliveredPurchase(t), plan = await p.plan(), { journal } = p.w;
  await p.end('cancelled');
  await journal.put(laneFor(p, plan), await sentRecord(p, plan.nonce + 1));
  const other = await secondPlan(p);
  await journal.put(planKey(other), other);
  await p.refused('agreement_lane_held', p.retirer());
  await journal.put(planKey(other), retiredPlan(other));
  assert.deepEqual(await p.retire(p.retirer()), retired);
});

test('a wallet record without its signed bytes and a second plan without its own end keep an ended purchase held', async t => {
  const p = await deliveredPurchase(t), plan = await p.plan(), { journal } = p.w, lane = laneFor(p, plan);
  await p.end('cancelled');
  const sent = await sentRecord(p, plan.nonce + 1), { signedTransaction, ...unsigned } = sent;
  assert.ok(verifyDemosSignature({ address: plan.owner, message: signedTransaction.hash, signature: signedTransaction.signature.data }));
  for (const record of [{ nonce: plan.nonce }, { nonce: sent.nonce, approved: sent.approved }, unsigned]) {
    await journal.put(lane, record);
    await p.refused('agreement_signed_record_present', p.retirer());
  }
  await journal.put(lane, sent);
  const other = await secondPlan(p, true);
  for (const change of [other, { ...other, stage: 'denied-unsigned' }, retiredPlan(other), retiredPlan(other, UNFETCHED)]) {
    await journal.put(planKey(other), change);
    await p.refused('agreement_lane_held', p.retirer());
  }
  await endSecondPlan(p, other);
  // A plan that only copies this one under another name has no end of its own, whatever its stage says.
  const copied = { ...plan, planId: 'd'.repeat(64), logicalAddress: 'dacs3:agreement:' + SECOND_JOB };
  for (const change of [copied, { ...copied, stage: 'denied-unsigned' }, retiredPlan(copied), retiredPlan(copied, UNFETCHED), retiredPlan(copied, 'refused-before-signature')]) {
    await journal.put(planKey(copied), change);
    await p.refused('agreement_lane_held', p.retirer());
  }
  assert.deepEqual([await p.plan(), droppedIntents(p.purchase, p.purchase.get())], [plan, []]);
});

test('a host without a delivery record keeps the earlier refusal, and a record reader that is not a function is refused', async t => {
  const p = await deliveredPurchase(t), { share } = p.purchase;
  await p.end('cancelled');
  await p.refused('agreement_handoff_issued');
  await p.refused('agreement_handoff_issued', () => p.service.retireUnsentAgreementPlan({ ...p.request, readAgreementDelivery: p.delivery.read, delivery: null }));
  const config = { ...p.config, readAgreementDelivery: undefined };
  const unhosted = purchaseService(t, config, p.input, { share });
  config.readAgreementDelivery = p.delivery.read;
  await p.refused('agreement_handoff_issued', () => purchasesFor(unhosted).retireUnsentAgreementPlan(p.request));
  for (const readAgreementDelivery of [null, {}, 'read', true]) {
    assert.throws(() => purchaseService(t, { ...p.config, readAgreementDelivery }, p.input, { share }), TypeError);
  }
  const hosted = purchaseService(t, config, p.input, { share });
  config.readAgreementDelivery = undefined;
  assert.deepEqual(await p.retire(() => purchasesFor(hosted).retireUnsentAgreementPlan(p.request)), retired);
});

test('the record that the chat server really saved is accepted for the same Agreement request, and the hash of the whole call is not', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  const row = JSON.parse(readFileSync(new URL('./fixtures/agreement-delivery-row.json', import.meta.url)));
  const p = await deliveredPurchase(t, { saved: false }), [request] = p.operation.requests, [createRequest] = request.params;
  assert.equal(canonicalize(createRequest), row.requestBytes);
  assert.equal(agreementRequestHash(JSON.parse(row.requestBytes)), row.requestHash);
  for (const value of [request, { params: request.params }, { method: request.method }, request.params, row.requestBytes, null, undefined]) {
    assert.throws(() => agreementRequestHash(value), TypeError);
  }
  await p.end('cancelled');
  const reader = requestHash => ({ operationId }) => ({ operationId, complete: true, delivery: { state: row.state, requestHash } });
  await p.refusedByRecord('agreement_delivery_unproven', p.retirer(reader(sha256Hex(canonicalize(request)))));
  assert.deepEqual(await p.retire(p.retirer(reader(row.requestHash))), retired);
});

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
for (const [label, mode, at, expected] of settledCreates) {
  test(`a lease release that fails after ${label} of the Agreement CREATE does not replace its answer`, async t => {
    const { w } = await walletWorld(t);
    const request = await agreementRequest(w, { complete: true });
    w.node.mode = mode;
    closeDuring(w, at);
    const answer = await w.session.wallet.request(request);
    assert.deepEqual({ success: answer.success, code: answer.error?.code, broadcasts: w.node.broadcasts.length }, expected);
    if (expected.broadcasts) assert.equal(answer.data?.hash, w.node.broadcasts[0].hash, 'the answer names the sent CREATE');
  });
}

test('a purchase whose wallet closed while its Agreement CREATE was sent stays open, and the next start finds the Agreement', async t => {
  const { w, walletAgreement } = await walletWorld(t);
  const input = await agreementInput(w), closing = operationBridge(w, walletAgreement);
  const purchase = purchaseService(t, { ...walletAgreement, bridgeFor: () => closing.bridge }, input, { allowRefusal: true });
  closeDuring(w, 'broadcastTx');
  await purchase.service.submitAgreement(purchase.get());
  const outcomes = row => purchase.ops.history(row.id).filter(event => event.type === 'protocol_agreement').map(event => event.data.outcome);
  assert.deepEqual([purchase.get().status, outcomes(purchase.get())], ['agreement_pending', ['indeterminate']], 'the closed wallet is no refusal of the Agreement');
  // The next start: the wallet and its journal are opened again over the same node, and the purchase store is kept.
  const next = await w.restart(), restarted = operationBridge(next, agreementConfiguration(next));
  const again = purchaseService(t, { ...agreementConfiguration(next), bridgeFor: () => restarted.bridge }, input, { share: purchase.share });
  await again.service.submitAgreement(again.get());
  const current = again.get();
  assert.equal(current.status, 'agreement_pending', 'payment stays held');
  assert.equal(current.state.protocol.agreement.anchorReceipt.transactionRef.value, w.node.broadcasts[0].hash, 'the Agreement that was sent is the one found');
  assert.ok(again.ops.history(current.id).some(event => event.type === 'protocol_agreement_public_projection_retained'));
  assert.deepEqual([closing.requests.length, restarted.requests.length, w.node.broadcasts.length], [1, 0, 1], 'the wallet is not asked again and nothing is sent twice');
});

test('a purchase whose CREATE was refused before its signature ends with its wallet free and never sends that CREATE', async t => {
  // Only a refusal for the fee leaves the purchase open; it can then be cancelled, or submitted once more.
  const rows = REFUSALS.flatMap(refusal => (refusal.code === 'write-fee-cap' ? ['cancelled', 'agreement_rejected'] : ['agreement_rejected']).map(status => ({ refusal, status })));
  for (const { refusal, status } of rows) {
    const world = await refusingWallet(t, refusal), label = refusal.path + ', ' + status, unpaid = !refusal.permit;
    // The quote keeps 3 DEM for storage and 1 os for the payment's fee, so CREATE_LIMIT is left for the CREATE.
    const p = await endablePurchase(t, world, { answer: world.answer, unpaid, feeCeilingOs: '5000000001' });
    world.refuse();
    await p.submit();
    assert.match(p.purchase.get().state.protocol.attempts.at(-1).reason, new RegExp(refusal.code), label);
    const freed = await p.plan();
    assert.deepEqual([freed.stage, freed.retirement.reason], ['denied-unsigned', 'refused-before-signature'], label);
    assert.equal(p.purchase.get().status, refusal.code === 'write-fee-cap' ? 'agreement_pending' : 'agreement_rejected', label);
    world.relent();
    if (status === 'cancelled') assert.equal((await p.cancel()).cancelled, true, label);
    else if (p.purchase.get().status === 'agreement_pending') await p.submit();
    assert.equal(p.purchase.get().status, status, label);

    // Another open plan in the lane is no proof of a free wallet, also not for this purchase.
    const held = await secondPlan(p, true);
    await p.w.journal.put(planKey(held), held);
    await p.refused('agreement_lane_held');
    await endSecondPlan(p, held);
    const hosted = purchaseService(t, { ...p.config, readAgreementDelivery: () => assert.fail('a CREATE that was never signed needs no delivery record') }, p.input, { share: p.purchase.share });
    assert.deepEqual(await p.retire(() => purchasesFor(hosted).retireUnsentAgreementPlan(p.request)), retired, label);
    assert.deepEqual([await p.plan(), droppedIntents(p.purchase, p.purchase.get())], [freed, ['handoff-never-signed']], label);
    const ended = await p.snapshot();
    assert.deepEqual(await p.retire(), retired, label);
    assert.equal(await p.snapshot(), ended, label + ': a repeat writes nothing');

    for (const again of [p.submit, () => p.purchase.service.recheck(p.purchase.get())]) await withoutEffects(p.marks, () => again().catch(error => assert.equal(error.code, 'invalid_state')));
    assert.deepEqual(sendMarks(p.w, p.counts, p.operation), { ...NOTHING_SENT, requests: 1 }, label);
    const second = await endablePurchase(t, world, { jobId: SECOND_JOB, answer: approve => approve(), unpaid });
    await second.submit();
    assert.deepEqual(sendMarks(second.w, second.counts, second.operation), { requests: 1, signed: 1, effects: ['confirmTx', 'broadcastTx'], broadcasts: 1 }, label);
    assert.deepEqual([p.operation.requests.length, await p.plan()], [1, freed], label);
  }
});

test('a purchase whose claimed CREATE was refused before its signature never sends it after a restart, says so, and leaves its wallet free', async t => {
  for (const refusal of REFUSALS) {
    const world = await refusingWallet(t, refusal), label = refusal.path;
    const p = await endablePurchase(t, world, { answer: world.answer, unpaid: !refusal.permit, feeCeilingOs: '5000000001' });
    const told = ({ state: { protocol } }) => {
      const { reason } = protocol.attempts.at(-1);
      assert.match(reason, /the wallet refused the Agreement CREATE before signing it/, label);
      assert.doesNotMatch(reason, /nothing was sent/, label);
      return [protocol.walletAnchorClaimed, protocol.walletAnchor !== null];
    };
    world.refuse();
    await p.submit();
    const freed = await p.plan(), { db, path, op } = p.purchase.share;
    assert.deepEqual([freed.stage, freed.retirement.reason, told(p.purchase.get())], ['denied-unsigned', 'refused-before-signature', [true, true]], label);
    assert.deepEqual(sendMarks(p.w, p.counts, p.operation), { ...NOTHING_SENT, requests: 1 }, label);

    db.close();
    const w = await p.w.restart(), walletAgreement = agreementConfiguration(w), operation = operationBridge(w, walletAgreement), share = { ...openPurchase(t, path), op };
    const purchase = purchaseService(t, { ...walletAgreement, bridgeFor: () => operation.bridge }, p.input, { share, allowRefusal: true });
    if (purchase.get().status === 'agreement_pending') await purchase.service.submitAgreement(purchase.get());
    else await assert.rejects(purchase.service.submitAgreement(purchase.get()), { code: 'invalid_state' }, label);
    assert.deepEqual([purchase.get().status, told(purchase.get())], ['agreement_rejected', [true, true]], label);
    const claims = purchase.ops.history(op.id).filter(({ type }) => type === 'protocol_wallet_anchor_claimed');
    assert.deepEqual([claims.map(({ data }) => data.planId), operation.requests, executed(w), await planOf(w, p.input)], [[freed.planId], [], [], freed], label);

    assert.deepEqual(await purchasesFor(purchase).retireUnsentAgreementPlan(p.request), retired, label);
    assert.deepEqual([await planOf(w, p.input), droppedIntents(purchase, purchase.get())], [freed, ['handoff-never-signed']], label);
    const second = await endablePurchase(t, { w, walletAgreement }, { jobId: SECOND_JOB, unpaid: true });
    await second.submit();
    assert.equal((await second.plan()).stage, 'verified', label);
    assert.deepEqual([second.operation.requests.length, operation.requests.length, executed(w), w.node.broadcasts.length], [1, 0, ['confirmTx', 'broadcastTx'], 1], label);
  }
});

// A buyer of its own process over the journal file of \`w\`, with its own node. \`run(message)\` sends it one message and is its next answer.
async function buyerProcess(t, w, lockTimeoutMs = 0) {
  const { child, answer } = childProcess(t, 'refused-create-child.mjs', [w.path, String(lockTimeoutMs)]);
  assert.deepEqual(await answer(), { event: 'ready' });
  const run = message => { const next = answer(); child.send(message); return next; };
  const kill = async () => { const gone = once(child, 'exit'); child.kill('SIGKILL'); await gone; };
  return { run, kill };
}

test('a closed key record lets an ended purchase finish a refused CREATE after restart', async t => {
  for (const refusal of REFUSALS.filter(row => row.code === 'write-fee-cap')) {
    const world = await refusingWallet(t, refusal), { journal } = world.w;
    const walletAgreement = { ...world.walletAgreement, journal: { ...journal, put: async (key, value) => {
      if (value.stage === 'denied-unsigned') throw new DurableWalletJournalError('journal-error', 'plan write interrupted');
      await journal.put(key, value);
    } } };
    const p = await endablePurchase(t, { ...world, walletAgreement }, { answer: world.answer, unpaid: !refusal.permit, feeCeilingOs: '5000000001' });
    world.refuse();
    await p.submit();
    const plan = await p.plan();
    assert.deepEqual([plan.stage, await keyRow(p), countsOf(p)], ['handoff-issued', closedRow(requestHashOf(p.operation.requests[0])), NONE], refusal.path);
    assert.equal((await p.cancel()).cancelled, true);
    const { db, path, op } = p.purchase.share;
    db.close();
    const w = await p.w.restart(), share = { ...openPurchase(t, path), op };
    const purchase = purchaseService(t, { ...agreementConfiguration(w), bridgeFor: () => assert.fail('wallet requested') }, p.input, { share });
    const service = purchasesFor(purchase);
    assert.deepEqual(await service.retireUnsentAgreementPlan(p.request), retired);
    assert.deepEqual(await service.retireUnsentAgreementPlan(p.request), retired);
    assert.deepEqual([await planOf(w, p.input), droppedIntents(purchase, purchase.get()), executed(w)],
      [retiredPlan(plan, KEY_NEVER_CALLED), ['handoff-never-signed'], []], refusal.path);
  }
});

test('a process that dies between the refusal and the retirement leaves the wallet held', async t => {
  const { w } = await walletWorld(t), input = await agreementInput(w), child = await buyerProcess(t, w);
  assert.deepEqual(await child.run({ op: 'refuse' }), { event: 'refused', code: 'write-fee-cap' });
  await child.kill();
  const next = await w.restart(), held = await planOf(next, input);
  assert.equal(held.stage, 'handoff-issued');
  await assert.rejects(operationBridge(next, agreementConfiguration(next)).bridge.anchor(await agreementInput(next, SECOND_JOB), NEXT_LIMIT), { code: 'wallet-fenced' });
  assert.deepEqual([await planOf(next, input), executed(next)], [held, []]);
});

test('a CREATE signed by a process that died before the node answered cannot be retired', async t => {
  const { w } = await walletWorld(t), input = await agreementInput(w), child = await buyerProcess(t, w);
  assert.deepEqual(await child.run({ op: 'sign' }), { event: 'confirming' });
  await child.kill();
  const next = await w.restart(), walletAgreement = agreementConfiguration(next), nextInput = await agreementInput(next, SECOND_JOB);
  const before = canonicalize(await next.journal.entries());
  const plan = await planOf(next, input);
  assert.equal(plan.stage, 'handoff-issued');
  const records = (await next.journal.entries()).filter(([key]) => key.startsWith('sr2/wallet/'));
  assert.deepEqual(records.map(([key, row]) => [key, row.stage]), [[keyRowKey({ walletAgreement }, plan), 'key-called']]);
  await assert.rejects(ownBridge({ w: next, walletAgreement }).retireDenied(input), { code: 'authorization-required' });
  await assert.rejects(operationBridge(next, walletAgreement).bridge.anchor(nextInput, NEXT_LIMIT), { code: 'wallet-fenced' });
  assert.deepEqual([canonicalize(await next.journal.entries()), executed(next)], [before, []], 'nothing was written, signed or sent');
});

test('a retirement in one process and the next CREATE in another never both hold the wallet', async t => {
  const p = await refusingBuyer(t, REFUSALS[2]), { w } = p, child = await buyerProcess(t, w);
  // The other process asks for the wallet while the retirement reads the node.
  const prior = w.node.intercept, during = [];
  let refused = false;
  w.node.intercept = async row => {
    if (refused && row.body?.params?.[0]?.message === 'searchStoragePrograms') { refused = false; during.push(await child.run({ op: 'next' })); }
    return prior(row);
  };
  const { bridge } = p.bridge({ respond: async send => { const answer = await send(); refused = true; return answer; } });
  assert.deepEqual(answerOf(await bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', 'write-fee-cap']);
  assert.deepEqual(during, [{ event: 'done', thrown: 'journal-busy', broadcasts: 0 }]);
  assert.equal((await p.plan()).stage, 'denied-unsigned');
  // The other process sends, and a retirement here cannot take its plan away.
  assert.deepEqual(await child.run({ op: 'next', hold: true }), { event: 'confirming' });
  const sending = await planOf(w, p.nextInput);
  assert.equal(sending.stage, 'handoff-issued');
  await assert.rejects(ownBridge(p).retireDenied(p.nextInput));
  assert.deepEqual(await planOf(w, p.nextInput), sending);
  assert.deepEqual(await child.run({ op: 'go' }), { event: 'done', status: 'native-read-visible', broadcasts: 1 });
  assert.deepEqual([await p.left(), (await planOf(w, p.nextInput)).stage], [{ ...NOTHING_LEFT, kept: 1 }, 'verified']);
});

test('a retirement that races the next CREATE of another process lets it send once or not at all', async t => {
  for (let round = 0; round < 3; round++) {
    const p = await refusingBuyer(t, REFUSALS[2]), child = await buyerProcess(t, p.w, 30000);
    let racing;
    const { bridge } = p.bridge({ respond: async send => { const answer = await send(); racing = child.run({ op: 'next' }); return answer; } });
    assert.deepEqual(answerOf(await bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', 'write-fee-cap']);
    const raced = await racing;
    assert.equal((await p.plan()).stage, 'denied-unsigned');
    assert.ok(raced.thrown === 'wallet-fenced' ? raced.broadcasts === 0 : raced.status === 'native-read-visible' && raced.broadcasts === 1, JSON.stringify(raced));
    const { status, broadcasts } = raced.thrown ? await child.run({ op: 'next' }) : raced;
    assert.deepEqual([status, broadcasts, await p.left()], ['native-read-visible', 1, { ...NOTHING_LEFT, kept: 1 }]);
    await child.kill();
  }
});

// The wallet's own record of one CREATE: `request-taken` before the wallet is entered, `key-called` before the key, `key-closed` for good.
const keyRowKey = (p, plan, nativeAddress = plan.nativeAddress) => 'sr2/wallet/' + JSON.stringify([p.walletAgreement.network, p.walletAgreement.sourceCapability.pins.chainIdentity, plan.owner, nativeAddress]);
const keyRow = async p => (await p.w.journal.get(keyRowKey(p, await p.plan()))) ?? null;
const TAKEN_ID = 'TEST-request';
const takenRow = requestHash => ({ stage: 'request-taken', requestHash, nonce: 1, requestId: TAKEN_ID });
const calledRow = requestHash => ({ stage: 'key-called', requestHash, requestId: 'TEST-request', hash: 'a'.repeat(64), nonce: 1, referenceBlock: 1 });
const closedRow = requestHash => ({ stage: 'key-closed', requestHash });
const requestHashOf = request => agreementRequestHash(request.params[0]);
const NONE = [0, [], 0], ONE_SEND = [1, ['confirmTx', 'broadcastTx'], 1], OTHER_HASH = 'b'.repeat(64);
const KEY_NEVER_CALLED = 'purchase-ended-key-never-called', UNFETCHED = 'purchase-ended-before-fetch';

// Closing an existing row updates its value in place. The proof covers the ordered keys from before the close.
async function retiredTake(journal, plan, takenRequestId = TAKEN_ID) {
  assert.match(plan.agreementClaim, /^[a-f0-9]{64}$/);
  assert.match(takenRequestId, /./);
  const keys = (await journal.entries()).map(([key]) => key);
  const closedPrefix = { count: keys.length, digest: sha256Hex(canonicalize([plan.agreementClaim, takenRequestId, keys])) };
  return { ...plan, stage: 'denied-unsigned', retirement: { closedPrefix, reason: KEY_NEVER_CALLED, takenRequestId } };
}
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

test('a keyless host repeats its proof after the plan write fails once', async t => {
  const p = await deliveredPurchase(t), plan = await p.plan(), requestHash = requestHashOf(p.operation.requests[0]);
  await p.end('cancelled');
  const failure = new DurableWalletJournalError('journal-error', 'plan write failed');
  let writes = 0, reads = 0;
  const journal = { ...p.w.journal, put: (id, value) => {
    if (id === planKey(plan) && ++writes === 1) throw failure;
    return p.w.journal.put(id, value);
  } };
  const sourceCapability = await keylessSource(journal);
  t.after(() => sourceCapability.close());
  const retry = p.retirer(input => { reads++; return p.delivery.read(input); }, { ...p.config, sourceCapability, journal });
  await assert.rejects(p.retire(retry), error => error === failure);
  assert.deepEqual([reads, await keyRow(p), await p.plan(), eventsOf(p)], [1, closedRow(requestHash), plan, ['request-not-fetched']]);
  assert.deepEqual(await p.retire(retry), retired);
  const done = await p.snapshot();
  assert.deepEqual(await p.retire(retry), retired);
  assert.deepEqual([reads, writes, await p.plan(), eventsOf(p), countsOf(p)], [2, 2, retiredPlan(plan, UNFETCHED), ['request-not-fetched'], NONE]);
  assert.equal(await p.snapshot(), done);
});

test('a closed row alone cannot start a keyless retry of the host proof', async t => {
  const p = await endedWithRow(t, closedRow), sourceCapability = await keylessSource(p.w.journal);
  t.after(() => sourceCapability.close());
  await p.refused('agreement_handoff_issued', hostedRetire(t, p, p.host.neverFetched, { ...p.config, sourceCapability }));
  assert.deepEqual([p.host.reads(), eventsOf(p)], [1, []]);
});

for (const [record, refusal] of [['issued'], ['missing', 'agreement_delivery_unproven'], ['unreadable', 'agreement_delivery_unproven'],
  ['claimed', 'agreement_handoff_issued'], ['signed history', 'agreement_handoff_issued'], ['signed wallet record', 'agreement_signed_record_present']]) {
  test(`a keyless host restarts between row closure and plan retirement (${record})`, async t => {
    const p = await deliveredPurchase(t), plan = await p.plan(), requestHash = requestHashOf(p.operation.requests[0]);
    await p.end('cancelled');
    const { db, path, op } = p.purchase.share;
    db.close();
    await p.w.close();
    const stop = await storeProcess(t)(p, { mode: 'stopBeforePlan' });
    assert.deepEqual(await stop(), [42, null]);

    const journal = openDurableWalletJournal({ path: p.w.path, mode: 'open' });
    t.after(() => journal.close());
    const sourceCapability = await keylessSource(journal);
    t.after(() => sourceCapability.close());
    const share = { ...openPurchase(t, path), op }, delivery = hostDelivery(share);
    let reads = 0;
    const readAgreementDelivery = input => {
      reads++;
      if (record === 'missing') return null;
      if (record === 'unreadable') throw new Error('delivery unavailable');
      const answer = delivery.read(input);
      if (record === 'claimed') answer.delivery.state = 'claimed';
      return answer;
    };
    const purchase = purchaseService(t, { ...p.config, journal, sourceCapability, readAgreementDelivery }, p.input, { share });
    const events = () => droppedIntents(purchase, purchase.get());
    assert.deepEqual([await journal.get(keyRowKey(p, plan)), await journal.get(planKey(plan)), events()], [closedRow(requestHash), plan, ['request-not-fetched']]);
    if (record === 'signed wallet record') {
      const lane = laneFor(p, plan);
      await journal.withWalletLock(lane, () => journal.put(lane, { signedTransaction: { content: { to: plan.nativeAddress } } }));
    }
    if (record === 'signed history') {
      const lane = nativeWalletLaneKey(sourceCapability.pins, plan.owner);
      const bytes = Buffer.from(JSON.stringify({ content: { to: plan.nativeAddress } })).toString('base64');
      await createEffectHistory({ journal }).append({ lane, artifactHash: 'a'.repeat(64), passId: 'TEST-pass', state: 'signed', bytes });
    }
    const retry = () => purchasesFor(purchase).retireUnsentAgreementPlan(p.request);
    if (refusal) {
      const before = await journal.entries();
      await assert.rejects(retry(), { code: refusal });
      assert.deepEqual(await journal.entries(), before);
    } else {
      assert.deepEqual(await retry(), retired);
      assert.deepEqual(await journal.get(planKey(plan)), retiredPlan(plan, UNFETCHED));
    }
    assert.deepEqual([reads, events()], [record.startsWith('signed') ? 0 : 1, ['request-not-fetched']]);
  });
}

// A new permit of this process for `request`, through the wallet view the bridge uses; returns the code of its one send.
async function sendWithNewPermit(p, request) {
  const wallet = p.w.session.walletFactory({ anchorJournal: createWalletLaneView({ journal: p.w.journal }) }), feeCeilingOs = PAID_WRITE_FEE_CEILING_OS;
  const { prepared, content } = await wallet.preparePaidWrite(request, { feeCeilingOs }), paidApproval = await wallet.authorizePaidWrite(prepared, content);
  const answer = await inPlainPass(p.w, () => wallet.request(request, { paidApproval }), feeCeilingOs);
  return answer.success ? 'sent' : answer.error.code;
}
const heldPermitCode = async p => { const answer = await p.operation.sends[0](); return answer.success ? 'sent' : answer.error.code; };

// The only build whose node can close a signed request. With this version the scripted node names its commit and its forks too.
const reviewedBuild = Object.freeze({ version: RC35_VERSION, room10: true });

// A cancelled purchase whose CREATE a buyer in another process anchors over the same journal, up to the point `at` of `issued-handoff-child.mjs`.
// There the other process dies or waits; `go(message)` lets it go on and returns how it ended. This process signs and sends nothing itself.
async function childPurchase(t, at, then) {
  const world = await paidWalletWorld(t), seen = [];
  Object.assign(world.w.node, reviewedBuild);
  const { child } = childProcess(t, 'issued-handoff-child.mjs', [world.w.path, '0', keystoreDir(t).file(), world.w.session.wallet.getPublicAccount().address, at, reviewedBuild.version]);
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
  Object.assign(world.w.node, reviewedBuild);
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

test('the same wallet sends the next Agreement once after cancellation, expiry or a lifted stop before signing', async t => {
  for (const end of ['cancelled', 'expired', 'stop']) await purchaseAtKey(t, end);
});

for (const code of Object.keys(signingRefusals)) {
  test(`a session refusal at the key with ${code} lets the next purchase sign and send once`, t => purchaseAtKey(t, code));
}

test('the next purchase completes an interrupted unsigned proof after both stores reopen', async t => {
  for (const stage of ['key-closed', 'denied-unsigned']) await purchaseAtKey(t, 'cancelled', stage);
  for (const blocker of [calledRow, () => closedRow(OTHER_HASH), 'history']) await purchaseAtKey(t, 'cancelled', 'key-closed', blocker);
});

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

for (const restart of [false, true]) {
  test(`a keyless purchase reader closes the wallet's exact declined request${restart ? ' after reopening both stores' : ''}`, async t => {
    let decline = false, restore;
    const world = await walletWorld(t, { approve: async () => !decline });
    const p = await endablePurchase(t, world, { unpaid: true, sending: { respond: async send => {
      const answer = await send();
      assert.equal(answer.error.code, 'user_rejected');
      restore = insteadOf(world.w, 'searchStoragePrograms', noAnswer);
      return answer;
    } } });
    decline = true;
    await p.submit();
    restore();
    assert.equal((await p.cancel()).cancelled, true);
    const plan = await p.plan(), requestHash = requestHashOf(p.operation.requests[0]);
    const row = await keyRow(p);
    assert.deepEqual([plan.stage, row.stage, countsOf(p)], ['handoff-issued', 'request-taken', NONE]);
    const expected = await retiredTake(p.w.journal, plan, row.requestId);
    let { journal } = p.w, { share } = p.purchase;
    if (restart) {
      share.db.close();
      await p.w.close();
      journal = openDurableWalletJournal({ path: p.w.path, mode: 'open' });
      t.after(() => journal.close());
      share = { ...openPurchase(t, share.path), op: share.op };
    }
    const retire = await exclusiveRetirement(t, p, requestHash, journal, share);
    assert.deepEqual(await retire(), retired);
    assert.deepEqual(await retire(), retired);
    assert.deepEqual(await journal.get(keyRowKey(p, plan)), closedRow(requestHash));
    assert.deepEqual(await journal.get(planKey(plan)), expected);
    assert.equal(share.ops.get(p.request.accountId, p.request.operationId).state.protocol.walletAnchor, null);
  });
}

test('a marked prepared request closes only on its own uncalled wallet row and exclusive delivery', async t => {
  const p = await endedWithRow(t, takenRow);
  const { authorizationProfile, ...prepared } = p.before;
  assert.equal(authorizationProfile, 'embedded-storage-anchor-create');
  prepared.stage = 'prepared';
  prepared.closing = { requestHash: p.requestHash };
  const row = p.purchase.get();
  p.purchase.ops.transition(row.id, row.status, row.status, { state: { protocol: { ...row.state.protocol, walletAnchorDelivery: true } } });
  await p.w.journal.put(planKey(prepared), prepared);
  await p.refused('agreement_handoff_issued', await exclusiveRetirement(t, p, OTHER_HASH));
  const expected = await retiredTake(p.w.journal, prepared);
  assert.deepEqual(await p.retire(await exclusiveRetirement(t, p, p.requestHash)), retired);
  assert.deepEqual(await keyRow(p), closedRow(p.requestHash));
  assert.deepEqual([await p.plan(), eventsOf(p)], [expected, ['handoff-never-signed']]);
});

test('a keyless purchase reader and another process share the request and number locks', async t => {
  const p = await childPurchase(t, 'pass-read', 'wait');
  assert.equal((await keyRow(p)).stage, 'request-taken');
  assert.deepEqual(await p.retire(await exclusiveRetirement(t, p, p.requestHash)), retired);
  assert.deepEqual(await p.go(), { event: 'done', code: 'paid_approval_used', counts: NONE });
  assert.deepEqual(await keyRow(p), closedRow(p.requestHash));
});

test('a keyless purchase reader requires a readable uncalled request and exclusive delivery', async t => {
  const p = await endedWithRow(t), { journal } = p.w;
  const retire = await exclusiveRetirement(t, p, p.requestHash);
  await p.refusedByRecord('agreement_delivery_unproven', retire);
  await journal.put(p.key, calledRow(p.requestHash));
  await p.refused('agreement_handoff_issued', retire);
  await journal.put(p.key, { ...takenRow(p.requestHash), nonce: null });
  await p.refused('agreement_handoff_unproven', retire);
  await journal.put(p.key, takenRow(p.requestHash));
  const broken = { ...journal, get: key => {
    if (key === p.key) throw new DurableWalletJournalError('journal-error', 'read failed');
    return journal.get(key);
  } };
  await p.refused('journal-error', await exclusiveRetirement(t, p, p.requestHash, broken));
  await p.refused('agreement_handoff_issued', await exclusiveRetirement(t, p, OTHER_HASH));
  const sourceCapability = await keylessSource(journal);
  t.after(() => sourceCapability.close());
  for (const read of [undefined, p.host.claimed, p.host.neverFetched]) {
    await p.refused('agreement_handoff_issued', hostedRetire(t, p, read, { ...p.config, sourceCapability }));
  }
});

test('after a stop at request-taken the keyless reader proves the purchase claim and the next Agreement sends once', async t => {
  const world = await walletWorld(t), { w } = world, put = w.journal.put;
  const p = await endablePurchase(t, world, { unpaid: true });
  const stop = t.mock.method(w.journal, 'put', async (key, row) => {
    await put(key, row);
    if (row.stage === 'request-taken') throw new DurableWalletJournalError('journal-error', 'TEST stopped after take');
  });
  try { await p.submit(); } finally { stop.mock.restore(); }
  const plan = await p.plan(), row = await keyRow(p), [request] = p.operation.requests;
  const requestHash = requestHashOf(request), { operationId } = p.request;
  assert.deepEqual([plan.stage, row.stage, row.requestHash, countsOf(p)], ['handoff-issued', 'request-taken', requestHash, NONE]);
  assert.equal((await p.cancel()).cancelled, true);
  const { db, path, op } = p.purchase.share, lane = nativeWalletLaneKey(w.session.transport.pins, plan.owner);
  const expected = { ...p.request, walletJournalId: w.journal.journalId, network: p.config.network, wallet: plan.owner,
    nonce: plan.nonce, logicalAddress: plan.logicalAddress, requestHash, originalRequestHash: sha256Hex(canonicalize(request)) };
  db.close();
  await w.close();

  const share = { ...openPurchase(t, path), op };
  const journal = openDurableWalletJournal({ path: w.path, mode: 'open' });
  t.after(() => journal.close());
  const key = keyRowKey(p, plan), before = await journal.entries();
  const proof = await withCheckedOperationHistory({ journal, lane, operationId }, async history => {
    assert.equal(await history.readTakenAgreement({ ...expected, originalRequestHash: OTHER_HASH }), null);
    return history.readTakenAgreement(expected);
  });
  assert.deepEqual(proof, { ...expected, stage: 'request-taken', keyMarked: false });
  assert.deepEqual(await journal.entries(), before);
  const retiredPlan = await retiredTake(journal, plan, row.requestId);
  const retire = await exclusiveRetirement(t, p, proof.requestHash, journal, share);
  for (let attempt = 0; attempt < 2; attempt++) assert.deepEqual(await retire(), retired);
  assert.deepEqual([await journal.get(key), await journal.get(planKey(plan)), countsOf(p)], [closedRow(requestHash), retiredPlan, NONE]);
  assert.deepEqual(droppedIntents(share, op), ['handoff-never-signed']);
  journal.close();

  const nextWallet = await finalizedWorld(t, { path: w.path, node: w.node });
  const counts = await buildCountingSigns(t, nextWallet);
  const next = await endablePurchase(t, { w: nextWallet, counts, walletAgreement: agreementConfiguration(nextWallet) },
    { unpaid: true, jobId: SECOND_JOB, store: share });
  await next.submit();
  await next.submit();
  assert.deepEqual([next.operation.requests.length, countsOf(next), (await next.plan()).stage], [1, ONE_SEND, 'verified']);
  assert.deepEqual(await nextWallet.journal.get(key), closedRow(requestHash));
});

test('a process killed between the handoff and the key call leaves a wallet that can be freed', async t => {
  const p = await childPurchase(t, 'pass-read', 'die'), plan = await p.plan();
  assert.deepEqual([plan.stage, (await keyRow(p))?.stage, p.reached], ['handoff-issued', 'request-taken', NONE]);
  const next = await secondCapture(t, p, true);
  assert.deepEqual(await p.retire(), retired);
  assert.deepEqual([await p.plan(), await keyRow(p), eventsOf(p)], [retiredPlan(plan, KEY_NEVER_CALLED), closedRow(p.requestHash), ['handoff-never-signed']]);
  await next();
});

test('a retirement and a held permit in two processes never both win', async t => {
  const before = await childPurchase(t, 'request', 'wait'), host = hostRecords(before.requestHash);
  assert.deepEqual(await before.retire(hostedRetire(t, before, host.neverFetched)), retired);
  assert.deepEqual(await before.go(), { event: 'done', code: 'paid_approval_used', counts: NONE });
  assert.deepEqual([(await before.plan()).stage, await keyRow(before)], ['denied-unsigned', closedRow(before.requestHash)]);
  const during = await childPurchase(t, 'key-called', 'wait'), unchanged = await during.snapshot();
  assert.equal((await during.retire(await openRetirer(t, during))).code, 'journal-busy');
  assert.equal(await during.snapshot(), unchanged);
  assert.deepEqual(await during.go(), { event: 'done', code: 'sent', counts: ONE_SEND });
  await during.refused('agreement_handoff_issued');
});

// The first two pauses allow real retirement. Once history holds bytes, inject only the mark under
// the number lock to exercise each later writer independently. A signed request stays held.
// `passes` counts the passes over the signed bytes at the mark and at the end: each opens with its own copy of their record.
for (const [at, signed, confirmed, walletSaved, intentSaved, passes] of [
  ['before-key', 0, false, false, false, [0, 0]],
  ['before-history', 1, false, false, false, [0, 0]],
  ['before-confirm', 1, false, false, false, [1, 1]],
  ['before-wallet-save', 1, true, false, false, [1, 1]],
  ['before-intent', 1, true, true, false, [1, 2]],
  ['before-broadcast', 1, true, true, true, [2, 2]],
]) {
  test(`the wallet session and transport honor a second process's closing mark at ${at}`, async t => {
    const p = await childPurchase(t, at, 'wait'), { journal, session } = p.w;
    const plan = await p.plan(), row = await keyRow(p), { pins } = session.transport;
    const lane = nativeWalletLaneKey(pins, plan.owner);
    const history = async () => (await createEffectHistory({ journal }).readLane({ lane })).filter(record => record.state === 'signed');
    const retained = at !== 'before-key' && at !== 'before-history';
    assert.equal((await history()).length, passes[0]);
    if (retained) {
      await journal.withWalletLock(nonceLock(pins, JSON.parse(row.contentJson)), async () => {
        assert.deepEqual(await keyRow(p), row);
        await journal.put(keyRowKey(p, plan), { ...row, closing: {} });
      });
    } else {
      p.w.node.head = row.referenceBlock + 11;
      await assert.rejects(p.service.retireUnsentAgreementPlan(p.request), { code: 'agreement_handoff_issued', message: /closing block is saved/ });
    }
    const marked = await keyRow(p);
    assert.ok(marked.closing);
    const done = await p.go();
    assert.notEqual(done.code, 'sent');
    assert.deepEqual(done.counts, [signed, confirmed ? ['confirmTx'] : [], 0]);
    assert.deepEqual(await keyRow(p), marked);
    const copies = await history();
    assert.deepEqual([copies.length, new Set(copies.map(record => record.artifactHash)).size], [passes[1], Number(retained)]);
    const wallet = walletLaneKey(walletLane({ ...pins, address: plan.owner }));
    assert.equal((await journal.get(wallet))?.hash, walletSaved ? row.hash : undefined);
    for (const key of [lane, 'devnet/native-transfer/' + row.hash]) {
      assert.equal((await journal.get(key))?.hash, intentSaved ? row.hash : undefined);
    }
    assert.equal((await p.plan()).stage, 'handoff-issued');
  });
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
  const before = p.marks(), closing = { build: `${RC35_VERSION}@${RC35_COMMIT}`, block: { number: p.w.node.head, hash: p.w.node.blockHash(p.w.node.head) } };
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
    .map(call => call.message), ['getNetworkInfo', 'getLastBlockNumber', 'getBlockByNumber', 'getNetworkInfo']);
  assert.deepEqual(p.marks(), { ...before, nodes: before.nodes + reads.length });
}

test('a stopped key call needs a closing block and proof before retirement', async t => {
  for (const at of ['key-called', 'key']) {
    const p = await childPurchase(t, at, 'die'), host = hostRecords(p.requestHash);
    assert.deepEqual([(await p.plan()).stage, (await keyRow(p))?.stage], ['handoff-issued', 'key-called'], at);
    if (at === 'key-called') assert.deepEqual(p.reached, NONE);
    await heldKeyCall(t, p, host);
    assert.equal(host.reads(), 3, at);
    assert.equal(await sendWithNewPermit(p, p.createRequest), 'paid_approval_used', at);
    // A repeat asks the node for the proof of the exact request. Until the chain gives it, nothing is saved and the request stays held.
    const kept = await p.snapshot();
    await assert.rejects(hostedRetire(t, p)(), { code: 'agreement_handoff_issued', message: /^The signed request [0-9a-f]{64} stays held: / }, at);
    assert.equal(await p.snapshot(), kept, at);
    assert.deepEqual(countsOf(p), NONE, at);
    await secondCapture(t, p, true);
  }
});

test('a stop between the retirement writes is finished by a repeat that adds nothing', async t => {
  for (const own of [true, false]) {
    const p = await deliveredPurchase(t), plan = await p.plan(), key = keyRowKey(p, plan), requestHash = requestHashOf(p.operation.requests[0]);
    if (own) await p.w.journal.put(key, takenRow(requestHash));
    await p.end('cancelled');
    const { db } = p.purchase.share, failure = new DurableWalletJournalError('journal-error', 'write failed');
    const event = own ? ['handoff-never-signed'] : ['request-not-fetched'];
    const state = async () => [(await keyRow(p))?.stage, eventsOf(p), (await p.plan()).stage];
    // The wallet's own row closes on the host's word that only this wallet got the request. The write fails in the journal the wallet opened.
    const read = own ? ownWalletDelivery(requestHash).read : p.delivery.read, { journal } = p.w, { put } = journal;
    const stopAtRow = async failing => {
      journal.put = async (id, value) => { if (id === failing) throw failure; return put(id, value); };
      try { await assert.rejects(p.retire(p.retirer(read)), error => error === failure); } finally { journal.put = put; }
    };
    const rowStops = async () => {
      await stopAtRow(key);
      assert.deepEqual(await state(), own ? ['request-taken', [], 'handoff-issued'] : [undefined, event, 'handoff-issued']);
    };
    if (own) await rowStops();
    db.exec("CREATE TRIGGER stop_record BEFORE INSERT ON operation_events BEGIN SELECT RAISE(ABORT, 'record failed'); END");
    await assert.rejects(p.retire(p.retirer(read)), /record failed/);
    assert.deepEqual(await state(), [own ? 'key-closed' : undefined, [], 'handoff-issued']);
    db.exec('DROP TRIGGER stop_record');
    if (!own) await rowStops();
    await stopAtRow(planKey(plan));
    assert.deepEqual(await state(), ['key-closed', event, 'handoff-issued']);
    assert.equal(await heldPermitCode(p), 'paid_approval_used');
    assert.deepEqual(await p.retire(p.retirer(read)), retired);
    assert.deepEqual(await state(), ['key-closed', event, 'denied-unsigned']);
    const ended = await p.snapshot();
    assert.deepEqual(await p.retire(p.retirer(read)), retired);
    assert.equal(await p.snapshot(), ended);
    assert.deepEqual(countsOf(p), NONE);
  }
});

test("a copy of the wallet's journal object cannot close its uncalled row", async t => {
  const p = await endedWithRow(t, takenRow), { read, reads } = ownWalletDelivery(p.requestHash);
  await p.refused('agreement_handoff_issued', p.retirer(read, { ...p.config, journal: { ...p.w.journal } }));
  assert.deepEqual([reads(), await keyRow(p), eventsOf(p), await p.plan()], [0, takenRow(p.requestHash), [], p.before]);
  assert.deepEqual(await p.retire(p.retirer(read)), retired);
});

test('a signed, sent or uncertain handoff and one from another wallet free nothing', async t => {
  const approve = given => given();
  const rows = [
    ['confirm lost', { answer: approve }, 'confirm-lost', 1],
    ['broadcast answer lost', { answer: approve, sending: { loseAnswer: true } }, 'drop', 1],
    ['sent and read back', { answer: approve, sending: { loseAnswer: true } }, undefined, 1],
    ['a plan without a row', { answer: approve, sending: { withholdSend: true } }, undefined, 0],
    ['a permit of another wallet', { answer: () => Object.freeze({}) }, undefined, 0],
  ];
  for (const [label, options, mode, signed] of rows) {
    const p = await endablePurchase(t, await paidWalletWorld(t), options);
    if (mode) p.w.node.mode = mode;
    await p.submit();
    p.w.node.mode = undefined;
    if (label === 'sent and read back') assert.equal((await p.operation.bridge.resume(p.input)).status, 'native-read-visible');
    assert.equal((await p.plan()).stage, label === 'sent and read back' ? 'verified' : 'handoff-issued', label);
    assert.equal((await keyRow(p))?.stage, signed ? 'key-called' : undefined, label);
    if (p.purchase.get().status === 'agreement_pending') await p.cancel();
    if (mode) {
      const before = p.marks(), snapshot = await p.snapshot();
      await assert.rejects(p.service.retireUnsentAgreementPlan(p.request), error => {
        assert.ok(error instanceof OperationError && error.cause instanceof DemosSr2Error);
        assert.equal(error.code, 'agreement_handoff_issued');
        if (mode === 'drop') assert.match(error.message, /settleRetainedAgreement/);
        return true;
      });
      const reads = p.w.node.calls.slice(before.nodes);
      assert.ok(reads.some(call => call.body?.params?.[0]?.message === 'getTransactionStatus'));
      assert.ok(reads.every(call => call.body === null || call.body.method === 'nodeCall'));
      assert.deepEqual(p.marks(), { ...before, nodes: before.nodes + reads.length });
      assert.equal(await p.snapshot(), snapshot);
    } else await p.refused('agreement_handoff_issued');
    assert.equal(p.counts.inSign, signed, label);
  }
});

test('a process killed after the permit and before the handoff leaves a wallet that can be freed', async t => {
  const dead = await childPurchase(t, 'permit', 'die'), plan = await dead.plan();
  assert.deepEqual([plan.stage, dead.reached], ['prepared', NONE]);
  assert.deepEqual(await dead.retire(), retired);
  assert.deepEqual([await dead.plan(), await keyRow(dead)], [retiredPlan(plan), null]);
  const alive = await childPurchase(t, 'permit', 'wait');
  assert.deepEqual(await alive.retire(), retired);
  const { code, counts } = await alive.go();
  assert.deepEqual([code, counts, await keyRow(alive), (await alive.plan()).stage], ['handoff-already-issued', NONE, null, 'denied-unsigned']);
});

for (const withRow of [true, false]) for (const route of ['retry', 'cancel', 'next purchase', 'recheck']) {
  test(`a stopped Agreement before the key retires on ${route} after restart ${withRow ? 'with a closed row' : 'with an unfetched host request'}`, async t => {
    const file = keystoreDir(t).file();
    let stopped = false, store, delivery;
    const input = { stopped: () => stopped, purchases: { findByJobId(jobId) {
      const row = store.db.prepare('SELECT account_id, id FROM operations WHERE job_id = ?').get(jobId);
      return row ? store.ops.get(row.account_id, row.id) : null;
    } } };
    let world = await paidWalletWorld(t, input, {}, file);
    const { journal } = world.w;
    const hooked = { ...journal, put: async (key, value) => {
      await journal.put(key, value);
      if (value.stage === 'key-called') stopped = true;
    } };
    const walletAgreement = withRow ? { ...world.walletAgreement, journal: hooked }
      : { ...world.walletAgreement, readAgreementDelivery: request => delivery.read(request) };
    const first = await endablePurchase(t, { ...world, walletAgreement }, { answer: approve => approve(),
      sending: { respond: async (send, request) => {
        if (withRow) return send();
        delivery.save(request);
        return refusalAnswer('writes_stopped');
      } } });
    store = first.purchase.share;
    delivery = hostDelivery(store);
    const { op, path } = store;
    store.db.prepare('UPDATE operations SET handoff_expires_at = expires_at WHERE id = ?').run(op.id);
    await first.submit();
    const before = await first.plan(), hash = requestHashOf(first.operation.requests[0]);
    assert.match(attemptReason(first), /writes_stopped/);
    assert.deepEqual([first.purchase.get().status, before.stage, await keyRow(first), countsOf(first)],
      ['agreement_rejected', 'handoff-issued', withRow ? closedRow(hash) : null, NONE]);
    store.db.close();
    await first.w.close();
    stopped = false;
    store = { ...openPurchase(t, path), op };
    world = await paidWalletWorld(t, input, { path: first.w.path }, file);
    if (!withRow) world.walletAgreement = { ...world.walletAgreement, readAgreementDelivery: hostDelivery(store).read };
    const purchase = purchaseService(t, { ...world.walletAgreement, bridgeFor: () => assert.fail('requested another wallet') }, first.input, { share: store });
    const service = purchasesFor(purchase), page = { operationId: op.id, token: store.ops.handoffTokenFor(op.id) };
    if (route === 'retry') await assert.rejects(service.agreementSubmit(page), { code: 'invalid_state' });
    if (route === 'cancel') await assert.rejects(service.cancel(first.request), { code: 'invalid_state' });
    if (route === 'recheck') assert.equal((await service.protocolRecheck(page)).operation.status, 'agreement_rejected');
    assert.deepEqual(countsOf(world), NONE);
    const plan = () => planOf(world.w, first.input);
    if (route === 'next purchase') assert.deepEqual(await plan(), before);
    const next = await endablePurchase(t, world, { jobId: SECOND_JOB, store, answer: approve => approve() });
    assert.equal(next.input.writer, first.input.writer);
    if (route === 'next purchase') await next.submit();
    assert.deepEqual(await plan(), retiredPlan(before, withRow ? KEY_NEVER_CALLED : UNFETCHED));
    assert.deepEqual(await world.w.journal.get(keyRowKey(world, before)), closedRow(hash));
    assert.deepEqual(eventsOf({ purchase }), [withRow ? 'handoff-never-signed' : 'request-not-fetched']);
    await next.submit();
    assert.deepEqual([next.operation.requests.length, countsOf(next), (await next.plan()).stage], [1, ONE_SEND, 'verified']);
    assert.equal(purchase.get().status, 'agreement_rejected');
  });
}

test('a refusal between the saved row and the key call closes the row and frees the wallet', async t => {
  for (const [label, code] of [['stop', 'writes_stopped'], ['pass deadline', 'stop_check_timeout'], ['time limit', 'paid_approval_expired']]) {
    let stopped = false, steady = 0;
    const p = await hookedPurchase(t, { checks: [() => { if (stopped) throw Object.assign(new Error('TEST-stop'), { code: 'writes_stopped' }); }] });
    p.w.clock.monotonicNow = () => steady;
    p.hooks.put = async (key, value, put) => {
      await put(key, value);
      if (value.stage !== 'key-called') return;
      if (label === 'stop') stopped = true;
      else if (label === 'pass deadline') p.w.clock.advance(5001);
      else steady += PAID_APPROVAL_MS;
    };
    await p.submit();
    const plan = await p.plan();
    assert.match(attemptReason(p), new RegExp(code), label);
    assert.deepEqual([countsOf(p), await keyRow(p), p.purchase.get().status], [NONE, closedRow(p.requestHash()), 'agreement_rejected'], label);
    const byCall = label === 'time limit';
    assert.deepEqual([plan.stage, plan.retirement?.reason], byCall ? ['denied-unsigned', 'refused-before-signature'] : ['handoff-issued', undefined], label);
    stopped = false;
    assert.equal(await heldPermitCode(p), 'paid_approval_used', label);
    if (!byCall) {
      // Retry the same purchase after the stop lifts, before any manual retirement.
      const reopened = purchaseService(t, p.config, p.input, { share: p.purchase.share });
      const checked = await reopened.service.recheck(reopened.get());
      assert.equal(checked.status, 'agreement_rejected', label);
      assert.deepEqual([await p.plan(), eventsOf(p), countsOf(p)], [retiredPlan(plan, KEY_NEVER_CALLED), ['handoff-never-signed'], NONE], label);
    }
    assert.deepEqual(await p.retire(hostedRetire(t, p)), retired, label);
    assert.deepEqual([await p.plan(), eventsOf(p), countsOf(p)], [byCall ? plan : retiredPlan(plan, KEY_NEVER_CALLED), ['handoff-never-signed'], NONE], label);
    p.hooks.put = undefined;
    await (await secondCapture(t, p))();
  }
});

test('a failed write of key-called refuses the CREATE before the key is called', async t => {
  let attempts = 0, answer;
  const p = await hookedPurchase(t, { enter: async send => (answer = await send()) });
  p.hooks.put = async (key, value, put) => {
    if (value.stage === 'key-called') {
      attempts++;
      throw new DurableWalletJournalError('journal-error', 'write failed');
    }
    return put(key, value);
  };
  await p.submit();
  assert.deepEqual([attempts, answer.error?.code, countsOf(p)], [1, 'journal-error', NONE]);
  assert.deepEqual(await keyRow(p), closedRow(p.requestHash()));
  assert.equal(await heldPermitCode(p), 'paid_approval_used');
});

test('a failed closing write and a key call that throws keep the wallet held', async t => {
  for (const [label, code, signed] of [['the closing write fails', 'writes_stopped', 0], ['the key call throws', '', 1]]) {
    let stopped = false;
    const p = await hookedPurchase(t, { checks: [() => { if (stopped) throw Object.assign(new Error('TEST-stop'), { code: 'writes_stopped' }); }] });
    if (signed) p.counts.atKey = () => { throw new Error('TEST-key-failed'); };
    else p.hooks.put = async (key, value, put) => {
      if (value.stage === 'key-closed') throw new DurableWalletJournalError('journal-error', 'write failed');
      await put(key, value);
      if (value.stage === 'key-called') stopped = true;
    };
    await p.submit();
    p.hooks.put = undefined;
    stopped = false;
    assert.match(attemptReason(p), new RegExp(code), label);
    assert.deepEqual([(await p.plan()).stage, (await keyRow(p))?.stage, countsOf(p)], ['handoff-issued', 'key-called', [signed, [], 0]], label);
    if (p.purchase.get().status === 'agreement_pending') await p.cancel();
    const host = hostRecords(p.requestHash());
    await heldKeyCall(t, p, host);
    assert.equal(host.reads(), 3, label);
    assert.equal(await heldPermitCode(p), 'paid_approval_used', label);
    assert.deepEqual(countsOf(p), [signed, [], 0], label);
  }
});

// A cancelled purchase whose CREATE never entered this wallet, with `row(requestHash)` as the wallet's own row of it.
async function endedWithRow(t, row) {
  const p = await deliveredPurchase(t), plan = await p.plan(), requestHash = requestHashOf(p.operation.requests[0]), key = keyRowKey(p, plan);
  await p.end('cancelled');
  if (row) await p.w.journal.put(key, row(requestHash));
  return { ...p, before: plan, requestHash, key, host: hostRecords(requestHash) };
}

test('an issued handoff is freed by one of two proofs and by nothing else', async t => {
  for (const row of [closedRow, takenRow]) {
    for (const name of HOSTS) {
      const p = await endedWithRow(t, row), label = `${row.name}, ${name}`, own = ownWalletDelivery(p.requestHash);
      if (name !== 'none') {
        // A host that keeps a record must say that only this wallet got the request. Its other answers leave the row and the plan as they are.
        const kept = await endedWithRow(t, row), unchanged = await kept.snapshot();
        await assert.rejects(kept.retire(hostedRetire(t, kept, kept.host[name])), name === 'unreadable' ? /delivery store cannot be read/ : { code: 'agreement_handoff_issued' }, label);
        assert.deepEqual([kept.host.reads(), await kept.plan(), await keyRow(kept), eventsOf(kept)], [1, kept.before, row(kept.requestHash), []], label);
        assert.equal(await kept.snapshot(), unchanged, label);
      }
      // Only exclusive delivery with a still-taken row proves which request the wallet took.
      const expected = row === takenRow && name !== 'none' ? await retiredTake(p.w.journal, p.before) : retiredPlan(p.before, KEY_NEVER_CALLED);
      assert.deepEqual(await p.retire(hostedRetire(t, p, name === 'none' ? undefined : own.read)), retired, label);
      assert.equal(own.reads(), name === 'none' ? 0 : 2, label);
      assert.deepEqual([p.host.reads(), await p.plan(), await keyRow(p), eventsOf(p)],
        [0, expected, closedRow(p.requestHash), ['handoff-never-signed']], label);
    }
  }
  // Without a row the host's record decides, as before.
  const p = await endedWithRow(t);
  await p.refused('agreement_handoff_issued', hostedRetire(t, p));
  await p.refusedByRecord('agreement_handoff_issued', hostedRetire(t, p, p.host.claimed));
  for (const read of [p.host.unreadable, () => null]) await p.refusedByRecord('agreement_delivery_unproven', hostedRetire(t, p, read));
  assert.deepEqual(await p.retire(hostedRetire(t, p, p.host.neverFetched)), retired);
  assert.deepEqual([await p.plan(), await keyRow(p), eventsOf(p)], [retiredPlan(p.before, UNFETCHED), closedRow(p.requestHash), ['request-not-fetched']]);
  // A row that says or could say that the key was called holds, whatever the host says.
  const held = await endedWithRow(t), { w: { journal } } = held;
  const shapes = [{ ...takenRow(held.requestHash), extra: 1 }, { ...closedRow(held.requestHash), stage: 'open' }, { stage: 'key-closed' }, { ...closedRow('no hash') }];
  for (const [row, code] of [[calledRow(held.requestHash), 'agreement_handoff_issued'], ...shapes.map(shape => [shape, 'agreement_handoff_unproven'])]) {
    await journal.put(held.key, row);
    for (const name of HOSTS) await held.refused(code, hostedRetire(t, held, held.host[name]));
  }
  const failure = new DurableWalletJournalError('journal-error', 'read failed');
  const unreadable = { ...held.config, journal: { ...journal, get: async key => { if (key === held.key) throw failure; return journal.get(key); } } };
  for (const name of HOSTS) await held.refused('journal-error', hostedRetire(t, held, held.host[name], unreadable), error => assert.equal(error, failure));
  // Neither does a row that says "never called" free anything beside a signed record of this CREATE, or a dispatch history that cannot be read.
  await journal.put(held.key, takenRow(held.requestHash));
  const lane = nativeWalletLaneKey(held.w.session.transport.pins, held.before.owner);
  const bytes = Buffer.from(JSON.stringify({ content: { to: held.before.nativeAddress, nonce: 9 } })).toString('base64');
  await createEffectHistory({ journal }).append({ lane, artifactHash: 'a'.repeat(64), passId: 'TEST-pass', state: 'signed', bytes });
  for (const name of HOSTS) await held.refused('agreement_handoff_issued', hostedRetire(t, held, held.host[name]));
  await journal.put('eb/' + encodeURIComponent(lane) + '/TEST', {});
  for (const name of HOSTS) {
    const before = await held.snapshot();
    await assert.rejects(held.retire(hostedRetire(t, held, held.host[name])));
    assert.equal(await held.snapshot(), before);
  }
  assert.deepEqual([held.host.reads(), countsOf(held)], [0, NONE]);
});

test('a refused handoff is not retired in its call when the row says that the key was called', async t => {
  const codes = ['write-fee-cap', 'paid_approval_mismatch', 'user_rejected', 'paid_approval_expired', 'paid_approval_height', ...LATE_APPROVAL_REFUSALS, ...WINDOW_REFUSALS, 'writes_stopped', 'create_number_held'];
  const odd = hash => ({ ...takenRow(hash), extra: 1 });
  // The answer is a refusal and the wallet was not entered; the row is what another process left. `node` shows a sent CREATE.
  const refusedWith = async (code, row, node) => {
    const p = await refusingBuyer(t, REFUSALS[1]);
    let requestHash;
    const { bridge } = p.bridge({ respond: async (_send, request) => {
      requestHash = requestHashOf(request);
      const plan = await p.plan(), prior = p.w.node.intercept;
      if (row) await p.w.journal.put(keyRowKey(p, plan), row(requestHash));
      if (node === 'nonce') p.w.node.nonce = plan.nonce;
      if (node === 'program') p.w.node.intercept = async call => (call.body?.params?.[0]?.message === 'searchStoragePrograms' ? reply(ok([{ storageAddress: plan.nativeAddress, programName: plan.programName }])) : prior(call));
      return refusalAnswer(code);
    } });
    assert.deepEqual(answerOf(await bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', code]);
    assert.deepEqual(countsOf(p), NONE);
    return [(await p.plan()).stage, (await keyRow(p))?.stage];
  };
  for (const code of codes) {
    assert.deepEqual(await refusedWith(code, calledRow), ['handoff-issued', 'key-called'], code);
    // A stop can also be reported after signing. Without the matching closed row there is no proof.
    assert.deepEqual(await refusedWith(code), code === 'writes_stopped' ? ['handoff-issued', undefined] : ['denied-unsigned', 'key-closed'], code);
  }
  assert.deepEqual(await refusedWith(codes[0], odd), ['handoff-issued', 'request-taken']);
  assert.deepEqual(await refusedWith(codes[0], takenRow), ['denied-unsigned', 'key-closed']);
  for (const node of ['nonce', 'program']) assert.deepEqual(await refusedWith(codes[0], undefined, node), ['handoff-issued', undefined], node);
  // A permit that another process still holds is refused once the handoff was retired here, by a session of this wallet without paid approvals.
  const p = await childPurchase(t, 'request', 'wait'), other = await finalizedWorld(t, { path: p.w.path });
  await other.build();
  readableNode(other.node, other.session.transport.pins.chainIdentity);
  await ownBridge({ w: other, walletAgreement: agreementConfiguration(other) }).retireDenied(p.input);
  assert.deepEqual([(await p.plan()).stage, await keyRow(p)], ['denied-unsigned', closedRow(p.requestHash)]);
  assert.deepEqual(await p.go(), { event: 'done', code: 'paid_approval_used', counts: NONE });
});

test('a refusal at confirmation keeps the signed Agreement and its wallet number held', async t => {
  for (const code of [...WINDOW_REFUSALS, 'writes_stopped']) {
    const refusal = Object.assign(new Error(code), { code });
    let seen;
    const p = await hookedPurchase(t, {
      checks: [({ phase }) => { if (phase === 'confirmTx') throw refusal; }],
      enter: async (send, { w }) => {
        const answer = await send();
        // Forward the gate's own refusal through the wallet's confirmation error.
        seen = causeChain(w.session.internalCauseOf(answer)).find(error => error === refusal);
        return seen ? refusalAnswer(seen.code) : answer;
      },
    });
    await p.submit();
    assert.equal(seen, refusal, code);
    assert.match(attemptReason(p), new RegExp(code));
    await secondCapture(t, p, true);
    assert.deepEqual([(await p.plan()).stage, (await keyRow(p)).stage, countsOf(p)], ['handoff-issued', 'key-called', [1, [], 0]], code);
  }
});

test('a process killed after the permit was accepted and before the first row frees nothing by itself', async t => {
  for (const at of ['lane-lock', 'row-read']) {
    const p = await childPurchase(t, at, 'die'), plan = await p.plan(), host = hostRecords(p.requestHash);
    assert.deepEqual([plan.stage, await keyRow(p), p.reached], ['handoff-issued', null, NONE], at);
    await p.refused('agreement_handoff_issued');
    await p.refused('agreement_handoff_issued', hostedRetire(t, p, host.claimed), undefined, false);
    assert.deepEqual(await p.retire(hostedRetire(t, p, host.neverFetched)), retired, at);
    assert.deepEqual([await p.plan(), await keyRow(p), eventsOf(p)], [retiredPlan(plan, UNFETCHED), closedRow(p.requestHash), ['request-not-fetched']], at);
  }
});

test('a row of another CREATE proves nothing for this plan', async t => {
  const rows = [['request-taken', p => p.key, takenRow], ['key-closed', p => p.key, closedRow],
    ['another native address', p => keyRowKey(p, p.before, 'stor-' + '0'.repeat(40)), takenRow]];
  for (const [label, keyOf, row] of rows) {
    const p = await endedWithRow(t), foreign = label === 'another native address';
    await p.w.journal.put(keyOf(p), row(foreign ? p.requestHash : OTHER_HASH));
    await p.refused('agreement_handoff_issued', hostedRetire(t, p));
    assert.deepEqual(await p.retire(hostedRetire(t, p, p.host.neverFetched)), retired, label);
    assert.deepEqual([await keyRow(p), eventsOf(p)], [closedRow(p.requestHash), ['request-not-fetched']], label);
  }
  const p = await endedWithRow(t, () => calledRow(OTHER_HASH));
  await p.refused('agreement_handoff_issued', hostedRetire(t, p, p.host.neverFetched));
});

test('a request cannot sign with a row that another process closed', async t => {
  const free = await childPurchase(t, 'pass-read', 'wait');
  assert.equal((await keyRow(free))?.stage, 'request-taken');
  assert.deepEqual(await free.retire(), retired);
  assert.deepEqual(await free.go(), { event: 'done', code: 'paid_approval_used', counts: NONE });
  assert.deepEqual(await keyRow(free), closedRow(free.requestHash));
  const locked = await childPurchase(t, 'fees-read', 'wait'), before = await locked.snapshot();
  assert.equal((await locked.retire(await openRetirer(t, locked))).code, 'journal-busy');
  assert.equal(await locked.snapshot(), before);
  assert.deepEqual((await locked.go({ fail: true })).counts, NONE);
  const row = await keyRow(locked);
  assert.equal(row.stage, 'key-closed');
  assert.equal(await sendWithNewPermit(locked, locked.createRequest), 'paid_approval_used');
  assert.deepEqual([await keyRow(locked), countsOf(locked)], [row, NONE]);
  assert.deepEqual(await locked.retire(), retired);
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
    const { stage, retirement } = await p.plan();
    assert.deepEqual([answer.error?.code, reads, stage, retirement?.reason, await keyRow(p)], [code, 0, 'denied-unsigned', 'refused-before-signature', closedRow(p.requestHash())], label);
    assert.equal(await heldPermitCode(p), 'paid_approval_used', label);
    assert.deepEqual(await p.retire(hostedRetire(t, p)), retired, label);
    assert.deepEqual([countsOf(p), eventsOf(p)], [NONE, ['handoff-never-signed']], label);
    await (await secondCapture(t, p))();
  }
});

test('a first row that a failing journal keeps out frees the wallet once the journal works again', async t => {
  const p = await hookedPurchase(t, { enter: async (send, own) => {
    own.hooks.put = (key, value, put) => { if (own.isKeyRow(key)) throw new DurableWalletJournalError('journal-error', 'TEST'); return put(key, value); };
    return send();
  } });
  await p.submit();
  assert.deepEqual([(await p.plan()).stage, await keyRow(p), p.purchase.get().status, countsOf(p)], ['handoff-issued', null, 'agreement_pending', NONE]);
  p.hooks.put = undefined;
  await p.submit();
  assert.deepEqual([(await p.plan()).retirement?.reason, await keyRow(p), p.purchase.get().status, countsOf(p)], ['refused-before-signature', closedRow(p.requestHash()), 'agreement_rejected', NONE]);
  assert.equal(await heldPermitCode(p), 'paid_approval_used');
  await (await secondCapture(t, p))();
});

test('a journal that fails after the key was called keeps the wallet held', async t => {
  // Once the signed CREATE cannot be saved in the wallet's lane, and once the key call itself throws, which leaves no signed copy at all.
  for (const [keyThrows, effects] of [[false, ['confirmTx']], [true, []]]) {
    for (const code of ['journal-busy', 'journal-error', 'journal_error']) {
      const p = await hookedPurchase(t, { enter: async send => { assert.equal((await send()).success, false); return refusalAnswer(code); } });
      if (keyThrows) p.counts.atKey = () => { throw new Error('TEST-key-failed'); };
      else p.hooks.put = (key, value, put) => { if (value.signedTransaction) throw new DurableWalletJournalError('journal-error', 'TEST'); return put(key, value); };
      await p.submit();
      p.hooks.put = undefined;
      await secondCapture(t, p, true);
      assert.deepEqual([(await p.plan()).stage, (await keyRow(p))?.stage, countsOf(p)], ['handoff-issued', 'key-called', [1, effects, 0]], code);
    }
  }
});

for (const code of LATE_APPROVAL_REFUSALS) {
  test(`the buy script's ${code} after handoff frees a provably unsigned CREATE`, async t => {
    const { createPaidApprovedWalletFactory } = await import('../../../scripts/testnet-buy/approval.mjs');
    const world = await paidWalletWorld(t), { w, reads, walletAgreement } = world, input = await agreementInput(w);
    let prompts = 0;
    reads.networkFee = 1;
    if (code === 'node_window_unknown') w.node.version = '0.9.9';
    const approval = { stopped: () => false, promptExact: async () => { prompts++; reads.networkFee = 2; return true; } };
    const walletFactory = createPaidApprovedWalletFactory({ approval, session: w.session, owner: w.passOwner, binding: w.session.binding,
      ceilingOs: PAID_WRITE_FEE_CEILING_OS, now: () => w.clock.now() });
    const purchase = purchaseService(t, { ...walletAgreement, walletFactory }, input, { allowRefusal: true });
    await purchase.service.submitAgreement(purchase.get());
    const plan = await planOf(w, input);
    assert.match(attemptReason({ purchase }), new RegExp(code));
    assert.deepEqual([prompts, purchase.get().status, countsOf(world)], [code === 'node_window_unknown' ? 0 : 1, 'agreement_rejected', NONE]);
    assert.deepEqual([plan.stage, plan.retirement?.reason, (await w.journal.get(keyRowKey(world, plan)))?.stage],
      ['denied-unsigned', 'refused-before-signature', 'key-closed']);
  });
}

test('a height or a time limit that refuses the CREATE frees the wallet in the same call', async t => {
  const rows = [['a new height after every read', 'paid_approval_height'], ['the time limit before the request', 'paid_approval_expired'], ['the time limit in the last read', 'paid_approval_expired']];
  const refusal = { permit: true, code: 'none' };
  for (const [label, code] of rows) {
    const p = await refusingBuyer(t, refusal), { node, clock } = p.w;
    let steady = 0;
    clock.monotonicNow = () => steady;
    const { bridge } = p.bridge({ respond: async send => {
      const before = node.headReads;
      if (label.startsWith('a new height')) node.afterHeadRead = () => { node.head += 1; };
      else if (label.endsWith('request')) steady += PAID_APPROVAL_MS;
      else node.afterHeadRead = count => { if (count === before + 2) steady += PAID_APPROVAL_MS; };
      const answer = await send();
      node.afterHeadRead = undefined;
      return answer;
    } });
    assert.deepEqual(answerOf(await bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', code], label);
    const freed = await p.plan();
    assert.deepEqual([freed.stage, freed.retirement?.reason, (await keyRow(p))?.stage], ['denied-unsigned', 'refused-before-signature', 'key-closed'], label);
    assert.deepEqual(await p.left(), NOTHING_LEFT, label);
    assert.equal((await p.next()).status, 'native-read-visible', label);
    assert.deepEqual([await p.left(), await p.plan()], [ONE_SENT, freed], label);
  }
  // The same codes free nothing when the wallet did call its key.
  for (const code of ['paid_approval_height', 'paid_approval_expired']) {
    const p = await refusingBuyer(t, refusal);
    p.w.node.mode = 'confirm-lost';
    const { bridge } = p.bridge({ respond: async send => { assert.equal((await send()).success, false); return refusalAnswer(code); } });
    assert.deepEqual(answerOf(await bridge.anchor(p.input, CREATE_LIMIT)), ['rejected', code]);
    assert.equal((await p.plan()).stage, 'handoff-issued', code);
    await assert.rejects(p.next(), { code: 'wallet-fenced' }, code);
    assert.deepEqual(countsOf(p), [1, ['confirmTx'], 0], code);
  }
});

function separateJournal(t) {
  const directory = mkdtempSync(join(tmpdir(), 'anchor-'));
  const journal = openDurableWalletJournal({ path: join(directory, 'wallet.sqlite'), mode: 'create', lockTimeoutMs: 0 });
  t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
  return journal;
}

test('a paid Agreement with a separate anchor journal signs and broadcasts once', async t => {
  const { w, counts, walletAgreement } = await paidWalletWorld(t), journal = separateJournal(t);
  const input = await agreementInput(w), operation = paidBridge(w, { ...walletAgreement, journal }, paidHost());
  const result = await operation.bridge.anchor(input);
  assert.equal(result.status, 'native-read-visible', JSON.stringify(result));
  assert.deepEqual(sendMarks(w, counts, operation), { requests: 1, signed: 1, effects: ['confirmTx', 'broadcastTx'], broadcasts: 1 });
});

for (const held of ['transport', 'anchor', 'both']) {
  test(`an Agreement without a permit checks a number held in ${held} before the key`, async t => {
    const { w, counts } = await walletWorld(t), anchorJournal = separateJournal(t);
    const request = await agreementRequest(w, { complete: true }), content = request.params[0].transaction.content;
    const lane = keyCallLane({ ...w.session.transport.pins, address: content.from, nativeAddress: 'stor-' + 'a'.repeat(40) });
    const row = { stage: 'key-called', nonce: content.nonce, hash: 'b'.repeat(64) };
    if (held !== 'transport') await anchorJournal.put(lane, row);
    if (held !== 'anchor') await w.journal.put(lane, row);
    const result = await w.session.walletFactory({ anchorJournal }).request(request);
    assert.equal(result.error.code, 'create_number_held');
    assert.equal(counts.inSign, 0);
    assert.deepEqual(executed(w), []);
  });
}

for (const side of ['anchor', 'transport']) {
  test(`an Agreement without a permit checks the ${side} closing mark under both number locks`, async t => {
    const { w, counts } = await walletWorld(t), anchorJournal = separateJournal(t);
    const request = await agreementRequest(w, { complete: true }), content = request.params[0].transaction.content;
    const { pins } = w.session.transport, lock = nonceLock(pins, content);
    const lane = keyCallLane({ ...pins, address: content.from, nativeAddress: content.to });
    const journal = side === 'anchor' ? anchorJournal : w.journal;
    const writer = openDurableWalletJournal({ path: journal.path, mode: 'open', lockTimeoutMs: 0 });
    t.after(() => writer.close());
    const get = journal.get;
    let refused = false;
    journal.get = async name => {
      const row = await get(name);
      if (name === lane && !refused) {
        await assert.rejects(writer.withWalletLock(lock, () => writer.put(lane, { closing: {} })), { code: 'journal-busy' });
        refused = true;
      }
      return row;
    };
    const result = await w.session.walletFactory({ anchorJournal }).request(request);
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(refused, true);
    assert.equal(counts.inSign, 1);
    assert.equal(w.node.broadcasts.length, 1);
  });
}

for (const paid of [false, true]) {
  test(`a transport CREATE holds the separate ${paid ? 'paid' : 'direct'} Agreement plan before handoff`, async t => {
    const { w, counts, walletAgreement } = await (paid ? paidWalletWorld(t) : walletWorld(t));
    const input = await agreementInput(w), journal = separateJournal(t);
    const lane = keyCallLane({ ...w.session.transport.pins, address: w.session.wallet.getPublicAccount().address, nativeAddress: 'stor-' + 'a'.repeat(40) });
    await w.journal.put(lane, { stage: 'key-called', nonce: w.node.nonce + 1, hash: 'b'.repeat(64), requestId: 'direct', requestHash: 'c'.repeat(64) });
    const configuration = { ...walletAgreement, journal };
    const operation = paid ? paidBridge(w, configuration, paidHost()) : operationBridge(w, configuration);
    await assert.rejects(operation.bridge.anchor(input), bridgeCode('create-handoff-blocked'));
    const plan = await planOf({ journal }, input);
    assert.equal(plan.stage, 'prepared');
    assert.equal(plan.blockedBy, undefined);
    assert.deepEqual(sendMarks(w, counts, operation), { requests: 0, signed: 0, effects: [], broadcasts: 0 });
  });
}

for (const first of ['call', 'closure']) test(`two wallet processes retain the first ${first} under the account number lock`, async t => {
  const p = await endedWithRow(t, takenRow), { run } = await buyerProcess(t, p.w);
  const { pins } = p.config.sourceCapability, content = { ...p.before.payload.content, reference_block: 1 };
  const save = () => run({ op: 'saveCall', pins, content, row: takenRow(p.requestHash) });
  const number = nonceLock(pins, content), { journal } = p.w, { withWalletLock } = journal;
  let answer;
  journal.withWalletLock = async (key, work) => {
    if (key !== number) return withWalletLock(key, work);
    if (first === 'call') answer = await save();
    return withWalletLock(key, async owner => {
      if (first === 'closure') answer = await save();
      return work(owner);
    });
  };
  try {
    if (first === 'call') {
      await assert.rejects(p.retire(), { code: 'agreement_handoff_issued' });
      assert.equal(answer.saved.stage, 'key-called');
      assert.deepEqual([await keyRow(p), await p.plan(), eventsOf(p)], [answer.saved, p.before, []]);
    } else {
      assert.deepEqual(await p.retire(), retired);
      assert.deepEqual(answer, { code: 'journal-busy' });
      assert.deepEqual(await save(), { code: 'paid_approval_used' });
      assert.deepEqual([await keyRow(p), eventsOf(p)], [closedRow(p.requestHash), ['handoff-never-signed']]);
    }
    assert.deepEqual(countsOf(p), NONE);
  } finally { journal.withWalletLock = withWalletLock; }
});

test('a direct retry of the same uncalled request replaces the pending ID before retirement closes the row', async t => {
  const p = await endablePurchase(t, await walletWorld(t), { unpaid: true, sending: { withholdSend: true } });
  await p.submit();
  const { journal } = p.w, { put } = journal, [request] = p.operation.requests, requestHash = requestHashOf(request);
  const wallet = p.w.session.walletFactory({ anchorJournal: createWalletLaneView({ journal }) });
  const take = async () => {
    const restore = insteadOf(p.w, 'getNetworkParameters', noAnswer);
    try { assert.equal((await wallet.request(request)).error.code, 'upstream_unavailable'); }
    finally { restore(); }
    const row = await keyRow(p);
    assert.deepEqual(row, { ...takenRow(requestHash), requestId: row.requestId });
    return row;
  };
  const first = await take();
  assert.equal((await p.cancel()).cancelled, true);
  const plan = await p.plan(), key = keyRowKey(p, plan), retry = await exclusiveRetirement(t, p, requestHash);
  let current = first;
  journal.put = async (name, value) => {
    if (name === key && value.stage === 'key-closed') {
      assert.deepEqual(await journal.get(planKey(plan)), { ...plan, pendingTakenRequestId: current.requestId });
      if (current === first) throw new Error('row close interrupted');
    }
    return put(name, value);
  };
  try {
    await assert.rejects(p.retire(retry), /row close interrupted/);
    assert.deepEqual([await keyRow(p), eventsOf(p), await p.plan()], [first, [], { ...plan, pendingTakenRequestId: first.requestId }]);
    current = await take();
    assert.notEqual(current.requestId, first.requestId);
    assert.deepEqual(await p.plan(), { ...plan, pendingTakenRequestId: first.requestId });
    await p.refused('agreement_handoff_issued', await exclusiveRetirement(t, p, OTHER_HASH));
    const expected = await retiredTake(journal, plan, current.requestId);
    assert.deepEqual(await p.retire(retry), retired);
    assert.deepEqual([await keyRow(p), eventsOf(p), await p.plan(), countsOf(p)],
      [closedRow(requestHash), ['handoff-never-signed'], expected, NONE]);
  } finally { journal.put = put; }
});

test('a malformed pending ID holds both taken and already closed requests', async t => {
  for (const row of [takenRow, closedRow]) {
    const p = await endedWithRow(t, row), retry = await exclusiveRetirement(t, p, p.requestHash);
    for (const pendingTakenRequestId of ['', null, 1]) {
      await p.w.journal.put(planKey(p.before), { ...p.before, pendingTakenRequestId });
      await p.refused('agreement_handoff_issued', retry);
    }
    assert.deepEqual([eventsOf(p), countsOf(p)], [[], NONE]);
  }
});

test('a keyless reader finishes an exact closed request after the second delivery read is interrupted', async t => {
  const p = await endedWithRow(t, takenRow), { journal } = p.w, { requestHash } = p;
  const pending = { ...p.before, pendingTakenRequestId: TAKEN_ID }, expected = await retiredTake(journal, p.before);
  const sourceCapability = await keylessSource(journal);
  t.after(() => sourceCapability.close());
  let reads = 0;
  const retry = p.retirer(({ operationId }) => {
    if (++reads === 2) throw new Error('delivery unavailable');
    return { operationId, complete: true, delivery: { state: 'own-wallet', requestHash } };
  }, { ...p.config, sourceCapability });
  await assert.rejects(p.retire(retry), /delivery unavailable/);
  assert.deepEqual([await keyRow(p), eventsOf(p), await p.plan()], [closedRow(requestHash), [], pending]);
  await p.refused('agreement_handoff_issued', await exclusiveRetirement(t, p, OTHER_HASH));
  await journal.put(p.key, closedRow(OTHER_HASH));
  await assert.rejects(p.retire(retry), { code: 'agreement_delivery_unproven' });
  assert.deepEqual([eventsOf(p), await p.plan()], [[], pending]);
  await journal.put(p.key, closedRow(requestHash));
  assert.deepEqual(await p.retire(retry), retired);
  assert.deepEqual(await p.retire(retry), retired);
  assert.deepEqual([await keyRow(p), eventsOf(p), await p.plan(), countsOf(p)],
    [closedRow(requestHash), ['handoff-never-signed'], expected, NONE]);
});

// In client6-g4 the row could close before the purchase event or the final plan write.
// The issued plan had no claim binding and the closed row retained no request ID.
for (const saved of [false, true]) for (const keyless of [true, false]) {
  test(`a ${keyless ? 'keyless reader' : 'sending session'} resumes g4 retirement interrupted ${saved ? 'after' : 'before'} the purchase outcome`, async t => {
    const p = await endedWithRow(t, closedRow), { db, path, op } = p.purchase.share;
    const issued = { ...p.before }, row = p.purchase.get(), { protocol } = row.state;
    delete issued.agreementClaim;
    assert.equal('pendingTakenRequestId' in issued, false);
    await p.w.journal.put(planKey(issued), issued);
    db.prepare("UPDATE agreement_delivery SET state = 'own-wallet' WHERE operation_id = ?").run(op.id);
    const outcome = { stage: protocol.stage, logicalAddress: issued.logicalAddress, agreementHash: issued.hash, reason: 'handoff-never-signed' };
    if (saved) p.purchase.ops.transition(op.id, row.status, row.status, {
      state: { protocol: { ...protocol, walletAnchor: null, revision: protocol.revision + 1, progressGeneration: protocol.progressGeneration + 1 } },
      event: 'protocol_wallet_anchor_not_issued', data: outcome,
    });
    assert.deepEqual(countsOf(p), NONE);
    db.close();
    await p.w.close();

    const share = { ...openPurchase(t, path), op }, delivery = hostDelivery(share);
    const world = await paidWalletWorld(t, {}, { path: p.w.path }, p.w.options.keystorePath);
    const { journal } = world.w, sourceCapability = keyless ? await keylessSource(journal) : world.walletAgreement.sourceCapability;
    if (keyless) t.after(() => sourceCapability.close());
    let reads = 0;
    const readAgreementDelivery = request => {
      assert.equal(inTransaction(share.db), true);
      reads++;
      return delivery.read(request);
    };
    const purchase = purchaseService(t, { ...world.walletAgreement, sourceCapability, readAgreementDelivery,
      bridgeFor: () => assert.fail('requested another wallet') }, p.input, { share });
    const service = purchasesFor(purchase), plan = () => journal.get(planKey(issued)), closed = closedRow(p.requestHash);
    const outcomes = () => share.ops.history(op.id).filter(e => e.type === 'protocol_wallet_anchor_not_issued').map(e => e.data);
    assert.deepEqual(delivery.read(p.request).delivery, { state: 'own-wallet', requestHash: p.requestHash });
    assert.deepEqual([await plan(), await journal.get(p.key), outcomes(), purchase.get().state.protocol.walletAnchor],
      [issued, closed, saved ? [outcome] : [], saved ? null : protocol.walletAnchor]);
    const expected = retiredPlan(issued, KEY_NEVER_CALLED);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.deepEqual(await service.retireUnsentAgreementPlan(p.request), retired);
      assert.deepEqual([await plan(), await journal.get(p.key), outcomes(), purchase.get().state.protocol.walletAnchor, countsOf(world)],
        [expected, closed, [outcome], null, NONE]);
    }
    assert.equal(reads, 2);

    const next = await endablePurchase(t, world, { jobId: SECOND_JOB, store: share, answer: approve => approve() });
    assert.equal(next.input.writer, p.input.writer);
    for (let attempt = 0; attempt < 2; attempt++) {
      await next.submit();
      assert.deepEqual([next.operation.requests.length, countsOf(next), (await next.plan()).stage], [1, ONE_SEND, 'verified']);
    }
    assert.deepEqual([await plan(), await journal.get(p.key), outcomes(), purchase.get().status], [expected, closed, [outcome], 'cancelled']);
  });
}

// The first save precedes the close. The final save follows both the close and the purchase event.
async function interruptTakenRetirement(p, retry) {
  const { journal } = p.w, { put } = journal;
  const pending = { ...p.before, pendingTakenRequestId: TAKEN_ID }, expected = await retiredTake(journal, p.before);
  for (const stop of [pending, expected]) {
    journal.put = (key, value) => {
      if (key === planKey(p.before) && value.stage === stop.stage) {
        assert.deepEqual(value, stop);
        throw new Error('plan save interrupted');
      }
      return put(key, value);
    };
    try { await assert.rejects(p.retire(retry), /plan save interrupted/); }
    finally { journal.put = put; }
    assert.deepEqual([await keyRow(p), eventsOf(p), await p.plan()], stop === pending
      ? [takenRow(p.requestHash), [], p.before] : [closedRow(p.requestHash), ['handoff-never-signed'], pending]);
  }
  return { pending, expected };
}

test('a keyless reader rechecks exclusive delivery after the purchase outcome is saved', async t => {
  const p = await endedWithRow(t, takenRow), { put } = p.w.journal;
  const retry = await exclusiveRetirement(t, p, p.requestHash);
  const { expected } = await interruptTakenRetirement(p, retry);
  await p.refused('agreement_handoff_issued', await exclusiveRetirement(t, p, OTHER_HASH));
  await put(p.key, takenRow(p.requestHash));
  await p.refused('agreement_handoff_issued', retry);
  await put(p.key, closedRow(p.requestHash));
  assert.deepEqual(await p.retire(retry), retired);
  assert.deepEqual([eventsOf(p), await p.plan(), countsOf(p)], [['handoff-never-signed'], expected, NONE]);
});

test('a sending session waits for fresh delivery proof after the closed request is saved', async t => {
  const p = await endedWithRow(t), { journal } = p.w, { put } = journal;
  const retry = p.retirer(p.host.neverFetched);
  journal.put = (key, value) => {
    if (key === planKey(p.before)) throw new Error('plan save interrupted');
    return put(key, value);
  };
  try { await assert.rejects(p.retire(retry), /plan save interrupted/); }
  finally { journal.put = put; }
  assert.deepEqual([await keyRow(p), eventsOf(p), await p.plan()], [closedRow(p.requestHash), ['request-not-fetched'], p.before]);
  await p.refused('agreement_handoff_issued');
  await p.refusedByRecord('agreement_delivery_unproven', p.retirer(p.host.unreadable));
  await p.refusedByRecord('agreement_handoff_issued', p.retirer(p.host.claimed));
  assert.deepEqual(await p.retire(retry), retired);
  const done = await p.snapshot();
  assert.deepEqual(await p.retire(retry), retired);
  assert.equal(await p.snapshot(), done);
  assert.deepEqual([await p.plan(), eventsOf(p), countsOf(p), p.host.reads()],
    [retiredPlan(p.before, UNFETCHED), ['request-not-fetched'], NONE, 4]);
});

test('exclusive delivery waits for complete signed history before closing the request', async t => {
  for (const row of [takenRow, closedRow]) {
    const p = await endedWithRow(t, row);
    const lane = nativeWalletLaneKey(p.config.sourceCapability.pins, p.before.owner);
    const bytes = Buffer.from(JSON.stringify({ content: { to: 'stor-' + '0'.repeat(40), nonce: p.before.nonce + 1 } }));
    await createEffectHistory({ journal: p.w.journal }).append({ lane, artifactHash: sha256Hex(bytes),
      passId: 'TEST-pass', state: 'signed', bytes: bytes.toString('base64') });
    const retry = p.retirer(({ operationId }) => ({ operationId, complete: true, delivery: { state: 'own-wallet', requestHash: p.requestHash } }));
    await p.refused('agreement_handoff_issued', retry);
    assert.deepEqual([await keyRow(p), eventsOf(p), countsOf(p)], [row(p.requestHash), [], NONE]);
  }
});

test('a saved wallet closure waits for its exact row on a sending session', async t => {
  const p = await endedWithRow(t, takenRow), { put } = p.w.journal;
  const retry = p.retirer(({ operationId }) => ({ operationId, complete: true, delivery: { state: 'own-wallet', requestHash: p.requestHash } }));
  const { pending, expected } = await interruptTakenRetirement(p, retry);
  await put(p.key, closedRow(OTHER_HASH));
  await p.refused('agreement_handoff_issued', p.retirer(p.host.neverFetched));
  await put(p.key, takenRow(p.requestHash));
  await p.refused('agreement_handoff_issued');
  assert.deepEqual([p.host.reads(), eventsOf(p), await p.plan()], [0, ['handoff-never-signed'], pending]);
  await put(p.key, closedRow(p.requestHash));
  assert.deepEqual(await p.retire(retry), retired);
  assert.deepEqual([await p.plan(), eventsOf(p), countsOf(p)],
    [expected, ['handoff-never-signed'], NONE]);
});

test('saved delivery and wallet decisions retain the exact closed row through repeated reads', async t => {
  for (const kind of ['host', 'issued', 'prepared']) {
    const p = await endedWithRow(t, kind === 'host' ? undefined : takenRow);
    let retry = kind === 'host' ? p.retirer() : hostedRetire(t, p);
    if (kind === 'prepared') {
      const prepared = { ...p.before, stage: 'prepared', closing: { requestHash: p.requestHash } };
      delete prepared.authorizationProfile;
      const row = p.purchase.get();
      p.purchase.ops.transition(row.id, row.status, row.status, { state: { protocol: { ...row.state.protocol, walletAnchorDelivery: true } } });
      await p.w.journal.put(planKey(prepared), prepared);
      retry = await exclusiveRetirement(t, p, p.requestHash);
    }
    assert.deepEqual(await p.retire(retry), retired);
    const done = await p.snapshot();
    for (const changed of [takenRow(p.requestHash), closedRow(OTHER_HASH), { ...closedRow(p.requestHash), nonce: 1 }]) {
      await p.w.journal.put(p.key, changed);
      await p.refused('agreement_handoff_issued', retry);
    }
    await p.w.journal.put(p.key, closedRow(p.requestHash));
    assert.deepEqual(await p.retire(retry), retired);
    assert.equal(await p.snapshot(), done);
    assert.deepEqual([eventsOf(p), countsOf(p)], [[kind === 'host' ? 'request-not-fetched' : 'handoff-never-signed'], NONE]);
  }
});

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

test('a prepared plan with a saved host outcome still needs the exact delivery answer', async t => {
  const p = await preparedOutcome(t), { prepared } = p;
  await p.refusedByRecord('agreement_handoff_issued', p.retirer(p.host.claimed));
  const retry = p.retirer(p.host.neverFetched);
  assert.deepEqual(await p.retire(retry), retired);
  assert.deepEqual(await p.retire(retry), retired);
  assert.deepEqual([p.host.reads(), await p.plan(), eventsOf(p), countsOf(p)],
    [2, retiredPlan(prepared), ['request-not-fetched'], NONE]);
});

test('a prepared plan beside a key row of its request keeps the wallet held', async t => {
  const p = await preparedOutcome(t, closedRow), retry = p.retirer(p.host.neverFetched);
  for (let attempt = 0; attempt < 2; attempt += 1) await assert.rejects(p.retire(retry), error => ['journal-error', 'agreement_handoff_issued'].includes(error.code));
  assert.deepEqual([await keyRow(p), eventsOf(p), countsOf(p)], [closedRow(p.requestHash), ['request-not-fetched'], NONE]);
  await secondCapture(t, p, true);
});
