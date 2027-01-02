import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, truncate, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { currentPassContext } from '../../dacs-client/src/wallet/pass-context.mjs';
import { jobId, jobRecords } from './helpers/wallet-journal-room-world.mjs';
import { lostWorld } from './helpers/lost-write-release-world.mjs';
import { publishListing } from './helpers/seller-publish-listing.mjs';
import { buyer } from './helpers/protocol-fixture.mjs';
import { sellerApproval, sellerPublications } from './helpers/seller-node-wallet-world.mjs';
import { isDeadRefusedCreate } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { createOperatorBuyerAccess } from '../src/devnet-demo/buyer-access.mjs';
import { bindCommitmentWindow } from '../src/devnet-demo/commitment-window.mjs';
import { continuingPayment } from '../src/devnet-demo/job-create-continuation.mjs';
import { SELLER_APPROVAL_LEDGER_FILE } from '../src/cli/config.mjs';
import { REPORT_LEDGER_MAX_BYTES } from '../src/cli/report-limits.mjs';

async function listing(t, options = {}) {
  const w = await lostWorld(t, { options }), chain = createReferenceBlockNode({ reviewed: true, address: w.address, expiredMode: 'drop', notFoundMode: '404' });
  const reply = w.node.reply;
  chain.onBroadcast = () => 'held';
  w.node.reply = async row => {
    const call = row.body.params[0];
    w.node.head = chain.head; // One chain: a "not found" names the last block that this node searched.
    if (call.extra === 'broadcastTx') {
      const answer = await chain.handle(row.body);
      if (answer.result !== 200) return Response.json(answer);
    }
    const unsent = call.data?.hash && w.node.confirms.some(tx => tx.hash === call.data.hash)
      && !w.node.broadcasts.some(tx => tx.hash === call.data.hash);
    if (call.extra === 'confirmTx' || call.message === 'getLastBlockNumber'
        || (unsent && ['getTransactionStatus', 'getTxByHash'].includes(call.message))
        || (call.message === 'getBlockByNumber' && call.data.blockNumber > 0)
        || (call.message === 'getTxByHash' && w.node.broadcasts.some(tx => tx.hash === call.data.hash))) {
      return Response.json(await chain.handle(row.body));
    }
    // The version of the build whose window rule this node follows, beside its forks.
    if (call.message === 'getNetworkInfo') return Response.json(await chain.handle(row.body));
    return reply(row);
  };
  return { w, chain };
}

// The same world with the records of two orders that end an hour later. `publish` sends one under its order's own check, `read` reads it
// back and `restart` opens the seller's journals again.
async function orders(t, options = {}) {
  const buyerAccess = createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: () => buyer.address });
  const publications = sellerPublications(), { demoArtifactPublication } = publications;
  demoArtifactPublication.artifactKinds = [...new Set([...demoArtifactPublication.artifactKinds, 'SettlementEvidence'])];
  const { w, chain } = await listing(t, { buyerAccess, publications, ...options });
  const [first, next] = await Promise.all([1, 2].map(index => jobRecords(w.world.signer, jobId(index), { report: 'Fixture report' })));
  const { agreementHash } = first.commitment.artifact, deadline = w.clock.time + 3_600_000;
  const bind = () => bindCommitmentWindow(w.world.session.artifactJournal, () => ({ agreementHash, agreement: { terms: { deadline } } }), () => w.clock.time);
  bind();
  return { w, chain, first, next, publish: (record, live = () => true) => publishListing(w.world, record, live),
    read: ({ logicalAddress, artifactKind }) => w.world.port.artifactAnchor.readRetained({ logicalAddress, artifactKind }),
    restart: async () => { await w.world.restart(); bind(); } };
}

test('a Listing gets up to three approved replacements at its unused number across restarts', async t => {
  const { w, chain } = await listing(t);
  await w.lose();
  const approvals = w.approvals();
  for (let attempt = 1; attempt <= 4; attempt++) {
    const tx = chain.broadcasts.at(-1);
    assert.equal(tx.content.nonce, 1);
    chain.later(11);
    assert.equal((await w.read()).status, 'indeterminate');
    assert.deepEqual(chain.makeBlock([tx.hash]).dropped, [tx.hash]);
    chain.later(14);
    assert.equal((await w.publish()).status, 'indeterminate');
    assert.deepEqual(w.effects(), [attempt, attempt]);
    assert.equal(w.approvals(), approvals + attempt - 1);
    chain.later();
    const ended = await w.read();
    assert.equal(isDeadRefusedCreate(ended), attempt <= 3, ended.reason);
    assert.deepEqual(await w.held(), { state: 'free' });
    await w.world.restart();
    w.clock.time++;
    const result = await w.publish();
    assert.equal(result.status, attempt <= 3 ? 'indeterminate' : 'rejected', result.reason);
    const replacements = Math.min(attempt, 3);
    assert.equal(w.approvals(), approvals + replacements);
    assert.deepEqual(w.effects(), [1 + replacements, 1 + replacements], result.reason);
  }
  assert.equal(new Set(chain.broadcasts.map(tx => tx.hash)).size, 4);
  assert.equal(chain.number, 0);
});

async function statusText(w) {
  const { identityDouble } = await import('./helpers/init-identity-fixture.mjs');
  const { runInit } = await import('../src/cli/init.mjs');
  const { runStatus } = await import('../src/cli/status.mjs');
  const { directory: dataDirectory } = w.world;
  await runInit({ dataDirectory, identity: identityDouble(), stdout: { write() {} } });
  let output = '';
  await runStatus({ dataDirectory, stdout: { write(line) { output += line; } } });
  return output;
}

async function checkOrderReview(w, record, hash) {
  const output = await statusText(w);
  assert.match(output, /wallet: free/);
  const review = output.split('\n').find(line => line.includes(`order ${record.artifact.jobId} `));
  assert.ok(review?.includes(`kind=Deliverable write=${hash}`), output);
  assert.match(review, /replacement limit reached.*Check the seller's node and wallet.*Do not request another payment/);
}

// The delivery goes through every replacement it may have; the other records of an order follow the same rule, shown by one each.
for (const [kind, losses] of [['delivery', 4], ['sellerVet', 1], ['commitment', 1], ['evidence', 1]]) {
  test(`the ${kind} of a live order gets ${losses > 3 ? 'up to three approved replacements' : 'an approved replacement'} at its unused number`, async t => {
    const { w, chain, first, next, publish, read, restart } = await orders(t), record = first[kind];
    const original = await publish(record);
    assert.equal(original.status, 'indeterminate');
    assert.ok(chain.broadcasts.length, original.reason);
    const approvals = w.approvals(), signed = 1 + Math.min(losses, 3);
    for (let attempt = 1; attempt <= losses; attempt++) {
      const tx = chain.broadcasts.at(-1);
      assert.equal(tx.content.nonce, 1);
      chain.later(11);
      assert.equal((await read(record)).status, 'indeterminate');
      assert.deepEqual(chain.makeBlock([tx.hash]).dropped, [tx.hash]);
      chain.later(14);
      assert.equal((await publish(record)).status, 'indeterminate');
      assert.deepEqual(w.effects(), [attempt, attempt], 'one block before the end nothing is signed');
      assert.equal(w.approvals(), approvals + attempt - 1);
      chain.later();
      if (attempt === losses) await restart();
      const result = await publish(record);
      assert.equal(result.status, attempt <= 3 ? 'indeterminate' : 'rejected', result.reason);
      const replacements = Math.min(attempt, 3);
      assert.deepEqual([w.approvals(), w.effects()], [approvals + replacements, [1 + replacements, 1 + replacements]], result.reason);
    }
    if (losses > 3) {
      await checkOrderReview(w, record, chain.broadcasts.at(-1).hash);
      // The wallet is free for another order, which takes the number that is still unused.
      await publish(next[kind]);
      assert.deepEqual(w.effects(), [signed + 1, signed + 1]);
    }
    assert.deepEqual(new Set(chain.broadcasts.map(tx => tx.content.nonce)), new Set([1]));
    assert.equal(new Set(chain.broadcasts.map(tx => tx.hash)).size, w.effects()[0]);
  });
}

async function withoutConfirmation(w, publish) {
  const reply = w.node.reply;
  w.node.reply = row => {
    if (row.body.params[0].extra === 'confirmTx') throw new Error('TEST no confirmation answer');
    return reply(row);
  };
  try { return await publish(); } finally { w.node.reply = reply; }
}

async function finalUnsentDelivery(t, options) {
  const { w, chain, first, publish, read, restart } = await orders(t, options), record = first.delivery;
  const claim = () => continuingPayment(record.artifact.jobId, () => publish(record));
  await publish(record);
  const approvals = w.approvals();
  for (let attempt = 1; attempt <= 3; attempt++) {
    chain.later(11);
    await read(record);
    chain.later(16);
    const answer = attempt === 3 ? await withoutConfirmation(w, claim) : await claim();
    assert.equal(answer.status, 'indeterminate');
  }
  const last = w.node.confirms.at(-1);
  assert.deepEqual(w.effects(), [4, 3], JSON.stringify({ confirmations: w.node.confirms.length, broadcasts: w.node.broadcasts.length }));
  return { w, chain, record, claim, restart, last, approvals };
}

test('a final unsent delivery waits for its own proof and then reports the order for review', async t => {
  const { w, chain, record, claim, restart, last, approvals } = await finalUnsentDelivery(t);
  w.clock.time += 600_000; // First confirmation interval, independent of the block window.
  chain.later(11);
  assert.equal((await claim()).status, 'indeterminate');
  await restart();
  assert.equal((await w.held()).write.hash, last.hash);
  chain.later(15);
  assert.equal((await claim()).status, 'indeterminate');
  assert.equal((await w.held()).orderReviews, undefined);
  chain.later();
  const answer = await claim();
  assert.deepEqual(answer, { status: 'rejected', reason: 'the seller CREATE replacement limit is reached', noResend: true });
  assert.equal(isDeadRefusedCreate(answer), false);
  await checkOrderReview(w, record, last.hash);
  assert.deepEqual(await claim(), answer);
  assert.deepEqual([w.approvals(), w.effects()], [approvals + 3, [4, 3]]);
});

test('status keeps the wallet hold and proven order visible when the approval ledger cannot be read in full', async t => {
  const { w, chain, first, next, publish, read } = await orders(t);
  for (const record of [first.delivery, next.delivery]) {
    const claim = () => continuingPayment(record.artifact.jobId, () => publish(record));
    await publish(record);
    for (let attempt = 1; attempt <= 4; attempt++) {
      chain.later(11);
      await read(record);
      chain.later(16);
      if (record === next.delivery && attempt === 3) {
        await withoutConfirmation(w, claim);
        break;
      }
      await claim();
    }
  }
  const held = w.node.confirms.at(-1), ended = chain.broadcasts[3];
  assert.deepEqual(w.effects(), [8, 7]);
  const ledger = join(w.world.directory, SELLER_APPROVAL_LEDGER_FILE);
  const check = async problem => {
    const output = await statusText(w);
    assert.ok(output.includes('wallet: held write=' + held.hash + ' kind=Deliverable number=' + held.content.nonce), output);
    assert.match(output, /reason=confirmation_pending/);
    assert.ok(output.includes('orders-to-review: ' + problem + ' source=seller-approvals.jsonl'), output);
    assert.ok(output.includes('order ' + first.delivery.artifact.jobId + ' kind=Deliverable write=' + ended.hash), output);
    assert.ok(!output.includes('order ' + next.delivery.artifact.jobId + ' '), output);
  };
  await writeFile(ledger, '{"format":');
  await check('unreadable{seller_policy_ledger_unreadable}');
  await truncate(ledger, REPORT_LEDGER_MAX_BYTES + 1);
  await check('incomplete{report_limit_exceeded}');
  await unlink(ledger);
  await mkdir(ledger);
  await check('unreadable{not-file}');
});

for (const early of [false, true]) test(early
  ? 'an unanswered replacement proves its own window during the gap and waits for the last millisecond'
  : 'a replacement whose confirmation got no answer is replaced under the same limit once its own window is proven', async t => {
  const { w, chain, first, publish, read, restart } = await orders(t), record = first.delivery;
  const claim = () => continuingPayment(record.artifact.jobId, () => publish(record));
  await publish(record);
  const [original] = chain.broadcasts;
  chain.later(11);
  await read(record);
  chain.later(16);
  assert.equal((await withoutConfirmation(w, claim)).status, 'indeterminate');
  const unsent = w.node.confirms.at(-1);
  const intent = async () => [...await w.world.session.artifactJournal.entries()]
    .find(([, row]) => row?.input?.logicalAddress === record.logicalAddress)[1];
  const mark = { count: 0, lastAt: w.clock.time };
  assert.deepEqual((await intent()).confirmationTries, mark);
  if (!early) w.clock.time += 600_000;
  for (const blocks of [11, 15]) {
    chain.later(blocks);
    assert.equal((await claim()).status, 'indeterminate');
    assert.deepEqual(w.effects(), [2, 1]);
    if (blocks === 11) {
      await restart();
      assert.equal((await w.held()).write.hash, unsent.hash);
    }
  }
  chain.later();
  if (early) {
    w.clock.time += 599_999;
    assert.equal((await claim()).status, 'indeterminate');
    assert.deepEqual((await intent()).confirmationTries, mark);
    assert.deepEqual(w.effects(), [2, 1]);
    assert.ok(isDeadRefusedCreate(await continuingPayment(record.artifact.jobId, () => read(record))));
    w.clock.time++;
  }
  const replacement = await claim();
  assert.deepEqual(w.effects(), [3, 2], replacement.reason);
  assert.deepEqual(w.node.confirms.map(tx => tx.content.nonce), [1, 1, 1]);
  const row = await intent();
  assert.deepEqual([row.supersedes.hash, row.supersedes.earlier], [unsent.hash, [original.hash]]);
});

// The approval ledger names the reference block of the one signature its proof covers.
function recordedEnd() {
  const approve = sellerApproval(), approvals = approve.approvedCreateRequests;
  let ended;
  approve.approvedCreateRequests = async options => {
    const rows = await approvals(options);
    for (const row of rows ?? []) {
      if (row.approvalHash === ended?.approvalHash) Object.assign(row, ended);
    }
    return rows;
  };
  return { approve, async prove(tx) {
    const { approvalHash } = (await approvals()).at(-1);
    ended = { approvalHash, neverRuns: true, referenceBlock: tx.content.reference_block };
  } };
}

test('the final unsent delivery reaches the same limit on its saved approval proof', async t => {
  const { approve, prove } = recordedEnd();
  const { w, chain, claim, restart, last, approvals } = await finalUnsentDelivery(t, { approve });
  assert.deepEqual(await w.rows(last.hash), []);
  chain.later(27);
  await prove(last);
  w.clock.time += 600_000;
  await restart();
  const answer = await claim();
  assert.deepEqual(answer, { status: 'rejected', reason: 'the seller CREATE replacement limit is reached', noResend: true });
  assert.equal(isDeadRefusedCreate(answer), false);
  assert.deepEqual([w.approvals(), w.effects()], [approvals + 3, [4, 3]]);
});

// Use the last wallet request and the operation that signed it for the ledger read by status.
async function approvalProof(w, tx) {
  const { trace, options } = w.world;
  const { operationId } = trace.eventDetails()[trace.events().lastIndexOf('sign')];
  const { request, approvalHash } = (await options.approve.approvedCreateRequests()).at(-1);
  const shared = { reservationId: randomUUID(), approvalHash, recordedAt: w.clock.time };
  return [
    { format: 'dacs-node2-seller-policy-sign-authorization/v1', ...shared, operationId,
      requestBytes: JSON.stringify(request), totalOs: request.content.debit.totalOs },
    { format: 'dacs-node2-seller-policy-wallet-asked/v1', ...shared, nonce: tx.content.nonce, referenceBlock: tx.content.reference_block },
    { format: 'dacs-node2-seller-policy-attempt/v1', ...shared, outcome: 'released', reason: 'never-executed' },
  ];
}

async function saveApprovals(w, lines) {
  await writeFile(join(w.world.directory, SELLER_APPROVAL_LEDGER_FILE), lines.map(line => JSON.stringify(line) + '\n').join(''));
}

test('status matches the final unsent delivery to proof for its operation and reference block', async t => {
  const { w, record, last } = await finalUnsentDelivery(t);
  assert.deepEqual(await w.rows(last.hash), []);
  const [sign, asked, end] = await approvalProof(w, last);
  for (const lines of [[sign, asked], [{ ...sign, operationId: 'another-operation' }, asked, end],
    [sign, { ...asked, referenceBlock: asked.referenceBlock + 1 }, end]]) {
    await saveApprovals(w, lines);
    const report = await w.held();
    assert.equal(report.state, 'held');
    assert.equal(report.write.hash, last.hash);
    assert.equal(report.orderReviews, undefined);
  }
  await saveApprovals(w, [sign, asked, end]);
  await checkOrderReview(w, record, last.hash);
  assert.deepEqual(w.effects(), [4, 3]);
});

test('status checks the exact order request for an approval without an operation ID and keeps the confirmation hold', async t => {
  const { w, record, last } = await finalUnsentDelivery(t);
  const [sign, , end] = await approvalProof(w, last);
  delete sign.operationId;
  const withContent = async fields => {
    const request = JSON.parse(sign.requestBytes);
    Object.assign(request.content, fields);
    const requestBytes = JSON.stringify(request), approvalHash = createHash('sha256').update(requestBytes).digest('hex');
    await saveApprovals(w, [{ ...sign, requestBytes, approvalHash }, { ...end, approvalHash }]);
    return w.held();
  };
  assert.equal((await withContent({ jobId: jobId(2) })).orderReviews, undefined);
  const malformed = await withContent({ deliveryBinding: '\ud800' });
  assert.equal(malformed.write.hash, last.hash);
  assert.equal(malformed.orderReviews.ledger.state, 'unreadable');
  assert.equal(malformed.orderReviews.total, 0);
  await saveApprovals(w, [sign, end]);
  const report = await w.held();
  assert.equal(report.state, 'held');
  assert.equal(report.write.hash, last.hash);
  assert.equal(report.orderReviews.total, 1);
  assert.deepEqual(report.orderReviews.rows, [{ jobId: record.artifact.jobId, kind: 'Deliverable', hash: last.hash,
    reason: 'CREATE replacement limit reached.' }]);
  assert.deepEqual(w.effects(), [4, 3]);
});

for (const sent of [false, true]) test(`an original ended only in the approval ledger permits one ${sent ? 'sent' : 'unsent'} replacement`, async t => {
  const { approve, prove } = recordedEnd();
  const { w, chain, first, publish, restart } = await orders(t, { approve }), record = first.delivery;
  const claim = () => continuingPayment(record.artifact.jobId, () => publish(record));
  await withoutConfirmation(w, () => publish(record));
  const [original] = w.node.confirms;
  assert.deepEqual(await w.rows(original.hash), []);
  await prove({ content: { reference_block: original.content.reference_block + 1 } });
  assert.equal((await claim()).status, 'indeterminate');
  assert.deepEqual([w.effects(), w.node.confirms.length], [[1, 0], 1], 'a proof for another block cannot bypass the wait');
  chain.later(27);
  await prove(original);
  w.clock.time += 599_999;
  assert.equal((await claim()).status, 'indeterminate');
  assert.deepEqual([w.effects(), w.node.confirms.length], [[1, 0], 1]);
  w.clock.time++;
  const result = sent ? await claim() : await withoutConfirmation(w, claim);
  assert.equal(result.status, 'indeterminate');
  const effects = sent ? [2, 1] : [2, 0];
  assert.deepEqual(w.effects(), effects);
  const replacement = w.node.confirms.at(-1), approvals = w.approvals();
  const row = [...await w.world.session.artifactJournal.entries()].map(([, value]) => value).find(value => value?.input?.logicalAddress === record.logicalAddress);
  assert.equal(row.supersedes.hash, original.hash);
  assert.ok(row.supersedes.approvalHash);
  assert.equal(row.supersedes.earlier, undefined);
  if (!sent) w.clock.time += 600_000;
  chain.later(11);
  assert.equal((await claim()).status, 'indeterminate');
  assert.equal((await w.held()).orderReviews, undefined);
  await restart();
  chain.later(16);
  const answer = await claim();
  assert.equal(answer.status, sent ? 'rejected' : 'indeterminate');
  assert.equal(answer.noResend, true);
  assert.match(answer.reason, /complete list of earlier CREATE hashes/);
  assert.equal(isDeadRefusedCreate(answer), false);
  assert.ok((await w.rows(replacement.hash)).some(entry => entry.failure?.nonceFence === 0));
  const output = await statusText(w);
  assert.match(output, /^wallet: free$/m);
  assert.match(output, /^orders-to-review: held$/m);
  const review = output.split('\n').find(line => line.includes('order ' + record.artifact.jobId + ' '));
  assert.ok(review?.includes('kind=Deliverable write=' + replacement.hash), output);
  assert.match(review, /complete list of earlier CREATE hashes.*Do not request another payment/);
  assert.doesNotMatch(review, /limit reached/);
  assert.deepEqual([w.approvals(), w.effects()], [approvals, effects]);
});

test('a delivery with proof and room for another automatic replacement stays off the review list', async t => {
  const { w, chain, first, publish, read } = await orders(t);
  await publish(first.delivery);
  for (let attempt = 1; attempt <= 2; attempt++) {
    chain.later(11);
    await read(first.delivery);
    chain.later(16);
    assert.ok(isDeadRefusedCreate(await read(first.delivery)));
    assert.equal((await w.held()).orderReviews, undefined);
    const result = await publish(first.delivery);
    assert.deepEqual(w.effects(), [attempt + 1, attempt + 1], result.reason);
  }
});

test('an unsent replacement with proof only in its approval stays closed to another signature', async t => {
  const { approve, prove } = recordedEnd();
  const { w, chain, first, publish, read, restart } = await orders(t, { approve }), record = first.delivery;
  const claim = () => continuingPayment(record.artifact.jobId, () => publish(record));
  await publish(record);
  chain.later(11);
  await read(record);
  chain.later(16);
  await withoutConfirmation(w, claim);
  const replacement = w.node.confirms.at(-1), approvals = w.approvals();
  assert.deepEqual(w.effects(), [2, 1]);
  assert.deepEqual(await w.rows(replacement.hash), []);
  chain.later(27);
  await prove(replacement);
  w.clock.time += 600_000;
  await restart();
  const answer = await claim();
  assert.equal(answer.status, 'indeterminate');
  assert.match(answer.reason, /not replaced again/);
  await saveApprovals(w, await approvalProof(w, replacement));
  const output = await statusText(w);
  assert.match(output, /^wallet: free$/m);
  const review = output.split('\n').find(line => line.includes('order ' + record.artifact.jobId + ' '));
  assert.ok(review?.includes('kind=Deliverable write=' + replacement.hash), output);
  assert.match(review, /approval.*not replaced again.*Do not request another payment/);
  assert.doesNotMatch(review, /limit reached/);
  assert.deepEqual([w.approvals(), w.effects()], [approvals, [2, 1]]);
});

test('a delivery replacement waits for the paid order to acknowledge the suspended original', async t => {
  const { createOperationSuspensions } = await import('../src/dacs/operation-suspension.mjs');
  const { w, chain, first, publish, restart } = await orders(t), record = first.delivery;
  const claim = () => continuingPayment(record.artifact.jobId, () => publish(record));
  await withoutConfirmation(w, () => publish(record));
  const [original] = w.node.confirms;
  const [operationId] = [...await w.world.session.artifactJournal.entries()].find(([, row]) => row?.input?.logicalAddress === record.logicalAddress);
  const suspensions = createOperationSuspensions({ dataDirectory: w.world.directory, now: Date.now });
  await suspensions.suspend({ operationId, cause: 'seller_stopped', boundary: 'EB5r' });
  w.clock.time += 600_000;
  chain.later(11);
  assert.equal((await claim()).status, 'indeterminate');
  chain.later(16);
  await assert.rejects(publish(record), { code: 'seller_stopped' });
  assert.equal((await suspensions.latest(operationId)).state, 'suspended');
  assert.deepEqual(w.effects(), [1, 0]);
  await restart();
  await claim();
  const resumed = await suspensions.latest(operationId);
  assert.deepEqual([resumed.state, resumed.retainedHash], ['resumed', original.hash]);
  assert.deepEqual(w.effects(), [2, 1]);
});

test('another order waits for the whole window of a lost delivery and then takes its number', async t => {
  const { w, chain, first, next, publish } = await orders(t);
  await publish(first.delivery);
  for (const blocks of [10, 1, 15]) {
    chain.later(blocks);
    await assert.rejects(publish(next.delivery), { code: 'indeterminate' });
    assert.deepEqual(w.effects(), [1, 1]);
  }
  chain.later();
  await publish(next.delivery);
  assert.deepEqual([w.effects(), chain.broadcasts.map(tx => tx.content.nonce)], [[2, 2], [1, 1]]);
});

// Another transaction uses the wallet's next number in a new confirmed block, which lists it unless it is hidden. Returns its hash.
function spendInNextBlock(w, chain) {
  const spent = w.spend();
  chain.later(1);
  const blockOf = w.node.blockOf, spentBlock = chain.head;
  w.node.blockOf = tx => (tx.hash === spent ? spentBlock : blockOf(tx));
  const reply = w.node.reply;
  w.node.reply = async row => {
    const call = row.body.params[0];
    if (call.message === 'getBlockByNumber' && call.data.blockNumber === spentBlock) {
      const answer = await reply(row);
      const body = await answer.json();
      if (!w.control.hidden.has(spent)) {
        body.response.content.ordered_transactions = [...body.response.content.ordered_transactions, spent];
      }
      return Response.json(body);
    }
    return reply(row);
  };
  return spent;
}

async function lostDeliveryWithProof(t, options) {
  const order = await orders(t, options);
  const { chain, first, publish, read } = order;
  await publish(first.delivery);
  chain.later(11);
  await read(first.delivery);
  chain.later(16);
  assert.ok(isDeadRefusedCreate(await read(first.delivery)));
  return order;
}

test('a delivery is not replaced once its order ended, also when it ends while the approval is open', async t => {
  let live = true, ends = false;
  const approval = sellerApproval();
  const approve = Object.assign(async request => { if (ends) live = false; return approval(request); }, approval);
  const { w, chain, first, publish, read, restart } = await orders(t, { approve });
  await publish(first.delivery, () => live);
  chain.later(11);
  await read(first.delivery);
  chain.later(16);
  assert.ok(isDeadRefusedCreate(await read(first.delivery)));
  ends = true;
  const approvals = w.approvals();
  await assert.rejects(publish(first.delivery, () => live), { code: 'not-authorized' });
  assert.deepEqual([w.approvals(), w.effects()], [approvals + 1, [1, 1]]);
  // The order stays ended: asking for the kept replacement again signs nothing either.
  await assert.rejects(publish(first.delivery, () => live), { code: 'not-authorized' });
  await restart();
  await assert.rejects(publish(first.delivery, () => live), { code: 'not-authorized' });
  assert.deepEqual(w.effects(), [1, 1]);
});

test('a live Deliverable whose number is spent during approval is not signed then, and after a restart goes out once at the next number', async t => {
  const approval = sellerApproval();
  let spend;
  const approve = Object.assign(async request => { spend?.(); return approval(request); }, approval);
  const { w, chain, first, publish, restart } = await lostDeliveryWithProof(t, { approve });
  const approvals = w.approvals();
  spend = () => spendInNextBlock(w, chain);
  await assert.rejects(publish(first.delivery), { code: 'indeterminate' });
  spend = undefined;
  assert.deepEqual([w.approvals(), w.effects()], [approvals + 1, [1, 1]]);
  await restart();
  await publish(first.delivery);
  assert.deepEqual([w.approvals(), w.effects()], [approvals + 2, [2, 2]]);
  assert.deepEqual(chain.broadcasts.map(tx => tx.content.nonce), [1, 2]);
});

// This seller composes the ordinary mode. refused-deliverable-republish.test.mjs has the rechecks of a two-sided order.
test('a live Deliverable proves the loss before the signing pass and sends at the same number', async t => {
  const { w, chain, first, publish } = await lostDeliveryWithProof(t);
  const reply = w.node.reply, closing = chain.head - 16;
  const operationId = `demo/replacement/${chain.broadcasts[0].hash}`;
  let provedInPass = false;
  w.node.reply = row => {
    const call = row.body.params[0];
    if (currentPassContext().operationId === operationId && call.message === 'getBlockByNumber' && call.data.blockNumber === closing) provedInPass = true;
    return reply(row);
  };
  await publish(first.delivery);
  assert.deepEqual(w.effects(), [2, 2]);
  assert.equal(chain.broadcasts[1].content.nonce, 1);
  assert.equal(provedInPass, false);
});

test('a Listing needs its released number and a current authorization at replacement', async t => {
  const { w, chain } = await listing(t);
  await w.lose();
  chain.later(11);
  await w.read();
  chain.later(16);
  assert.ok(isDeadRefusedCreate(await w.read()));
  await assert.rejects(w.publish({ authorize: () => false }), { code: 'not-authorized' });
  w.node.nonce = 1;
  await assert.rejects(w.publish(), { code: 'indeterminate' });
  assert.deepEqual(w.effects(), [1, 1]);
});

test('each replacement needs operator approval and holds the number while it can run', async t => {
  const decisions = [], approval = sellerApproval();
  let allow = true;
  const approve = Object.assign(async request => { decisions.push(allow); return allow && approval(request); }, approval);
  const { w, chain } = await listing(t, { approve });
  await w.lose();
  for (let count = 1; count <= 2; count++) {
    await w.world.restart();
    assert.equal((await w.publish()).status, 'indeterminate');
    assert.deepEqual(w.effects(), [count, count]);
    assert.equal(decisions.length, count);
    chain.later(11);
    assert.equal((await w.read()).status, 'indeterminate');
    chain.later(16);
    assert.ok(isDeadRefusedCreate(await w.read()));
    await w.world.restart();
    w.clock.time++;
    allow = count === 1;
    const answer = await w.publish();
    assert.equal(answer.status, allow ? 'indeterminate' : 'rejected');
    assert.deepEqual(w.effects(), [2, 2], answer.reason);
  }
  assert.deepEqual(decisions, [true, true, false]);
  assert.deepEqual(chain.broadcasts.map(tx => tx.content.nonce), [1, 1]);
  assert.equal(await w.signedAs(`demo/replacement/${chain.broadcasts[1].hash}`), 0);
});

test('a saved Listing replacement stays held across restart while the spend of its number is hidden, and takes the next number once it is visible', async t => {
  const { w, chain } = await listing(t);
  const first = await w.lose();
  assert.equal(first.content.nonce, 1);
  chain.later(11);
  await w.read();
  chain.later(16);
  assert.ok(isDeadRefusedCreate(await w.read()));
  let checks = 0;
  await assert.rejects(w.publish({ authorize: () => checks++ === 0 }), { code: 'not-authorized' });
  const intent = await w.intent(), approvals = w.approvals();
  assert.equal(intent.supersedes.hash, first.hash);
  assert.equal(intent.transaction.content.nonce, 1);
  assert.deepEqual(w.effects(), [1, 1]);
  const spent = spendInNextBlock(w, chain);
  assert.equal(w.node.nonce, 1);
  await w.world.restart();
  w.clock.time++;
  const held = async () => {
    await assert.rejects(w.publish(), { code: 'indeterminate' });
    assert.deepEqual(await w.intent(), intent);
    assert.deepEqual([w.approvals(), w.effects()], [approvals, [1, 1]]);
  };
  w.control.hidden.add(spent);
  await held();
  w.control.hidden.delete(spent);
  await w.publish();
  assert.deepEqual([w.approvals(), w.effects()], [approvals + 1, [2, 2]]);
  assert.deepEqual(chain.broadcasts.map(tx => tx.content.nonce), [1, 2]);
  assert.deepEqual((await w.rows(first.hash)).map(({ failure }) => [failure.nonceFence, failure.supersededByHash]),
    [[0, undefined]], 'the first record stays ended by the proof for its own hash');
});

test('wallet confirmation and order review share one approval read while the journals are open', async t => {
  const { w, last } = await finalUnsentDelivery(t);
  await saveApprovals(w, await approvalProof(w, last));
  const { installStatusReadSpy } = await import('./helpers/status-read-spy.mjs');
  const ledger = join(w.world.directory, SELLER_APPROVAL_LEDGER_FILE);
  const spy = installStatusReadSpy();
  try {
    const report = await w.held();
    assert.equal(report.state, 'free');
    assert.equal(report.orderReviews.rows[0].hash, last.hash);
    assert.equal(spy.opens.filter(entry => entry.path === ledger).length, 1);
    assert.deepEqual(spy.changes, []);
  } finally { spy.restore(); }
  await w.world.stages.close();
  assert.deepEqual(await w.held(), { state: 'closed' });
});
