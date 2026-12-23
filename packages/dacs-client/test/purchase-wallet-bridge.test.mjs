import { fixtureApproval, offlineBinding, seedApproval } from './helpers/approval-reader.mjs';
// The public purchase wallet bridge over the real storage-anchor bridge, the real Node wallet session, the durable
// wallet journal and a scripted node; the purchase service test replaces only its seller exchange and readers.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { finalizedWorld } from './helpers/finalized-node-world.mjs';
import { hostDelivery } from './helpers/host-delivery.mjs';
import { agreementRequest, ok, T0 } from './helpers/tp1-node-fixture.mjs';
import { installPackedPair } from './helpers/packed-install.mjs';
import { resolve } from './helpers/stored-request-flow-loader.mjs';

// The purchase-admission test hook (installed by the fixtures above) must see every src module, so these load after it.
registerHooks({ resolve });
const { openDatabase, transaction, isUniqueViolation } = await import('./helpers/purchase-integrity-database.mjs');
const { createOperationStore } = await import('./helpers/purchase-integrity-operations.mjs');
const { createPurchaseService } = await import('../src/purchases.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { OperationError } = await import('../src/client-errors.mjs');
const { createDemosSr2Adapter, DemosSr2Error } = await import('../src/dacs/demos-sr2-adapter.mjs');
const { openDurableWalletJournal, walletLane, walletLaneKey, DurableWalletJournalError } = await import('../src/wallet/durable-journal.mjs');
const { createPurchaseWalletBridge } = await import('@kynesyslabs/dacs-client/purchase/wallet-bridge');
const { DemosSr2BridgeError, createDemosSr2WalletBridge } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
const { createDevnetNativeCommitmentCapability, DEVNET_NATIVE_COMMITMENT_MARKER } = await import('../src/devnet-demo/commitment-consumer.mjs');
const { createProtocolPurchases, OFFLINE_AGREEMENT_PROFILE } = await import('../src/dacs/protocol-purchases.mjs?wallet-flow');
const { createSourceDemoSellerTransport } = await import('../src/dacs/source-demo-seller-transport.mjs');
const { readOnlyBoundary } = await import('./helpers/read-only-boundary.mjs');
const { buildCountingSigns, inPlainPass, keystoreDir, keystoreWorld } = await import('./helpers/keystore-world.mjs');
const { agreementRequestHash, PAID_WRITE_FEE_CEILING_OS } = await import('../src/index.mjs');
const { bindRequestFeeCeiling, requestFeeCeilingOf } = await import('../src/wallet/signed-write-fees.mjs');

const SECOND_JOB = '01M5YKPJG0248H248H248H249A';
const bridgeCode = code => error => error instanceof DemosSr2BridgeError && error.code === code;
const walletRequired = bridgeCode('wallet-required');
const reply = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const isDeeplyFrozen = value => value === null || typeof value !== 'object' || (Object.isFrozen(value) && Object.values(value).every(isDeeplyFrozen));

// The scripted node plus what a full native readback needs: the name index, the block's validation data and the
// program's creating transaction. `unavailable` makes the transaction read fail; `networkFee` replaces the node's network fee.
function readableNode(node, chainIdentity) {
  const control = { unavailable: false, networkFee: undefined };
  node.intercept = async row => {
    const created = [...node.applied.values()].filter(tx => tx.content.data?.[0] === 'storageProgram');
    if (row.body === null) {
      const address = new URL(row.url).pathname.split('/storage-program/')[1], tx = created.find(c => c.content.to === address);
      if (!tx) return undefined;
      const op = tx.content.data[1];
      return reply({ success: true, data: op.data, owner: tx.content.from, programName: op.programName, storageAddress: address, metadata: op.metadata, createdByTx: tx.hash, interactionTxs: [tx.hash] });
    }
    const { message, data } = row.body.params[0];
    if (message === 'getTxByHash' && control.unavailable) throw new Error('TEST-node-unavailable');
    if (message === 'getNetworkParameters' && control.networkFee !== undefined) return reply(ok({ networkFee: control.networkFee, rpcFee: 0, additionalFee: 0 }));
    if (message === 'searchStoragePrograms') return reply(ok(created.filter(tx => tx.content.data[1].programName === data.query)
      .map(tx => ({ storageAddress: tx.content.to, programName: tx.content.data[1].programName }))));
    if (message === 'getBlockByNumber' && data.blockNumber > 0) return reply(ok({ number: data.blockNumber, status: 'confirmed', hash: 'b'.repeat(64),
      content: { timestamp: T0 / 1000, previousHash: chainIdentity, ordered_transactions: [...node.applied.keys()] }, validation_data: { TEST: 'single-node-observation', chainIdentity } }));
    return undefined;
  };
  return control;
}

const agreementConfiguration = w => ({ rpcUrl: w.owner.local.endpoint, network: w.session.wallet.getWriteProfile().network, journal: w.journal, sourceCapability: w.session.transport });

async function walletWorld(t) {
  const w = await finalizedWorld(t); await w.build();
  const reads = readableNode(w.node, w.session.transport.pins.chainIdentity);
  return { w, reads, walletAgreement: agreementConfiguration(w) };
}

// A buyer whose wallet session is opened from a keystore, so its views carry the paid-write members. Key signatures and the
// host's approve calls are counted.
async function paidWalletWorld(t) {
  const approvals = [];
  const w = await keystoreWorld(t, keystoreDir(t).file(), { approve: async request => { approvals.push(request.method); return true; } });
  const counts = await buildCountingSigns(t, w);
  const reads = readableNode(w.node, w.session.transport.pins.chainIdentity);
  return { w, counts, approvals, reads, walletAgreement: agreementConfiguration(w) };
}

// The packaged wallet one operation's bridge requests. It records each request with the options passed beside it and forwards
// every argument. With `loseAnswer` the node takes the CREATE but the answer is lost; with `withholdSend` the answer is unknown,
// nothing reaches the wallet and `saveRequest`, when given, takes the request; with `inPass` the request runs in a plain effect pass
// at `passCeilingOs`, by default the exported paid-write ceiling.
function recordingWallet(w, operation, { loseAnswer = false, withholdSend = false, saveRequest, inPass = false, passCeilingOs = () => PAID_WRITE_FEE_CEILING_OS, ...members } = {}) {
  return options => {
    const wallet = w.session.walletFactory(options);
    const own = { ...wallet, ...members, request: async (input, ...rest) => {
      operation.requests.push(input);
      operation.options.push(rest);
      if (withholdSend) {
        saveRequest?.(input);
        return { success: false, error: { code: 'outcome_unknown' } };
      }
      const send = () => wallet.request(input, ...rest);
      const answer = await (inPass ? inPlainPass(w, send, passCeilingOs()) : send());
      return loseAnswer && answer.success ? { success: false, error: { code: 'outcome_unknown' } } : answer;
    } };
    operation.wallets.push(own);
    return own;
  };
}

const newOperation = () => ({ requests: [], options: [], configurations: [], wallets: [] });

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

async function agreementInput(w, jobId) {
  const raw = (await agreementRequest(w, { complete: true, ...(jobId ? { jobId } : {}) })).params[0];
  return { writer: raw.owner, artifactKind: 'Agreement', logicalAddress: raw.logicalAddress, artifact: raw.transaction.content.data[1].data };
}

const receiptCheck = (input, receipt, changes = {}) => ({ receipt, logicalAddress: input.logicalAddress, artifact: input.artifact, expectedWriter: input.writer, artifactKind: 'Agreement', ...changes });

test('the installed purchase wallet bridge subpath exports createPurchaseWalletBridge', t => {
  const { app, run } = installPackedPair(t);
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
function purchaseService(t, walletAgreement, input, { share, allowRefusal = false, reconcileFirst = false, expiresAt, buyerAccess = { assertWallet() {} }, feeCeilingOs = '50000000000', quotedFeeOs = 1n } = {}) {
  const { artifact, logicalAddress } = input, agreementHash = contentHash(artifact);
  // The exchange below stands in for the seller, and the seller command client answers the commit command offline.
  const sessionKey = 'a'.repeat(64);
  const sellerTransport = createSourceDemoSellerTransport({ authority: 'TEST-wallet-bridge', delegatedCommandsFor: () => ({ endpoint: 'https://seller.invalid', approval }), sessionPolicyFor: () => ({}), endpointProofFor: () => ({}), effectBoundary: readOnlyBoundary });
  share ??= purchaseRow(t, walletAgreement, input, sellerTransport, sessionKey, expiresAt);
  const { db, ops, op } = share, coordinates = createCoordinateStore({ db });
  const handBack = (answer, stage) => ({ disposition: answer.disposition, stage, reason: answer.reason });
  let feeReads = 0;
  globalThis[Symbol.for('TEST-wallet-protocol-flow')] = {
    payment: null, evidence: null, chain: { readCommitment: async () => ({ status: 'indeterminate', reason: 'TEST-readback-pending' }) },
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
  const service = createProtocolPurchases({ db, ops, admission, coordinates, dacsProtocol: { walletAgreement, nativeSellerCommitment, sellerTransport },
    listingVerifier, service: { kind: 'fixed-text' }, store: { transaction, isUniqueViolation }, buyerAccess, now: () => T0, feeCeilingOs, chain: { getTransactionFees: async () => { feeReads += 1; return quotedFeeOs; } } });
  return { service, ops, share, coordinates, feeReads: () => feeReads, get: () => ops.get(op.accountId, op.id) };
}

// The purchase row for `input` in a new database, which closes when the test ends.
function purchaseRow(t, walletAgreement, input, sellerTransport, sessionKey, expiresAt = new Date(T0 + 3600000).toISOString()) {
  const directory = mkdtempSync(join(tmpdir(), 'purchase-wallet-bridge-'));
  const path = join(directory, 'state.sqlite');
  const { db, ops } = openPurchase(t, path);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('TEST-buyer', 'TEST', 'TEST-buyer', new Date(T0).toISOString());
  const { artifact, logicalAddress } = input, agreementHash = contentHash(artifact);
  const seller = artifact.parties.find(party => party.role === 'seller').primaryClaim, payout = artifact.terms.payoutBindings[0];
  const terms = { approvalExpiresAt: expiresAt, buyer: { wallet: '0x' + input.writer.slice('did:demos:agent:'.length) }, seller: { claim: seller, payee: payout.payeeAddress },
    price: { amountOs: '1000000000' }, listing: { ...artifact.listingRef }, network: walletAgreement.network, rail: payout.railId,
    protocol: { transportBinding: walletAgreement.sourceCapability.transportBinding, jobId: artifact.jobId, profile: OFFLINE_AGREEMENT_PROFILE, wireProfile: 'TEST-wire-profile',
      sellerAgent: 'https://seller.invalid', sellerCommitment: DEVNET_NATIVE_COMMITMENT_MARKER, sellerAgreementProjection: 'public-signed-create', sellerTransport: sellerTransport.declaration } };
  // The retained Listing names the seller endpoint the seller client is built for.
  const protocol = { stage: 'agreement-signing', signatures: { agreement: 'TEST-retained-signature' }, planned: { plan: { agreementHash }, draft: artifact, anchorAddress: logicalAddress },
    sessionDelegation: { payload: { sessionPublicKey: sessionKey }, signature: 'TEST-delegation' },
    listing: { seller: { publicEndpoint: 'https://seller.invalid' } },
    sessionCommandCapability: { token: 'TEST-session-capability', scope: {}, generation: 1, expiresAt: T0 + 1_800_000 },
    sessionBegin: { scope: { jobId: artifact.jobId, buyer: input.writer, seller, listingPin: { ...artifact.listingRef }, contextScopeHash: 'c'.repeat(64),
      agreementHash: null, route: '/dacs/v1/sessions/begin', expiresAt: T0 + 1_800_000 } }, agreementBinding: { agreementHash } };
  const op = ops.createIdempotent({ accountId: 'TEST-buyer', kind: 'purchase', idempotencyKey: 'TEST', request: {}, status: 'agreement_pending', terms, termsHash: agreementHash,
    state: { protocol }, expiresAt }).operation;
  seedApproval(db, op, offlineBinding, T0);
  return { db, ops, op, path };
}

function openPurchase(t, path) {
  const db = openDatabase(path);
  t.after(() => { if (db.isOpen) db.close(); });
  const ops = createOperationStore({ db, handoffSecret: 'TEST-only-wallet-bridge-secret-000000000', now: () => T0 });
  return { db, ops, path };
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

// Known fault, not wanted behaviour: after a refusal that comes later than the handoff, nothing is signed or sent, but the wallet stays
// held and the purchase service offers no way to free it. When that is fixed, the "still holds the wallet" check below must go.
test('a CREATE refused for its fee after the handoff keeps and sends nothing (known fault, to be fixed: the wallet stays held)', async t => {
  const limit = '2000000000';
  for (const [path, code = 'write-fee-cap'] of [['with a permit'], ['with a permit, the fee rose after the approval', 'paid_approval_mismatch'], ['direct']]) {
    const permit = path.startsWith('with a permit'), late = code === 'paid_approval_mismatch';
    const { w, reads, counts, walletAgreement } = await (permit ? paidWalletWorld(t) : walletWorld(t));
    const input = await agreementInput(w), before = w.node.broadcasts.length;
    reads.networkFee = late ? 1 : 2;
    const host = paidHost(async approve => {
      const given = await approve();
      if (late && host.calls.length === 1) reads.networkFee = 2;
      return given;
    });
    const operation = permit ? paidBridge(w, walletAgreement, host) : operationBridge(w, walletAgreement);
    const nothingLeft = async label => {
      assert.deepEqual([w.node.broadcasts.length - before, executed(w), counts?.inSign ?? 0], [0, [], 0], label);
      assert.equal((await w.journal.entries()).some(([, value]) => value?.signedTransaction), false, label + ': no signed bytes were kept');
    };
    const result = await operation.bridge.anchor(input, limit);
    assert.deepEqual([result.status, result.code, (await planOf(w, input)).stage], ['rejected', code, 'handoff-issued'], path);
    await nothingLeft(path);
    const nextInput = await agreementInput(w, SECOND_JOB);
    const next = () => (permit ? paidBridge(w, walletAgreement, host) : operationBridge(w, walletAgreement)).bridge.anchor(nextInput, '3000000000');
    await assert.rejects(next(), { code: 'wallet-fenced' }, path + ': known fault, the refused CREATE still holds the wallet');
    // The purchase bridge has no member for this: only the SDK's own bridge retires a denied handoff, on proof that the lane holds no signed record.
    await createDemosSr2WalletBridge({ ...walletAgreement, walletFactory: options => w.session.walletFactory(options) }).retireDenied(input);
    assert.equal((await planOf(w, input)).stage, 'denied-unsigned', path);
    await nothingLeft(path + ', retired');
    const sent = await next();
    assert.equal(sent.status, 'native-read-visible', path + ': ' + JSON.stringify(sent));
    assert.equal(w.node.broadcasts.length - before, 1, path + ': only the next CREATE was sent');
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

function purchasesFor({ share: { db, ops }, coordinates, service: protocol }) {
  return createPurchaseService({ db, ops, coordinates, protocol, config: {}, store: { transaction, isUniqueViolation },
    purposes: { APPROVE_PURCHASE: 'TEST' }, now: () => T0 });
}

async function endablePurchase(t, world, { jobId, answer = () => null, sending, expired, direct } = {}) {
  const { w, walletAgreement } = world, host = paidHost(answer), input = await agreementInput(w, jobId);
  const operation = direct ? newOperation() : paidBridge(w, walletAgreement, host, sending);
  let bridges = 0;
  const config = direct
    ? { ...walletAgreement, walletFactory: recordingWallet(w, operation), obtainPaidWritePermit: host.obtain }
    : { ...walletAgreement, bridgeFor: () => { bridges++; return operation.bridge; } };
  const purchase = purchaseService(t, config, input, { allowRefusal: true, expiresAt: new Date(expired ? T0 : 8e12).toISOString() });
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
  const p = await declined(t, { expired: true });
  await p.refused('invalid_state');
  await assert.rejects(p.cancel(), { code: 'invalid_state' });
  assert.equal(p.purchase.get().status, 'expired');
  assert.deepEqual(await p.retire(), retired);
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
    await assert.rejects(submission, { code: 'invalid_state' });
  };
  return { ...p, finish };
}

test('a purchase cancelled while its approval page was open is settled and freed by one call', async t => {
  const p = await cancelOpenPage(t);
  await p.finish();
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
  const p = await cancelOpenPage(t);
  await p.finish();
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
    assert.equal(error.message, 'the purchase is not cancelled, expired or Agreement-rejected');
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

test("an issued or denied handoff, a signed record, another wallet's plan, changed Agreement bytes and another plan in the lane are refused and change nothing", async t => {
  for (const denied of [false, true]) {
    const issued = await endablePurchase(t, await paidWalletWorld(t), { answer: approve => approve(), sending: { loseAnswer: true, withholdSend: denied } });
    await issued.submit();
    await issued.cancel();
    const plan = await issued.plan();
    assert.equal(plan.stage, 'handoff-issued');
    assert.equal(issued.marks().broadcasts, denied ? 0 : 1);
    if (denied) await planAdapter(issued).retireDeniedHandoff({ ...issued.input, walletAddress: plan.owner, provesUnsigned: async () => true });
    await issued.refused('agreement_handoff_issued');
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
  await journal.put(lane, { nonce: plan.nonce });
  const held = { ...plan, planId: 'd'.repeat(64), logicalAddress: 'dacs3:agreement:' + SECOND_JOB, stage: 'handoff-issued' };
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

// A child process with its own openers. Each call opens the stores of `p` in it and returns the start of its one call on them.
function storeProcess(t) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = fork(new URL('./helpers/unsent-plan-child.mjs', import.meta.url), [], { env, execArgv: [] });
  t.after(() => { if (child.connected) child.kill(); });
  const reply = () => new Promise((resolve, reject) => {
    const exited = code => reject(new Error('retirement child exited with code ' + code));
    child.once('exit', exited);
    child.once('message', value => { child.off('exit', exited); resolve(value); });
  });
  return async (p, { lockTimeoutMs, mode }) => {
    const ready = reply();
    child.send({ path: p.w.path, dbPath: p.purchase.share.path, expected: p.config.sourceCapability.pins, lockTimeoutMs, request: p.request, mode });
    assert.equal(await ready, 'ready');
    return async () => {
      const result = reply();
      child.send('go');
      return await result;
    };
  };
}

const openRetirer = (t, p, lockTimeoutMs = 0) => storeProcess(t)(p, { lockTimeoutMs });

test('a retirement and an open approval page in two processes never both win', async t => {
  for (const approve of [false, true]) {
    const p = await cancelOpenPage(t, approve), before = await p.snapshot();
    assert.equal((await p.retire(await openRetirer(t, p))).code, 'journal-busy');
    assert.equal(await p.snapshot(), before);
    await p.finish();
    assert.equal(p.marks().requests, approve ? 1 : 0);
    const after = await p.snapshot();
    const result = await p.retire(await openRetirer(t, p));
    if (approve) {
      assert.equal(result.code, 'agreement_handoff_issued');
      assert.equal(await p.snapshot(), after);
    } else assert.deepEqual(result, { answer: retired, writes: 1 });
  }
  const p = await cancelled(t), before = await p.snapshot(), retire = await openRetirer(t, p);
  await p.w.journal.withWalletLock(laneFor(p, await p.plan()), async () => {
    assert.equal((await p.retire(retire)).code, 'journal-busy');
  });
  assert.equal(await p.snapshot(), before);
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

const END_STATUSES = ['cancelled', 'expired', 'agreement_rejected'];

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
  await journal.put(lane, { nonce: plan.nonce });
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
  const p = await deliveredPurchase(t), plan = await p.plan(), { journal } = p.w, elsewhere = 'dacs3:agreement:' + SECOND_JOB;
  await p.end('cancelled');
  await journal.put(laneFor(p, plan), { nonce: plan.nonce + 1, approved: { logicalAddress: elsewhere } });
  const other = { ...plan, planId: 'd'.repeat(64), logicalAddress: elsewhere };
  await journal.put(planKey(other), other);
  await p.refused('agreement_lane_held', p.retirer());
  await journal.put(planKey(other), retiredPlan(other));
  assert.deepEqual(await p.retire(p.retirer()), retired);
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
