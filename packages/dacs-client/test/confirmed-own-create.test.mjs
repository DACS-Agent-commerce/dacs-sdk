// The buyer uses the public service and wallet bridge. Only the seller session, Listing verifier,
// node and wallet signer are fixtures. The CREATE and payment use one durable transport journal.
import test from 'node:test';
import { BOUND_PIN_VERSION, NOW, confirmPayment, openPaymentRelay, releasePayment, signPayment } from './helpers/native-payment-relay.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { canonicalize, contentHash, createFixedPriceAgreementSigningPlan, finalityCommitmentAddress, fixedPriceAgreementSignedBytes, sha256Hex } from '@kynesyslabs/dacs';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { fixtureListing } from './fixtures/listings.mjs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { scriptedNode } from './helpers/agreement-create-node.mjs';
import { FIXTURE_RECEIPT_LIMITS } from './helpers/wire-client-fixture.mjs';
import { readOnlyBoundary } from './helpers/read-only-boundary.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { walletLane, walletLaneKey } from '../src/wallet/wallet-lane.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';
import { createDevnetAgreementTransport, createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY, DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, nativeWalletLaneKey } from '../src/wallet/devnet-native-transport.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');
const client = await import('../src/index.mjs');
const { createPurchaseWalletBridge } = await import('@kynesyslabs/dacs-client/purchase/wallet-bridge');
const { BARE_HASH_DOMAIN } = await import('../src/dacs/transaction-signature-domain.mjs');
const { signSdkCreate } = await import('../../dacs-seller/test/helpers/anchor-isolated-fixture.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
function gate() {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  return { wait, release };
}
const intent = hash => 'devnet/native-transfer/' + hash;
const broadcast = ({ transport }, request, data) => transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data }] }, request.headers.shift());

function agreement(w, jobId, listingRef) {
  const party = (role, wallet) => ({ role, primaryClaim: wallet.claim, bundleHash: 'e'.repeat(64),
    vetRecordRef: { anchor: { kind: 'https', locator: 'https://example.invalid/vet' }, contentHash: 'f'.repeat(64) } });
  const railId = 'demos-native:DEM';
  const draft = { payeeBoundAgreementVersion: '1', derivedFromPattern: 'fixed-price', jobId,
    listingRef, generatedAt: NOW - 120000, parties: [party('buyer', w.wallet), party('seller', w.seller)],
    terms: { price: { currency: 'DEM', amount: w.price.amount }, rail: { railId, railVersion: 1 },
      payoutBindings: [{ payeeAddress: w.seller.address, phaseIndex: 2, railId }],
      deliverable: { deliverableType: 'storage-program', hash: 'd'.repeat(64) }, deadline: NOW + 1800000 } };
  const bytes = fixedPriceAgreementSignedBytes(createFixedPriceAgreementSigningPlan(draft));
  return { ...draft, signatures: [w.wallet, w.seller].map(p => ({ party: p.claim, algorithm: 'ed25519', value: p.signBytes(bytes).toString('base64url') })) };
}

async function world(t) {
  const wallet = createEphemeralWallet(), { address } = wallet, messages = [], relays = [], hooks = {};
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION,
    buyerWallet: { ...wallet, signHex(m) { messages.push(m); return wallet.signHex(m); } } });
  const pins = w.native.source.pins, key = walletLane({ ...pins, address }), lane = nativeWalletLaneKey(pins, address);
  const chain = createReferenceBlockNode({ address, signHex: wallet.signHex, head: 100, notFoundMode: '404' });
  const connectionId = 'TEST-' + randomUUID();
  w.native.context.connectionId = connectionId;
  async function restart() {
    await w.restart();
    w.native.context.connectionId = connectionId;
    await compose();
  }
  w.readNode = async (message, data) => {
    if (message === 'getBlockByNumber' && data.blockNumber === 0) return;
    if (message === 'getBlockByNumber') blocks.add(data.blockNumber);
    const override = await hooks.node?.(message, data);
    if (override) return override;
    const answer = await chain.handle({ method: 'nodeCall', params: [{ message, data }] });
    if (message === 'getBlockByNumber' && answer.response) answer.response.content.timestamp = NOW / 1000 + data.blockNumber;
    if (message === 'getNetworkInfo') answer.response.nodeVersion.dirty = false;
    return Response.json(answer);
  };
  const creates = [], blocks = new Set();
  function effects(...payments) {
    const signed = payments.flatMap(([hash], i) => [creates[i], hash]);
    const sent = payments.flatMap(([hash, broadcast], i) => broadcast ? [creates[i], hash] : [creates[i]]);
    assert.equal(creates.length, payments.length);
    assert.deepEqual(messages.filter(hash => signed.includes(hash)), signed);
    assert.deepEqual(relays.flatMap(r => r.confirms), signed);
    assert.deepEqual(relays.flatMap(r => r.broadcasts), sent);
    assert.equal(w.sends(), 0);
  }
  function open(options, journal = w.durable) {
    const relay = openPaymentRelay(journal, { nonce: () => w.chainNonce, ...options });
    relays.push(relay);
    return relay;
  }
  const node = scriptedNode(w.wallet);
  node.nonce = 0;
  const context = { network: pins.network, endpoint: pins.endpoint, transportAuthority: pins.transportAuthority, connectionId };
  const transportOwner = { getContext: () => context, acquireConnectionFence: async () => ({ context, release() {} }) };
  const options = () => ({ expected: pins, transportOwner, journal: w.durable, boundary: readOnlyBoundary, fetchImpl: node.fetch, now: () => NOW });
  const listing = fixtureListing(w.seller, { listingId: 'TEST-listing', now: NOW });
  const verify = w.verifier.verify;
  w.verifier.verify = async input => ({ ...await verify(input), listing, contentHash: contentHash(listing) });
  async function compose() {
    const authority = 'TEST-RUN-retained-lane0', rpcUrl = pins.endpoint;
    const evidence = createDevnetSettlementTransport({ ...options(), settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY,
      artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority } });
    t.after(() => evidence.close());
    const sellerTransport = client.createSourceDemoSellerTransport({ authority, sessionPolicyFor: () => ({ expiresAt: NOW + 1800000 }),
      endpointProofFor: () => assert.fail('unexpected endpoint proof'), effectBoundary: readOnlyBoundary });
    const { binding, currentLocal } = await bindFixture();
    const protocol = client.createProtocolPurchases({ db: w.db, ops: w.ops, coordinates: w.coordinates, store: client.createSqlitePurchaseStore(),
      admission: { binding, currentLocal }, chain: w.chain, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, now: () => NOW,
      buyerAccess: { assertWallet() {} }, ...FIXTURE_RECEIPT_LIMITS, listingVerifier: w.verifier, service: { kind: 'fixed-text' },
      dacsProtocol: { agreementContext: { authority: 'test:composition-operator', resolve: () => assert.fail('unexpected context request') },
        walletAgreement: { sourceCapability: w.native.source, network: 'testnet', rpcUrl, journal: w.journal, bridgeFor: () => ({ keepsFeeLimit: () => true }) },
        nativeSellerCommitment: client.createDevnetNativeCommitmentCapability({ authority }), nativeAgreementPayment: w.native.source, sellerTransport,
        nativePaymentEvidence: client.createNativePaymentEvidenceConsumer({ rpcUrl, sourceCapability: evidence }) } });
    w.protocol = protocol;
    w.service = w.serviceWith(protocol, { withStop: false });
  }
  await compose();
  async function anchor(operation) {
    const { jobId } = operation.terms.protocol, { listingId, version, contentHash: digest } = operation.terms.listing;
    const artifact = agreement(w, jobId, { listingId, version, contentHash: digest }), logicalAddress = 'dacs3:agreement:' + jobId;
    const input = { artifact, artifactKind: 'Agreement', jobId, logicalAddress, writer: wallet.claim, receiptContentHash: contentHash(artifact) };
    const source = createDevnetAgreementTransport(options());
    node.nonce = w.chainNonce;
    const bridge = createPurchaseWalletBridge({ walletFactory: () => ({ rpcUrl: pins.endpoint, network: pins.network,
      journal: w.durable, sourceCapability: source, requestWallet: ({ anchorJournal }) => ({
        getPublicAccount: () => ({ address }), enforcesFeeCeiling: true,
        getWriteProfile: () => ({ profile: DEVNET_AGREEMENT_PROFILE, network: pins.network, transactionKinds: [DEVNET_AGREEMENT_KIND] }),
        request: ({ params: [approved] }) => sendCreate(approved, anchorJournal),
      }) }) });
    let receipt;
    try {
      const result = await bridge.anchor(input, client.PAID_WRITE_FEE_CEILING_OS);
      assert.equal(result.status, 'native-read-visible', result.code);
      receipt = result.receipt;
    } finally { await source.close(); }
    const { signedTransaction } = await w.journal.get(walletLaneKey(key));
    standIns.agreements.set(logicalAddress, receipt);
    return { artifact, hash: input.receiptContentHash, ref: { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash: input.receiptContentHash },
      anchorReceipt: receipt, signedProjection: signedTransaction, terms: { payee: w.seller.address, price: { amountOs: w.price.amountOs } } };
  }
  async function sendCreate(approved, anchorJournal) {
    const unsigned = structuredClone(approved.transaction);
    unsigned.content.from_ed25519_address = address;
    const relay = open({ broadcastReply(hash) {
      node.take(tx);
      return Response.json({ result: 200, response: null, require_reply: false,
        extra: { confirmationBlock: 7, lastBlockNumber: 6, published: true, hash, disposition: 'mempool' } });
    } });
    const { transport } = relay, { binding } = await transport.binding({ phase: 'bind', address });
    const { leaseId } = await transport.binding({ phase: 'signature', address, binding });
    const writer = { ...wallet, signBytes(bytes) { messages.push(bytes.toString()); return wallet.signBytes(bytes); } };
    const tx = await signSdkCreate(unsigned, { writer, postFork: true, referenceBlock: 6 });
    const { hash, content: { nonce } } = tx;
    const record = { lane: key, hash, nonce, approved, signedTransaction: tx, signatureDomain: BARE_HASH_DOMAIN, stage: 'broadcast-started' };
    const identity = 'ed25519:' + address;
    const headers = [1, 2].map(n => {
      const timestamp = String(NOW + 1000 + nonce * 2 + n);
      return { identity, timestamp, signature: wallet.signHex(sha256Hex(identity + ':' + timestamp)).slice(2) };
    });
    try {
      const answer = await confirmPayment(relay, { tx, headers });
      await transport.binding({ phase: 'broadcast', address, leaseId, hash });
      await anchorJournal.put(key, record);
      assert.equal((await broadcast(relay, { headers }, answer)).result, 200);
    } finally { await releasePayment(relay, { address }, leaseId); await transport.close(); }
    w.chainNonce = chain.number = node.nonce;
    creates.push(hash);
    hooks.accepted = await w.durable.get(lane);
    return { success: true, data: { hash } };
  }
  async function order(driver = false) {
    const idempotencyKey = driver ? sha256Hex(canonicalize(['dacs-completed-public-purchase/v1', w.accountId, address, 'TEST-listing', 1, w.seller.claim])) : randomUUID();
    const { operation, openPaidOrders } = await w.service.prepare({ accountId: w.accountId, listingId: 'TEST-listing', version: 1,
      seller: w.seller.claim, idempotencyKey, walletAddress: address, protocol: 'dacs-sr2-wallet-agreement' });
    const p = { operationId: operation.id, token: w.ops.handoffTokenFor(operation.id), key };
    const agreement = await anchor(operation);
    // The test seller supplies its session and commitment through the public operation store.
    const protocol = operation.state.protocol, { jobId } = operation.terms.protocol;
    const commitment = { address: finalityCommitmentAddress(jobId), contentHash: sha256Hex(jobId), signer: w.seller.claim,
      committedAt: new Date(NOW - 90000).toISOString(), verifiedAt: new Date(NOW - 60000).toISOString(), substrate: 'source-native-one-node' };
    standIns.commitments.set(jobId, commitment);
    const expiresAt = NOW + 1800000;
    const sessionBegin = { approvalSnapshot: { bindingDigest: contentHash(w.binding), originalDeadline: expiresAt, currentDeadline: expiresAt, expiresAt }, scope: { expiresAt } };
    const { payFeeCeilingOs, anchorFeeCeilingOs } = FIXTURE_RECEIPT_LIMITS.receiptFeeCeilings;
    const sellerReceipt = { agreementHash: agreement.hash,
      reservedMaximumOs: String(BigInt(w.price.amountOs) + BigInt(payFeeCeilingOs) + BigInt(anchorFeeCeilingOs)) };
    w.ops.transition(operation.id, 'agreement_pending', 'awaiting_approval', { state: { protocol: { ...protocol, sessionBegin, sessionDelegation: { payload: { expiresAt } },
      stage: 'seller-committed', agreement,
      commitment, chainReadback: { [commitment.address]: { hash: sha256Hex('TEST-' + jobId) } }, sellerReceipt } } });
    if (openPaidOrders.length) await w.service.acknowledgePaidOrders({ ...p, operationIds: openPaidOrders.map(o => o.operationId) }, openPaidOrders);
    if (driver) return driveOrder(p, operation);
    const challenge = await w.service.issueApprovalChallenge({ ...p, address });
    const handoff = await w.service.approve({ ...p, challengeId: challenge.challengeId, signature: wallet.signHex(challenge.message) });
    assert.ok(handoff.payload, handoff.refused);
    await w.service.nativePaymentLane(p);
    await inLane(agreement);
    return p;
  }
  async function inLane(agreement) {
    const row = await w.durable.get(lane);
    assert.equal(row.hash, agreement.anchorReceipt.transactionRef.value);
    assert.deepEqual(row, await w.durable.get(intent(row.hash)));
    assert.equal(row.signedTransaction.content.data[1].metadata.artifactKind, 'Agreement');
  }
  async function driveOrder(p, operation) {
    let payment;
    const sellerOrigin = operation.terms.protocol.sellerAgent;
    const { listingId, version, contentHash } = operation.terms.listing;
    const listing = { listingId, version, contentHash, endpoint: sellerOrigin, seller: w.seller.claim, provenance: { source: 'fixture' } };
    const walletPort = { getPublicAccount: () => ({ address }), async request(request, options) {
      if (request.method === 'sign') return { success: true, data: { signature: wallet.signHex(request.params[0]).slice(2) } };
      assert.equal(request.method, 'sendTransaction');
      assert.equal(options.paidApproval.request, request);
      assert.deepEqual(request.params[0], w.coordinates.get(p.operationId).payload);
      await inLane(w.operation(p).state.protocol.agreement);
      payment = await pay(p);
      throw Object.assign(new Error('TEST stop after confirmation'), { code: 'outcome_unknown' });
    } };
    await assert.rejects(client.driveCompletedPublicPurchase({ listing, sellerOrigin, accountId: w.accountId, protocolPurchases: w.protocol,
      purchaseService: w.service, chain: w.chain, wallet: walletPort, handoffTokenFor: w.ops.handoffTokenFor, authorizePaidSend: request => ({ request }) }),
    { code: 'payment_unresolved' });
    return { p, ...payment };
  }
  async function pay(p, mode = 'stop') {
    const { target: to, amountOs, expectedNonce: nonce, payload } = w.coordinates.get(p.operationId);
    const transfer = { nonce, to, amountOs, payloadDigest: await nativePayloadDigest(payload.content) };
    let stopped = false;
    const relay = open({
      stopped: () => stopped,
      onWrite(key, row) { if (mode === 'withheld' && key.startsWith('devnet/native-transfer/') && row.stage === 'broadcast-started') stopped = true; },
      ...(mode === 'answered' && { broadcastReply: () => Response.json({ result: 200, response: null, require_reply: false, extra: null }) }),
    }), { transport } = relay;
    const { binding } = await transport.binding({ phase: 'bind', address });
    const { leaseId } = await transport.binding({ phase: 'signature', address, binding, transfer });
    try {
      const request = await signPayment(w, p, { change: { reference_block: chain.head } });
      const confirmation = await confirmPayment(relay, request);
      assert.equal(confirmation.response.data.valid, true);
      if (mode !== 'stop') {
        await transport.binding({ phase: 'broadcast', address, leaseId, hash: request.hash });
        const pending = broadcast(relay, request, confirmation);
        if (mode === 'withheld') await assert.rejects(pending, { code: 'writes_stopped' });
        else assert.equal((await pending).result, 200);
      }
      return request;
    } finally { await releasePayment(relay, { address }, leaseId); await transport.close(); }
  }
  async function late(p, kind, afterNext) {
    const db = openDurableWalletJournal({ path: w.journalPath, mode: 'open', lockTimeoutMs: 30000 });
    const go = gate(), waiting = gate(), resume = gate();
    let clock = NOW - 30000, pending = false;
    const queue = lock => async (name, work, options) => {
      if (!pending || name !== lane) return lock(name, work, options);
      pending = false;
      assert.ok(clock < expiresAt);
      const queued = afterNext ? resume.wait.then(() => lock(name, work, options)) : lock(name, work, options);
      clock = expiresAt;
      waiting.release();
      return queued;
    };
    const relay = open({ now: () => clock }, { ...db, withWalletLock: queue(db.withWalletLock), withOwnedOrAcquiredLane: queue(db.withOwnedOrAcquiredLane) });
    const { transport } = relay;
    const { binding } = await transport.binding({ phase: 'bind', address });
    const { target: to, amountOs, expectedNonce: nonce, payload } = w.coordinates.get(p.operationId);
    const transfer = { nonce, to, amountOs, payloadDigest: await nativePayloadDigest(payload.content) };
    const { leaseId, expiresAt } = await transport.binding({ phase: 'signature', address, binding, transfer });
    const request = await signPayment(w, p, { clock, change: { reference_block: chain.head } });
    const { hash } = request;
    const confirmation = await confirmPayment(relay, request);
    assert.equal(confirmation.response.data.valid, true);
    if (kind === 'send') await transport.binding({ phase: 'broadcast', address, leaseId, hash });
    const done = go.wait.then(async () => {
      pending = true;
      const call = kind === 'send' ? broadcast(relay, request, confirmation) : confirmPayment(relay, request);
      await assert.rejects(call, { code: afterNext && kind === 'confirm' ? 'payment_cancelled' : 'outcome_unknown' });
    });
    let finished = false;
    t.after(async () => { if (!finished) { resume.release(); await transport.close(); db.close(); } });
    hooks.node = async message => {
      if (message !== 'getLastBlockNumber' || !w.durable.inspectLocks().some(r => r.key === lane)) return;
      delete hooks.node;
      go.release();
      await waiting.wait;
    };
    return { hash, finish: async () => { resume.release(); await done; await transport.close(); db.close(); finished = true; } };
  }
  const read = async p => (await w.service.protocolRecheck(p)).verification?.outcome;
  const cancel = async p => w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
  async function stopped(mode = 'stop') {
    const p = await order(), { hash, tx } = await pay(p, mode);
    await w.service.reportWalletResult({ operationId: p.operationId, token: p.token, walletError: 'TEST interrupted' });
    return { p, hash, tx };
  }
  async function paid() {
    const p = await order(), { hash, tx } = await pay(p, 'send');
    chain.later(9);
    chain.record(tx, 'confirmed', tx.content.reference_block + 8);
    w.chainNonce = chain.number = tx.content.nonce;
    const result = await w.service.reportWalletResult({ operationId: p.operationId, token: p.token, txHash: hash });
    assert.equal(result.verification.outcome, 'verified');
    assert.equal(w.operation(p).status, 'settled_verified');
    return hash;
  }
  async function full({ p, hash }, reopen = false) {
    const first = chain.head;
    if (reopen) await restart();
    chain.later(11);
    assert.notEqual(await read(p), 'never_executed');
    const mark = await w.durable.get(intent(hash));
    assert.equal(mark.closing.block.number, first + 11);
    if (reopen) await restart();
    chain.later(16);
    assert.equal(await read(p), 'never_executed');
    for (let height = first; height <= chain.head; height++) assert.ok(blocks.has(height), 'missing block ' + height);
  }
  async function end({ p, hash }) {
    assert.equal((await cancel(p)).cancelled, true);
    assert.equal(w.operation(p).status, 'cancelled');
    assert.deepEqual(w.history(p).filter(e => e.type === 'cancelled').map(e => e.data.txHash), [hash]);
  }
  return { w, chain, address, order, pay, late, restart, lane, read, cancel, hooks, effects, full, end, stopped, paid };
}

async function previous(x, how) {
  if (how === 'paid') return [await x.paid(), true];
  if (how === 'withheld') {
    const row = await x.stopped('withheld');
    assert.equal((await x.w.durable.get(x.lane)).failure.withheld, true);
    await x.full(row);
    await x.end(row);
    return [row.hash];
  }
  const p = await x.order(), { tx, hash } = await x.pay(p, 'send');
  x.chain.later(9);
  x.chain.record(tx, 'failed', tx.content.reference_block + 8);
  assert.equal((await x.w.reportPortal(p, hash)).verification.outcome, 'execution_failed');
  assert.equal((await x.cancel(p)).cancelled, true);
  const old = await x.w.durable.get(intent(hash));
  assert.ok(old.failure.blockNumber < tx.content.reference_block + 11);
  return [hash, true];
}

for (const how of ['first', 'paid', 'withheld', 'failed']) {
  test('the Agreement CREATE stays in the lane through cancellation, ' + how + ' order history', async t => {
    const x = await world(t);
    const prior = how === 'first' ? [] : [await previous(x, how)];
    const row = await x.stopped(), db = x.w.durable;
    const before = await db.get(x.lane), old = prior.length && await db.get(intent(prior[0][0]));
    assert.equal(before.stage, 'observed');
    await x.full(row);
    await x.end(row);
    assert.deepEqual(await db.get(x.lane), before);
    assert.deepEqual(await db.get(intent(before.hash)), before);
    if (prior.length) assert.deepEqual(await db.get(intent(prior[0][0])), old);
    x.effects(...prior, [row.hash], [await x.paid(), true]);
  });
}

test('restart before and after the wallet saves the first closing mark', async t => {
  const x = await world(t), row = await x.stopped();
  await x.full(row, true);
  await x.end(row);
  x.effects([row.hash]);
});

test('public client approves and stops after confirmation, reopens, reads, cancels and pays the next order', async t => {
  const x = await world(t), row = await x.order(true);
  await x.restart();
  await x.full(row);
  await x.end(row);
  x.effects([row.hash], [await x.paid(), true]);
});

for (const kind of ['confirm', 'send']) for (const afterNext of [false, true]) {
  test('late ' + kind + ' queued before the mark is refused after ' + (afterNext ? 'the next payment' : 'the mark'), async t => {
    const x = await world(t), p = await x.order(), call = await x.late(p, kind, afterNext);
    await x.w.reportWalletError(p);
    x.chain.later(11);
    assert.notEqual(await x.read(p), 'never_executed');
    assert.equal(x.hooks.node, undefined, 'late call reached the held lock');
    assert.ok((await x.w.durable.get(intent(call.hash))).closing.block);
    if (!afterNext) await call.finish();
    x.chain.later(16);
    assert.equal(await x.read(p), 'never_executed');
    await x.end({ p, hash: call.hash });
    const paid = await x.paid();
    if (afterNext) await call.finish();
    assert.equal((await x.w.durable.get(x.lane)).hash, paid);
    x.effects([call.hash], [paid, true]);
  });
}

// The transport already sent and read the CREATE. Restore the exact pair saved just before readback,
// or the previous payment pair, as might be present when re-opening an older wallet.
for (const earlier of [false, true]) {
  test(earlier ? 'an earlier paid record without a block hash does not hold this payment' : 'an accepted CREATE need not be observed again', async t => {
    const x = await world(t), db = x.w.durable, prior = [];
    let restored;
    if (earlier) {
      prior.push(await previous(x, 'paid'));
      restored = await db.get(x.lane);
      restored.receipt.blockHash = null;
    }
    const p = await x.order(), { hash } = await x.pay(p);
    restored ??= x.hooks.accepted;
    assert.equal(restored.stage, earlier ? 'observed' : 'broadcast-accepted');
    await db.put(intent(restored.hash), restored);
    await db.put(x.lane, restored);
    await x.w.reportWalletError(p);
    await x.full({ p, hash });
    await x.end({ p, hash });
    assert.deepEqual(await db.get(x.lane), restored);
    assert.deepEqual(await db.get(intent(restored.hash)), restored);
    x.effects(...prior, [hash]);
  });
}

async function held(x, p, hash) {
  const uncertain = error => assert.equal(error.code, 'payment_recovery_uncertain');
  await x.w.reportWalletError(p).catch(uncertain);
  x.chain.later(27);
  for (let i = 0; i < 2; i++) assert.notEqual(await x.read(p).catch(uncertain), 'never_executed');
  assert.equal((await x.cancel(p)).cancelled, false);
  assert.equal(x.w.operation(p).status, 'payment_uncertain');
  assert.equal(x.w.coordinates.get(p.operationId).verifiedAt, null);
  x.effects([hash]);
}

for (const fault of ['missing', 'different hash']) {
  test('the saved Agreement receipt holds on ' + fault, async t => {
    const x = await world(t), p = await x.order(), { hash } = await x.pay(p);
    const { state } = x.w.operation(p), agreement = state.protocol.agreement;
    if (fault === 'missing') delete agreement.anchorReceipt;
    else agreement.anchorReceipt.transactionRef.value = 'a'.repeat(64);
    x.w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), p.operationId);
    await held(x, p, hash);
  });
}

for (const fault of ['payment number', 'higher number', 'CREATE number with another hash', 'different network', 'other wallet',
  'other pins', 'changed content', 'missing signature', 'different stored record', 'missing stored record']) {
  test('payer lane holds on ' + fault, async t => {
    const x = await world(t), { w, lane } = x;
    if (fault === 'missing stored record') w.chainNonce = x.chain.number = 1;
    const p = await x.order(), { hash, transfer } = await x.pay(p);
    const row = await w.durable.get(lane), tx = row.signedTransaction, c = tx.content;
    if (fault === 'different network') row.networkBinding.network = 'elsewhere';
    else if (fault === 'other pins') row.networkBinding.pinVersion += '-other';
    else if (fault === 'missing signature') delete tx.signature;
    else if (fault === 'changed content') c.timestamp++;
    else if (fault === 'different stored record') row.stage = 'broadcast-accepted';
    else {
      if (fault === 'other wallet') c.from = c.from_ed25519_address = w.seller.address;
      if (fault === 'payment number') row.nonce = c.nonce = transfer.nonce;
      if (fault === 'missing stored record') row.nonce = c.nonce = 1;
      if (fault === 'higher number') row.nonce = c.nonce = transfer.nonce + 1;
      c.timestamp++;
      row.hash = tx.hash = sha256Hex(JSON.stringify(c));
      tx.signature.data = (fault === 'other wallet' ? w.seller : w.wallet).signHex(tx.hash);
    }
    if (fault !== 'different stored record' && fault !== 'missing stored record') await w.durable.put(intent(row.hash), row);
    await w.durable.put(lane, row);
    await held(x, p, hash);
    assert.deepEqual(await w.durable.get(lane), row);
  });
}

test('an inclusion after the first mark settles this purchase once', async t => {
  const x = await world(t), { p, hash, tx } = await x.stopped();
  x.chain.later(11);
  assert.notEqual(await x.read(p), 'never_executed');
  assert.ok((await x.w.durable.get(intent(hash))).closing);
  x.chain.record(tx, 'confirmed', tx.content.reference_block + 8);
  x.chain.number = x.w.chainNonce = tx.content.nonce;
  // Saving the inclusion removes the unsent marker. Settlement requires a stable new snapshot.
  await assert.rejects(x.read(p), { code: 'payment_recovery_uncertain' });
  assert.equal((await x.w.durable.get(intent(hash))).stage, 'observed');
  assert.equal(await x.read(p), 'verified');
  assert.equal(x.w.operation(p).status, 'settled_verified');
  assert.equal(x.w.history(p).filter(e => e.type === 'settled_verified').length, 1);
  await assert.rejects(x.cancel(p), { code: 'invalid_state' });
  x.effects([hash]);
});

test('a replaced broadcast close rechecks status after history before saving the replacement', async t => {
  const x = await world(t), row = await x.stopped('answered');
  await x.full(row);
  const db = x.w.durable, old = await db.get(x.lane);
  assert.equal(old.closing.stage, 'broadcast-answered');
  x.chain.reorg(110);
  x.chain.later(17);
  let history = false, checked = false;
  x.hooks.node = (message, data) => {
    if (message === 'getTransactionHistory') history = true;
    if (history && message === 'getTransactionStatus' && data.hash === row.hash) {
      checked = true;
      return Response.json({ result: 200, response: { state: 'pending' }, require_reply: false, extra: null });
    }
  };
  for (let i = 0; !history && i < 3; i++) assert.notEqual(await x.read(row.p), 'never_executed');
  assert.ok(history && checked);
  assert.deepEqual(await db.get(intent(row.hash)), old);
  assert.deepEqual(await db.get(x.lane), old);
  delete x.hooks.node;
  assert.notEqual(await x.read(row.p), 'never_executed');
  const current = await db.get(x.lane);
  assert.equal(current.closing.block.hash, x.chain.blockHash(111));
  assert.notEqual(current.closing.block.hash, old.closing.block.hash);
  assert.equal(await x.read(row.p), 'never_executed');
  await x.end(row);
  x.effects([row.hash, true]);
});
