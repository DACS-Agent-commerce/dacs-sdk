import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deserialize, serialize } from 'node:v8';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } from '@kynesyslabs/dacs/substrate';
import { DACS_SELLER_HTTP_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { createDeliverableWalletJournal } from '../src/dacs/deliverable-wallet-journal.mjs';
import { deliverySweep } from '../src/devnet-demo/delivery-sweep.mjs';
import { createNativeDemDeliveryCapability, deadRefusedCreate, isDeadRefusedCreate } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { privateDirectory } from './helpers/approval-channel-world.mjs';
import { paidDelegatedHostWorld } from './helpers/delegated-host.mjs';
import { commandRows } from './helpers/delegated-command-world.mjs';
import { transportPath } from './helpers/delegated-custody-fixture.mjs';
import { readInactiveForkNetworkInfo } from './helpers/network-info.mjs';
import { expiryWorld, HELD, ONE_OF_EACH, PAST_LEASE_MS, PAYMENT_ANSWER_WAIT_MS, SESSION_MS } from './helpers/payment-expiry-world.mjs';

const approval = { approval: { release: async () => {} } };
async function world(t, nativeOptions, wait) {
  let host, signs = 0, sends = 0, readable = true;
  const journal = createDeliverableWalletJournal({
    path: join(nativeOptions.directories.wallet, 'deliverable.sqlite'),
    readNetworkInfo: readInactiveForkNetworkInfo,
    readAccountNonce: async () => ({ nonce: host.native.node.accountNonce(host.native.sellerKey.address), blockHeight: host.native.node.blockHeight() }),
    readTransactionState: async ({ txHash }) => {
      if (!readable) throw new Error('TEST awaiting readback');
      return { state: host.native.node.transactionState(txHash), checkedThroughBlock: host.native.node.blockHeight() };
    },
    approveAhead: async () => approval,
    approveSendAhead: async () => { await wait?.(); return approval; },
    signCreate: async ({ logicalAddress, artifact, artifactKind, deliveryBinding }, { authorize }) => {
      assert.equal(authorize(), true);
      signs++;
      const { node, sellerKey } = host.native, { content } = node.create(sellerKey, { logicalAddress, artifact, artifactKind });
      content.data[1].metadata.deliveryBinding = structuredClone(deliveryBinding);
      content.gcr_edits[1].context.data = { variables: structuredClone(content.data[1]), metadata: structuredClone(content.data[1].metadata) };
      const hash = sha256Hex(JSON.stringify(content)), signature = { type: 'ed25519', data: sellerKey.signWallet(hash) };
      return { txHash: hash, signedTransaction: JSON.stringify({ content, hash, signature }), nonce: content.nonce };
    },
    broadcast: async ({ signedTransaction }) => { sends++; host.native.node.receive(signedTransaction); },
  });
  t.after(() => journal.close());
  const read = async ({ logicalAddress, deliveryBinding }) => {
    const signedProjection = await journal.readSignedProjection({ logicalAddress });
    if (!signedProjection) return { status: 'absent', reason: 'the journal has no signed Deliverable' };
    const { node, sellerKey } = host.native;
    const result = await node.reader.read(logicalAddress, { expectedWriter: sellerKey.claim, expectedArtifactKind: 'Deliverable', expectedDeliveryBinding: deliveryBinding, signedProjection });
    return result.status === 'present' ? { ...result, signedProjection } : { status: 'absent', reason: 'the Deliverable is not yet visible' };
  };
  const nativeDemDelivery = createNativeDemDeliveryCapability({
    authority: 'TEST-delivery-journal', submitAuthorized: journal.submitAuthorized, read,
    reconcile: async input => {
      const result = await read(input);
      return result.status === 'present' ? { status: 'complete', reconciliationId: result.receipt.transactionRef.value, observedAt: result.receipt.blockRef.timestamp } : result;
    },
    verifyReceipt: async ({ logicalAddress, report, receipt, receiptContentHash, deliveryBinding, signedProjection }) =>
      host.native.node.reader.verifyReceipt({ logicalAddress, artifact: report, receipt, receiptContentHash, deliveryBinding,
        expectedWriter: host.native.sellerKey.claim, artifactKind: 'Deliverable', signedProjection: signedProjection ?? await journal.readSignedProjection({ logicalAddress }) }),
  });
  host = await paidDelegatedHostWorld(t, { nativeOptions, capabilities: built => ({ ...built, nativeDemDelivery, resumeDeliverableCreate: journal.resume }) });
  return { ...host, journal, countsOf: () => [signs, sends], setReadable: value => { readable = value; } };
}

if (process.argv[2] === 'prepare') {
  const options = deserialize(readFileSync(0)), waiting = Promise.withResolvers();
  const w = await world({ mock, after() {} }, options, () => { waiting.resolve(); return new Promise(() => {}); });
  const session = await w.session(), { jobId } = session;
  const ask = async route => w.command(session, { route, requestId: 'TEST-' + route.split('/').pop(), payload: await w.payload(session, route) });
  for (const route of [paths.proposals, paths.commitments]) assert.equal((await ask(route)).status, 200);
  w.paymentTransfer(session);
  const payment = ask(paths.payments);
  const early = await Promise.race([waiting.promise, payment]);
  assert.equal(early, undefined, 'payment returned before send approval');
  w.advance(PAYMENT_ANSWER_WAIT_MS);
  assert.equal((await payment).json.result.answer.reason, 'payment_in_progress');
  writeFileSync(join(options.directories.wallet, 'checkpoint'), serialize({ jobId, retained: w.native.retain(), counts: w.countsOf() }));
  process.kill(process.pid, 'SIGKILL');
}

test('the seller finishes the prepared delivery after the session ends under a fresh payment claim', { timeout: 300_000 }, async t => {
  const directories = { data: privateDirectory(t), wallet: privateDirectory(t) };
  const options = { directories, stewardTag: 'TEST-prepared-delivery' };
  const child = spawnSync(process.execPath, ['--experimental-vm-modules', fileURLToPath(import.meta.url), 'prepare'],
    { input: serialize(options), timeout: 60000 });
  assert.ifError(child.error);
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
  const { jobId, retained, counts } = deserialize(readFileSync(join(directories.wallet, 'checkpoint')));
  assert.deepEqual(counts, [1, 0]);
  const w = await world(t, { ...options, retained });
  const logicalAddress = 'dacs4:deliverable:' + jobId, marker = () => w.journal.withheldMarkerOf({ jobId, logicalAddress });
  const command = commandRows({ path: transportPath(directories.data) }).find(row => row.route === paths.payments);
  assert.deepEqual([command.state, marker()], ['completed', 'prepared']);
  const sweep = () => w.agent().newPaymentPass()();
  w.advance(PAST_LEASE_MS);
  await sweep();
  assert.deepEqual(w.countsOf(), [0, 0]);
  w.advance(SESSION_MS);
  w.setReadable(false);
  await sweep();
  assert.deepEqual([marker(), w.countsOf()], ['prepared', [0, 0]]);
  w.setReadable(true);
  w.advance(PAST_LEASE_MS);
  await Promise.all([sweep(), sweep()]);
  w.advance(PAST_LEASE_MS);
  await sweep();
  assert.deepEqual([w.countsOf(), w.counts.buyerTransfers, w.createsAt(logicalAddress)], [[0, 1], 1, 1]);
  assert.equal(w.agent().stageOf(jobId), 'delivered');
});

// A wallet that kept a signed Deliverable and lost the answer to its first broadcast.
// The anchor reads the original window independently of the journal's transaction reader.
async function droppedDelivery(t, mode) {
  const path = join(privateDirectory(t), 'dropped.sqlite'), signed = [], sent = [], approvals = [];
  let w, journal, reference, reads = 0, readable = true;
  const node = () => w.native.node, seller = () => w.native.sellerKey;
  // One execution window to the close, then a second window and the safety margin.
  const proofHeight = () => reference + 2 * EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  const over = () => node().blockHeight() >= proofHeight() &&
    node().retain().blocks.slice(reference, proofHeight() + 1).every(b => b.status === 'confirmed' && !b.content.ordered_transactions.includes(signed[0].hash));
  const open = () => createDeliverableWalletJournal({
    path, readNetworkInfo: readInactiveForkNetworkInfo, now: () => w.native.clock(),
    readAccountNonce: async () => ({ nonce: node().accountNonce(seller().address), blockHeight: node().blockHeight() }),
    readTransactionState: async ({ txHash }) => {
      if (mode === 'lost at approval' && !readable) throw new Error('transaction reader unavailable');
      if (txHash === signed[0]?.hash && over() && !node().hasTransaction(txHash)) {
        return { state: 'never-executed', numberUsedBy: null, sameLogicalAddress: false };
      }
      return { state: node().transactionState(txHash), checkedThroughBlock: node().blockHeight() };
    },
    approveAhead: async input => {
      approvals.push(input.logicalAddress);
      if (approvals.length === 2) readable = false;
      return approval;
    },
    approveSendAhead: async () => approval,
    signCreate: async (input, { authorize }) => {
      assert.equal(authorize(), true);
      const content = signed.length ? structuredClone(signed[0].content) : node().create(seller(), input).content;
      if (!signed.length) reference = node().blockHeight();
      content.reference_block = node().blockHeight();
      const hash = sha256Hex(JSON.stringify(content)), signature = { type: 'ed25519', data: seller().signWallet(hash) };
      signed.push({ content, hash, signature });
      return { txHash: hash, signedTransaction: JSON.stringify(signed.at(-1)), nonce: content.nonce };
    },
    broadcast: async ({ signedTransaction }) => {
      sent.push(signedTransaction);
      if (sent.length === 1) throw new Error('broadcast answer unavailable');
      node().receive(signedTransaction);
    },
  });
  t.after(() => journal?.close());
  const read = async ({ logicalAddress, deliveryBinding, report }) => {
    const signedProjection = await journal.readSignedProjection({ logicalAddress });
    if (!signedProjection) return { status: 'absent', reason: 'the journal has no signed Deliverable' };
    if (node().hasTransaction(signedProjection.hash)) {
      const result = await node().reader.read(logicalAddress, { expectedWriter: seller().claim, expectedArtifactKind: 'Deliverable', expectedDeliveryBinding: deliveryBinding, signedProjection });
      return { ...result, signedProjection };
    }
    if (!over() || mode === 'miss') return { status: 'absent', reason: 'no Deliverable was found at this address' };
    if (mode === 'no proof') return deadRefusedCreate('no window review', logicalAddress);
    const input = { logicalAddress, artifactKind: 'Deliverable', artifact: report, deliveryBinding };
    const other = mode === 'other hash' || (mode === 'changed at claim' && ++reads > 1);
    return deliverySweep.review({ retainedHash: async () => other ? 'a'.repeat(64) : signed[0].hash },
      { input, inputHash: sha256Hex(canonicalize(input)), transaction: signed[0] },
      deadRefusedCreate('the complete window is empty', logicalAddress), async () => node().accountNonce(seller().address) + 1);
  };
  w = await expiryWorld(t, { capabilities: built => {
    journal ??= open();
    const nativeDemDelivery = createNativeDemDeliveryCapability({
      authority: 'TEST-dropped-delivery', submitAuthorized: journal.submitAuthorized, read,
      reconcile: async input => {
        const result = await read(input);
        if (isDeadRefusedCreate(result)) return { status: 'absent', reason: result.reason };
        return result.status === 'present' ? { status: 'complete', reconciliationId: result.receipt.transactionRef.value, observedAt: result.receipt.blockRef.timestamp } : result;
      },
      verifyReceipt: async ({ logicalAddress, report, receipt, receiptContentHash, deliveryBinding, signedProjection }) =>
        node().reader.verifyReceipt({ logicalAddress, artifact: report, receipt, receiptContentHash, deliveryBinding,
          expectedWriter: seller().claim, artifactKind: 'Deliverable', signedProjection: signedProjection ?? await journal.readSignedProjection({ logicalAddress }) }),
    });
    return { ...built, nativeDemDelivery, resumeDeliverableCreate: journal.resume };
  } });
  await w.pay('first');
  assert.deepEqual([signed.length, sent.length, approvals.length], [1, 1, 1]);
  if (mode === 'restart') {
    journal.close();
    journal = null;
    await w.restart();
  }
  w.advance(SESSION_MS + PAST_LEASE_MS);
  const pass = () => w.agent().newPaymentPass()();
  await pass();
  assert.deepEqual([signed.length, sent.length], [1, 1]);
  if (mode === 'included') node().receive(sent[0]);
  for (let height = node().blockHeight(); height < proofHeight(); height++) node().nextBlock()();
  assert.ok(node().blockHeight() >= proofHeight());
  w.advance(3_600_001);
  await (mode === 'concurrent' ? Promise.all([pass(), pass()]) : pass());
  return { w, sent, signed, approvals, reads };
}

for (const mode of ['in place', 'restart', 'concurrent', 'included']) {
  test('the seller completes the paid delivery after the session ends, ' + mode, HELD, async t => {
    const { w, signed, sent, approvals } = await droppedDelivery(t, mode);
    const count = mode === 'included' ? 1 : 2;
    assert.deepEqual([signed.length, sent.length, approvals.length], [count, count, count]);
    assert.equal(new Set(signed.map(tx => tx.hash)).size, count);
    assert.deepEqual(sent.map(text => JSON.parse(text)), signed);
    assert.equal(w.agent().stageOf(w.s.jobId), 'delivered');
    assert.deepEqual(w.effects(), ONE_OF_EACH);
  });
}
for (const mode of ['miss', 'no proof', 'other hash', 'changed at claim', 'lost at approval']) {
  test('the seller holds the retained Deliverable with ' + mode, HELD, async t => {
    const { w, signed, sent, approvals, reads } = await droppedDelivery(t, mode);
    if (mode === 'changed at claim') assert.ok(reads >= 2);
    assert.deepEqual([signed.length, sent.length, approvals.length], [1, 1, mode === 'lost at approval' ? 2 : 1]);
    assert.equal(w.agent().stageOf(w.s.jobId), 'native-payment-evidenced');
    assert.deepEqual(w.effects(), { ...ONE_OF_EACH, deliverable: 0, deliveryEvidence: 0 });
  });
}
