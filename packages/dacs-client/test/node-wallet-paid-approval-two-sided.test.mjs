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

/** The scripted node reports this network fee from now on. */
const changeFee = (node, networkFee) => { node.intercept = row => (messageOf(row) === 'getNetworkParameters' ? Response.json(ok({ networkFee, rpcFee: 0, additionalFee: 0 })) : null); };
/** [key calls inside the SDK's sign, effects, broadcasts]. */
const countsOf = w => [w.counts.inSign, w.node.calls.filter(row => row.body?.method === 'execute').map(row => row.body.params[0].extra), w.node.broadcasts.length];
const NONE = [0, [], 0], ONE_SEND = [1, ['confirmTx', 'broadcastTx'], 1];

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

for (const limit of ['1', FEE.feeCeilingOs]) test('one approved buyer record CREATE is bound to the exact order, paid view and journal at limit ' + limit, async t => {
  const { contentHash, partyVetCompositeAddress } = await import('@kynesyslabs/dacs');
  const { buyerRecordClaim, BUYER_RECORD_KIND } = await import('../src/wallet/buyer-record-create.mjs');
  const { createPathOf } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
  const { TP1_DELIVERY_SOURCE_OPTIONS } = await import('@kynesyslabs/dacs-client/wallet/devnet-delivery-transport');
  const { DEVNET_DELIVERY_POLICY, DEVNET_SETTLEMENT_POLICY } = await import('@kynesyslabs/dacs-client/node-wallet');
  const w = await previewWorld(t, { approve: async () => true, deliverySource: { ...TP1_DELIVERY_SOURCE_OPTIONS,
    settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', phaseIndex: 2, railId: 'demos-native:DEM' },
    deliveryPublication: { policy: DEVNET_DELIVERY_POLICY, artifactKind: 'Deliverable', phase: 'deliver-storage-program', phaseIndex: 3 } } });
  readableNode(w.node, w.session.transport.pins.chainIdentity);
  const writer = 'did:demos:agent:' + SENDER.slice(2), seller = 'did:demos:agent:' + PAYEE.slice(2);
  const jobId = SECOND_JOB, logicalAddress = partyVetCompositeAddress(jobId, seller);
  const order = { terms: { buyer: { wallet: SENDER }, seller: { claim: seller }, protocol: { partyCheck: 'two-sided', jobId } } };
  const make = async generatedAt => {
    const body = { recordVersion: '1', jobId, evaluatedParty: seller, generatedAt, bundleHash: 'a'.repeat(64),
      requirementHash: 'b'.repeat(64), overallDecision: 'pass', freshness: [], supplementary: [], dealSpecific: [] };
    const hex = await w.counts.signHex('dacs-composite:v1:' + contentHash(body));
    return { ...body, signature: { algorithm: 'ed25519', signer: writer, value: Buffer.from(hex.slice(2), 'hex').toString('base64url') } };
  };
  const artifact = await make(T0), input = { writer, logicalAddress, artifactKind: 'CompositeVerificationRecord', artifact };
  let checks = 0, approvals = 0, walletApproval, browserApproval;
  const guard = () => { checks++; };
  const claim = () => buyerRecordClaim(order, artifact, guard, limit);
  const bridge = createDemosSr2WalletBridge({
    ...agreementConfiguration(w),
    obtainPaidWritePermit: async (request, members) => {
      assert.equal(request.params[0].kind, BUYER_RECORD_KIND);
      assert.equal(members.feeCeilingOs, limit);
      await assert.rejects(w.session.wallet.preparePaidWrite(request, { feeCeilingOs: limit }));
      const preview = await members.preparePaidWrite(request, { feeCeilingOs: limit });
      walletApproval = preview.content;
      const relayOrigin = 'https://node-wallet.invalid';
      const transactionTransport = createDevnetAgreementWalletTransport(w.session.transport.profile(relayOrigin), { relayOrigin });
      browserApproval = (await projectPaidWrite({
        request, transaction: request.params[0], address: SENDER, chainNonce: 1, transactionTransport, relayOrigin,
        binding: await w.session.transport.observeBinding(), fee: { networkFee: 1, rpcFee: 0 }, postFork: true,
        checkBuyerRecord: content => canonicalize(content.data[1].data) === canonicalize(artifact),
      })).callback;
      approvals++;
      return members.authorizePaidWrite(preview.prepared, preview.content);
    },
    walletFactory: options => {
      const wallet = w.session.walletFactory(options);
      return { ...wallet, request: (...args) => inPlainPass(w, () => wallet.request(...args), limit) };
    },
  });
  const issue = (raw, approval, ceiling = limit) => createPathOf(bridge).anchor(raw, approval, ceiling);
  assert.equal(bridge.wallet.getWriteProfile().transactionKinds.includes(BUYER_RECORD_KIND), false);
  await assert.rejects(bridge.anchor(input, FEE.feeCeilingOs));
  await assert.rejects(issue(input, guard));
  await assert.rejects(issue(input, claim(), '2'));
  await assert.rejects(issue({ ...input, artifact: await make(T0 + 1) }, claim()));
  await assert.rejects(issue({ ...input, artifactKind: 'Agreement' }, claim()));
  await assert.rejects(issue({ ...input, logicalAddress: partyVetCompositeAddress(jobId, writer) }, claim()));
  await assert.rejects(issue({ ...input, writer: seller }, claim()));
  for (const patch of [{ buyer: { wallet: PAYEE } }, { seller: { claim: writer } }, { protocol: { partyCheck: 'two-sided', jobId: jobId + 'x' } }]) {
    assert.throws(() => buyerRecordClaim({ terms: { ...order.terms, ...patch } }, artifact, guard, limit));
  }
  assert.equal(approvals, 0);
  assert.equal(w.counts.inSign, 0);
  await assert.rejects(issue(input, buyerRecordClaim(order, artifact, () => { throw Error('guard stopped'); }, limit)), /guard stopped/);
  assert.equal(w.counts.inSign, 0);
  const once = claim();
  const result = await issue(input, once);
  if (limit === '1') {
    assert.equal(result.status, 'rejected', result.code);
    assert.equal(result.code, 'write-fee-cap');
    assert.equal(w.counts.inSign, 0);
    return;
  }
  assert.equal(result.status, 'native-read-visible', result.code);
  assert.equal(result.receipt.logicalAddress, logicalAddress);
  assert.equal(result.receipt.writer, writer);
  await assert.rejects(issue(input, once));
  await issue(input, claim());
  assert.equal(approvals, 1);
  assert.equal(w.counts.inSign, 1);
  assert.ok(checks >= 2);
  assert.equal(bridge.wallet.getWriteProfile().transactionKinds.includes(BUYER_RECORD_KIND), false);
  for (const [name, approval] of [['wallet', walletApproval], ['browser', browserApproval]]) {
    await t.test(name + ' asks only to store the record of your check of the seller', () => {
      assert.equal(approval.content.kind, 'devnet-buyer-composite-storage-create');
      assert.equal(approval.content.artifactKind, 'CompositeVerificationRecord');
      assert.match(approval.purpose, /record of your check of the seller/);
      assert.doesNotMatch([approval.purpose, approval.content.action, approval.content.debit.note].join(' '), /payment|price|amount|order/i);
      assert.equal(approval.content.debit.sellerAmountDem, '0');
      assert.ok(approval.purpose.includes('Total debit ' + approval.content.debit.totalDem + ' DEM'));
    });
  }
});
