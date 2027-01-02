import { ordersForReview } from '../../packages/dacs-client/test/helpers/order-review.mjs';
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs/canonical';
import { installRetainedReadbackStandIns } from '../../packages/dacs-client/test/helpers/retained-native-readback-stand-ins.mjs';
import { FIXTURE_RECEIPT_LIMITS } from '../../packages/dacs-client/test/helpers/wire-client-fixture.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('../../packages/dacs-client/test/helpers/retained-native-lane-world.mjs');
const { boundaryWorld } = await import('../../packages/dacs-client/test/helpers/effect-boundary-fixture.mjs');
const { createEffectHistory, nativeWalletLaneKey } = await import('../../packages/dacs-client/src/wallet/effect-history.mjs');
const { AUTHORITY_READ_DEADLINE_MS } = await import('../../packages/dacs-client/src/public-admission.mjs');
const { block } = await import('../../packages/dacs-client/test/helpers/used-number-node.mjs');
const { rc35NetworkInfo, rc35UnknownStatus, rc35UnknownTransaction } = await import('../helpers/rc35-node-answer.mjs');
const client = await import('@kynesyslabs/dacs-client');
const { hostStopSourceOf } = await import('../../packages/dacs-client/src/host-stop.mjs');
const { createDevnetNativeCommitmentCapability } = await import('../../packages/dacs-client/src/devnet-demo/commitment-consumer.mjs');
const { registerHeldTransportFacade } = await import('../../packages/dacs-client/src/wallet/devnet-native-transport.mjs');
const { duringPayment, paymentKeyCall } = await import('../../packages/dacs-client/src/wallet/payment-key.mjs');
const { paymentAgreement, checkBuyerSignature } = await import('../../packages/dacs-client/src/wallet/buyer-signature.mjs');
const { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } = await import('../../packages/dacs-client/src/wallet/storage-write-fate.mjs');
const { walletLaneKey } = await import('../../packages/dacs-client/src/wallet/wallet-lane.mjs');
const { walletPaymentContent, signedTransfer } = await import('../../packages/dacs-client/test/helpers/signed-transfer.mjs');
const { paidRecovery } = await import('../../scripts/testnet-buy/buyer.mjs');
const { createRunLatch } = await import('../../scripts/testnet-buy/limits.mjs');
const { createRunRecord, resumePurchase, TOKEN_WINDOW_MS } = await import('../../scripts/testnet-buy/steps.mjs');

const REFERENCE = 1;
export const FIRST = REFERENCE + EXECUTION_WINDOW_BLOCKS;
export const END = FIRST + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;

// Use the actual durable journal on both sides, as composeTestnetBuyer does. The fixture's
// default counting views are separate objects and cannot register a shared payment key.
function compose(w) {
  const { db, ops, coordinates, chain, binding, durable: journal } = w;
  const source = { ...w.native.source, journal };
  registerHeldTransportFacade(source, w.native.source);
  const protocol = client.createProtocolPurchases({
    db, ops, coordinates, chain, store: client.createSqlitePurchaseStore(), now: () => w.clock,
    admission: { binding, currentLocal: () => ({ ...binding.local }) }, stopped: hostStopSourceOf(w.protocol),
    feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, ...FIXTURE_RECEIPT_LIMITS, listingVerifier: w.verifier,
    buyerAccess: { assertWallet(address) { assert.equal(address, w.wallet.address); } }, service: { kind: 'fixed-text' },
    dacsProtocol: {
      walletAgreement: { sourceCapability: source, network: 'testnet', rpcUrl: source.pins.endpoint, journal, bridgeFor: () => ({}) },
      nativeSellerCommitment: createDevnetNativeCommitmentCapability({ authority: 'TEST-RUN-retained-lane0' }),
      nativeAgreementPayment: source,
    },
  });
  return { source, protocol, service: w.serviceWith(protocol) };
}

function proofNode(w, readBlock = value => value, rc35 = false) {
  const ok = response => Response.json({ result: 200, response, require_reply: false, extra: null });
  w.readNode = (message, data) => {
    if (message === 'getAddressNonce') return ok(w.chainNonce);
    if (message === 'getLastBlockNumber') return ok(w.head);
    if (message === 'getNetworkInfo') return rc35
      ? ok(rc35NetworkInfo({ currentHeight: w.head, chainId: w.networkInfo.chainId }))
      : ok({ ...w.networkInfo, nodeVersion: { version: '1.0.0-rc.33' },
        forks: { ...w.networkInfo.forks, referenceBlockRoom10: { activated: true } } });
    if (message === 'getBlockByNumber' && data.blockNumber > 0) return ok(readBlock({ ...block(data.blockNumber, []),
      validation_data: { chainIdentity: w.native.source.pins.chainIdentity } }));
    if (message === 'getTransactionHistory') return ok([]);
    if (message === 'getTransactionStatus') return Response.json(rc35 ? rc35UnknownStatus(w.head) : { result: 404, response: { state: 'unknown', checkedThroughBlock: w.head }, require_reply: false, extra: { reason: 'not_found' } });
    if (message === 'getTxByHash') return Response.json(rc35 ? rc35UnknownTransaction(w.head) : { result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock: w.head } });
  };
}

// Start at a committed Agreement and drive the real approval, handoff and guard. Only the
// fixture wallet signs, with the same admission, key journal and effect boundary as the host.
export async function driverPayment(t, stop = 'after-key', prior, { rc35 = false } = {}) {
  const effect = await boundaryWorld(t);
  const w = prior?.w ?? await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: effect.op.pinVersion });
  const bindHistory = () => effect.resetBoundary({ history: createEffectHistory({ journal: w.durable }) });
  bindHistory();
  const deadline = w.clock + 1_800_000;
  const { accountId, wallet: signer } = w;
  const idempotencyKey = prior ? 'TEST-next' : 'TEST-driver';
  const { operationId, token, key } = await w.seedCommitted(idempotencyKey, { deadline, createNonce: prior ? 2 : 1 });
  const current = () => w.ops.get(accountId, operationId);
  // The seeded row carries a stand-in terms hash. The script's recovery compares the real one, which the client saves on prepare.
  w.db.prepare('UPDATE operations SET terms_hash = ? WHERE id = ?').run(contentHash(current().terms), operationId);
  const { jobId } = current().terms.protocol;
  const laneKey = walletLaneKey(key), lane = await w.durable.get(laneKey);
  const terms = { deadline, payoutBindings: [{ payeeAddress: w.seller.address }] };
  lane.signedTransaction.content.data = ['storageProgram', { metadata: { artifactKind: 'Agreement' }, data: { jobId, terms } }];
  await w.durable.put(laneKey, lane);

  let { source, protocol, service } = compose(w);
  if (prior) {
    // The earlier order ended with proof that its payment can no longer land, so nothing is left to acknowledge.
    assert.deepEqual(ordersForReview(w, operationId), []);
  }
  // Supply the Agreement deadline also on the wallet's projection of the retained fixture.
  const purchases = { findByJobId(id) {
    if (id !== jobId) return null;
    const row = structuredClone(current());
    row.state.protocol.agreement.terms.deadline = deadline;
    return row;
  } };
  const op = { ...effect.op, operationId, lane: nativeWalletLaneKey(source.pins, signer.address) };
  const history = () => createEffectHistory({ journal: w.durable }).readLane({ lane: op.lane });
  const clock = { now: () => w.clock, setTimer: setTimeout, clearTimer: clearTimeout };
  const selection = { accountId, walletAddress: signer.address, protocol: client.OFFLINE_AGREEMENT_MODE,
    listingId: 'TEST-listing', version: 1, seller: w.seller.claim, publicEndpoint: 'https://seller.example', idempotencyKey };
  const signatures = [], requests = [], sends = [];
  let artifact;
  // The effect boundary reads the bytes from the journal, including after a reopen. The
  // scripted transport accepts one native transfer and supplies its receipt to the client.
  const dispatch = () => effect.boundary.dispatchPass(artifact, (bytes, final) => final(() => {}, async () => {
    sends.push(Buffer.from(bytes));
    const tx = JSON.parse(bytes.toString());
    await w.sendRecorded({ operationId }, tx);
    w.node.set({ operationId }, tx);
    return { success: true, data: { hash: tx.hash } };
  }));
  const keyRow = async () => (await w.durable.entries()).find(([name, row]) => name.startsWith('devnet/payment-key/') && row.operationId === operationId);
  const wallet = { async request(request) {
    if (request.method === 'sign') return { success: true, data: { signature: signer.signHex(request.params[0]) } };
    requests.push({ guard: current().state.protocol.nativePaymentRequestHash, prepared: (await keyRow())?.[1] });
    return duringPayment(source, purchases, request, async () => {
      if (stop === 'before-key') throw new Error('TEST-stop before key');
      if (stop === 'closed-unused') return { success: false, data: null, error: { code: 'upstream_unavailable' } };
      const content = { ...walletPaymentContent(request.params[0].content), reference_block: REFERENCE };
      const options = { ...source, purchases, stopped: () => false, requirePass: true };
      const observed = await paymentAgreement(options, content);
      const check = () => checkBuyerSignature(options, content, observed, clock);
      artifact = await effect.boundary.signPass(op, async () => {
        const { result } = await paymentKeyCall(source, content, check, () => {
          const tx = signedTransfer(content, signer);
          signatures.push(tx.hash);
          return { result: tx };
        }, observed);
        if (stop === 'after-key') effect.clock.advance(AUTHORITY_READ_DEADLINE_MS + 1);
        return Buffer.from(JSON.stringify(result));
      });
      if (stop === 'after-copy') throw new Error('TEST-stop after copy');
      return dispatch();
    });
  } };
  const retained = () => ({ accountId, operationId, token, operation: current() });
  const run = () => {
    const latch = createRunLatch();
    // This fixture has a payment reader but no seller delivery. Bound the delivery poll to one read.
    const active = { ...service, async verifyDeal(input) {
      const result = await service.verifyDeal(input);
      latch.stop('TEST-end-of-payment');
      return result;
    } };
    // The script's own recovery over the real client, as composeTestnetBuyer adds it for a retained purchase.
    const recovery = paidRecovery({ service, protocol, accountId, operationId, db: w.db, ops: w.ops, coordinates: w.coordinates, sourceCapability: source });
    return resumePurchase({ buyer: { service: active, wallet, accountId, walletAddress: signer.address, soleRetainedPurchase: retained, ...recovery },
      passiveReadback: w.compose({ passiveOnly: true }), latch, record: createRunRecord(new Date(w.clock).toISOString()),
      selection, clock, retained: retained(), tokenWindowEnd: w.clock + TOKEN_WINDOW_MS });
  };
  const record = await run();
  assert.equal(requests.length, 1, JSON.stringify(record.steps));
  assert.equal(signatures.length, Number(!['before-key', 'closed-unused'].includes(stop)), JSON.stringify(record.steps));
  const restart = async () => {
    await w.restart();
    ({ source, protocol, service } = compose(w));
    bindHistory();
  };
  const atHead = async (head, readBlock, call) => {
    proofNode(w, readBlock, rc35);
    w.head = head;
    try { return await call(); }
    finally { delete w.readNode; delete w.head; }
  };
  const cancel = async (head, readBlock) => (await atHead(head, readBlock, () => service.cancel({ accountId, operationId }))).cancelled;
  const runAt = head => atHead(head, undefined, run);
  const events = type => w.ops.history(operationId).filter(event => event.type === type);
  const counts = () => ({ requests: requests.length, signatures: signatures.length, sends: sends.length + w.sends(),
    payments: events('settled_verified').length, guards: events('protocol_native_wallet_guard_issued').length });
  return { w, current, history, requests, signatures, sends, keyRow, counts, record, restart, cancel, run, runAt, dispatch, operationId };
}
