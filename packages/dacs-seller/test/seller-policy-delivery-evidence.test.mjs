// The seller policy's write budget, fee cap and confirmation checks, and its approval ledger across a restart, and the installed
// host's delivery evidence under that ledger: a lost answer to the evidence CREATE is read back, never sent twice, and settles once.
// Two approvers over one approval ledger, as two processes would hold it, spend one budget under the ledger's writer
// lock. One data directory serves one public host at a time (its state lock); this is the ledger's own guarantee
// beneath that. The fee rows decide exact writes through the policy approver; the restart rows run the seller's Node
// wallet over the real ledger, and a restart there is a new ledger object and wallet over the same files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { nodeConnection, privateDataDirectory, replyTo, spyTransactionSignatures } from './helpers/seller-node-wallet-world.mjs';
import { ledgerWorld, policyApprovalFor } from './helpers/seller-node-wallet-ledger-world.mjs';
import { policyHostWorld } from './helpers/seller-policy-host-world.mjs';
import { address, artifactAuthority, buyer, confirmationFor, deliveredHashFor, JOBS, PAYMENT_TX_REF, pin, requestFor, seller, sourceBinding, T0 } from './helpers/d5-policy-fixtures.mjs';

const { createExactOperatorApproval, heldPolicyBudget, parsePolicyLedger } = await import('../src/devnet-demo/operator-approval.mjs');
const { SELLER_APPROVAL_LEDGER_FILE } = await import('../src/cli/config.mjs');
const { createDevnetDemoDeliveryCapability } = await import('../src/devnet-demo/native-delivery.mjs');
const { nativeDemDeliveryConfig } = await import('../src/dacs/native-dem-delivery-consumer.mjs');

const SIGN_FORMAT = 'dacs-node2-seller-policy-sign-authorization/v1';
const DEM = 1_000_000_000n;
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const paidPurchase = () => ({ jobId: JOBS[0], seller, buyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding, agreementHash: 'e'.repeat(64),
  amountOs: '1000000000', paymentObserved: true, paymentTxRef: { ...PAYMENT_TX_REF }, prePaymentOpen: false });
const policyInputs = { address, seller, sourceBinding, artifactAuthority, listingPin: () => pin, resolvePurchase: async () => paidPurchase(), paymentPhaseIndex: () => 2,
  deliveryPhaseIndex: () => 3, deliveredPayloadHash: deliveredHashFor };

const ledgerLines = (evidencePath) => readFileSync(evidencePath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const ledgerRows = (evidencePath) => parsePolicyLedger(readFileSync(evidencePath, 'utf8')).rows;
// The exact request of a post-payment Deliverable write whose whole debit is `totalDem` (three 1 DEM fees and the RPC fee).
const writeOf = (totalDem, nonce) => requestFor({ rpcFeeDem: String(totalDem - 3), nonce });

test('two seller approval instances share one write budget under concurrent requests', async (t) => {
  const evidencePath = join(privateDataDirectory(t), SELLER_APPROVAL_LEDGER_FILE);
  // A budget of one write an hour, so the second write anywhere is over it.
  const instance = () => {
    const approval = createExactOperatorApproval({ maxTotalOs: '10000000000', evidencePath, now: () => T0, policy: policyInputs,
      sellerApproval: { mode: 'policy', maxWritesPerHour: 1 } });
    t.after(() => approval.stop());
    return approval;
  };
  const requests = [requestFor({ nonce: 1 }), requestFor({ nonce: 2 })];
  const answers = await Promise.all([instance()(requests[0]), instance()(requests[1])]);
  assert.deepEqual(answers.toSorted(), [false, true], 'one write is approved and the other is over the shared budget');
  const lines = ledgerLines(evidencePath);
  assert.equal(ledgerRows(evidencePath).filter((row) => row.signAuthorized).length, 1, 'one sign authorization in the one ledger');
  const hashOf = (request) => sha256(JSON.stringify(request)), [approved, other] = answers[0] ? requests : requests.toReversed();
  assert.deepEqual(lines.filter((line) => line.format === SIGN_FORMAT).map((line) => [line.approvalHash, sha256(line.requestBytes)]), [[hashOf(approved), hashOf(approved)]],
    'its sign line holds the approved write\'s exact bytes');
  assert.deepEqual(lines.filter((line) => line.decision === 'rejected').map(({ approvalHash, policyReason }) => [approvalHash, policyReason]), [[hashOf(other), 'hourly-write-limit']],
    'the other is refused by the hourly limit');
});

test('a 50 DEM seller write is admitted and one OS more refuses write-fee-cap', async (t) => {
  const directory = privateDataDirectory(t);
  // Each limit setting gets its own ledger; the operator maximum is above both caps, so only the policy cap decides.
  const decide = async (name, sellerApproval, requests) => {
    const evidencePath = join(directory, `${name}.jsonl`);
    const approval = createExactOperatorApproval({ maxTotalOs: '100000000000', evidencePath, now: () => T0, policy: policyInputs, sellerApproval });
    t.after(() => approval.stop());
    const answers = [];
    for (const request of requests) answers.push(await approval(request));
    const lines = ledgerLines(evidencePath), hashOf = (request) => sha256(JSON.stringify(request));
    const signed = lines.filter((line) => line.format === SIGN_FORMAT).map((line) => line.approvalHash);
    const refused = Object.fromEntries(lines.filter((line) => line.decision === 'rejected').map((line) => [line.approvalHash, line.policyReason]));
    return requests.map((request, index) => [answers[index], signed.includes(hashOf(request)) ? 'signed' : refused[hashOf(request)]]);
  };
  const atFifty = writeOf(50, 1), overFifty = requestFor({ rpcFeeDem: '47.000000001', nonce: 2 });
  assert.equal(BigInt(overFifty.content.debit.totalOs), 50n * DEM + 1n, 'the second write is one OS over 50 DEM');
  assert.deepEqual(await decide('default', { mode: 'policy' }, [atFifty, overFifty]), [[true, 'signed'], [false, 'write-fee-cap']], 'the default cap is 50 DEM');

  const atTwenty = writeOf(20, 3), overTwenty = requestFor({ rpcFeeDem: '17.000000001', nonce: 4 }), fifty = writeOf(50, 5);
  assert.deepEqual(await decide('configured', { mode: 'policy', maxWriteTotalOs: (20n * DEM).toString() }, [atTwenty, overTwenty, fifty]),
    [[true, 'signed'], [false, 'write-fee-cap'], [false, 'write-fee-cap']], 'a configured 20 DEM cap admits 20 DEM and refuses one OS more and 50 DEM');
});

// The policy ledger's confirmation of an exact Deliverable write at a configured 20 DEM per-write cap: the write's
// declared debit is exactly the cap. `confirm(edit)` confirms it with the node answer `edit` changed and returns
// whether the confirmation was accepted.
async function writeAtCap(t) {
  const evidencePath = join(privateDataDirectory(t), 'approvals.jsonl'), cap = 20n * DEM;
  const { approve } = policyApprovalFor({ t, evidencePath, inputs: policyInputs, now: () => T0, limits: { maxWriteTotalOs: cap.toString() } });
  const request = writeOf(20, 1);
  assert.equal(BigInt(request.content.debit.totalOs), cap, 'the write declares exactly the cap');
  assert.equal(await approve(request), true, 'the write is approved at the cap');
  const lines = () => ledgerLines(evidencePath), signLines = () => lines().filter((line) => line.format === SIGN_FORMAT);
  const confirm = (edit = () => {}) => { const answer = confirmationFor(request); edit(answer.response.data.transaction.content); return approve.confirm(answer); };
  return { cap, request, approve, confirm, signLines, confirmations: () => lines().filter((line) => line.confirmation),
    completions: () => lines().filter((line) => line.outcome), budget: () => heldPolicyBudget(ledgerRows(evidencePath), T0) };
}

// A confirmation the ledger refused: the sign line is released for that reason, nothing is confirmed or spent, its slot is
// free, and the same confirmation again finds no reservation and appends nothing.
async function assertRefusedOnce(write, answer, label) {
  assert.equal(answer, false, label);
  assert.equal(write.signLines().length, 1, `${label}: one sign line`);
  assert.deepEqual(write.completions().map(({ outcome, reason }) => [outcome, reason]), [['released', 'confirmation-mismatch']], `${label}: released once`);
  assert.deepEqual(write.confirmations(), [], `${label}: no confirmation line`);
  assert.deepEqual(write.budget(), { writes: 0, totalOs: 0n }, `${label}: the slot is free`);
  const linesBefore = write.signLines().length + write.completions().length;
  assert.equal(await write.confirm(), false, `${label}: a repeated confirmation is refused`);
  assert.equal(write.signLines().length + write.completions().length, linesBefore, `${label}: and appends nothing`);
}

test('confirmed sender removals above the configured cap refuse without a second write', async (t) => {
  // The node's two sender removals are the storage fee (first edit) and the SDK gas (third edit); each is raised by one OS,
  // which takes the confirmed debit one OS past the declared total and the cap.
  for (const [label, edit] of [['storage fee', 0], ['SDK gas', 2]]) {
    const write = await writeAtCap(t);
    const answer = await write.confirm((content) => { content.gcr_edits[edit].amount = (BigInt(content.gcr_edits[edit].amount) + 1n).toString(); });
    await assertRefusedOnce(write, answer, `${label} removal one OS over`);
  }
});

test('confirmed sender removals at the configured cap settle one write', async (t) => {
  const write = await writeAtCap(t), declared = write.cap.toString(), removals = (2n * DEM).toString();
  assert.equal(await write.confirm(), true, 'the exact removals are confirmed');
  const [line] = write.confirmations();
  assert.deepEqual([write.confirmations().length, line.declaredTotalOs, line.confirmedRemovalsOs, line.countedTotalOs, line.totalOs], [1, declared, removals, declared, declared],
    'one confirmation counts the declared cap and the exact storage fee and gas removals');
  await write.approve.settle(write.request, 'spent');
  assert.deepEqual(write.completions().map((completion) => completion.outcome), ['spent'], 'the write settles spent once');
  assert.deepEqual(write.budget(), { writes: 1, totalOs: write.cap }, 'the hour holds one write at the cap and no extra debit');
  assert.equal(await write.confirm(), false, 'a settled write is not confirmed again');
  assert.equal(write.confirmations().length, 1);
});

test('confirmed seller write rejects wrong sender, network and chain independently', async (t) => {
  const edits = { sender: (content) => { content.from = `0x${'c'.repeat(64)}`; }, network: (content) => { content.network = 'demos-othernet'; },
    chain: (content) => { content.chainIdentity = 'f'.repeat(64); } };
  for (const [field, edit] of Object.entries(edits)) {
    const write = await writeAtCap(t);
    assert.equal(write.request.content.kind, 'devnet-demo-artifact-storage-create', 'an artifact CREATE, whose confirmation checks network and chain');
    await assertRefusedOnce(write, await write.confirm(edit), `wrong ${field}`);
  }
  assert.equal(await (await writeAtCap(t)).confirm(), true, 'the same write with the node\'s own answer is confirmed');
});

// A Deliverable write of the ledger world's own seller wallet, at the wallet's nonce 3.
const walletWrite = (world) => requestFor({ artifactKind: 'Deliverable', job: JOBS[2], nonce: 3, walletAddress: world.address, writer: world.claim, sourceBinding: world.sourceBinding,
  artifact: { producer: world.claim } });

test('restart after a policy sign line keeps its exact request and one held budget slot', async (t) => {
  const signatures = await spyTransactionSignatures(t.mock);
  const world = await ledgerWorld(t), request = walletWrite(world);
  // The wallet asks the ledger and has its synced sign line; the process then dies before the wallet signs.
  assert.equal(await world.approve(request), true);
  await world.reopen();
  const [line, ...more] = await world.ledger.signLines();
  assert.deepEqual(more, [], 'one sign line');
  assert.deepEqual([line.requestBytes, line.approvalHash], [JSON.stringify(request), sha256(JSON.stringify(request))], 'it keeps the exact request bytes and their hash');
  assert.deepEqual((await world.ledger.open()).map((row) => row.reservationId), [line.reservationId], 'its authorization is still open');
  assert.deepEqual(await world.ledger.budget(), { writes: 1, totalOs: BigInt(request.content.debit.totalOs) }, 'one held budget slot at the declared debit');
  await assert.rejects(world.approve(request), { code: 'approval_refused', message: /sign-authorization-open/ }, 'the restarted seller does not authorize the same write again');
  const refusals = (await world.ledger.lines()).filter((entry) => entry.decision === 'rejected').map((entry) => entry.policyReason);
  assert.deepEqual(refusals, ['sign-authorization-open'], 'its wallet nonce still has the open sign line');
  await world.reopen();
  assert.deepEqual(await world.ledger.budget(), { writes: 1, totalOs: BigInt(request.content.debit.totalOs) }, 'a second restart still holds one slot');
  assert.equal((await world.ledger.signLines()).length, 1);
  assert.deepEqual([signatures.length, world.node.broadcasts.length], [0, 0], 'nothing was signed or sent');
});

test('an unknown seller CREATE is read back on restart and is never sent twice', async (t) => {
  const world = await ledgerWorld(t), input = world.evidenceInput();
  // The node applies the CREATE and its answer is lost: the seller cannot tell whether it was sent.
  replyTo(world.node, 'broadcastTx', (row) => {
    const tx = row.body.params[0].data.response.data.transaction;
    world.node.applied.set(tx.hash, tx);
    world.node.nonce = tx.content.nonce;
    throw new Error('TEST-acknowledgement-lost');
  });
  await assert.rejects(world.anchor(input));
  const [{ reservationId }] = await world.ledger.signLines(), sent = world.node.broadcasts.map((tx) => tx.hash);
  assert.equal(sent.length, 1);
  world.node.reply = null;
  await world.reopen();
  assert.deepEqual((await world.ledger.open()).map((row) => row.reservationId), [reservationId], 'the unknown write stays held across the restart');
  const readsBefore = world.node.reads.length;
  assert.equal((await world.reconcile(input)).status, 'applied', 'the restarted seller reads the CREATE back');
  assert.ok(world.node.reads.length > readsBefore, 'from the node');
  assert.equal((await world.anchor(input)).status, 'applied', 'a repeated anchor reads the same CREATE and sends nothing');
  assert.deepEqual(world.node.broadcasts.map((tx) => tx.hash), sent, 'the CREATE was broadcast once');
  assert.equal((await world.ledger.signLines()).length, 1, 'under one authorization');
  assert.deepEqual((await world.ledger.completions(reservationId)).map((line) => line.outcome), ['spent'], 'which settles spent once');
});

const addressOfTransaction = (transaction) => transaction.content.data[1].metadata.logicalAddress;

// The delivery capability's constructor refuses every authority that is not a token admitted for this connection's own binding.
async function assertBoundAuthority(policyHost) {
  const [{ token, binding }] = policyHost.delivery, { artifactAnchor } = policyHost.world.port;
  const foreign = (await nodeConnection()).admission.binding;
  const build = (authority, bound) => () => createDevnetDemoDeliveryCapability({ authority, binding: bound, anchor: artifactAnchor, deliveryEvidenceEnabled: true });
  assert.throws(build(policyHost.label, binding), { code: 'authority_unbound' }, 'a bare TP1- label is refused');
  assert.throws(build(token, undefined), { code: 'authority_unbound' }, 'a token without its binding is refused');
  assert.throws(build(token, foreign), { code: 'authority_unbound' }, 'a token with another connection\'s binding is refused');
  assert.notEqual(nativeDemDeliveryConfig(build(token, binding)()), null, 'the token with its own binding builds the capability');
}

// A paid job of the policy host whose delivery evidence CREATE the node applies and whose answer is lost. The seller cannot tell whether
// it was sent, so it holds delivery and never signs or sends that CREATE again.
async function lostEvidenceAnswer(policyHost) {
  const { job } = await policyHost.commit();
  await policyHost.pay([job]);
  const address = `dacs4:evidence:${job.jobId}`, broadcasts = () => policyHost.node.broadcasts.filter((transaction) => addressOfTransaction(transaction) === address);
  let lost = false;
  policyHost.world.addReply((row) => {
    const call = row.body?.params?.[0];
    if (call?.extra !== 'broadcastTx' || lost) return undefined;
    const transaction = call.data.response.data.transaction;
    if (addressOfTransaction(transaction) !== address) return undefined;
    lost = true;
    policyHost.node.applied.set(transaction.hash, structuredClone(transaction));
    policyHost.node.nonce = transaction.content.nonce;
    throw new Error('TEST-acknowledgement-lost');
  });
  const held = await policyHost.claim(job.jobId);
  assert.deepEqual([held.status, held.body.delivery?.status, lost], [200, 'delivery-ready', true], 'the answer was lost and the seller holds delivery');
  assert.equal(broadcasts().length, 1, 'the CREATE was sent once');
  return { job, address, broadcasts };
}

// The evidence CREATE's sign lines in the policy ledger and the completions of their reservations.
async function evidenceAuthorizations(policyHost, address) {
  const lines = await policyHost.ledger();
  const signs = lines.filter((line) => line.format === SIGN_FORMAT && JSON.parse(line.requestBytes).content.logicalAddress === address);
  return { signs, completions: lines.filter((line) => line.outcome && signs.some((sign) => sign.reservationId === line.reservationId)) };
}

test('lost delivery evidence CREATE response uses fresh authenticated readback without resend', async (t) => {
  const policyHost = await policyHostWorld(t);
  await assertBoundAuthority(policyHost);
  const { job, address, broadcasts } = await lostEvidenceAnswer(policyHost);
  const [{ hash }] = broadcasts(), held = await evidenceAuthorizations(policyHost, address);
  assert.deepEqual([held.signs.length, held.completions.length], [1, 0], 'one authorization, still held while the answer is unknown');
  await policyHost.restart();
  const readbacks = [];
  policyHost.world.addReply((row) => { if (row.body?.params?.[0]?.message === 'getTxByHash' && JSON.stringify(row.body).includes(hash)) readbacks.push(hash); return undefined; });
  const done = await policyHost.claim(job.jobId);
  assert.deepEqual([done.status, done.body.delivery?.status], [200, 'delivered'], 'the restarted seller delivers');
  assert.ok(readbacks.length > 0, 'it read the CREATE back from the node');
  const { evidenceReceipt } = done.body.delivery;
  assert.deepEqual([evidenceReceipt.logicalAddress, evidenceReceipt.transactionRef.value], [address, hash], 'the receipt is the one CREATE\'s');
  assert.deepEqual(broadcasts().map((transaction) => transaction.hash), [hash], 'the CREATE was sent once');
  const settled = await evidenceAuthorizations(policyHost, address);
  assert.deepEqual([settled.signs.length, settled.completions.map((line) => line.outcome)], [1, ['spent']], 'under one authorization, which settles spent once');
});

test('repeating delivery evidence readback settles one authorization and sends no second CREATE', async (t) => {
  const policyHost = await policyHostWorld(t);
  const { job, address, broadcasts } = await lostEvidenceAnswer(policyHost);
  const [{ hash }] = broadcasts(), cut = policyHost.cutNextSettlement();
  // The seller dies after its recovery read the CREATE back and before it appended the settlement.
  await policyHost.restart();
  assert.deepEqual(cut.filter(([logicalAddress]) => logicalAddress === address), [[address, true]], 'the recovery read the CREATE back');
  const cutLines = await evidenceAuthorizations(policyHost, address);
  assert.deepEqual([cutLines.signs.length, cutLines.completions.length], [1, 0], 'no settlement was appended');
  await policyHost.restart();
  const settled = await evidenceAuthorizations(policyHost, address);
  assert.deepEqual([settled.signs.length, settled.completions.map((line) => line.outcome)], [1, ['spent']], 'the next start settles the one authorization');
  const answers = [await policyHost.claim(job.jobId), await policyHost.claim(job.jobId)];
  assert.deepEqual(answers.map((answer) => answer.body.delivery?.status), ['delivered', 'delivered']);
  const [{ evidenceReceipt }] = answers.map((answer) => answer.body.delivery);
  assert.deepEqual(answers[1].body.delivery.evidenceReceipt, evidenceReceipt, 'the repeated readback answers the same receipt');
  assert.deepEqual([evidenceReceipt.logicalAddress, evidenceReceipt.transactionRef.value], [address, hash], 'the exact receipt of the one CREATE');
  assert.deepEqual(broadcasts().map((transaction) => transaction.hash), [hash], 'one broadcast in all');
  assert.equal((await evidenceAuthorizations(policyHost, address)).completions.length, 1, 'and still one settlement');
});
