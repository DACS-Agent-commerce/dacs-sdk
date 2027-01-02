// The keystore buyer's read-only paid-write preview: the complete approval request and the content demosdk 4.0.17 finalizes, made from
// keyless source observations outside any effect pass; and its one-use approval, spent by one request inside the pass. Real keystore
// compositions over the scripted TP-1 node; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { agreementRequest, networkInfo, ok, scriptedNode, setPurchaseAdmission, T0 } from './helpers/tp1-node-fixture.mjs';
import { agreementConfiguration, agreementInput, readableNode, reply as jsonReply, SECOND_JOB } from './helpers/agreement-bridge-world.mjs';
import { finalizedWorld } from './helpers/finalized-node-world.mjs';
import { causeChain } from './helpers/node-wallet-signing-spy.mjs';
import { buildCountingSigns, inPlainPass, keystoreDir, keystoreWorld } from './helpers/keystore-world.mjs';
const { loadNodeDemos } = await import('../src/wallet/node-demos-loading.mjs');
const { createWorld, queuingFenceOwner } = await import('./helpers/native-create-world.mjs');
const { deferred } = await import('./helpers/source-read-world.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');
const { passContext, runInPassContext } = await import('../src/wallet/pass-context.mjs');
const { createPaidSendAuthorizer } = await import('../src/host/paid-send-authorizer.mjs');
const { createPaidApproval, PAID_APPROVAL_MS, startApprovalTimer } = await import('../src/wallet/paid-approval.mjs');
const { createDemosSr2WalletBridge } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
const { bindRequestFeeCeiling } = await import('../src/wallet/signed-write-fees.mjs');
const { createDevnetAgreementWalletTransport, EmbeddedWalletError, projectPaidWrite } = await import('../src/public/portal/embedded-wallet/sdk-provider.mjs');

const SENDER = '0xc6daef40e1d433c82885c850e5cd8fe321654d8625eac544aa49ca767c2f23be';
const PAYEE = '0x' + '2'.repeat(64);
const CHAIN = 'd59b54c2f70305e03d3a7e4d469f38295ffe4e4a62cb59b9f887057d0e5ca4bc';
const STORAGE = 'stor-448b405b04e6c154584fb88bde19fc3bf32512be';
const JOB = '01M5YKPJG0248H248H248H248H';
const FEE = Object.freeze({ feeCeilingOs: '50000000000' });
const DEBIT_NOTE = 'Everything this transaction commits to taking from this wallet: the seller amount, the SDK gas edit and the node fees. The wallet does not send if the signed or node-confirmed transaction differs.';
const CREATE_NOTE = 'Complete debit: storage fee, SDK gas, network fee, RPC fee and zero additional fee. Exact CREATE bytes, signed fields and every edit are checked before one broadcast.';
const SENDING = 'Signed in this page, validated by the node, then broadcast exactly once. Never retried automatically; the server confirms the result from its own chain readback.';
const KEYSTORE_ONLY = (nonceSource) => ({ nonceSource, observedNonce: 1, feeCeilingOs: '50000000000' });
const hasCode = code => error => { assert.equal(error?.code, code, error?.stack); return true; };

/** The scripted node answers that the denomination fork is not active yet. */
function preFork(node) {
  node.intercept = row => (row.body?.params?.[0]?.message === 'getNetworkInfo'
    ? Response.json(networkInfo(node, { osDenomination: { activated: false } })) : null);
  return node;
}
const demRequest = () => ({ method: 'sendTransaction', params: [buildNativeTransferPayload({ from: SENDER, to: PAYEE, amountOs: '2000000000', nonce: 1, timestamp: T0, encoding: 'dem-number' })] });

/** A built keystore composition with its key signatures counted. */
async function previewWorld(t, input, file = keystoreDir(t).file()) {
  const w = await keystoreWorld(t, file, input);
  const counts = await buildCountingSigns(t, w);
  assert.equal(w.session.wallet.getPublicAccount().address, SENDER);
  return Object.assign(w, { counts });
}
const records = async w => JSON.stringify(await w.journal.entries());
const readsOf = (w, messages) => w.node.calls.filter(row => messages.includes(row.body?.params?.[0]?.message)).length;
const snapshot = async w => ({ signs: w.counts.inner, effects: w.effects().length, records: await records(w),
  stateReads: readsOf(w, ['getAddressNonce', 'getNetworkParameters', 'getNetworkInfo']), identityReads: readsOf(w, ['getBlockByNumber']) });
/**
 * Nothing was signed, executed or recorded since `before`. Unless `readsAllowed`, the preview read nothing either: the node saw no state read and
 * only the admission check's one identity read for each of `admittedCalls` (a binding observation would add its own).
 */
async function assertUntouched(w, before, { admittedCalls = 0, readsAllowed = false } = {}) {
  const after = await snapshot(w);
  const reads = readsAllowed ? { stateReads: after.stateReads, identityReads: after.identityReads } : { identityReads: before.identityReads + admittedCalls };
  assert.deepEqual(after, { ...before, effects: 0, ...reads });
}

// demosdk 4.0.35 websdk/demosclass.js:912 signs the fixture head for both transaction kinds.
const edit = (type, operation, account, amount) => ({ type, operation, isRollback: false, account, txhash: '', amount });
const wire = (postFork, os, dem) => (postFork ? os : dem);

function nativeVector() {
  const amount = '2500000000';
  return { type: 'native', from: SENDER, to: PAYEE, amount, data: ['native', { nativeOperation: 'send', args: [PAYEE, amount] }], nonce: 1, timestamp: T0, reference_block: 1,
    transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null },
    from_ed25519_address: SENDER,
    gcr_edits: [edit('balance', 'remove', SENDER, amount), edit('balance', 'add', PAYEE, amount), edit('balance', 'remove', SENDER, '1000000000'), edit('nonce', 'add', SENDER, 1)] };
}

function createVector(request, postFork) {
  const { content } = request.params[0].transaction, op = content.data[1];
  return { type: 'storageProgram', from: SENDER, to: STORAGE, amount: wire(postFork, '0', 0), data: content.data, nonce: 1, timestamp: T0, reference_block: 1,
    transaction_fee: { network_fee: wire(postFork, '1000000000', 1), rpc_fee: wire(postFork, '0', 0), additional_fee: wire(postFork, '0', 0), rpc_address: null },
    network: 'demos-testnet', chainIdentity: CHAIN, from_ed25519_address: SENDER,
    gcr_edits: [edit('balance', 'remove', SENDER, wire(postFork, '1000000000', 1)),
      { type: 'storageProgram', target: STORAGE, isRollback: false, txhash: '', context: { operation: 'CREATE_STORAGE_PROGRAM', sender: SENDER, data: { variables: op, metadata: op.metadata } } },
      edit('balance', 'remove', SENDER, wire(postFork, '1000000000', 1)), edit('nonce', 'add', SENDER, 1)] };
}

// The approval request, in the provider's member order; the keystore preview adds its three members at the end of the content.
const nativeApproval = (connectionId, extra = {}) => ({ method: 'sendTransaction', address: SENDER,
  purpose: `Send 2.5 DEM from this embedded wallet to ${PAYEE}. Total debit 4.5 DEM: the amount, the SDK's 1 DEM gas and the node fees (explicit independently supplied transport pin; single node, not finality).`,
  content: { action: 'native DEM transfer', from: SENDER, to: PAYEE, amountOs: '2500000000', amountDem: '2.5', nonce: 1,
    debit: { sellerAmountDem: '2.5', sdkGasDem: '1', networkFeeDem: '1', rpcFeeDem: '0', additionalFeeDem: '0', totalDem: '4.5', totalOs: '4500000000', note: DEBIT_NOTE },
    network: 'demos-testnet', evidence: 'Explicit source-supplied network pin; native signature is NOT chain/purchase-bound; single-node readback is not finality.',
    networkBinding: { network: 'demos-testnet', chainIdentity: CHAIN, pinVersion: 'dacs-demos-testnet-identity/2026-10-21', endpoint: 'https://rpc.example.invalid/', transportAuthority: 'vector-authority', connectionId },
    sending: SENDING, ...extra } });

function createApproval(request, declaration, extra = {}) {
  const anchor = request.params[0], op = anchor.transaction.content.data[1];
  return { method: 'sendTransaction', address: SENDER,
    purpose: `Create immutable Agreement for job ${JOB}. Total debit 3 DEM (explicit independently supplied source pin; single node, finality not established).`,
    content: { kind: 'devnet-agreement-storage-create', action: 'immutable DACS storage anchor CREATE', artifactKind: 'Agreement', jobId: JOB,
      owner: 'did:demos:agent:' + SENDER.slice(2), wallet: SENDER, logicalAddress: 'dacs3:agreement:' + JOB, storageAddress: STORAGE, programName: 'dacs3%3Aagreement%3A' + JOB,
      contentHash: anchor.contentHash, contentHashProfile: 'SDK CF-1 signed scope (top-level signature/signatures omitted)', envelopeHash: anchor.envelopeHash,
      storageBytes: Buffer.byteLength(canonicalize(op.data)), exactStorageBytes: canonicalize(op.data), exactCreate: canonicalize(op),
      nonce: 1, timestamp: T0, debit: { storageFeeDem: '1', sellerAmountDem: '0', sdkGasDem: '1', networkFeeDem: '1', rpcFeeDem: '0', additionalFeeDem: '0', totalDem: '3', totalOs: '3000000000', note: CREATE_NOTE },
      network: 'demos-testnet', chainIdentity: CHAIN, networkBinding: declaration, evidence: 'Explicit TEST/source pin; not independent review or consensus finality', sending: SENDING, ...extra } };
}

const isDeeplyFrozen = value => value === null || typeof value !== 'object' || (Object.isFrozen(value) && Object.values(value).every(isDeeplyFrozen));

test('native and CREATE previews freeze every finalized Demos signed-content field from independent reference vectors', async t => {
  for (const postFork of [true, false]) {
    const w = await previewWorld(t), parity = [];
    if (!postFork) {
      preFork(w.node);
      const createRequest = await agreementRequest(w);
      await assert.rejects(w.session.preparePaidWrite(createRequest, FEE), hasCode('os_denomination_required'));
      const other = await finalizedWorld(t, { node: preFork(scriptedNode()) });
      await other.build();
      const refused = await other.session.wallet.request(await agreementRequest(other));
      assert.deepEqual([refused.success, refused.error.code], [false, 'os_denomination_required']);
      assert.equal(other.node.broadcasts.length, 0);
      continue;
    }
    const nativeRequest = w.request(), native = await w.session.preparePaidWrite(nativeRequest, FEE);
    assert.deepEqual(native.signedContent, nativeVector(), 'native, post-fork true');
    assert.ok(isDeeplyFrozen(native.signedContent));
    parity.push([() => nativeRequest, native]);
    const createRequest = await agreementRequest(w);
    const create = await w.session.preparePaidWrite(createRequest, FEE);
    assert.deepEqual(create.signedContent, createVector(createRequest, postFork), `CREATE, post-fork ${postFork}`);
    assert.ok(isDeeplyFrozen(create.signedContent));
    parity.push([world => agreementRequest(world), create]);
    // An additional parity check: the content Demos signed for the same requests in a non-keystore composition.
    for (const [request, preview] of parity) {
      const other = await finalizedWorld(t, { node: scriptedNode() });
      await other.build();
      assert.equal((await other.session.wallet.request(await request(other))).success, true);
      assert.equal(canonicalize(other.node.broadcasts[0].content), canonicalize(preview.signedContent), `Demos parity, post-fork ${postFork}`);
    }
  }
});

test('a native send that names a whole-DEM number is refused before approval, signature and record, in a preview and sent directly', async t => {
  const asked = [], approve = async callback => { asked.push(callback); return true; };
  const keystore = await previewWorld(t, { approve }), plain = await finalizedWorld(t, { node: preFork(scriptedNode()), input: { approve } });
  preFork(keystore.node);
  plain.counts = await buildCountingSigns(t, plain);
  for (const w of [keystore, plain]) {
    const before = await snapshot(w);
    if (w === keystore) await assert.rejects(w.session.preparePaidWrite(demRequest(), FEE), hasCode('transfer_unreadable'));
    const answer = await w.session.wallet.request(demRequest());
    assert.deepEqual([answer.success, answer.error.code], [false, 'transfer_unreadable']);
    assert.match(answer.error.message, /not supported.*outcome is open.*Check the original purchase and do not pay again\.$/);
    await assertUntouched(w, before, { admittedCalls: w === keystore ? 2 : 1 });
  }
  assert.deepEqual(asked, []);
});

test('native and CREATE previews match independent complete approval-content vectors before authorization exists', async t => {
  const w = await previewWorld(t);
  const { connectionId } = await w.session.transport.observeBinding(), declaration = w.session.wallet.getWriteProfile().transportBinding;
  const request = w.request(), first = await w.session.preparePaidWrite(request, FEE);
  assert.deepEqual(first.content, nativeApproval(connectionId, KEYSTORE_ONLY('prepared-native-plus-chain')));
  // The same source facts at a later observation time give the same bytes; no observation time or provenance enters either projection.
  w.clock.advance(1000);
  const later = await w.session.preparePaidWrite(w.request(), FEE);
  assert.equal(canonicalize(later.content), canonicalize(first.content));
  // The time an approval ends stands beside both projections, never inside them.
  assert.equal(later.expiresAt - first.expiresAt, 1000);
  assert.doesNotMatch(JSON.stringify([first, later].map(({ content, signedContent }) => [content, signedContent])), /observedAt|expiresAt|referenceBlock|block-zero-hash|confirmed-block-one-predecessor/);
  assert.equal('source' in first.content.content.networkBinding, false);
  const createRequest = await agreementRequest(w), create = await w.session.preparePaidWrite(createRequest, FEE);
  assert.deepEqual(create.content, createApproval(createRequest, declaration, KEYSTORE_ONLY('anchor-plan-plus-chain')));
  assert.equal(create.content.content.networkBinding.source, 'devnet-agreement-transport/v1', 'the static declaration keeps its source');
  // Deeply frozen public data; the handle is an empty frozen object; a caller's later change reaches neither projection.
  for (const preview of [first, create]) {
    assert.deepEqual(Object.keys(preview).sort(), ['content', 'expiresAt', 'prepared', 'signedContent']);
    assert.ok(isDeeplyFrozen(preview));
    assert.deepEqual([Reflect.ownKeys(preview.prepared), Object.getPrototypeOf(preview.prepared)], [[], Object.prototype]);
  }
  const before = canonicalize([first.content, first.signedContent]);
  Object.assign(request.params[0].content, { to: '0x' + '3'.repeat(64), amount: '1' });
  request.params[0].content.data[1].args[1] = '1';
  assert.equal(canonicalize([first.content, first.signedContent]), before);
  // A non-keystore composition's approval callback keeps its member order and every byte, native and CREATE.
  for (const send of [world => world.request(), world => agreementRequest(world)]) {
    const seen = [], other = await finalizedWorld(t, { input: { approve: async callback => { if (callback.method === 'sendTransaction') seen.push(JSON.stringify(callback)); return true; } } });
    await other.build();
    const { connectionId: otherConnection } = await other.session.transport.observeBinding(), otherRequest = await send(other);
    assert.equal((await other.session.wallet.request(otherRequest)).success, true);
    const expected = otherRequest.params[0].kind ? createApproval(otherRequest, other.session.wallet.getWriteProfile().transportBinding) : nativeApproval(otherConnection);
    assert.deepEqual(seen, [JSON.stringify(expected)]);
  }
});

test('unsupported malformed or not-admitted preview requests refuse without a handle key call node read journal write or execute', async t => {
  const w = await previewWorld(t);
  const viewKeys = ['actionsAdmitted', 'authorizePaidWrite', 'getPublicAccount', 'getWriteProfile', 'isLocked', 'lock', 'preparePaidWrite', 'request'];
  assert.deepEqual(Object.keys(w.session).sort(), ['authorizePaidWrite', 'binding', 'close', 'effectBoundary', 'effectPass', 'internalCauseOf', 'preparePaidWrite', 'runInEffectPass', 'transport', 'wallet', 'walletFactory', 'withheldReopen']);
  const selected = w.session.walletFactory({ anchorJournal: w.journal });
  for (const view of [w.session.wallet, selected]) assert.deepEqual(Object.keys(view).sort(), viewKeys);
  const before = await snapshot(w);
  // Held: refused before the handle exists or the node is read, through the composition and through a view.
  setPurchaseAdmission('held');
  for (const prepare of [() => w.session.preparePaidWrite(w.request(), FEE), () => selected.preparePaidWrite(w.request(), FEE)]) await assert.rejects(prepare(), hasCode('profile_not_admitted'));
  setPurchaseAdmission('testnet-tp1');
  const base = w.request(), tx = base.params[0];
  const accessor = Object.defineProperty({ ...base }, 'note', { get: () => 'TEST-note', enumerable: true });
  const cycle = { ...base }; cycle.self = cycle;
  const rows = [
    ['an own undefined member', { ...base, note: undefined }], ['a symbol key', { ...base, [Symbol('TEST')]: 1 }], ['a symbol value', { ...base, note: Symbol('TEST') }],
    ['a function', { ...base, note: () => 1 }], ['an accessor', accessor], ['a sparse array', { method: 'sendTransaction', params: new Array(1) }],
    ['a sparse nested array', { method: 'sendTransaction', params: [{ ...tx, content: { ...tx.content, data: Object.assign([], { 0: 'native', 2: 1 }) } }] }],
    ['a Map', { ...base, note: new Map() }], ['a Date', { ...base, note: new Date(T0) }], ['a class instance', { ...base, note: new (class TestNote {})() }],
    ['a cycle', cycle], ['a non-NFC string', { ...base, note: 'é' }], ['a non-finite number', { ...base, note: Number.NaN }],
    ['the sign method', { method: 'sign', params: ['TEST-message'] }], ['the connect method', { method: 'connect', params: [] }],
    ['two transactions', { method: 'sendTransaction', params: [tx, tx] }], ['no params', { method: 'sendTransaction' }], ['null', null],
  ];
  for (const [name, request] of rows) {
    for (const prepare of [w.session.preparePaidWrite, selected.preparePaidWrite]) await assert.rejects(prepare(request, FEE), hasCode('invalid_params'), name);
  }
  await assertUntouched(w, before, { admittedCalls: rows.length * 2 });
  // Control: the same composition prepares the well-formed request.
  assert.equal(typeof (await selected.preparePaidWrite(base, FEE)).prepared, 'object');
});

test('unqualified or non-testnet bindings refuse preview without a handle key call journal write or execute', async t => {
  const w = await previewWorld(t);
  const native = w.request(), create = await agreementRequest(w), observed = await w.session.transport.observeBinding();
  const before = await snapshot(w);
  const relayOrigin = 'https://node-wallet.invalid', transactionTransport = createDevnetAgreementWalletTransport(w.session.transport.profile(relayOrigin), { relayOrigin });
  const answers = { getLastBlockNumber: 1, getAddressNonce: 0, getNetworkParameters: { networkFee: 1, rpcFee: 0 }, getNetworkInfo: networkInfo(scriptedNode()).response };
  const seen = { keyCalls: 0 };
  const preview = binding => createPaidApproval({ projectPaidWrite, EmbeddedWalletError, transactionTransport, relayOrigin, feeCeilingOs: FEE.feeCeilingOs, clock: w.clock, journal: w.journal,
    session: { getPublicAccount: () => ({ address: SENDER }), isLocked: () => false, request: async () => { seen.keyCalls += 1; } },
    transport: { pins: { network: 'demos-testnet', chainIdentity: CHAIN }, inspectWalletNonceLane: async () => null, observeBinding: async () => binding,
      readRpc: async (_path, body) => ({ result: 200, response: answers[body.params[0].message] }) } }).viewFor(w.journal, async () => { seen.keyCalls += 1; }).preparePaidWrite;
  const rows = [
    ['another binding version', { ...observed, bindingVersion: 'TEST-binding/v0' }], ['a mainnet network', { ...observed, network: 'demos-mainnet' }],
    ['another chain', { ...observed, chainIdentity: 'e'.repeat(64) }], ['an unreadable chain identity', { ...observed, chainIdentity: 'TEST-chain' }],
    ['another binding id', { ...observed, bindingId: 'f'.repeat(64) }], ['no binding', null],
  ];
  for (const [name, binding] of rows) {
    await assert.rejects(preview(binding)(native, FEE), hasCode('network_binding_unavailable'), `native: ${name}`);
    await assert.rejects(preview(binding)(create, FEE), hasCode('network_binding_required'), `CREATE: ${name}`);
  }
  assert.equal(seen.keyCalls, 0);
  await assertUntouched(w, before);
  // Control: the authenticated pinned binding prepares both.
  for (const request of [native, create]) assert.equal(typeof (await preview(observed)(request, FEE)).prepared, 'object');
});

test('native and CREATE invalid timestamps refuse preview without a handle key call journal write or execute', async t => {
  const w = await previewWorld(t);
  const create = await agreementRequest(w), before = await snapshot(w);
  const withTimestamp = (request, contentOf, timestamp) => {
    const changed = structuredClone(request), content = contentOf(changed);
    if (timestamp === undefined) delete content.timestamp; else content.timestamp = timestamp;
    return changed;
  };
  const invalid = [undefined, 0, -1, 1.5, 2 ** 53, String(T0)];
  for (const timestamp of invalid) {
    await assert.rejects(w.session.preparePaidWrite(withTimestamp(w.request(), r => r.params[0].content, timestamp), FEE), hasCode('invalid_params'), `native ${timestamp}`);
    await assert.rejects(w.session.preparePaidWrite(withTimestamp(create, r => r.params[0].transaction.content, timestamp), FEE), hasCode('invalid_params'), `CREATE ${timestamp}`);
  }
  await assertUntouched(w, before, { readsAllowed: true });
});

test('nonce-lane inspection refuses wrong scope effect-pass entry and closed transport', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'paid-approval-lane-'));
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const { capability, wallet } = createWorld({ journal, owner: queuingFenceOwner() });
  const scope = { owner: wallet.address, network: capability.pins.network, chainIdentity: capability.pins.chainIdentity };
  assert.equal(await capability.inspectWalletNonceLane(scope), null);
  await journal.put(nativeWalletLaneKey(capability.pins, wallet.address), { stage: 'broadcast-started', hash: 'a'.repeat(64), nonce: 1 });
  const read = await capability.inspectWalletNonceLane(scope);
  assert.deepEqual([read, Object.isFrozen(read)], [{ stage: 'broadcast-started' }, true]);
  const records = JSON.stringify(await journal.entries());
  const wrong = [['an extra key', { ...scope, extra: 1 }], ['a symbol key', { ...scope, [Symbol('TEST')]: 1 }], ['a missing key', { owner: scope.owner, network: scope.network }],
    ['another network', { ...scope, network: 'demos-mainnet' }], ['another chain', { ...scope, chainIdentity: 'e'.repeat(64) }], ['an upper-case owner', { ...scope, owner: scope.owner.toUpperCase() }], ['no scope', null]];
  for (const [name, bad] of wrong) await assert.rejects(capability.inspectWalletNonceLane(bad), hasCode('invalid_params'), name);
  await assert.rejects(runInPassContext(passContext(), () => capability.inspectWalletNonceLane(scope)), hasCode('nonce_lane_order'));
  await capability.close();
  await assert.rejects(capability.inspectWalletNonceLane(scope), hasCode('transport_closed'));
  assert.equal(JSON.stringify(await journal.entries()), records, 'no record was written');
});

test('uncertain native and CREATE retained rows refuse preview without a nonce claim', async t => {
  const w = await previewWorld(t);
  const create = await agreementRequest(w);
  const nativeLane = nativeWalletLaneKey({ network: 'demos-testnet', chainIdentity: CHAIN }, SENDER), anchorLane = JSON.stringify(['demos-testnet', CHAIN, SENDER]);
  const nonceReads = () => w.node.calls.filter(row => row.body?.params?.[0]?.message === 'getAddressNonce').length;
  const cases = [
    ['a native broadcast-started row', nativeLane, { stage: 'broadcast-started', hash: 'a'.repeat(64), nonce: 1 }, [w.request(), create]],
    ['a native signed row', nativeLane, { stage: 'signed', nonce: 1 }, [w.request(), create]], ['a native row without a stage', nativeLane, { nonce: 1 }, [w.request(), create]],
    ['a CREATE broadcast-started row', anchorLane, { lane: anchorLane, stage: 'broadcast-started', nonce: 1, hash: 'b'.repeat(64) }, [create]],
    ['a CREATE row without a stage', anchorLane, { lane: anchorLane, nonce: 1 }, [create]],
  ];
  for (const [name, key, row, requests] of cases) {
    await w.journal.put(key, row);
    const before = await snapshot(w), nonces = nonceReads();
    for (const request of requests) await assert.rejects(w.session.preparePaidWrite(request, FEE), hasCode('outcome_unknown'), name);
    assert.equal(nonceReads(), nonces, `${name}: no nonce was read or claimed`);
    await assertUntouched(w, before, { admittedCalls: requests.length });
    await w.journal.put(key, key === nativeLane ? { stage: 'failed', nonce: 1 } : { lane: anchorLane, stage: 'broadcast-accepted', nonce: 1 });
  }
});

test('preview never signs confirms broadcasts executes or changes the wallet journal', async t => {
  const w = await previewWorld(t);
  const create = await agreementRequest(w), before = await snapshot(w);
  for (const request of [w.request(), create]) assert.equal(typeof (await w.session.preparePaidWrite(request, FEE)).prepared, 'object');
  await assertUntouched(w, before, { readsAllowed: true });
  assert.deepEqual({ confirms: w.node.confirms.length, broadcasts: w.node.broadcasts.length, authenticated: w.node.calls.filter(row => 'identity' in row.headers).length },
    { confirms: 0, broadcasts: 0, authenticated: 0 });
  // Inside an effect pass the lane inspection refuses, so a preview is made only before a pass.
  await assert.rejects(inPlainPass(w, () => w.session.preparePaidWrite(w.request(), FEE)), hasCode('nonce_lane_order'));
});

test('CREATE preview constructs the Base anchor plan and rejects altered envelope signed-scope and derived-address hashes', async t => {
  const w = await previewWorld(t);
  const create = await agreementRequest(w), anchor = create.params[0], op = anchor.transaction.content.data[1];
  // Independent values: the hashes of the artifact and of its signed scope, and the address derived from the owner, encoded name and nonce.
  const { signatures, ...scope } = op.data;
  assert.ok(signatures.length === 2 && anchor.envelopeHash === sha256Hex(canonicalize(op.data)) && anchor.contentHash === sha256Hex(canonicalize(scope)));
  assert.equal(op.storageAddress, STORAGE);
  assert.equal(STORAGE, 'stor-' + sha256Hex(`${SENDER}:${op.programName}:1:`).slice(0, 40));
  const before = await snapshot(w);
  const altered = change => { const request = structuredClone(create); change(request.params[0], request.params[0].transaction.content.data[1]); return request; };
  const rows = [
    ['the envelope hash', (r, o) => { r.envelopeHash = o.metadata.envelopeHash = 'a'.repeat(64); }],
    ['the signed-scope hash', (r, o) => { r.contentHash = o.metadata.contentHash = 'a'.repeat(64); }],
    ['the derived address', (r, o) => { o.storageAddress = r.transaction.content.to = 'stor-' + '0'.repeat(40); }],
  ];
  for (const [name, change] of rows) await assert.rejects(w.session.preparePaidWrite(altered(change), FEE), hasCode('invalid_params'), name);
  await assertUntouched(w, before, { readsAllowed: true });
});

const BASE_KEYS = ['binding', 'close', 'effectBoundary', 'effectPass', 'internalCauseOf', 'runInEffectPass', 'transport', 'wallet', 'walletFactory', 'withheldReopen'];
const VIEW_KEYS = ['actionsAdmitted', 'getPublicAccount', 'getWriteProfile', 'isLocked', 'lock', 'request'];
const PAID_KEYS = ['authorizePaidWrite', 'preparePaidWrite'];
const sorted = names => [...names].sort();
const messageOf = row => row.body?.params?.[0]?.message;

/** A built keystore composition with its key signatures and its host `approve` calls counted. */
async function paidWorld(t, file) {
  const approvals = [];
  const w = await previewWorld(t, { approve: async request => { approvals.push(request.method); return true; } }, file);
  return Object.assign(w, { approvals });
}
/** Prepares `request` on `view` and authorizes its complete preview content. */
async function permitFor(view, request, options = FEE) {
  const preview = await view.preparePaidWrite(request, options);
  return { ...preview, permit: await view.authorizePaidWrite(preview.prepared, preview.content) };
}
/** Key signatures (source authentication included), signatures inside the SDK's transaction sign, execute calls and broadcasts so far. */
const marks = w => ({ keys: w.counts.inner, signed: w.counts.inSign, effects: w.effects().length, broadcasts: w.node.broadcasts.length });
/** The request `view` sends with `option` inside a plain effect pass whose fee ceiling is `passCeiling`. */
const sendInPass = (w, view, request, option, passCeiling) => inPlainPass(w, () => view.request(request, option), passCeiling);
/** A non-keystore buyer whose approve callback records each request's method. */
async function approvingControl(t) {
  const approvals = [], control = await finalizedWorld(t, { input: { approve: async request => { approvals.push(request.method); return true; } } });
  await control.build();
  return Object.assign(control, { approvals });
}
/** Changes the network binding in the next source answer the wallet reads that carries one. */
function changeNextBinding(t, change) {
  const json = Response.prototype.json;
  const spy = t.mock.method(Response.prototype, 'json', async function changedBinding() {
    const value = await Reflect.apply(json, this, []);
    if (!value?.binding) return value;
    spy.mock.restore();
    return { ...value, binding: change(value.binding) };
  });
}

/** createPaidApproval over stand-in reads and a stand-in planner whose approval content is `content` and the observed binding; `send` stands for the wallet provider. */
const STAND_IN_SIGNED = Object.freeze({ nonce: 1, amount: '1', transaction_fee: { network_fee: '1', rpc_fee: '0', additional_fee: '0', rpc_address: null }, gcr_edits: [], reference_block: 1 });
function standInApproval(content, send, clock = { now: () => T0 }) {
  const answers = { getLastBlockNumber: 1, getAddressNonce: 0, getNetworkParameters: { networkFee: 1, rpcFee: 0 }, getNetworkInfo: networkInfo(scriptedNode()).response, binding: { connectionId: 'TEST-connection' } };
  const approval = createPaidApproval({ EmbeddedWalletError, clock, feeCeilingOs: FEE.feeCeilingOs, transactionTransport: null, relayOrigin: null, session: { getPublicAccount: () => ({ address: SENDER }) },
    transport: { pins: { network: 'demos-testnet', chainIdentity: CHAIN }, inspectWalletNonceLane: async () => null, observeBinding: async () => answers.binding,
      readRpc: async (_path, body) => ({ result: 200, response: answers[body.params[0].message] }) },
    projectPaidWrite: async ({ binding }) => ({ callback: { method: 'sendTransaction', address: SENDER, purpose: 'TEST-purpose', content: { ...content, networkBinding: binding } }, signedContent: STAND_IN_SIGNED }) });
  return { approval, answers, view: approval.viewFor(null, request => send(approval, request)) };
}
const standInRequest = () => ({ method: 'sendTransaction', params: [{ content: { type: 'native', nonce: 1 } }] });

/** Every leaf path of a JSON value. */
const leafPaths = (value, path = []) => (value !== null && typeof value === 'object' ? Object.entries(value).flatMap(([key, member]) => leafPaths(member, [...path, key])) : [path]);
/** A copy of `value` whose leaf at `path` holds another valid value of its type; a decimal amount becomes smaller. */
function changedLeaf(value, path) {
  const copy = structuredClone(value), parent = path.slice(0, -1).reduce((node, key) => node[key], copy), key = path.at(-1), leaf = parent[key];
  if (typeof leaf === 'number') parent[key] = leaf + 1;
  else if (typeof leaf === 'boolean') parent[key] = !leaf;
  else if (leaf === null) parent[key] = 'TEST-changed';
  else parent[key] = /^\d+$/.test(leaf) ? String(BigInt(leaf) > 0n ? BigInt(leaf) - 1n : 1n) : `${leaf}X`;
  return copy;
}

test('a complete native paid-write preview approved before the pass signs and broadcasts exactly once', async t => {
  const w = await paidWorld(t);
  assert.deepEqual(Object.keys(w.session).sort(), sorted([...BASE_KEYS, ...PAID_KEYS]));
  for (const view of [w.session.wallet, w.session.walletFactory({ anchorJournal: w.journal })]) assert.deepEqual(Object.keys(view).sort(), sorted([...VIEW_KEYS, ...PAID_KEYS]));
  // The composition's members are its default view's: the composition prepares, the default view authorizes and spends.
  const request = w.request(), preview = await w.session.preparePaidWrite(request, FEE), before = marks(w);
  const permit = await w.session.wallet.authorizePaidWrite(preview.prepared, preview.content);
  assert.deepEqual([Reflect.ownKeys(permit), Object.isFrozen(permit)], [[], true]);
  // An extra option member is refused before the provider is entered and leaves the permit usable.
  assert.equal((await sendInPass(w, w.session.wallet, request, { paidApproval: permit, retry: true })).error?.code, 'invalid_params');
  assert.deepEqual(marks(w), before);
  const sent = await sendInPass(w, w.session.wallet, request, { paidApproval: permit });
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.deepEqual({ signed: w.counts.inSign, effects: w.effects(), broadcasts: w.node.broadcasts.length }, { signed: 1, effects: ['confirmTx', 'broadcastTx'], broadcasts: 1 });
  assert.equal(w.node.broadcasts[0].content.from, SENDER);
  assert.equal(canonicalize(w.node.broadcasts[0].content), canonicalize(preview.signedContent));
  assert.deepEqual(w.approvals, [], 'the host approve callback is not asked for a scoped paid write');
  // A non-keystore buyer has no paid-write members, says that it keeps a fee limit itself, and asks its approve callback once.
  const control = await approvingControl(t);
  assert.deepEqual([Object.keys(control.session).sort(), Object.keys(control.session.wallet).sort()], [BASE_KEYS, sorted([...VIEW_KEYS, 'enforcesFeeCeiling'])]);
  assert.equal((await control.send()).success, true);
  assert.deepEqual(control.approvals, ['sendTransaction']);
});

test('a complete storage CREATE preview approved before the pass signs and broadcasts exactly once', async t => {
  const w = await paidWorld(t);
  const create = await agreementRequest(w), { timestamp } = create.params[0].transaction.content;
  assert.ok(Number.isSafeInteger(timestamp) && timestamp > 0);
  const preview = await w.session.wallet.preparePaidWrite(create, FEE), permit = await w.session.authorizePaidWrite(preview.prepared, preview.content);
  const sent = await sendInPass(w, w.session.wallet, create, { paidApproval: permit });
  assert.equal(sent.success, true, JSON.stringify(sent));
  // The host approved the Agreement's own signature (a write with no paid scope) once, and was not asked for the scoped CREATE.
  assert.deepEqual({ signed: w.counts.inSign, broadcasts: w.node.broadcasts.length, approvals: w.approvals }, { signed: 1, broadcasts: 1, approvals: ['sign'] });
  assert.equal(canonicalize(w.node.broadcasts[0].content), canonicalize(preview.signedContent));
  // The planner takes no caller plan: a forged anchorPlan beside a valid CREATE gives the projection of the call without it.
  const relayOrigin = 'https://node-wallet.invalid', transactionTransport = createDevnetAgreementWalletTransport(w.session.transport.profile(relayOrigin), { relayOrigin });
  const input = { request: create, transaction: create.params[0], address: SENDER, binding: await w.session.transport.observeBinding(), fee: { networkFee: 1, rpcFee: 0 },
    postFork: true, chainNonce: 1, transactionTransport, relayOrigin, scopedPaidWrite: true };
  const anchorPlan = { nonce: 7, transaction: { content: { ...create.params[0].transaction.content, to: 'stor-' + '0'.repeat(40), nonce: 7 } } };
  assert.deepEqual(await projectPaidWrite({ ...input, anchorPlan }), await projectPaidWrite(input));
  const control = await approvingControl(t);
  assert.equal((await control.session.wallet.request(await agreementRequest(control))).success, true);
  assert.deepEqual(control.approvals, ['sign', 'sendTransaction']);
});

test('a params-only approval refuses before a native signature or execute call', async t => {
  const w = await paidWorld(t);
  const request = w.request(), preview = await w.session.preparePaidWrite(request, FEE), before = marks(w);
  const partials = [['the params', request.params], ['the transaction', request.params[0]], ['a params digest', sha256Hex(canonicalize(request.params))],
    ['the content member alone', preview.content.content], ['the fee ceiling alone', FEE]];
  for (const [name, partial] of partials) {
    await assert.rejects(w.session.authorizePaidWrite(preview.prepared, partial), hasCode('paid_approval_mismatch'), name);
    assert.equal((await sendInPass(w, w.session.wallet, request, { paidApproval: partial })).error?.code, 'paid_approval_required', name);
  }
  assert.deepEqual({ ...marks(w), approvals: w.approvals }, { ...before, approvals: [] });
});

test('an approval handle from another session or wallet view refuses before a key call', async t => {
  const files = keystoreDir(t), w = await paidWorld(t, files.file()), v = await keystoreWorld(t, files.file());
  await v.build();
  const request = w.request(), selected = w.session.walletFactory({ anchorJournal: w.journal }), second = w.session.walletFactory({ anchorJournal: w.journal });
  const foreign = await permitFor(v.session.wallet, request), own = await selected.preparePaidWrite(request, FEE), before = marks(w);
  await assert.rejects(w.session.authorizePaidWrite(foreign.prepared, foreign.content), hasCode('paid_approval_mismatch'), 'another session\'s handle');
  assert.equal((await sendInPass(w, w.session.wallet, request, { paidApproval: foreign.permit })).error?.code, 'paid_approval_required', 'another session\'s permit');
  for (const view of [w.session.wallet, second]) await assert.rejects(view.authorizePaidWrite(own.prepared, own.content), hasCode('paid_approval_mismatch'), 'another view\'s handle');
  const permit = await selected.authorizePaidWrite(own.prepared, own.content);
  for (const view of [w.session.wallet, second]) assert.equal((await sendInPass(w, view, request, { paidApproval: permit })).error?.code, 'paid_approval_mismatch', 'another view\'s permit');
  assert.deepEqual({ ...marks(w), other: v.effects().length + v.node.broadcasts.length }, { ...before, other: 0 });
  // The permit refused on the other views is still good once on its own.
  assert.equal((await sendInPass(w, selected, request, { paidApproval: permit })).success, true);
});

test('each changed native or CREATE approval field refuses with zero inner signatures and zero execute calls', async t => {
  const w = await paidWorld(t);
  const native = w.request(), authorized = [];
  for (const [name, request] of [['native', native], ['CREATE', await agreementRequest(w)]]) {
    const preview = await w.session.preparePaidWrite(request, FEE), before = marks(w), removed = { ...preview.content };
    delete removed.purpose;
    const changes = [...leafPaths(preview.content).map(path => [path.join('.'), changedLeaf(preview.content, path)]), ['an added member', { ...preview.content, extra: 1 }],
      ['an added content member', { ...preview.content, content: { ...preview.content.content, extra: 1 } }], ['a removed member', removed]];
    assert.ok(changes.length > 30, `${name}: ${changes.length} changes`);
    for (const [field, changed] of changes) await assert.rejects(w.session.authorizePaidWrite(preview.prepared, changed), hasCode('paid_approval_mismatch'), `${name} ${field}`);
    assert.deepEqual(marks(w), before, name);
    // Still prepared: its own content authorizes it.
    authorized.push(await w.session.authorizePaidWrite(preview.prepared, preview.content));
  }
  assert.equal((await sendInPass(w, w.session.wallet, native, { paidApproval: authorized[0] })).success, true);
  assert.deepEqual(w.approvals, ['sign'], 'only the Agreement\'s own signature asked the host');
  // A spelling that differs only by Unicode normalization is other content.
  const { view } = standInApproval({ memo: 'café' }, () => assert.fail('nothing is sent'));
  const preview = await view.preparePaidWrite(standInRequest(), FEE), decomposed = structuredClone(preview.content);
  decomposed.content.memo = 'café';
  await assert.rejects(view.authorizePaidWrite(preview.prepared, decomposed), hasCode('paid_approval_mismatch'));
  assert.equal(typeof await view.authorizePaidWrite(preview.prepared, preview.content), 'object');
});

/** The scripted node reports this network fee from now on. */
const changeFee = (node, networkFee) => { node.intercept = row => (messageOf(row) === 'getNetworkParameters' ? Response.json(ok({ networkFee, rpcFee: 0, additionalFee: 0 })) : null); };
/** [key calls inside the SDK's sign, effects, broadcasts]. */
const countsOf = w => [w.counts.inSign, w.node.calls.filter(row => row.body?.method === 'execute').map(row => row.body.params[0].extra), w.node.broadcasts.length];
const NONE = [0, [], 0], ONE_SEND = [1, ['confirmTx', 'broadcastTx'], 1];

test('a failed recheck spends the preview handle even though no permit was issued', async t => {
  const w = await paidWorld(t), view = w.session.wallet;
  const { prepared, content } = await view.preparePaidWrite(w.request(), FEE);
  changeFee(w.node, 2);
  await assert.rejects(view.authorizePaidWrite(prepared, content), hasCode('paid_approval_stale'));
  w.node.intercept = null;
  await assert.rejects(view.authorizePaidWrite(prepared, content), hasCode('paid_approval_used'));
});

test('native approval returns a permit only if writes stay enabled through the recheck', async t => {
  for (const stopAt of ['approval', 'recheck', 'never']) {
    let stopped = false, reads = 0;
    const isStopped = () => stopped;
    const w = await previewWorld(t, { stopped: isStopped });
    const started = deferred(), release = deferred(), asked = [];
    w.node.intercept = row => {
      if (messageOf(row) !== 'getNetworkInfo' || ++reads !== 2) return null;
      started.resolve();
      return release.promise;
    };
    const authorize = createPaidSendAuthorizer({ stopped: isStopped, approval: preview => {
      asked.push(preview.content.debit.networkFeeDem);
      if (stopAt === 'approval') stopped = true;
      return true;
    } });
    const view = w.session.wallet, request = w.request();
    const pending = authorize(view, request, FEE);
    if (stopAt !== 'approval') {
      await Promise.race([started.promise, pending]);
      if (stopAt === 'recheck') stopped = true;
    }
    release.resolve(Response.json(networkInfo(w.node)));
    if (stopAt === 'never') {
      const permit = await pending;
      assert.equal(reads, 3);
      const sent = await sendInPass(w, view, request, { paidApproval: permit });
      assert.equal(sent.success, true, JSON.stringify(sent));
      assert.deepEqual(countsOf(w), ONE_SEND);
    } else {
      await assert.rejects(pending, hasCode('writes_stopped'));
      assert.equal(reads, stopAt === 'approval' ? 1 : 3);
      assert.deepEqual(marks(w), { keys: 0, signed: 0, effects: 0, broadcasts: 0 });
    }
    assert.deepEqual(asked, ['1']);
  }
});

test('an answer given before ten new blocks sends once at the height of the key call', async t => {
  for (const create of [false, true]) {
    const w = await paidWorld(t), view = w.session.wallet, request = create ? await agreementRequest(w) : w.request(), asked = [];
    const authorize = createPaidSendAuthorizer({ stopped: () => false, approval: preview => { asked.push(preview); w.node.head = 11; return true; } });
    const permit = await authorize(view, request, FEE);
    w.node.head = 12;
    const sent = await sendInPass(w, view, request, { paidApproval: permit });
    assert.equal(sent.success, true, JSON.stringify(sent));
    assert.equal(asked.length, 1);
    assert.equal('referenceBlock' in asked[0].content, false);
    assert.deepEqual([countsOf(w), w.node.broadcasts[0].content.reference_block], [ONE_SEND, 12]);
  }
});

test('a height that is too old at the key call is read again once and then refused', async t => {
  const rows = [
    ['room 1, one block between the reads', false, count => (count === 1 ? 1 : 0), { sent: 11, reads: 4 }], ['room 1, a block after every read', false, () => 1, { reads: 4 }],
    ['room 10, five behind', true, count => (count === 1 ? 5 : 0), { sent: 10, reads: 2 }], ['room 10, six behind', true, count => (count === 1 ? 6 : 0), { sent: 16, reads: 4 }],
  ];
  for (const create of [false, true]) for (const [name, room10, blocks, expected] of rows) {
    const w = await paidWorld(t);
    Object.assign(w.node, { version: '1.0.0-rc.33', room10, head: 10 });
    const request = create ? await agreementRequest(w) : w.request(), { permit } = await permitFor(w.session.wallet, request), before = w.node.headReads;
    w.node.afterHeadRead = count => { w.node.head += blocks(count - before); };
    const answer = await sendInPass(w, w.session.wallet, request, { paidApproval: permit });
    assert.equal(w.node.headReads - before, expected.reads, name);
    if (expected.sent === undefined) assert.deepEqual([answer.error?.code, countsOf(w)], ['paid_approval_height', NONE], name);
    else assert.deepEqual([answer.success, countsOf(w), w.node.broadcasts[0]?.content.reference_block], [true, ONE_SEND, expected.sent], `${name}: ${JSON.stringify(answer)}`);
  }
});

test('the height rule read before the permit applies when room 10 became active during approval', async t => {
  const w = await paidWorld(t), view = w.session.wallet, request = w.request();
  Object.assign(w.node, { version: '1.0.0-rc.33', room10: false, head: 10 });
  const preview = await view.preparePaidWrite(request, FEE);
  w.node.room10 = true;
  const permit = await view.authorizePaidWrite(preview.prepared, preview.content), before = w.node.headReads;
  w.node.afterHeadRead = count => { if (count === before + 1) w.node.head += 5; };
  const answer = await sendInPass(w, view, request, { paidApproval: permit });
  assert.deepEqual([answer.success, countsOf(w), w.node.headReads - before, w.node.broadcasts[0]?.content.reference_block], [true, ONE_SEND, 2, 10]);
});

test('a changed fee asks again also when a new block came with it', async t => {
  const w = await paidWorld(t), asked = [];
  const authorize = createPaidSendAuthorizer({ stopped: () => false, approval: preview => {
    asked.push(preview.content.debit.networkFeeDem);
    changeFee(w.node, 2); w.node.head += 1;
    return asked.length === 1;
  } });
  await assert.rejects(authorize(w.session.wallet, w.request(), FEE), hasCode('paid_send_declined'));
  assert.deepEqual([asked, countsOf(w)], [['1', '2'], NONE]);
  // Nonce and fork change in the node's answers, the binding in the source's own observation.
  for (const [name, change] of [['the nonce', node => { node.nonce = 4; }], ['the fork', preFork]]) for (const create of [false, true]) {
    const v = await paidWorld(t), request = create ? await agreementRequest(v) : v.request(), { prepared, content } = await v.session.preparePaidWrite(request, FEE);
    change(v.node); v.node.head += 1;
    await assert.rejects(v.session.authorizePaidWrite(prepared, content), hasCode('paid_approval_stale'), `${name}, CREATE ${create}`);
    assert.deepEqual(countsOf(v), NONE, name);
  }
  const { view, answers } = standInApproval({ amountOs: '1' }, () => assert.fail('nothing is sent'));
  const { prepared, content } = await view.preparePaidWrite(standInRequest(), FEE);
  answers.binding = { connectionId: 'TEST-other-connection' };
  await assert.rejects(view.authorizePaidWrite(prepared, content), hasCode('paid_approval_stale'), 'the binding');
});

test('a declined refresh or a second changed fee stops without signing or sending', async t => {
  for (const decline of [true, false]) {
    const w = await paidWorld(t);
    const asked = [];
    const authorize = createPaidSendAuthorizer({ stopped: () => false, approval: preview => {
      asked.push(preview.content.debit.networkFeeDem);
      changeFee(w.node, asked.length + 1);
      return !decline || asked.length === 1;
    } });
    await assert.rejects(authorize(w.session.wallet, w.request(), FEE), hasCode(decline ? 'paid_send_declined' : 'paid_approval_stale'));
    assert.deepEqual([asked, countsOf(w)], [['1', '2'], NONE]);
  }
});

test('an answer ends exactly at its time limit on either clock', async t => {
  const HOUR = 60 * 60 * 1000, rows = [
    ['one millisecond left on both', PAID_APPROVAL_MS - 1, PAID_APPROVAL_MS - 1, false], ['the wall clock at the end', PAID_APPROVAL_MS, 0, true], ['the steady clock at the end', 0, PAID_APPROVAL_MS, true],
    ['the wall clock set back', -HOUR, PAID_APPROVAL_MS, true], ['the wall clock set back in time', -HOUR, 1, false], ['a machine that slept', PAID_APPROVAL_MS, 1, true],
    ['a wall clock without a number', NaN, 1, true], ['a steady clock without a number', 1, undefined, true], ['a wall clock with a text', '1', 1, true],
  ];
  for (const [name, wall, steady, ended] of rows) {
    const at = { now: T0, steady: 1000 }, clock = { now: () => at.now, monotonicNow: () => at.steady };
    const pass = () => { at.now = typeof wall === 'number' ? T0 + wall : wall; at.steady = steady === undefined ? undefined : 1000 + steady; };
    const { view } = standInApproval({ amountOs: '1' }, () => assert.fail('nothing is sent'), clock), { prepared, content, expiresAt } = await view.preparePaidWrite(standInRequest(), FEE);
    assert.equal(expiresAt, T0 + PAID_APPROVAL_MS);
    pass();
    if (ended) await assert.rejects(view.authorizePaidWrite(prepared, content), hasCode('paid_approval_expired'), name);
    else assert.equal(typeof await view.authorizePaidWrite(prepared, content), 'object', name);
  }
  assert.equal(startApprovalTimer({ now: () => T0 }).expired(), false, 'the steady clock has a default');
  // The time ends while the recheck reads, before the request, and during the last read before the key.
  for (const create of [false, true]) for (const endsAt of ['the recheck', 'the request', 'the last read', 'never']) {
    let steady = 0;
    const w = await paidWorld(t), end = () => { steady = PAID_APPROVAL_MS; };
    w.clock.monotonicNow = () => steady;
    const request = create ? await agreementRequest(w) : w.request(), { prepared, content } = await w.session.preparePaidWrite(request, FEE);
    if (endsAt === 'the recheck') {
      w.node.intercept = row => { if (messageOf(row) === 'getNetworkInfo') end(); return null; };
      await assert.rejects(w.session.authorizePaidWrite(prepared, content), hasCode('paid_approval_expired'));
    } else {
      const permit = await w.session.authorizePaidWrite(prepared, content), before = w.node.headReads;
      if (endsAt === 'the request') end();
      if (endsAt === 'the last read') w.node.afterHeadRead = count => { if (count === before + 2) end(); };
      const answer = await sendInPass(w, w.session.wallet, request, { paidApproval: permit });
      if (endsAt === 'never') { assert.deepEqual([answer.success, countsOf(w)], [true, ONE_SEND]); continue; }
      assert.deepEqual([answer.error?.code, w.node.headReads - before], ['paid_approval_expired', endsAt === 'the request' ? 0 : 2], endsAt);
    }
    assert.deepEqual(countsOf(w), NONE, endsAt);
  }
});

test('a node with an unknown height rule gets no preview and no permit', async t => {
  const w = await paidWorld(t), request = w.request(), long = 'x'.repeat(10_000);
  const refused = shown => error => { assert.deepEqual([error.code, error.message], ['node_window_unknown', `this wallet does not know the block height rule of node version ${shown}, nothing was signed`]); return true; };
  for (const [version, shown] of [['1.0.0-rc.34', '"1.0.0-rc.34"'], [undefined, 'no readable version'], [long, `"${'x'.repeat(64)}"`], ['\u001b[2J\u202e"', '"?[2J?\\""']]) {
    w.node.version = version;
    await assert.rejects(w.session.preparePaidWrite(request, FEE), refused(shown));
  }
  w.node.version = '0.9.8';
  const { prepared, content } = await w.session.preparePaidWrite(request, FEE);
  w.node.version = '1.0.0-rc.34';
  await assert.rejects(w.session.authorizePaidWrite(prepared, content), refused('"1.0.0-rc.34"'));
  assert.deepEqual(countsOf(w), NONE);
});

test('an ordinary payment is signed on the clean rc.35 build and refused before any signature on another one', async t => {
  const commit = '6efbaae1d337adc89009955b59585dc25bee568a', build = { commit, dirty: false };
  const world = async fields => {
    const w = await paidWorld(t);
    Object.assign(w.node, { version: '1.0.0-rc.35', room10: true, head: 10 });
    w.node.intercept = row => {
      if (messageOf(row) !== 'getNetworkInfo') return null;
      const info = networkInfo(w.node);
      // `fields` is all the node says beside its version: a case without `commit` must not get the reviewed one from the fixture.
      info.response.nodeVersion = { version: w.node.version, ...fields };
      return Response.json(info);
    };
    return w;
  };
  const w = await world(build), request = w.request(), { permit } = await permitFor(w.session.wallet, request);
  const sent = await sendInPass(w, w.session.wallet, request, { paidApproval: permit });
  assert.deepEqual([sent.success, countsOf(w), w.node.broadcasts[0]?.content.reference_block], [true, ONE_SEND, 10], JSON.stringify(sent));
  for (const fields of [{ ...build, commit: 'e2523ed9a5298ee029936853de2e8e9d44994301' }, { ...build, dirty: true }, { dirty: false }]) {
    const other = await world(fields);
    await assert.rejects(other.session.preparePaidWrite(other.request(), FEE), hasCode('node_window_unknown'), JSON.stringify(fields));
    assert.deepEqual([countsOf(other), marks(other)], [NONE, { keys: 0, signed: 0, effects: 0, broadcasts: 0 }]);
  }
});

test('one permit makes one key call even when the library asks twice', async t => {
  const { Demos } = await loadNodeDemos(), sign = Demos.prototype.sign;
  for (const create of [false, true]) {
    const w = await paidWorld(t), request = create ? await agreementRequest(w) : w.request(), { permit } = await permitFor(w.session.wallet, request);
    const twice = t.mock.method(Demos.prototype, 'sign', async function signsTwice(...args) {
      const signed = await Reflect.apply(sign, this, args);
      await this.crypto.sign('ed25519', new TextEncoder().encode(signed.hash));
      return signed;
    });
    const refused = await sendInPass(w, w.session.wallet, request, { paidApproval: permit });
    twice.mock.restore();
    assert.deepEqual([refused.error?.code, countsOf(w)], ['paid_approval_used', [1, [], 0]]);
  }
});

test('a second try happens only when the first one made no signature', async t => {
  const { Demos } = await loadNodeDemos(), sign = Demos.prototype.sign;
  const rows = [
    ['the first height was too old', { tries: 2, counts: ONE_SEND }], ['the answer of the key call was lost', { tries: 1, code: 'sdk_error', counts: [1, [], 0], error: () => new Error('TEST-lost') }],
    ['the library gives the same code after the key call', { tries: 1, code: 'paid_approval_height', counts: [1, [], 0], error: () => new EmbeddedWalletError('paid_approval_height', 'TEST') }],
    ['the confirmation was refused', { tries: 1, code: 'confirm_rejected', counts: [1, ['confirmTx'], 0] }],
  ];
  for (const create of [false, true]) for (const [name, { tries, code, counts, error }] of rows) {
    const w = await paidWorld(t), request = create ? await agreementRequest(w) : w.request(), { permit } = await permitFor(w.session.wallet, request), before = w.node.headReads;
    if (tries === 2) w.node.afterHeadRead = count => { if (count === before + 1) w.node.head += 1; };
    if (code === 'confirm_rejected') w.node.mode = 'confirm-refuse';
    const spy = t.mock.method(Demos.prototype, 'sign', async function signs(...args) { const signed = await Reflect.apply(sign, this, args); if (error) throw error(); return signed; });
    const answer = await sendInPass(w, w.session.wallet, request, { paidApproval: permit }), calls = spy.mock.callCount();
    spy.mock.restore();
    assert.deepEqual([answer.error?.code, calls, countsOf(w)], [code, tries, counts], `${name}: ${JSON.stringify(answer)}`);
  }
});

test("the height is compared with the library's own source, never with the reported one", async t => {
  // The node reads from the library's height read to the confirmation. A wallet without paid approvals makes the same ones but the gate's one height read.
  const readsToConfirm = calls => {
    const from = calls.findIndex(row => messageOf(row) === 'getLastBlockNumber'), names = calls.slice(from, calls.findIndex(row => row.body?.params?.[0]?.extra === 'confirmTx')).map(messageOf);
    return ['getLastBlockNumber', 'getNetworkInfo'].map(name => names.filter(read => read === name).length);
  };
  const control = await approvingControl(t);
  assert.equal((await control.send()).success, true);
  const [heights, infos] = readsToConfirm(control.node.calls);
  for (const [version, room10] of [['0.9.8', null], ['1.0.0-rc.33', false], ['1.0.0-rc.33', true]]) {
    for (const reportedHeight of [4, 6, 5000]) {
      const w = await paidWorld(t), request = w.request();
      Object.assign(w.node, { version, room10, reportedHeight, head: 5 });
      const { permit } = await permitFor(w.session.wallet, request), before = w.node.calls.length;
      const sent = await sendInPass(w, w.session.wallet, request, { paidApproval: permit });
      assert.deepEqual([sent.success, countsOf(w), w.node.broadcasts[0]?.content.reference_block], [true, ONE_SEND, 5], JSON.stringify(sent));
      assert.deepEqual([heights, readsToConfirm(w.node.calls.slice(before))], [1, [2, infos]]);
    }
    // A reported height that agrees with the old signed one does not help it.
    const w = await paidWorld(t), request = w.request();
    Object.assign(w.node, { version, room10, head: 5 });
    const { permit } = await permitFor(w.session.wallet, request);
    w.node.afterHeadRead = () => { w.node.reportedHeight = w.node.head; w.node.head += 6; };
    assert.deepEqual([(await sendInPass(w, w.session.wallet, request, { paidApproval: permit })).error?.code, countsOf(w)], ['paid_approval_height', NONE]);
  }
});

test('a height read failure after permit issuance keeps its dispatch stage and original cause without signing', async t => {
  const w = await paidWorld(t);
  const request = w.request(), { permit } = await permitFor(w.session.wallet, request);
  const timeout = new Error('height read timed out');
  w.node.intercept = row => {
    if (messageOf(row) === 'getLastBlockNumber') throw timeout;
    return null;
  };
  const result = await sendInPass(w, w.session.wallet, request, { paidApproval: permit });
  assert.equal(result.error?.code, 'sdk_error');
  assert.doesNotMatch(JSON.stringify(result), /height read timed out/);
  const chain = causeChain(w.session.internalCauseOf(result));
  assert.equal(chain.find(error => error.code === 'node_wallet_rpc_failed')?.stage, 'dispatched_no_ack');
  assert.ok(chain.includes(timeout));
  assert.deepEqual([w.counts.inSign, w.effects(), w.node.broadcasts.length], [0, [], 0]);
});

test('a changed binding fee fork or nonce after preview refuses before the inner signature', async t => {
  const w = await paidWorld(t);
  const answer = response => new Response(JSON.stringify(ok(response)), { headers: { 'content-type': 'application/json' } });
  const changes = [
    ['the binding', 'paid_approval_mismatch', () => changeNextBinding(t, binding => ({ ...binding, connectionId: 'TEST-other-connection' }))],
    ['the fee', 'paid_approval_mismatch', () => { w.node.intercept = row => (messageOf(row) === 'getNetworkParameters' ? answer({ networkFee: 2, rpcFee: 0, additionalFee: 0 }) : null); }],
    ['the denomination fork', 'os_denomination_required', () => preFork(w.node)],
    ['the nonce', 'stale_plan', () => { w.node.nonce = 4; }],
  ];
  for (const [name, code, change] of changes) {
    const request = w.request(), { permit } = await permitFor(w.session.wallet, request);
    change();
    const refused = await sendInPass(w, w.session.wallet, request, { paidApproval: permit });
    Object.assign(w.node, { intercept: null, nonce: 0 });
    assert.equal(refused.error?.code, code, `${name}: ${JSON.stringify(refused)}`);
    assert.deepEqual({ signed: w.counts.inSign, effects: w.effects().length, approvals: w.approvals }, { signed: 0, effects: 0, approvals: [] }, name);
  }
});

test('an unsupported request member at preview or entry refuses before any key call', async t => {
  const w = await paidWorld(t);
  const create = await agreementRequest(w), decomposed = structuredClone(create), before = marks(w);
  decomposed.params[0].transaction.content.data[1].programName += 'é';
  await assert.rejects(w.session.preparePaidWrite(decomposed, FEE), hasCode('invalid_params'), 'a CREATE request with a non-NFC string');
  await assert.rejects(w.session.preparePaidWrite({ ...w.request(), note: undefined }, FEE), hasCode('invalid_params'), 'an own undefined member at preview');
  const request = w.request(), { permit } = await permitFor(w.session.wallet, request);
  request.note = undefined;
  assert.equal((await sendInPass(w, w.session.wallet, request, { paidApproval: permit })).error?.code, 'invalid_params', 'an own undefined member at entry');
  assert.deepEqual(marks(w), before);
  delete request.note;
  assert.equal((await sendInPass(w, w.session.wallet, request, { paidApproval: permit })).success, true);
  assert.equal((await sendInPass(w, w.session.wallet, request, { paidApproval: permit })).error?.code, 'paid_approval_used');
  assert.equal(w.node.broadcasts.length, 1);
});

test('a consumed permit cannot approve a retry concurrent request or second wallet view', async t => {
  const w = await paidWorld(t);
  const request = w.request(), selected = w.session.walletFactory({ anchorJournal: w.journal }), { prepared, content, permit } = await permitFor(w.session.wallet, request);
  await assert.rejects(w.session.authorizePaidWrite(prepared, content), hasCode('paid_approval_used'), 'a second authorization before any request');
  // A request nested inside the entered one, and a concurrent one, cannot borrow its permit.
  let nested;
  w.node.intercept = row => { if (!nested && messageOf(row) === 'getNetworkParameters') nested = w.session.wallet.request(request, { paidApproval: permit }); return null; };
  const [first, concurrent] = await inPlainPass(w, () => Promise.all([w.session.wallet.request(request, { paidApproval: permit }), w.session.wallet.request(request, { paidApproval: permit })]));
  w.node.intercept = null;
  assert.equal(first.success, true, JSON.stringify(first));
  assert.deepEqual([concurrent.error?.code, (await nested).error?.code], ['paid_approval_used', 'paid_approval_used']);
  const after = marks(w);
  for (const view of [w.session.wallet, selected]) assert.equal((await sendInPass(w, view, request, { paidApproval: permit })).error?.code, 'paid_approval_used');
  await assert.rejects(w.session.authorizePaidWrite(prepared, content), hasCode('paid_approval_used'), 'a second authorization after a completed request');
  assert.deepEqual(marks(w), { ...after, broadcasts: 1 });
  // An entered request that fails before the approval callback (after the source authentication) still spends its permit.
  const f = await paidWorld(t);
  const failures = [['an unanswered fee read', row => { if (messageOf(row) === 'getNetworkParameters') throw new Error('TEST-read-timeout'); return null; }],
    ['missing fork information', row => (messageOf(row) === 'getNetworkInfo' ? new Response(JSON.stringify(ok(null)), { headers: { 'content-type': 'application/json' } }) : null)],
    ['a refused nonce read', row => (messageOf(row) === 'getAddressNonce' ? new Response('TEST-unavailable', { status: 503 }) : null)]];
  for (const [name, failure] of failures) {
    const failedRequest = f.request(), entered = await permitFor(f.session.wallet, failedRequest);
    f.node.intercept = failure;
    const failed = await sendInPass(f, f.session.wallet, failedRequest, { paidApproval: entered.permit });
    f.node.intercept = null;
    assert.equal(failed.success, false, name);
    assert.equal(failed.data?.hash, undefined, name);
    assert.equal(f.node.broadcasts.length, 0, name);
    const spent = marks(f);
    assert.deepEqual({ signed: spent.signed, effects: spent.effects }, { signed: 0, effects: 0 }, name);
    assert.equal((await sendInPass(f, f.session.wallet, failedRequest, { paidApproval: entered.permit })).error?.code, 'paid_approval_used', name);
    await assert.rejects(f.session.authorizePaidWrite(entered.prepared, entered.content), hasCode('paid_approval_used'), `${name}: a second authorization`);
    assert.deepEqual(marks(f), spent, `${name}: the retry made no key call or execute call`);
  }
});

test('the signer refuses a changed finalized field after the approval callback with zero inner signatures', async t => {
  const w = await paidWorld(t);
  const { Demos } = await loadNodeDemos(), request = w.request(), { permit } = await permitFor(w.session.wallet, request);
  // Demos finalizes another time; its hash and signed message stay self-consistent and the debit is unchanged, so only the approved-content equality sees it.
  const sign = Demos.prototype.sign;
  t.mock.method(Demos.prototype, 'sign', function laterTime(transaction, options) { transaction.content.timestamp = T0 + 1; return Reflect.apply(sign, this, [transaction, options]); });
  const refused = await sendInPass(w, w.session.wallet, request, { paidApproval: permit });
  assert.equal(refused.error?.code, 'paid_approval_mismatch', JSON.stringify(refused));
  assert.deepEqual({ signed: w.counts.inSign, effects: w.effects().length, approvals: w.approvals }, { signed: 0, effects: 0, approvals: [] });
});

test('a second approval callback in one request refuses before another inner signature', async () => {
  const callback = { method: 'sendTransaction', address: SENDER, purpose: 'TEST-purpose', content: { amountOs: '1', networkBinding: { connectionId: 'TEST-connection' } } }, signatures = [];
  const { view } = standInApproval(callback.content, async approval => {
    for (let call = 0; call < 2; call += 1) {
      try { approval.approvalCheck(callback); } catch (error) { return { refused: error.code, signatures: signatures.length }; }
      signatures.push(approval.paidSigning.checkContent(STAND_IN_SIGNED, { totalDebitOs: '1', feeDebitOs: '1' }, 1));
    }
    return { refused: null };
  });
  const request = standInRequest(), preview = await view.preparePaidWrite(request, FEE);
  const permit = await view.authorizePaidWrite(preview.prepared, preview.content);
  assert.deepEqual(await view.request(request, { paidApproval: permit }), { refused: 'paid_approval_used', signatures: 1 });
  assert.deepEqual(signatures, [{ totalDebitOs: '1', feeDebitOs: '1', requiredCeilingOs: FEE.feeCeilingOs }]);
});

test('a spent permit is lost on close and cannot authorize a new session', async t => {
  const file = keystoreDir(t).file(), w = await paidWorld(t, file);
  const request = w.request(), { prepared, content, permit } = await permitFor(w.session.wallet, request);
  assert.equal((await sendInPass(w, w.session.wallet, request, { paidApproval: permit })).success, true);
  await w.close();
  const reopened = await keystoreWorld(t, file);
  await reopened.build();
  const keys = w.counts.inner;
  assert.equal((await sendInPass(reopened, reopened.session.wallet, request, { paidApproval: permit })).error?.code, 'paid_approval_required');
  await assert.rejects(reopened.session.authorizePaidWrite(prepared, content), hasCode('paid_approval_mismatch'));
  assert.deepEqual({ keys: w.counts.inner, effects: reopened.effects().length }, { keys, effects: 0 });
});

test('a changed callback-only binding field refuses before an inner transaction signature or execute call', async t => {
  const w = await paidWorld(t);
  const request = w.request(), { signedContent, permit } = await permitFor(w.session.wallet, request);
  assert.equal(JSON.stringify(signedContent).includes('transportAuthority'), false, 'Demos does not sign the binding');
  changeNextBinding(t, binding => ({ ...binding, transportAuthority: 'TEST-other-authority' }));
  const refused = await sendInPass(w, w.session.wallet, request, { paidApproval: permit });
  assert.equal(refused.error?.code, 'paid_approval_mismatch', JSON.stringify(refused));
  assert.deepEqual({ signed: w.counts.inSign, effects: w.effects().length, approvals: w.approvals }, { signed: 0, effects: 0, approvals: [] });
});

test('a paid write whose broadcast acknowledgement is lost spends its permit and is not sent again', async t => {
  const w = await paidWorld(t);
  const request = w.request(), { permit } = await permitFor(w.session.wallet, request);
  w.node.mode = 'drop';
  const lost = await sendInPass(w, w.session.wallet, request, { paidApproval: permit });
  w.node.mode = 'accept';
  assert.equal(lost.success, false, JSON.stringify(lost));
  const sent = marks(w);
  assert.deepEqual({ signed: sent.signed, broadcasts: sent.broadcasts }, { signed: 1, broadcasts: 1 });
  assert.equal((await sendInPass(w, w.session.wallet, request, { paidApproval: permit })).error?.code, 'paid_approval_used');
  // A new approval starts from a preview, which refuses while the issued transfer is unread.
  await assert.rejects(w.session.preparePaidWrite(w.request(), FEE), hasCode('outcome_unknown'));
  assert.deepEqual(marks(w), sent);
  const { hash } = w.node.broadcasts[0];
  const observed = await w.session.transport.binding({ phase: 'readback', address: SENDER, hash });
  assert.equal(observed.disposition, 'included');
  assert.deepEqual(w.effects(), ['confirmTx', 'broadcastTx']);
  assert.equal(w.node.broadcasts.length, 1);
});

test('a payment request that carries its own limit refuses a preview at another limit, a permit made for a copy of it, and a fee above it', async t => {
  const limit = '2000000000', full = { feeCeilingOs: '18000000000' };
  for (const networkFee of [1, 2]) {
    const w = await previewWorld(t), request = w.request(), { wallet } = w.session;
    w.node.intercept = row => (row.body?.params?.[0]?.message === 'getNetworkParameters'
      ? new Response(JSON.stringify(ok({ networkFee, rpcFee: 0, additionalFee: 0 })), { headers: { 'content-type': 'application/json' } }) : null);
    bindRequestFeeCeiling(request, limit);
    const signed = w.counts.inSign;
    await assert.rejects(wallet.preparePaidWrite(request, full), hasCode('paid_approval_mismatch'));
    const copy = structuredClone(request), loose = await wallet.preparePaidWrite(copy, full);
    const permit = await wallet.authorizePaidWrite(loose.prepared, loose.content);
    assert.equal((await inPlainPass(w, () => wallet.request(request, { paidApproval: permit }), full.feeCeilingOs)).error?.code, 'paid_approval_mismatch');
    const preview = await wallet.preparePaidWrite(request, { feeCeilingOs: limit });
    const paidApproval = await wallet.authorizePaidWrite(preview.prepared, preview.content);
    assert.equal(w.counts.inSign, signed);
    const answer = await inPlainPass(w, () => wallet.request(request, { paidApproval }), limit);
    if (networkFee === 1) assert.equal(answer.success, true, JSON.stringify(answer));
    else assert.equal(answer.error?.code, 'write-fee-cap');
    assert.equal(w.counts.inSign - signed, networkFee === 1 ? 1 : 0);
    assert.equal(w.node.broadcasts.length, networkFee === 1 ? 1 : 0);
  }
});

test('higher and lower valid pass ceilings than the prepared ceiling refuse before an inner transaction signature', async t => {
  const w = await paidWorld(t), prepared = { feeCeilingOs: '30000000000' };
  for (const passCeiling of ['40000000000', '20000000000']) {
    const request = w.request(), { content, permit } = await permitFor(w.session.wallet, request, prepared);
    assert.ok(BigInt(content.content.debit.totalOs) <= 20000000000n, 'the finalized fee is below both pass ceilings');
    const refused = await sendInPass(w, w.session.wallet, request, { paidApproval: permit }, passCeiling);
    assert.equal(refused.error?.code, 'paid_approval_mismatch', `${passCeiling}: ${JSON.stringify(refused)}`);
    assert.deepEqual({ signed: w.counts.inSign, effects: w.effects().length }, { signed: 0, effects: 0 }, passCeiling);
  }
  const request = w.request(), { permit } = await permitFor(w.session.wallet, request, prepared);
  assert.equal((await sendInPass(w, w.session.wallet, request, { paidApproval: permit }, prepared.feeCeilingOs)).success, true);
});

test('signature domain changing between permit and request refuses paid_approval_mismatch with zero signatures', async t => {
  const inactiveDomain = () => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } }, chainId: 1, nodeVersion: { version: '0.9.8' } });
  const activeDomain = chainId => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } }, chainId, nodeVersion: { version: '0.9.8' } });
  const transitions = [
    ['inactive to active', inactiveDomain(), activeDomain(7)],
    ['active chainId 7 to chainId 8', activeDomain(7), activeDomain(8)],
  ];
  for (const [label, beforeInfo, afterInfo] of transitions) {
    for (const kind of ['native', 'create']) {
      const w = await paidWorld(t);
      let currentInfo = beforeInfo;
      w.node.intercept = row => (row.body?.params?.[0]?.message === 'getNetworkInfo'
        ? new Response(JSON.stringify(ok(currentInfo)), { headers: { 'content-type': 'application/json' } }) : null);
      const request = kind === 'create' ? await agreementRequest(w) : w.request();
      const { permit } = await permitFor(w.session.wallet, request);
      currentInfo = afterInfo;
      const refused = await sendInPass(w, w.session.wallet, request, { paidApproval: permit });
      assert.equal(refused.success, false, `${kind} (${label}): ${JSON.stringify(refused)}`);
      assert.equal(refused.error?.code, 'paid_approval_mismatch', `${kind} (${label}): ${JSON.stringify(refused)}`);
      assert.equal(w.counts.inSign, 0, `${kind} (${label}): 0 signatures`);
      assert.equal(w.effects().length, 0, `${kind} (${label}): 0 execute calls`);
      assert.equal(w.node.broadcasts.length, 0, `${kind} (${label}): 0 broadcasts`);
      assert.equal((await sendInPass(w, w.session.wallet, request, { paidApproval: permit })).error?.code, 'paid_approval_used', `${kind} (${label}): permit spent`);
    }
  }
});

test('bridge permit path retires the handoff when the signature domain changed or cannot be read at the request', async t => {
  const inactiveDomain = () => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } }, chainId: 1, nodeVersion: { version: '0.9.8' } });
  const activeDomain = chainId => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } }, chainId, nodeVersion: { version: '0.9.8' } });
  const malformedDomain = () => ({ forks: { osDenomination: { activated: true } }, chainId: 1, nodeVersion: { version: '0.9.8' } });
  const cases = [
    ['changed domain closes handoff via paid_approval_mismatch', activeDomain(7), 'paid_approval_mismatch', 'denied-unsigned'],
    ['unreadable domain closes handoff via paid_approval_mismatch', malformedDomain(), 'paid_approval_mismatch', 'denied-unsigned'],
  ];
  for (const [label, afterInfo, expectedCode, expectedStage] of cases) {
    const w = await paidWorld(t);
    readableNode(w.node, w.session.transport.pins.chainIdentity);
    const baseIntercept = w.node.intercept;
    let currentInfo = inactiveDomain();
    w.node.intercept = async row => (row.body?.params?.[0]?.message === 'getNetworkInfo'
      ? jsonReply(ok(currentInfo)) : baseIntercept(row));
    const input = await agreementInput(w);
    const nextInput = await agreementInput(w, SECOND_JOB);
    const makeBridge = onAfterPermit => createDemosSr2WalletBridge({
      ...agreementConfiguration(w),
      obtainPaidWritePermit: async (request, members) => {
        const preview = await members.preparePaidWrite(request, FEE);
        const permit = await members.authorizePaidWrite(preview.prepared, preview.content);
        onAfterPermit?.();
        return permit;
      },
      walletFactory: options => {
        const wallet = w.session.walletFactory(options);
        return { ...wallet, request: (...args) => inPlainPass(w, () => wallet.request(...args), FEE.feeCeilingOs) };
      },
    });
    const refused = await makeBridge(() => { currentInfo = afterInfo; }).anchor(input);
    assert.equal(refused.status, 'rejected', `${label}: ${JSON.stringify(refused)}`);
    assert.equal(refused.code, expectedCode, `${label}: ${JSON.stringify(refused)}`);
    assert.equal(w.counts.inSign, 0, `${label}: 0 signatures`);
    const plan = (await w.journal.entries()).find(([key, value]) => key.startsWith('sr2/adapter/') && value.logicalAddress === input.logicalAddress)?.[1];
    assert.equal(plan.stage, expectedStage, label);
    currentInfo = inactiveDomain();
    const sent = await makeBridge().anchor(nextInput);
    assert.equal(sent.status, 'native-read-visible', `${label}: next CREATE goes through`);
    assert.equal(w.counts.inSign, 1, `${label}: 1 signature`);
  }
});

test('signature domain changing between enter check and provider read refuses paid_approval_mismatch with zero signatures for payment and CREATE', async t => {
  const inactiveDomain = () => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } }, chainId: 1, nodeVersion: { version: '0.9.8' } });
  const activeDomain = chainId => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } }, chainId, nodeVersion: { version: '0.9.8' } });

  // 1. Native payment: prepare (read 1), the check before the permit (reads 2 and 3) and enter (read 4) see inactive; provider's read (read 5+) sees active.
  {
    const w = await paidWorld(t);
    let infoReads = 0;
    w.node.intercept = row => {
      if (row.body?.params?.[0]?.message !== 'getNetworkInfo') return null;
      infoReads += 1;
      return jsonReply(ok(infoReads <= 4 ? inactiveDomain() : activeDomain(7)));
    };
    const request = w.request();
    const { permit } = await permitFor(w.session.wallet, request);
    assert.equal(infoReads, 3, 'preparePaidWrite performed one getNetworkInfo read and authorizePaidWrite two');
    const refused = await sendInPass(w, w.session.wallet, request, { paidApproval: permit });
    assert.equal(refused.success, false, `payment: ${JSON.stringify(refused)}`);
    assert.equal(refused.error?.code, 'paid_approval_mismatch', `payment: ${JSON.stringify(refused)}`);
    assert.equal(w.counts.inSign, 0, 'payment: 0 signatures');
    assert.equal(w.effects().length, 0, 'payment: 0 execute calls');
    assert.equal(w.node.broadcasts.length, 0, 'payment: 0 broadcasts');
    assert.ok(infoReads >= 5, 'provider read getNetworkInfo after enter');
  }

  // 2. Storage CREATE through the bridge: bridge pre-check (read 1), prepare (read 2), the check before the permit (reads 3 and 4) and enter (read 5) see inactive;
  //    provider's read (read 6+) sees active. Must refuse paid_approval_mismatch with 0 signatures and retire the handoff.
  {
    const w = await paidWorld(t);
    readableNode(w.node, w.session.transport.pins.chainIdentity);
    const baseIntercept = w.node.intercept;
    let infoReads = 0;
    w.node.intercept = async row => {
      if (row.body?.params?.[0]?.message === 'getNetworkInfo') {
        infoReads += 1;
        return jsonReply(ok(infoReads <= 5 ? inactiveDomain() : activeDomain(7)));
      }
      return baseIntercept(row);
    };
    const input = await agreementInput(w);
    const nextInput = await agreementInput(w, SECOND_JOB);
    const makeBridge = () => createDemosSr2WalletBridge({
      ...agreementConfiguration(w),
      obtainPaidWritePermit: async (request, members) => {
        const preview = await members.preparePaidWrite(request, FEE);
        return members.authorizePaidWrite(preview.prepared, preview.content);
      },
      walletFactory: options => {
        const wallet = w.session.walletFactory(options);
        return { ...wallet, request: (...args) => inPlainPass(w, () => wallet.request(...args), FEE.feeCeilingOs) };
      },
    });
    const refused = await makeBridge().anchor(input);
    assert.equal(refused.status, 'rejected', `CREATE: ${JSON.stringify(refused)}`);
    assert.equal(refused.code, 'paid_approval_mismatch', `CREATE: ${JSON.stringify(refused)}`);
    assert.equal(w.counts.inSign, 0, 'CREATE: 0 signatures');
    assert.equal(w.effects().length, 0, 'CREATE: 0 execute calls');
    assert.equal(w.node.broadcasts.length, 0, 'CREATE: 0 broadcasts');
    assert.ok(infoReads >= 6, 'provider read getNetworkInfo after enter');
    const plan = (await w.journal.entries()).find(([key, value]) => key.startsWith('sr2/adapter/') && value.logicalAddress === input.logicalAddress)?.[1];
    assert.equal(plan.stage, 'denied-unsigned', 'CREATE handoff retired by existing proof');
    assert.deepEqual(plan.retirement, { reason: 'refused-before-signature', observedAccountNonce: 0 });

    const sent = await makeBridge().anchor(nextInput);
    assert.equal(sent.status, 'native-read-visible', `CREATE follow-up: ${JSON.stringify(sent)}`);
    assert.equal(w.counts.inSign, 1, 'CREATE follow-up: 1 signature');
  }
});

test('stale cached demosdk signature domain with fresh active approval refuses paid_approval_mismatch right before the key with zero new signatures', async t => {
  const inactiveDomain = () => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } }, chainId: 1, nodeVersion: { version: '0.9.8' } });
  const activeDomain = chainId => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } }, chainId, nodeVersion: { version: '0.9.8' } });
  const w = await paidWorld(t);
  let currentInfo = inactiveDomain();
  w.node.intercept = row => (row.body?.params?.[0]?.message === 'getNetworkInfo'
    ? jsonReply(ok(currentInfo)) : null);

  // First payment succeeds while signatureDomain is inactive, warming demosdk's 30s cached getNetworkInfo with inactive.
  const firstRequest = w.request();
  const { permit: firstPermit } = await permitFor(w.session.wallet, firstRequest);
  const firstSent = await sendInPass(w, w.session.wallet, firstRequest, { paidApproval: firstPermit });
  assert.equal(firstSent.success, true, `first payment: ${JSON.stringify(firstSent)}`);
  assert.equal(w.counts.inSign, 1, 'first payment signed once');
  assert.equal(w.node.broadcasts.length, 1, 'first payment broadcast once');
  await w.session.transport.binding({ phase: 'readback', address: SENDER, hash: firstSent.data.hash });

  // Node activates signatureDomain: every fresh getNetworkInfo read (prepare, enter, approvalCheck, recheck) sees active,
  // while demosdk's stored cache still holds inactive so only the pre-key message check in checkContent can refuse.
  currentInfo = activeDomain(7);
  const secondRequest = {
    method: 'sendTransaction',
    params: [buildNativeTransferPayload({ from: SENDER, to: PAYEE, amountOs: '2500000000', nonce: 2, timestamp: T0 + 1, encoding: 'os-string' })],
  };
  const { permit: secondPermit } = await permitFor(w.session.wallet, secondRequest);
  const effectsBefore = w.effects().length;
  const refused = await sendInPass(w, w.session.wallet, secondRequest, { paidApproval: secondPermit });
  assert.equal(refused.success, false, `second payment: ${JSON.stringify(refused)}`);
  assert.equal(refused.error?.code, 'paid_approval_mismatch', `second payment: ${JSON.stringify(refused)}`);
  assert.equal(w.counts.inSign, 1, 'second payment: 0 new signatures');
  assert.equal(w.effects().length, effectsBefore, 'second payment: 0 new execute calls');
  assert.equal(w.node.broadcasts.length, 1, 'second payment: 0 new broadcasts');
});

/**
 * A keystore wallet that has paid once in the bare-hash form, on a node that takes the chain-bound form since: every fresh read sees the
 * new form, and the SDK's cached answer still selects the old one. `bridge(hooks)` anchors CREATEs with approved permits; `hooks.permit`
 * is what the host hands the bridge in place of a permit, and `hooks.refused` runs after the wallet's answer.
 */
async function staleFormWorld(t) {
  const infoOf = signatureDomain => ({ forks: { osDenomination: { activated: true }, signatureDomain }, chainId: 7, nodeVersion: { version: '0.9.8' } });
  const w = await paidWorld(t);
  readableNode(w.node, w.session.transport.pins.chainIdentity);
  const answer = w.node.intercept;
  let info = infoOf({ activated: false });
  w.node.intercept = async row => (row.body?.params?.[0]?.message === 'getNetworkInfo' ? jsonReply(ok(info)) : answer(row));
  const payment = w.request(), { permit } = await permitFor(w.session.wallet, payment);
  const paid = await sendInPass(w, w.session.wallet, payment, { paidApproval: permit });
  assert.equal(paid.success, true, JSON.stringify(paid));
  await w.session.transport.binding({ phase: 'readback', address: SENDER, hash: paid.data.hash });
  info = infoOf({ activated: true, activationHeight: 0 });
  const bridge = ({ permit: handed = given => given, refused = () => {} } = {}) => {
    const permits = new Map();
    return createDemosSr2WalletBridge({ ...agreementConfiguration(w),
      obtainPaidWritePermit: async (request, members) => {
        const preview = await members.preparePaidWrite(request, FEE), given = await members.authorizePaidWrite(preview.prepared, preview.content), shown = handed(given);
        permits.set(shown, given);
        return shown;
      },
      walletFactory: options => {
        const wallet = w.session.walletFactory(options);
        return { ...wallet, request: async (request, { paidApproval }) => {
          const result = await inPlainPass(w, () => wallet.request(request, { paidApproval: permits.get(paidApproval) }), FEE.feeCeilingOs);
          await refused(w);
          return result;
        } };
      } });
  };
  const planOf = async input => (await w.journal.entries()).find(([key, value]) => key.startsWith('sr2/adapter/') && value.logicalAddress === input.logicalAddress)?.[1];
  const seen = () => ({ signed: w.counts.inSign, effects: w.effects().length, broadcasts: w.node.broadcasts.length });
  return { w, bridge, planOf, seen, input: await agreementInput(w), nextInput: await agreementInput(w, SECOND_JOB) };
}

test('a CREATE finalized in another signature form than the approved one is refused right before the key, and the wallet is free for the next CREATE', async t => {
  const { w, bridge, planOf, seen, input, nextInput } = await staleFormWorld(t), before = seen();
  const refused = await bridge().anchor(input);
  assert.deepEqual([refused.status, refused.code], ['rejected', 'paid_approval_mismatch'], JSON.stringify(refused));
  assert.deepEqual(seen(), before, 'no signature, no execute call, no broadcast');
  const plan = await planOf(input);
  assert.deepEqual([plan.stage, plan.retirement], ['denied-unsigned', { reason: 'refused-before-signature', observedAccountNonce: 1 }]);

  // A new session's SDK reads the form afresh.
  const next = await w.restart();
  const sent = await createDemosSr2WalletBridge({ ...agreementConfiguration(next), walletFactory: options => next.session.walletFactory(options) }).anchor(nextInput);
  assert.equal(sent.status, 'native-read-visible', JSON.stringify(sent));
  assert.deepEqual(w.node.broadcasts.slice(before.broadcasts).map(({ content }) => content.data[1].metadata.logicalAddress), [nextInput.logicalAddress], 'only the next CREATE was sent, once');
});

test('a CREATE refused for its signature form keeps the wallet held while the record of key calls is missing or the dispatch history cannot be read', async t => {
  const rows = [
    ['a permit that no key-call record names', { permit: () => Object.freeze({}) }],
    ['a dispatch history that cannot be read', { refused: w => w.journal.put(`eb/${encodeURIComponent(nativeWalletLaneKey(w.session.transport.pins, SENDER))}/TEST`, {}) }],
  ];
  for (const [label, hooks] of rows) {
    const { bridge, planOf, seen, input, nextInput } = await staleFormWorld(t), before = seen();
    const refused = await bridge(hooks).anchor(input);
    assert.deepEqual([refused.status, refused.code], ['rejected', 'paid_approval_mismatch'], `${label}: ${JSON.stringify(refused)}`);
    assert.equal((await planOf(input)).stage, 'handoff-issued', label);
    await assert.rejects(bridge().anchor(nextInput), { code: 'wallet-fenced' }, label);
    assert.deepEqual(seen(), before, `${label}: no signature, no execute call, no broadcast`);
  }
});
