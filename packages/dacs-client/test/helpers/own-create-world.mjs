// The buyer uses the public service and wallet bridge. Only the seller session, Listing verifier,
// node and wallet signer are fixtures. The CREATE and payment use one durable transport journal.
import { BOUND_PIN_VERSION, NOW, confirmPayment, openPaymentRelay, releasePayment, signPayment } from './native-payment-relay.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { canonicalize, contentHash, createFixedPriceAgreementSigningPlan, finalityCommitmentAddress, fixedPriceAgreementSignedBytes, sha256Hex } from '@kynesyslabs/dacs';
import { createReferenceBlockNode } from '../../../../test/helpers/reference-block-node.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { fixtureListing } from '../fixtures/listings.mjs';
import { bindFixture } from '../fixtures/tp1-authority-reader.mjs';
import { scriptedNode } from './agreement-create-node.mjs';
import { FIXTURE_RECEIPT_LIMITS } from './wire-client-fixture.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';
import { walletLane, walletLaneKey } from '../../src/wallet/wallet-lane.mjs';
import { nativePayloadDigest } from '../../src/wallet/payload-helpers.mjs';
import { createDevnetAgreementTransport, createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY, DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, nativeWalletLaneKey } from '../../src/wallet/devnet-native-transport.mjs';

const { retainedLaneWorld } = await import('./retained-native-lane-world.mjs');
const client = await import('../../src/index.mjs');
const { createPurchaseWalletBridge } = await import('@kynesyslabs/dacs-client/purchase/wallet-bridge');
const { BARE_HASH_DOMAIN } = await import('../../src/dacs/transaction-signature-domain.mjs');
const { signSdkCreate } = await import('../../../dacs-seller/test/helpers/anchor-isolated-fixture.mjs');
const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');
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

export async function ownCreateWorld(t, standIns) {
  const wallet = createEphemeralWallet(), { address } = wallet, messages = [], relays = [], hooks = {};
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, useProfileIdentity: true, pinVersion: BOUND_PIN_VERSION,
    buyerWallet: { ...wallet, signHex(m) { messages.push(m); return wallet.signHex(m); } } });
  const pins = w.native.source.pins, key = walletLane({ ...pins, address }), lane = nativeWalletLaneKey(pins, address);
  const chain = createReferenceBlockNode({ reviewed: true, address, signHex: wallet.signHex, head: 100, notFoundMode: '404' });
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
    const relay = openPaymentRelay(journal, { nonce: () => w.chainNonce, chainIdentity: pins.chainIdentity, ...options });
    relays.push(relay);
    return relay;
  }
  const node = scriptedNode(w.wallet);
  node.chainIdentity = pins.chainIdentity;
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
    // Drop just the last append. The boundary records unknown after a lost acknowledgement,
    // or leaves the start open if it cannot record the missing reply either.
    const lost = mode === 'interrupted' ? 'dispatch-unknown' : mode === 'lost acknowledgement' ? 'dispatch-acknowledged' : null;
    const db = w.durable;
    const journal = lost ? { ...db, async appendUnderLock(lane, key, record) {
      if (record.state === lost) throw new Error('TEST interrupted before ' + lost);
      await db.appendUnderLock(lane, key, record);
    } } : db;
    const noReply = mode === 'interrupted' || mode === 'unknown';
    let stopped = false;
    const relay = open({
      stopped: () => stopped,
      onWrite(key, row) { if (mode === 'withheld' && key.startsWith('devnet/native-transfer/') && row.stage === 'broadcast-started') stopped = true; },
      ...(noReply && { broadcastReply() { throw new Error('TEST no reply'); } }),
      ...((mode === 'answered' || mode === 'lost acknowledgement') && { broadcastReply: () => Response.json({ result: 200, response: null, require_reply: false, extra: null }) }),
    }, journal), { transport } = relay;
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
        else if (noReply) await assert.rejects(pending, /request failed/);
        else if (mode === 'lost acknowledgement') await assert.rejects(pending, { code: 'eb_ack_not_persisted' });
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
  return { w, chain, address, order, pay, late, restart, lane, read, cancel, hooks, effects, full, end, stopped, paid,
    signatureCount: () => messages.length };
}
