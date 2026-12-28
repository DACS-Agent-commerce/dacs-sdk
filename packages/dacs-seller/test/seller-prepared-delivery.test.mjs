import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deserialize, serialize } from 'node:v8';
import { sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { createDeliverableWalletJournal } from '../src/dacs/deliverable-wallet-journal.mjs';
import { createNativeDemDeliveryCapability } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { privateDirectory } from './helpers/approval-channel-world.mjs';
import { paidDelegatedHostWorld } from './helpers/delegated-host.mjs';
import { commandRows } from './helpers/delegated-command-world.mjs';
import { transportPath } from './helpers/delegated-custody-fixture.mjs';
import { readInactiveForkNetworkInfo } from './helpers/network-info.mjs';
import { PAST_LEASE_MS, PAYMENT_ANSWER_WAIT_MS, SESSION_MS } from './helpers/payment-expiry-world.mjs';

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
    if (!signedProjection) return { status: 'absent' };
    const { node, sellerKey } = host.native;
    const result = await node.reader.read(logicalAddress, { expectedWriter: sellerKey.claim, expectedArtifactKind: 'Deliverable', expectedDeliveryBinding: deliveryBinding, signedProjection });
    return result.status === 'present' ? { ...result, signedProjection } : { status: 'absent' };
  };
  const nativeDemDelivery = createNativeDemDeliveryCapability({
    authority: 'TEST-delivery-journal', submitAuthorized: journal.submitAuthorized, read,
    reconcile: async input => {
      const result = await read(input);
      return result.status === 'present' ? { status: 'complete', reconciliationId: result.receipt.transactionRef.value, observedAt: result.receipt.observedAt } : result;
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
  await waiting.promise;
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
