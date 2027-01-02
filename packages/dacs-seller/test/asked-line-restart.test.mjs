// A seller process killed after its key was asked and before anything of the signature was saved, and its next starts: real processes
// over the production wallet session, the real policy ledger, the wallet's own history and the client's scripted node, whose last block
// a test moves. The line is held with a message until the window is proven, ends once, and its number then serves a normal approval. A
// new purchase meanwhile gets an answer it may repeat, reaches no commitment and so no payment, and its commitment is sent once the line
// has ended (asked-line-purchase.test.mjs takes such a purchase through a running host to its payment evidence).
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { JOBS, T0, killedSeller, openLines, openSignLineWorld, sellerFiles, signLines, writeKind } from './helpers/open-sign-line-world.mjs';
import { jsonResponse, ok, replayNode, spyTransactionSignatures } from './helpers/seller-node-wallet-world.mjs';
import { approvalLedgerLines } from './helpers/seller-wallet-session-world.mjs';
import { jobCallerWorld } from './helpers/seller-job-caller-world.mjs';
import { losingNode, spendNumber } from './helpers/lost-write-node.mjs';

// Imported after the world helpers, which install the client's purchase-admission hook first.
const { toldLines, windowNetworkInfo } = await import('./helpers/asked-line-world.mjs');
const { JOB } = await import('./helpers/protocol-fixture.mjs');
const { NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');

const PROCESS_TEST_TIMEOUT_MS = 300_000;
const CLOSED_FORMAT = 'dacs-node2-seller-policy-wallet-closed/v1';
// The scripted node is at block 1 when the key is asked, so block 12 closes the line and block 28 proves it over.
const REFERENCE_BLOCK = 1, CLOSES_AT = REFERENCE_BLOCK + 11, OVER_AT = CLOSES_AT + 16;
const TX_HASH = '9'.repeat(64);
// Lets `chain.head` be the node's last block.
const lastBlock = (chain, windowed = false) => (node) => {
  node.reply = (row) => {
    const message = row.body?.params?.[0]?.message;
    if (windowed && message === 'getNetworkInfo') return jsonResponse(ok(windowNetworkInfo()));
    if (message === 'getLastBlockNumber') return jsonResponse(ok(chain.head));
  };
};
const closedLines = (directory) => approvalLedgerLines(directory).filter(({ format }) => format === CLOSED_FORMAT);
const causesOf = (error) => { const links = []; for (let link = error; link instanceof Error && links.length < 16; link = link.cause) links.push(`${link.code}: ${link.message}`); return links.join(' <- '); };

for (const [kind, artifactKind] of [['commitment', 'FinalityCommitmentRecord'], ['delivery', 'Deliverable']]) {
  test(`a ${artifactKind} whose key was asked by a process killed before the signature was saved is held at each start with a message, ends once after its proven window, and is then approved, signed and sent once`, { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
    const files = sellerFiles(t), told = toldLines(t), chain = { head: REFERENCE_BLOCK };
    await killedSeller(t, files, 'after-key', kind);
    const [line] = openLines(files.directory);
    assert.deepEqual([line.walletAsked, line.referenceBlock, line.request.content.nonce], [true, REFERENCE_BLOCK, 1], 'the line names the transaction the key was asked for');
    const signatures = await spyTransactionSignatures(t.mock), seller = await openSignLineWorld(t, files, { open: true, script: lastBlock(chain, true), deployment: windowDeployment(t) });
    for (const head of [CLOSES_AT - 1, CLOSES_AT, OVER_AT - 1]) {
      chain.head = head;
      await seller.world.restart();
      assert.deepEqual([openLines(files.directory).map(({ reservationId }) => reservationId), signatures.length, seller.sent()], [[line.reservationId], 0, []], `held at block ${head}`);
    }
    assert.deepEqual(closedLines(files.directory).map(({ reservationId, closingBlock }) => [reservationId, closingBlock.number]), [[line.reservationId, CLOSES_AT]], 'one closing block, saved before it is counted from');
    chain.head = OVER_AT;
    await seller.world.restart();
    assert.deepEqual(signLines(files.directory).ended, [{ reservationId: line.reservationId, outcome: 'released', reason: 'never-executed' }]);
    assert.deepEqual([signatures.length, seller.sent()], [0, []], 'the end of the line signs and sends nothing');
    await seller.world.restart();
    assert.equal(signLines(files.directory).ended.length, 1, 'ended once');
    const [held, ended, ...more] = told();
    assert.deepEqual([held.state, held.reason, held.reservationId, ended.state, ended.reason, more], ['open', 'wallet-asked', line.reservationId, 'ended', 'never-executed', []]);
    assert.match(held.says, new RegExp(`the ${artifactKind} of order ${JOBS[0]}, account number 1: .* It is held .* The chain is at block ${REFERENCE_BLOCK}, so at least ${OVER_AT - REFERENCE_BLOCK} more blocks must pass`));
    assert.match(ended.says, /account number 1 is free/);
    const answer = await writeKind(seller, kind);
    assert.equal(answer.status, 'present', answer.reason);
    assert.deepEqual([signatures.length, seller.sent(), signLines(files.directory).signed.length], [1, [artifactKind], 2], 'the write has its own approval, one signature and one send');
  });
}

test('another transaction that used the asked number keeps the line held at each start, and the same record is not signed again', { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t);
  await killedSeller(t, files, 'after-key', 'commitment');
  const [line] = openLines(files.directory), signatures = await spyTransactionSignatures(t.mock);
  const seller = await openSignLineWorld(t, files, { open: true, script: (node) => { losingNode({ node }, { next: 'lands' }); spendNumber(node, line.request.address); } });
  for (let start = 0; start < 2; start += 1) {
    assert.deepEqual([signLines(files.directory).ended, openLines(files.directory).map(({ reservationId }) => reservationId)], [[], [line.reservationId]]);
    const answer = await writeKind(seller, 'commitment').catch((error) => error);
    assert.notEqual(answer.status, 'present', answer.reason);
    assert.deepEqual([signatures.length, seller.node.broadcasts.length], [0, 0], `${answer.code} ${answer.message ?? answer.reason}`);
    await seller.world.restart();
  }
});

test('a new purchase on the number of an asked line gets a commitment answer it may ask again, no commitment and no payment, and its commitment is signed and sent once when the line has ended', { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t), chain = { head: REFERENCE_BLOCK }, node = replayNode(files.stateFile);
  await killedSeller(t, files, 'after-key', 'delivery');
  const [line] = openLines(files.directory), signatures = await spyTransactionSignatures(t.mock);
  lastBlock(chain, true)(node);
  const job = await jobCallerWorld(t, { directory: files.directory, world: { node, options: { journalMode: 'open', ...windowDeployment(t) } } });
  const intent = async () => (await job.session.artifactJournal.entries()).find(([, row]) => row?.input?.artifactKind === 'FinalityCommitmentRecord')?.[1];
  for (const head of [REFERENCE_BLOCK, CLOSES_AT, OVER_AT - 1]) {
    chain.head = head;
    const refused = await job.commit().then(() => assert.fail('the commitment was made'), (error) => error);
    assert.deepEqual([refused.code, refused.status], ['commitment_failed', 503], causesOf(refused));
    assert.match(causesOf(refused), /sign-authorization-open/);
    assert.deepEqual([(await intent())?.stage, (await intent())?.error], ['unsigned', 'sign-authorization-open'], 'askable again, with nothing signed');
    // A buyer pays only after it has read the seller's commitment back from the chain, and the seller takes no payment before it.
    assert.deepEqual([node.applied.size, node.broadcasts.length, signatures.length], [0, 0, 0], 'no commitment on the chain');
    const payment = await job.agent.submitPayment({ jobId: JOB, txHash: TX_HASH, payerPayingKey: job.agreement.parties[0].primaryClaim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE }).then(() => assert.fail('the payment was taken'), (error) => error);
    assert.equal(payment.code, 'not_committed', causesOf(payment));
  }
  assert.deepEqual(openLines(files.directory).map(({ reservationId }) => reservationId), [line.reservationId]);
  chain.head = OVER_AT;
  const answered = await job.commit().then(() => null, (error) => error);
  assert.doesNotMatch(causesOf(answered), /sign-authorization-open/, 'the number no longer stands in its way');
  assert.deepEqual(signLines(files.directory).ended[0], { reservationId: line.reservationId, outcome: 'released', reason: 'never-executed' });
  assert.deepEqual([signatures.length, node.broadcasts.map(({ content }) => [content.data[1].metadata.artifactKind, content.nonce])], [1, [['FinalityCommitmentRecord', 1]]], 'the purchase\'s own commitment, signed once at the freed number');
});

test('elapsed wall-clock time across restarts never frees an asked line before the chain window is proven, and the operator message names the entry', { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t), told = toldLines(t), chain = { head: REFERENCE_BLOCK };
  await killedSeller(t, files, 'after-key', 'commitment');
  const [line] = openLines(files.directory), signatures = await spyTransactionSignatures(t.mock);
  const clock = { now: line.recordedAt };
  const seller = await openSignLineWorld(t, files, { open: true, now: () => clock.now, script: lastBlock(chain) });
  for (const elapsedMs of [3_600_000, 7 * 86_400_000]) {
    clock.now = line.recordedAt + elapsedMs;
    await seller.world.restart();
    assert.deepEqual([openLines(files.directory).map(({ reservationId }) => reservationId), signatures.length, seller.sent()], [[line.reservationId], 0, []]);
  }
  const [notice] = told();
  assert.deepEqual([notice.state, notice.reason, notice.reservationId], ['open', 'wallet-asked', line.reservationId]);
  assert.ok(notice.says.startsWith(`entry ${line.reservationId}, the FinalityCommitmentRecord of order ${JOBS[0]}, account number 1:`), 'the operator message names the entry');
  assert.deepEqual(signLines(files.directory).ended, []);
});

test('on the old build an asked line holds its number across restarts without signing or sending', { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t), told = toldLines(t), chain = { head: REFERENCE_BLOCK };
  await killedSeller(t, files, 'after-key', 'delivery');
  const [line] = openLines(files.directory), signatures = await spyTransactionSignatures(t.mock);
  const seller = await openSignLineWorld(t, files, { open: true, script: lastBlock(chain) });
  for (const head of [CLOSES_AT, OVER_AT]) {
    chain.head = head;
    await seller.world.restart();
    assert.deepEqual(openLines(files.directory).map(row => row.reservationId), [line.reservationId]);
  }
  assert.equal(told()[0].reason, 'wallet-asked');
  assert.match(told()[0].says, /only a person can close it/);
  assert.deepEqual([closedLines(files.directory), signatures.length, seller.sent()], [[], 0, []]);
});

const { journalRows } = await import('./helpers/wallet-journal-room-world.mjs');
const { continuingPayment } = await import('../src/devnet-demo/job-create-continuation.mjs');

async function savedCreate(t, kind, artifactKind) {
  const files = sellerFiles(t);
  await killedSeller(t, files, 'saved', kind);
  const { history, native, artifact } = journalRows(files.directory);
  assert.deepEqual(history.map(({ value }) => value.state), ['signed']);
  const tx = JSON.parse(Buffer.from(history[0].value.bytes, 'base64'));
  assert.equal(tx.content.data[1].metadata.artifactKind, artifactKind);
  assert.equal(tx.content.reference_block, REFERENCE_BLOCK);
  assert.equal(native.some(({ key }) => key.startsWith('devnet/native-transfer/')), false);
  assert.equal(artifact.some(({ key }) => key.startsWith('demo/wallet/')), false);
  assert.equal(openLines(files.directory).length, 1);
  const signatures = await spyTransactionSignatures(t.mock);
  let asked = 0;
  const seller = await openSignLineWorld(t, files, {
    open: true, deliveryEvidence: kind === 'evidence', deployment: windowDeployment(t),
    now: () => T0 + 600_000, decided: () => { asked++; },
    script(node) {
      Object.assign(node, { version: '1.0.0-rc.35', room10: true });
      losingNode({ node }, { next: 'lands', unsent: tx.hash });
    },
  });
  const { node } = seller;
  const another = () => writeKind(seller, 'delivery', JOBS[1]);
  const held = async () => {
    const answer = await another();
    assert.deepEqual([answer.status, answer.noResend], ['indeterminate', true]);
    assert.match(answer.reason, new RegExp(tx.hash));
    assert.deepEqual([asked, signatures, node.confirms, node.broadcasts], [0, [], [], []]);
    assert.equal(signLines(files.directory).signed.length, 1);
  };
  const sentOnce = async nonce => {
    assert.equal((await another()).status, 'present');
    assert.deepEqual(signatures, [nonce]);
    assert.equal(node.broadcasts.length, 1);
    assert.deepEqual(node.confirms, node.broadcasts);
    assert.equal(node.broadcasts[0].content.data[1].metadata.logicalAddress, 'dacs4:deliverable:' + JOBS[1]);
    assert.notEqual(node.broadcasts[0].hash, tx.hash);
    assert.equal(signLines(files.directory).signed.length, 2);
  };
  return { seller, tx, signatures, node, held, sentOnce };
}

for (const [kind, artifactKind] of [
  ['commitment', 'FinalityCommitmentRecord'], ['delivery', 'Deliverable'],
  ['evidence', 'SettlementEvidence'], ['buyerVet', 'CompositeVerificationRecord'],
]) {
  const options = { timeout: PROCESS_TEST_TIMEOUT_MS };
  for (const used of [false, true]) {
    test(`policy waits for the saved ${artifactKind} window at an ${used ? 'already used' : 'unused'} number`, options, async t => {
      const { seller, tx, node, held, sentOnce } = await savedCreate(t, kind, artifactKind);
      if (used) assert.notEqual(spendNumber(node, tx.content.from), tx.hash);
      await held();
      node.head = CLOSES_AT;
      await held();
      const saved = () => seller.world.session.transport.journal.get('devnet/native-transfer/' + tx.hash);
      const closing = (await saved()).closing;
      assert.deepEqual([closing.block.number, closing.block.hash, closing.build], [CLOSES_AT, node.blockHash(CLOSES_AT), `${node.version}@6efbaae1d337adc89009955b59585dc25bee568a`]);
      await seller.world.restart();
      node.head = OVER_AT - 1;
      await held();
      const reply = node.reply;
      node.head = OVER_AT;
      node.reply = row => {
        const call = row.body?.params?.[0];
        if (call?.message === 'getBlockByNumber' && call.data.blockNumber === 4) throw new Error('TEST missing block');
        return reply(row);
      };
      await held();
      node.reply = reply;
      await sentOnce(used ? 2 : 1);
      const proof = await saved();
      assert.equal(proof.hash, tx.hash);
      assert.deepEqual(proof.closing, closing);
      assert.equal(proof.failure.blockNumber, CLOSES_AT);
    });
  }

  test(`policy continues the original saved ${artifactKind} bytes without another signature`, options, async t => {
    const { seller, tx, node, signatures } = await savedCreate(t, kind, artifactKind);
    const resume = () => writeKind(seller, kind);
    const answer = kind === 'delivery' || kind === 'evidence' ? await continuingPayment(JOBS[0], resume) : await resume();
    assert.equal(answer.status, 'present', answer.reason);
    assert.deepEqual([signatures, node.confirms, node.broadcasts], [[], [tx], [tx]]);
  });

  test(`policy proceeds once the original saved ${artifactKind} is included`, options, async t => {
    const { node, tx, sentOnce } = await savedCreate(t, kind, artifactKind);
    node.applied.set(tx.hash, structuredClone(tx));
    node.nonce = tx.content.nonce;
    node.head = OVER_AT;
    await sentOnce(tx.content.nonce + 1);
  });
}
