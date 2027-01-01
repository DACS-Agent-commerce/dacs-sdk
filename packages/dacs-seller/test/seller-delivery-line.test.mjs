import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { contentHash } from '@kynesyslabs/dacs';
import { deliveryLine } from '../src/devnet-demo/delivery-line.mjs';
import { deliverySweep } from '../src/devnet-demo/delivery-sweep.mjs';
import { JOBS, T0, killedSeller, openLines, openSignLineWorld, sellerFiles, signLines } from './helpers/open-sign-line-world.mjs';
import { losingNode, passWindow } from './helpers/lost-write-node.mjs';

// Imported after the world helpers, which install the client's purchase-admission hook first.
const { QUALIFIED_LEGACY_ROOM1_COMMIT } = await import('@kynesyslabs/dacs/substrate');
const { NONCE, REFERENCE_BLOCK, WINDOW_BUILD, askedLineSeller, knownVersion, toldLines, windowNetworkInfo } = await import('./helpers/asked-line-world.mjs');
const { sourceBinding } = await import('./helpers/d5-policy-fixtures.mjs');

for (const cut of ['started', 'sending']) {
  test(`an approved delivery waits for its own transport proof after a stop at ${cut}`, { timeout: 300_000 }, async t => {
    const files = sellerFiles(t), jobId = JOBS[0];
    await killedSeller(t, files, cut, 'delivery', { windowed: true });
    const [line] = openLines(files.directory);
    assert.equal(line.walletAsked, true);
    let unavailable = false, missed = 0;
    const seller = await openSignLineWorld(t, files, { open: true, deployment: windowDeployment(t), now: () => T0 + 600_000, script(node) {
      Object.assign(node, { version: '1.0.0-rc.33', room10: true });
      losingNode({ node }, { next: 'lands', unsent: node.confirms[0].hash });
      const reply = node.reply;
      node.reply = row => {
        if (unavailable && row.body?.params[0]?.message === 'getBlockByNumber' && row.body.params[0].data.blockNumber > 0) {
          missed++;
          throw new Error('TEST awaiting a confirmed block');
        }
        return reply(row);
      };
    } });
    await seller.pay(jobId);
    const { delivery } = await seller.records(jobId), { node } = seller;
    const [first] = node.confirms;
    const saved = () => seller.world.session.transport.journal.get(`devnet/native-transfer/${first.hash}`);
    const held = () => {
      assert.deepEqual(openLines(files.directory).map(row => row.reservationId), [line.reservationId]);
      assert.deepEqual([node.confirms, node.broadcasts], [[first], []]);
    };
    held();
    const session = { jobId, stage: 'native-payment-evidenced', nativeEvidenceWork: { nativeReceipt: {} } };
    await deliverySweep.run(session, () => false, async () => {
      const read = () => seller.world.port.artifactAnchor.readRetained(delivery);
      await passWindow(node, read);
      const closing = (await saved()).closing.block;
      assert.equal(closing.number, node.head - 16);
      node.head--;
      // Starting the wallet reconciles its ledger against the live transport and chain.
      await seller.world.restart();
      held();
      node.head++;
      assert.equal(deliverySweep.proven(await read(), delivery.logicalAddress, contentHash(delivery.artifact)), true);
      assert.equal((await saved()).failure.blockNumber, closing.number);
      unavailable = true;
      await seller.world.restart();
      held();
      assert.ok(missed > 0);
      unavailable = false;
      await seller.world.restart();
      assert.deepEqual(signLines(files.directory).ended, [{ reservationId: line.reservationId, outcome: 'released', reason: 'never-executed' }]);
      assert.equal((await seller.publish(delivery)).status, 'present');
    });
    assert.equal((await seller.publish(delivery)).status, 'present');
    assert.deepEqual(node.confirms.map(tx => tx.content.nonce), [first.content.nonce, first.content.nonce]);
    assert.deepEqual(node.broadcasts, [node.confirms[1]]);
    assert.equal(node.applied.size, 1);
    assert.deepEqual(signLines(files.directory).ended.map(row => row.reason ?? row.outcome), ['never-executed', 'spent']);
  });
}

for (const used of [false, true]) for (const known of [false, true]) test(
  `a dispatched delivery at ${used ? 'a used' : 'an unused'} number ${known ? 'waits the full window on another known build' : 'ends only on the build its transport row names'}`, async t => {
  const marks = new Map(), artifactJournal = {
    withOwnedOrAcquiredLane: (_key, work) => work(),
    get: async key => structuredClone(marks.get(key)),
    put: async (key, value) => marks.set(key, structuredClone(value)),
    async compareAndPut(key, expected, value) {
      assert.deepEqual(marks.get(key), expected);
      await this.put(key, value);
    },
  };
  const seller = await askedLineSeller(t, { searched: true, artifactJournal: known ? artifactJournal : undefined }), { chain } = seller, tx = seller.ownWrite(), told = toldLines(t), key = `devnet/native-transfer/${tx.hash}`;
  const number = REFERENCE_BLOCK + 11, { network, chainIdentity } = sourceBinding, reason = used ? 'number-used' : 'chain-unproven';
  seller.saveSigned(tx, 'TEST-operation-delivery');
  if (used) chain.include(seller.otherWrite(), REFERENCE_BLOCK);
  chain.head = number + 16;
  const closing = { build: '1.0.0-rc.33', block: { number, hash: chain.blockHash(number) } };
  const closed = { hash: tx.hash, nonce: NONCE, signedTransaction: tx, networkBinding: { network, chainIdentity }, storageWriteReferenceBlock: REFERENCE_BLOCK, storageWriteTries: { count: 0, lastAt: T0 }, closing };
  const ended = { ...closed, stage: 'failed', failure: { blockNumber: number, nonceFence: NONCE - 1 } };
  seller.history.push([key, null]);
  const held = async (row, expected) => {
    seller.history.at(-1)[1] = row;
    assert.deepEqual(await seller.reconcile(), { released: [], held: [expected] });
    assert.equal((await seller.line()).outcome, null);
  };
  await held({ ...closed, stage: 'broadcast-accepted' }, 'wallet-asked');
  await held({ ...ended, closing: { block: closing.block } }, 'wallet-asked');
  if (known) knownVersion(t, '1.0.0-rc.34');
  const other = version => ({ ...windowNetworkInfo(), nodeVersion: { version } }), whole = { ...chain.forks };
  chain.answer = message => (message === 'getNetworkInfo' ? other(known ? '1.0.0-rc.34' : '1.0.0-rc.36') : undefined);
  if (known) {
    const head = chain.head;
    await held(ended, used ? 'number-used' : 'wallet-asked');
    assert.deepEqual(marks.get('dacs/approval-closing/v1/' + tx.hash).block, {
      number: head, hash: chain.blockHash(head), build: WINDOW_BUILD.replace('rc.33', 'rc.34'),
    });
    chain.head = head + 15;
    await held(ended, used ? 'number-used' : 'wallet-asked');
    chain.head++;
    assert.deepEqual(await seller.reconcile(), { released: [seller.reservationId], held: [] });
    return;
  }
  const sign = t.mock.method(seller.key, 'signHex'), rpc = t.mock.method(chain.proof.source, 'fetchImpl');
  await held(ended, reason);
  assert.match(told().at(-1).says, /the node version and reference block window do not match a known build/);
  // A known build cannot replace a transport close ahead of its head.
  const reviewed = { version: '1.0.0-rc.35', commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false };
  const head = chain.head;
  chain.head = number - 1;
  chain.answer = message => (message === 'getNetworkInfo' ? { ...windowNetworkInfo(), nodeVersion: reviewed } : undefined);
  await held(ended, reason);
  assert.match(told().at(-1).says, /the node reports another build than the one its saved closing block was read on/);
  const sends = rpc.mock.calls.filter(({ arguments: [, { body }] }) => ['confirmTx', 'broadcastTx'].includes(JSON.parse(body).params[0].extra));
  assert.deepEqual({ signatures: sign.mock.callCount(), sends: sends.length }, { signatures: 0, sends: 0 });
  chain.head = head;
  chain.answer = message => { if (message === 'getNetworkInfo') throw new Error('TEST the read failed'); };
  await held(ended, reason);
  chain.answer = () => undefined;
  delete chain.forks.referenceBlockRoom10;
  chain.build = { commit: QUALIFIED_LEGACY_ROOM1_COMMIT, connectionGeneration: chain.connectionId };
  await held(ended, used ? 'number-used' : 'wallet-asked');
  assert.match(told().at(-1).says, /only a person can close it/);
  Object.assign(chain, { forks: whole, build: null });
  assert.deepEqual(await seller.reconcile(), { released: [seller.reservationId], held: [] });
});

for (const [artifactKind, label] of [['Deliverable', 'deliverable'], ['SettlementEvidence', 'evidence']]) {
  test(`the closing block follows the exact approved ${artifactKind} dispatch`, () => {
    const jobId = JOBS[0], logicalAddress = `dacs4:${label}:${jobId}`, hash = '1'.repeat(64), lane = 'TEST-lane';
    const content = { jobId, logicalAddress, artifactKind };
    const line = { operationId: 'TEST-operation', referenceBlock: 1, request: { content } };
    const create = { metadata: { logicalAddress, artifactKind, artifactBinding: content }, data: { jobId } };
    const signedTransaction = { hash, content: { type: 'storageProgram', nonce: 1, reference_block: 1, data: [null, create] } };
    const bytes = Buffer.from(JSON.stringify(signedTransaction)).toString('base64');
    const operation = { operationId: line.operationId, artifactHash: '2'.repeat(64), pinVersion: 'TEST-pin' };
    const records = [{ ...operation, state: 'signed', bytes }, { ...operation, state: 'dispatch-started' }];
    const pins = { network: 'testnet', chainIdentity: '3'.repeat(64), pinVersion: operation.pinVersion };
    const block = { number: 12, hash: '4'.repeat(64) }, key = `devnet/native-transfer/${hash}`;
    const saved = { hash, nonce: 1, stage: 'failed', signedTransaction, networkBinding: pins, storageWriteReferenceBlock: 1,
      storageWriteTries: { count: 0, lastAt: T0 }, failure: { blockNumber: 12, nonceFence: 0 }, closing: { block, build: '1.0.0-rc.33' } };
    const check = (rows, history = records, approved = line) => deliveryLine.closed(approved, history, rows, lane, pins);
    const rows = [[key, saved], [lane, saved]];
    assert.deepEqual(check(rows), { hash, block, version: '1.0.0-rc.33', reference: 1 });
    const kept = build => ({ ...line, closingBlock: { ...block, ...(build ? { build } : {}) } });
    assert.deepEqual(check(rows, records, kept('1.0.0-rc.33 [[true,null],[null,null]]')), check(rows), 'the ledger saved the same block with its build');
    assert.equal(check(rows, records, kept()), null, 'the ledger saved the same block without a build');
    assert.equal(check(rows.slice(1)), null);
    assert.equal(check(rows, records.slice(0, 1)), null);
    assert.equal(check(rows, [records[0], { ...records[1], operationId: 'other' }]), null);
    assert.equal(check(rows, records, { ...line, request: { content: { ...content, jobId: JOBS[1] } } }), null);
    assert.equal(check(rows, records, { ...line, closingBlock: { ...block, hash: '5'.repeat(64) } }), null);
    assert.equal(check([[key, saved], [lane, { ...saved, stage: 'broadcast-started' }]]), null);
    for (const change of [
      { hash: '6'.repeat(64) }, { signedTransaction: { ...signedTransaction, signature: 'other' } },
      { networkBinding: { ...pins, chainIdentity: '7'.repeat(64) } }, { closing: { block: null } },
      { closing: { block } }, { closing: { block, build: '0.9.8' } }, { closing: { block, build: null } },
      { failure: { blockNumber: 12, nonceFence: 1 } }, { failure: { unsent: true } },
    ]) assert.equal(check([[key, { ...saved, ...change }]]), null);
  });
}
