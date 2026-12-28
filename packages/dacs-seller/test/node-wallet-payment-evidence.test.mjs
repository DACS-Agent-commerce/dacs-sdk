// The payment-evidence journal the seller's Node wallet builds over the client's payment-evidence adapter: the journal's
// replay rules hold through the composition, with the adapter's readback (which never answers `absent`, so nothing is
// superseded) and the reservation's settlement of the retained authorization by id.
import { restartOnWindowBuild } from './helpers/window-evidence-world.mjs';
import { showDrop } from './helpers/dropped-create.mjs';
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { api, COMPOSITION_JOURNAL, createSellerNodeWallet, evidenceInput, inWalletPass, jsonResponse, keyRecordBytes, nodeConnection, ok, privateDataDirectory, replayNode,
  replyTo, restartedWorld, runWalletChild, sellerWalletWorld, spyTransactionSignatures, T0 } from './helpers/seller-node-wallet-world.mjs';
import { losingNode } from './helpers/lost-write-node.mjs';
import { listingWorld, publishListing } from './helpers/seller-publish-listing.mjs';
import { evidenceInput as chainEvidenceInput, walletChain } from './helpers/payment-evidence-wallet-chain.mjs';
import { journalOverAdapter } from './helpers/payment-evidence-test-journals.mjs';

const { ARTIFACT_SEPARATORS, paymentEvidenceAddress, signComponentArtifact } = await import('@kynesyslabs/dacs');
const { createDemosSr2WalletBridge } = await import('../../dacs-client/src/dacs/demos-sr2-wallet-bridge.mjs');
const { createPaymentEvidenceWalletJournal, isPaymentEvidenceWalletJournalPair } = await import('../src/dacs/payment-evidence-wallet-journal.mjs');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');

const JOURNAL_READ_TIMEOUT_MS = 10_000;
const anchor = (world, input = evidenceInput(world)) => inWalletPass(world, () => journalOverAdapter(world).anchorEvidence(input));
// The killed process had saved the time of its first request: the next one is refused for one interval, then sends the same bytes.
async function anchorAfterInterval(world, cut, signatures) {
  const { clock } = world.options, { now } = clock;
  const effects = () => [world.node.confirms.length, signatures.length, world.node.broadcasts.length];
  const before = effects();
  await assert.rejects(anchor(world), { code: 'outcome_unknown', message: /waiting for its next confirmation/ }, `${cut}: refused for one interval`);
  assert.deepEqual(effects(), before, `${cut}: nothing was confirmed, signed or sent`);
  clock.now = () => now() + 600_000;
  // A stop after confirmation leaves a possible dispatch. Only this hash's
  // explicit drop with a current body lookup permits its replay.
  if (cut === 'qualify:3') showDrop(world.node, world.node.confirms[0].hash);
  try {
    const answer = await inWalletPass(world, () => journalOverAdapter(world).anchorEvidence(evidenceInput(world)), { deadline: clock.now() + 10_000 });
    assert.equal(world.node.broadcasts.length, 1, `${cut}: sent once`);
    return answer;
  } finally { clock.now = now; }
}
const reconcile = (world, input = evidenceInput(world)) => inWalletPass(world, () => journalOverAdapter(world).reconcilePaymentEvidence(input));
const spentIds = world => [...world.approval.settled].filter(([, outcome]) => outcome === 'spent').map(([id]) => id);
const sentBytes = world => world.node.broadcasts.map(tx => JSON.stringify(tx));
// A broadcast the node acknowledges but never includes.
const dropBroadcasts = world => replyTo(world.node, 'broadcastTx', row => jsonResponse({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash: row.body.params[0].data.response.data.transaction.hash, disposition: 'mempool' } }));

test('an address is signed once and the kept CREATE is rebroadcast as the same bytes through the composition\'s adapter, also after reopen', async t => {
  const world = await sellerWalletWorld(t);
  assert.deepEqual(await reconcile(world), { status: 'unsigned', reason: 'the wallet journal keeps no live signed CREATE for this address' });
  replyTo(world.node, 'broadcastTx', () => { throw new Error('TEST-node-unreachable'); });
  await assert.rejects(anchor(world), 'a broadcast whose answer is lost after signing throws');
  world.node.reply = null;
  await world.restart();
  let dropped = false;
  world.node.reply = row => {
    const { message, data } = row.body.params[0];
    if (data?.hash !== world.node.broadcasts[0].hash || world.node.applied.has(data.hash)) return undefined;
    if (dropped && message === 'getTransactionStatus') return jsonResponse(ok({ state: 'dropped' }));
    const checkedThroughBlock = world.node.head;
    if (message === 'getTransactionStatus') return jsonResponse({ result: 404, require_reply: false,
      response: { state: 'unknown', checkedThroughBlock }, extra: { reason: 'not_found' } });
    if (message === 'getTxByHash') return jsonResponse({ result: 404, require_reply: false,
      response: null, extra: { reason: 'not_found', checkedThroughBlock } });
    return undefined;
  };
  assert.equal((await reconcile(world)).status, 'pending');
  assert.equal(world.node.broadcasts.length, 1);
  dropped = true;
  const replayed = await reconcile(world);
  assert.equal(replayed.status, 'rebroadcast', JSON.stringify(replayed));
  assert.deepEqual(await anchor(world), { status: 'applied', txHash: replayed.txHash }, 'a second anchor reports the applied CREATE');
  assert.equal(world.approval.prepared.length, 1, 'one authorization: signed once');
  assert.equal(new Set(sentBytes(world)).size, 1, 'every broadcast is the same signed bytes');
  assert.deepEqual(spentIds(world), ['TEST-ledger-1'], 'the readback settled the authorization spent, by id');
});

// The stopped signer did not bind its bytes. Keep its approval until the node proves the whole unused-number window.
async function keyCallWindow(world, height, signatures) {
  const { node, approval } = world;
  const before = [signatures.length, node.confirms.length, node.broadcasts.length];
  for (const gap of [0, 15]) {
    node.head = height + 11 + gap;
    node.reportedHeight = node.head;
    await assert.rejects(anchor(world), { code: 'signer_lane_busy' });
    assert.deepEqual([signatures.length, node.confirms.length, node.broadcasts.length], before);
    assert.deepEqual([...approval.settled.values()], []);
  }
  node.head += 1;
  node.reportedHeight = node.head;
}

test('killed after the binding, after keeping or after broadcast, restart recovers one live signed CREATE that is never signed twice; killed before the binding completes, it is signed once more at the same nonce and the unbound bytes never left the process', async t => {
  const signatures = await spyTransactionSignatures(t.mock);
  for (const cut of ['signed', 'bound', 'kept', 'sent']) {
    const directory = privateDataDirectory(t), stateDirectory = privateDataDirectory(t);
    const child = await runWalletChild(`anchor:${cut}`, directory, stateDirectory);
    assert.equal(child.signal, 'SIGKILL', `${cut}: ${child.stderr}`);
    const before = signatures.length, childSent = replayNode(join(stateDirectory, 'chain.json')).broadcasts.length;
    const world = await (cut === 'signed' ? restartOnWindowBuild : restartedWorld)(t, directory, stateDirectory);
    if (cut === 'signed') await keyCallWindow(world, 1, signatures);
    const answer = await (cut === 'kept' ? anchorAfterInterval(world, cut, signatures) : anchor(world));
    assert.ok(['submitted', 'rebroadcast', 'applied'].includes(answer.status), `${cut}: ${JSON.stringify(answer)}`);
    assert.equal(new Set(sentBytes(world)).size, 1, `${cut}: one signed CREATE ever reached the node`);
    if (cut === 'signed') {
      assert.equal(childSent, 0, 'the unbound bytes never left the killed process');
      assert.deepEqual(signatures.slice(before), [JSON.parse(readFileSync(join(stateDirectory, 'signed.json'), 'utf8')).nonce], 'signed once more, at the same nonce');
    } else {
      assert.deepEqual(signatures.slice(before), [], `${cut}: the restart signs nothing`);
      assert.equal(world.node.broadcasts[0].hash, answer.txHash, `${cut}: the restart answers for the CREATE the killed process signed`);
    }
    assert.deepEqual(await anchor(world), { status: 'applied', txHash: answer.txHash });
    if (cut === 'kept') assert.equal(world.node.broadcasts.length, 1, `${cut}: still one send`);
    await world.wallet.close();
  }
});

// The signer reservation a killed child left in the composition's journal: whether it holds the request, the approval's id and signed bytes.
async function leftReservation(directory) {
  const journal = openDurableWalletJournal({ path: join(directory, COMPOSITION_JOURNAL), mode: 'open' });
  try {
    const { active } = (await journal.entries()).find(([key]) => key.startsWith('devnet/signer-reservation/'))[1];
    return [active.approvalIntent, active.approvalId, active.signed].map(value => value !== null);
  } finally { journal.close(); }
}
const NOT_SIGNED = { newSignatures: 1, childSent: [0, 0] }, KEPT = { newSignatures: 0, childSent: [0, 0] };
// Where each child dies and what it leaves: its reservation (request, approval id, signed bytes) and its confirmations and broadcasts.
const EVIDENCE_CUTS = {
  'anchor:reserved': { ...NOT_SIGNED, left: [false, false, false] },
  'anchor:asked': { ...NOT_SIGNED, left: [true, false, false] },
  'anchor:answered': { ...NOT_SIGNED, left: [true, true, false] },
  'anchor:gate': { ...NOT_SIGNED, left: [true, true, false] },
  'anchor:signed-after-block': { ...NOT_SIGNED, left: [true, true, false], signedAt: 2 },
  'anchor:bound': { ...KEPT, left: [true, true, true] },
  'anchor:kept': { ...KEPT, left: [true, true, true] },
  'qualify:3': { ...KEPT, left: [true, true, true], childSent: [1, 0] },
  'anchor:sent': { ...KEPT, left: [true, true, true], childSent: [1, 1] },
};
test('a process killed at any point of an evidence write leaves at most one signature that can be used', { timeout: 600_000 }, async t => {
  const signatures = await spyTransactionSignatures(t.mock);
  let deployment;
  for (const [mode, { newSignatures, childSent, left, signedAt }] of Object.entries(EVIDENCE_CUTS)) {
    const directory = privateDataDirectory(t), stateDirectory = privateDataDirectory(t), child = await runWalletChild(mode, directory, stateDirectory);
    assert.equal(child.signal, 'SIGKILL', `${mode}: ${child.code} ${child.stderr}`);
    const chain = replayNode(join(stateDirectory, 'chain.json')), before = signatures.length;
    assert.deepEqual([await leftReservation(directory), [chain.confirms.length, chain.broadcasts.length]], [left, childSent], `${mode}: what the killed process left`);
    if (signedAt) assert.deepEqual(JSON.parse(readFileSync(join(stateDirectory, 'signed.json'), 'utf8')), { nonce: 1, height: signedAt }, `${mode}: it signed after the new block`);
    const world = signedAt || mode === 'qualify:3'
      ? await restartOnWindowBuild(t, directory, stateDirectory, deployment ??= windowDeployment(t))
      : await restartedWorld(t, directory, stateDirectory);
    const asked = world.approval.entries.length;
    assert.deepEqual([signatures.length - before, world.approval.prepared.length], [0, 0], `${mode}: the start signs and asks nothing`);
    assert.deepEqual([...world.approval.settled.values()], newSignatures === 1 && !signedAt ? Array(asked).fill('released') : [], `${mode}: only an approval before a key call is released`);
    if (signedAt) await keyCallWindow(world, signedAt, signatures);
    else world.node.head = 2;
    const height = world.node.head;
    assert.equal(height, signedAt ? 29 : 2, mode);
    const answer = await (['anchor:kept', 'qualify:3'].includes(mode) ? anchorAfterInterval(world, mode, signatures) : anchor(world)), sent = world.node.broadcasts[0];
    if (signedAt) assert.deepEqual([...world.approval.settled.values()], ['released'], 'the earlier approval ends after its own window');
    assert.ok(['submitted', 'rebroadcast', 'applied'].includes(answer.status), `${mode}: ${JSON.stringify(answer)}`);
    assert.deepEqual([signatures.slice(before), world.approval.prepared.length], [Array(newSignatures).fill(1), newSignatures], `${mode}: asked and signed again only with no kept bytes, at the same nonce`);
    assert.deepEqual([sent.hash, sent.content.reference_block], [answer.txHash, newSignatures === 1 ? height : 1], mode);
    assert.deepEqual(await anchor(world), { status: 'applied', txHash: answer.txHash }, mode);
    assert.equal(new Set([...world.node.confirms, ...world.node.broadcasts].map(tx => JSON.stringify(tx))).size, 1, `${mode}: one signed CREATE ever reached the node`);
    assert.equal(signatures.length - before, newSignatures, `${mode}: no later signature`);
    assert.deepEqual([spentIds(world).length, world.approval.settled.size], [1, world.approval.entries.length], `${mode}: one approval is spent and none stays open`);
    if (['anchor:kept', 'qualify:3'].includes(mode)) assert.equal(world.node.broadcasts.length, 1, `${mode}: still one send`);
    await world.wallet.close();
  }
});

test('a used account number keeps a dropped CREATE live without another broadcast; unreadable state keeps it live', async t => {
  const world = await sellerWalletWorld(t);
  dropBroadcasts(world);
  const sent = await anchor(world);
  assert.equal(sent.status, 'submitted');
  world.node.nonce = 7;
  const reason = `the kept signed CREATE ${sent.txHash} awaits its own proof at account number 1`;
  assert.deepEqual(await reconcile(world), { status: 'pending', txHash: sent.txHash, reason });
  assert.equal(world.node.broadcasts.length, 1);
  const drop = world.node.reply;
  world.node.reply = row => (row.body.params[0].message === 'getAddressNonce' ? jsonResponse({ result: 500, response: 'TEST-unreadable', require_reply: false, extra: null }) : drop(row));
  const unreadable = await reconcile(world);
  assert.equal(unreadable.txHash, sent.txHash, `an unreadable nonce keeps the same CREATE: ${JSON.stringify(unreadable)}`);
  assert.notEqual(unreadable.status, 'unsigned');
  world.node.reply = drop;
  await world.restart();
  const sends = world.node.broadcasts.length;
  assert.equal(sends, 1);
  await assert.rejects(anchor(world), { code: 'wallet_journal_conflict', message: reason });
  assert.equal(world.node.broadcasts.length, sends);
  assert.deepEqual(await reconcile(world), { status: 'pending', txHash: sent.txHash, reason });
  assert.equal(world.approval.prepared.length, 1, 'never signed anew');
  assert.equal(new Set(sentBytes(world)).size, 1);
  assert.deepEqual(world.node.broadcasts.map(tx => tx.hash), [sent.txHash]);
  assert.deepEqual(spentIds(world), [], 'nothing settled while the CREATE is not executed');
});

test('with a duplicate-rejecting broadcaster, an applied kept CREATE is broadcast once in total across anchorEvidence and reconcilePaymentEvidence, in each of {anchorEvidence, reconcilePaymentEvidence} with the account-nonce answer lagging (0), stale, unreadable and current; the result is applied/consumed; the nonce is read before the transaction state, and an absent state with a nonce that reached the CREATE\'s nonce but whose snapshot is not covered by the index supersedes nothing', async t => {
  const nonceAnswers = { lagging: () => ok(0), stale: () => ok(1), unreadable: () => ({ result: 500, response: 'TEST-unreadable', require_reply: false, extra: null }), current: null };
  for (const entry of [anchor, reconcile]) {
    for (const [label, nonceAnswer] of Object.entries(nonceAnswers)) {
      const world = await sellerWalletWorld(t);
      world.node.nonce = 1;
      const sent = await anchor(world);
      assert.equal(sent.status, 'submitted', label);
      replyTo(world.node, 'broadcastTx', () => jsonResponse({ result: 400, response: 'TEST-duplicate-transaction', require_reply: false, extra: null }));
      if (nonceAnswer) replyTo(world.node, 'getAddressNonce', () => jsonResponse(nonceAnswer()));
      world.node.reads.length = 0;
      assert.deepEqual(await entry(world), { status: 'applied', txHash: sent.txHash }, `${entry.name} with a ${label} nonce`);
      assert.equal(world.node.broadcasts.length, 1, `${entry.name} with a ${label} nonce: broadcast once in total`);
      assert.deepEqual(spentIds(world), ['TEST-ledger-1'], `${label}: the applied CREATE consumed its authorization`);
      const nonceRead = world.node.reads.indexOf('getAddressNonce'), stateRead = world.node.reads.indexOf('getTransactionStatus');
      assert.ok(nonceRead >= 0 && nonceRead < stateRead, `${label}: the nonce is read before the transaction state: ${world.node.reads}`);
      await world.wallet.close();
    }
  }
  const world = await sellerWalletWorld(t);
  dropBroadcasts(world);
  const kept = await anchor(world);
  replyTo(world.node, 'getAddressNonce', () => jsonResponse(ok(5)));
  assert.deepEqual(await reconcile(world), { status: 'pending', txHash: kept.txHash,
    reason: `the kept signed CREATE ${kept.txHash} awaits its own proof at account number 1` });
  assert.equal(world.node.broadcasts.length, 1);
  assert.deepEqual(world.node.broadcasts.map(tx => tx.hash), [kept.txHash]);
  assert.equal(world.approval.prepared.length, 1);
});

test('overlapping retries across two journal handles reuse the winning signature and answer', async t => {
  const signatures = await spyTransactionSignatures(t.mock);
  const first = await sellerWalletWorld(t);
  // A second wallet over the same files and lock, on its own connection, so the two passes do not queue on one fence.
  const connection = await nodeConnection(first.node);
  const second = { owner: connection.owner, directory: first.directory, options: first.options, wallet: await createSellerNodeWallet({ ...first.options, owner: connection.owner, admission: connection.admission, journalMode: 'open', keyRecord: keyRecordBytes() }) };
  t.after(async () => { await second.wallet.close(); await connection.owner.close(); });
  const input = evidenceInput(first);
  const [one, two] = await Promise.all([anchor(first, input), anchor(second, input)]);
  assert.equal(one.txHash, two.txHash, `both retries answer for the winning CREATE: ${JSON.stringify([one, two])}`);
  assert.equal(signatures.length, 1, 'one signature');
  assert.equal(new Set(sentBytes(first)).size, 1, 'one signed CREATE reached the node');
});

test('an unknown confirmation keeps the CREATE live and it is never reported unsent', async t => {
  const world = await sellerWalletWorld(t);
  replyTo(world.node, 'confirmTx', () => { throw new Error('TEST-confirmation-lost'); });
  await assert.rejects(anchor(world));
  const after = await reconcile(world);
  assert.notEqual(after.status, 'unsigned', JSON.stringify(after));
  await world.restart();
  const again = await reconcile(world);
  assert.notEqual(again.status, 'unsigned', JSON.stringify(again));
  assert.equal(again.txHash, after.txHash, 'the same kept CREATE');
  assert.equal(world.approval.prepared.length, 1, 'never signed anew');
});

// What becomes of a payment evidence CREATE the node lost: the broadcasts it saw and the resends the seller's recovery started.
const LOST_EVIDENCE = {
  'the one resend is lost too': { broadcasts: 2, resends: 1 },
  'the one resend was counted and never left': { broadcasts: 1, resends: 0 },
  'the first answer was lost': { broadcasts: 1, resends: 0 },
};
for (const [label, expected] of Object.entries(LOST_EVIDENCE)) {
  test(`a lost payment evidence CREATE gets no second resend from the seller's recovery after the gap: ${label}`, async t => {
    const clock = { time: T0 }, { world, session, listing } = await listingWorld(t, { options: { clock: { now: () => clock.time } } });
    losingNode(world, { next: label === 'the first answer was lost' ? 'unanswered' : 'forgotten' });
    // The wallet bridge sends the evidence once; with no signer it starts no resend of its own.
    const { transport, walletFactory } = session, writer = world.signer.claim, jobId = '01J8N4YV7YVYQ4DB7M8T4C7W0A';
    const artifact = await signComponentArtifact({ evidenceVersion: '1', jobId, phase: 'pay-dem', outcome: 'success', observedAt: T0, paymentTxRefs: [{ kind: 'demos', txHash: 'a'.repeat(64), blockNumber: 7 }],
      paymentAmount: { amount: '2.5', currency: 'DEM' }, settlementFinality: { model: 'bft-final', finalityObservedAt: T0 } }, ARTIFACT_SEPARATORS.SettlementEvidence, { algorithm: 'ed25519', signer: writer, sign: bytes => world.signer.sign(bytes) });
    const bridge = createDemosSr2WalletBridge({ rpcUrl: transport.pins.endpoint, network: transport.pins.network, journal: transport.journal, sourceCapability: transport, walletFactory, now: () => clock.time });
    const sent = await inWalletPass({ owner: session, wallet: session }, () => bridge.anchor({ artifact, logicalAddress: paymentEvidenceAddress(jobId, 'demos-native:DEM', 2), writer, artifactKind: 'SettlementEvidence' }));
    assert.deepEqual([sent.status, world.node.broadcasts.length], ['indeterminate', 1], `the evidence was sent: ${sent.code}`);
    const [lost] = structuredClone(world.node.broadcasts), rows = async () => (await world.session.transport.journal.entries());
    if (label === 'the one resend was counted and never left') {
      // What a stop right after the count leaves.
      for (const [key, row] of await rows()) if (row?.hash === lost.hash) await session.transport.journal.put(key, { ...row, storageWriteResends: 1 });
    }
    // Another write of the seller checks the wallet first, which is the way to the seller's recovery.
    const next = async (when) => {
      await assert.rejects(publishListing(world, listing, () => true), error => {
        assert.match(error.message, new RegExp(`requires readback \\(pending\\); write ${lost.hash}$`), `${when}: the refusal names the write and promises no resend`);
        return true;
      });
      const entries = await rows(), readback = await world.session.transport.binding({ phase: 'readback', address: lost.content.from, hash: lost.hash });
      assert.deepEqual({ broadcasts: world.node.broadcasts.length, resends: entries.filter(([key, row]) => key.startsWith('eb/') && row.state === 'recovery-dispatch-started').length }, expected, when);
      assert.ok(entries.every(([, row]) => !Object.hasOwn(row ?? {}, 'storageWriteTries')), `${when}: no row takes the mark`);
      assert.deepEqual([readback.disposition, Object.hasOwn(readback, 'tries')], ['pending', false], when);
    };
    await next('the first call');
    const confirms = world.node.confirms.length;
    for (const [when, elapsed, restart] of [['15 minutes later', 15 * 60_000], ['a day later', 24 * 3600_000], ['two days later, after a restart', 48 * 3600_000, true]]) {
      clock.time = T0 + elapsed;
      if (restart) await world.restart();
      await next(when);
      assert.equal(world.node.confirms.length, confirms, `${when}: the node is asked nothing more`);
    }
    assert.ok(world.node.broadcasts.every(transaction => JSON.stringify(transaction) === JSON.stringify(lost)), 'the same signed bytes');
  });
}

test('the journal passes the kept row\'s projection, nonce and signal to readTransactionState, and the anchorEvidence/reconcilePaymentEvidence pair stays registered', async t => {
  const world = await sellerWalletWorld(t), paymentEvidence = journalOverAdapter(world);
  assert.equal(isPaymentEvidenceWalletJournalPair(paymentEvidence.anchorEvidence, paymentEvidence.reconcilePaymentEvidence), true, 'the journal pair over the wallet\'s adapter is registered');
  const node = walletChain(), asked = [], directory = privateDataDirectory(t);
  const journal = createPaymentEvidenceWalletJournal({ path: join(directory, 'journal.sqlite'), signCreate: input => node.signCreate(input), broadcast: async () => {},
    readAccountNonce: async options => { asked.push(['nonce', options]); return { nonce: 0, blockHeight: 0 }; },
    readTransactionState: async (kept, options) => { asked.push(['state', kept, options]); return 'pending'; } });
  t.after(() => journal.close());
  const input = chainEvidenceInput(node.claim);
  const sent = await journal.anchorEvidence(input);
  await journal.reconcilePaymentEvidence(input);
  const [[, nonceOptions], [, kept, stateOptions]] = asked;
  assert.ok(nonceOptions.signal instanceof AbortSignal && stateOptions.signal instanceof AbortSignal, 'both reads get their deadline signal');
  const row = await journal.readSignedProjection({ logicalAddress: input.logicalAddress });
  assert.deepEqual(kept, { txHash: sent.txHash, signedTransaction: JSON.stringify(row), nonce: row.content.nonce });
  assert.equal(isPaymentEvidenceWalletJournalPair(journal.anchorEvidence, journal.reconcilePaymentEvidence), true);
});

test('through the real kit journal, a nonce read and then the status, transaction and block reads each stall past their deadline: the signal the adapter receives is aborted, no later request of that read starts, and a late answer consumes and settles nothing', async t => {
  for (const stalled of ['getAddressNonce', 'getTransactionStatus', 'getTxByHash', 'getBlockByNumber']) {
    const world = await sellerWalletWorld(t);
    dropBroadcasts(world);
    const sent = await anchor(world);
    // The transaction and block reads follow only an included CREATE; with a stalled nonce read the state read answers pending.
    if (['getTxByHash', 'getBlockByNumber'].includes(stalled)) world.node.applied.set(sent.txHash, structuredClone(world.node.broadcasts[0]));
    let stall, late;
    const reached = new Promise(resolve => { stall = resolve; });
    world.node.reads.length = 0;
    // One request stalls: the block read is the one after the transaction read (the binding reads blocks earlier).
    let stalledOnce = false;
    replyTo(world.node, stalled, row => {
      if (stalledOnce || (stalled === 'getBlockByNumber' && !world.node.reads.includes('getTxByHash'))) return undefined;
      stalledOnce = true; stall(row);
      return new Promise(resolve => { late = () => resolve(jsonResponse(ok({}))); });
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const reconciled = reconcile(world);
    const row = await reached;
    t.mock.timers.tick(JOURNAL_READ_TIMEOUT_MS);
    const answer = await reconciled;
    t.mock.timers.reset();
    assert.ok(row.signal?.aborted, `${stalled}: the stalled request's signal is aborted`);
    assert.notEqual(answer.status, 'unsigned', `${stalled}: ${JSON.stringify(answer)}`);
    assert.deepEqual(spentIds(world), [], `${stalled}: nothing settled at the deadline`);
    const readsBeforeLateAnswer = world.node.reads.length;
    late();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(world.node.reads.slice(readsBeforeLateAnswer), [], `${stalled}: the late answer starts no later request of that read`);
    assert.deepEqual(spentIds(world), [], `${stalled}: the late answer consumes and settles nothing`);
    await world.wallet.close();
  }
});

test('withdraw evidence authorization during nonce read and pre-broadcast microtask, zero unauthorized effects and child survives', async t => {
  const world = await sellerWalletWorld(t), unhandled = [];
  const record = reason => { unhandled.push(reason); };
  process.on('unhandledRejection', record);
  t.after(() => process.off('unhandledRejection', record));
  let current = true;
  const pass = { context: api.passContext({ operationClass: 'payment-evidence',
    currentAuthorization: () => { if (!current) throw Object.assign(new Error('TEST-authorization-withdrawn'), { code: 'TEST-withdrawn' }); return true; } }) };
  replyTo(world.node, 'getAddressNonce', () => { current = false; return undefined; });
  const withdrawn = await inWalletPass(world, () => journalOverAdapter(world).anchorEvidence(evidenceInput(world)), pass).then(() => null, error => error);
  assert.ok(withdrawn, 'the anchor withdrawn during its nonce read is refused');
  assert.equal(world.node.confirms.length + world.node.broadcasts.length, 0, 'nothing was confirmed or sent');
  current = true; world.node.reply = null;
  replyTo(world.node, 'confirmTx', () => { queueMicrotask(() => { current = false; }); return undefined; });
  const late = await inWalletPass(world, () => journalOverAdapter(world).anchorEvidence(evidenceInput(world)), pass).then(answer => answer, error => error);
  assert.equal(world.node.broadcasts.length, 0, `withdrawn before the broadcast: nothing sent (${late?.code ?? late?.status})`);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(unhandled, [], 'both refusals were handled: the process survives');
});

for (const failed of [false, true]) test(failed
  ? 'a sent record confirmed failed in block 101 on e6af8f4 stays held across restart'
  : 'a sent record on e6af8f4 names the build and hash on readback and cannot be sent on approval alone, also after a restart', async t => {
  const { createHash } = await import('node:crypto');
  const { shippedEvidenceReader } = await import('./helpers/shipped-build-evidence.mjs');
  const { ENDPOINT } = await import('./helpers/seller-node-wallet-world.mjs');
  const { recordedNetworkInfo } = await import('./helpers/recorded-testnet-node.mjs');
  const notices = [], { write } = process.stderr;
  t.mock.method(process.stderr, 'write', (text, ...rest) => { if (String(text).startsWith('Seller wallet held.')) notices.push(String(text)); return Reflect.apply(write, process.stderr, [text, ...rest]); });
  const world = await sellerWalletWorld(t, { options: { readDeploymentEvidence: shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => T0 } }) } });
  const blockHash = n => createHash('sha256').update(`TEST-seller-block-${n}`).digest('hex');
  let head = 100;
  dropBroadcasts(world);
  const drop = world.node.reply;
  world.node.reply = row => {
    const { message, data } = row.body?.params?.[0] ?? {};
    const tx = failed && world.node.broadcasts[0];
    if (tx && data?.hash === tx.hash) {
      if (message === 'getTransactionStatus') return jsonResponse(ok({ state: 'failed', blockNumber: 101 }));
      if (message === 'getTxByHash') return jsonResponse(ok({ ...tx, status: 'failed', blockNumber: 101 }));
    }
    if (message === 'getNetworkInfo') return jsonResponse(ok(recordedNetworkInfo()));
    if (message === 'getLastBlockNumber') return jsonResponse(ok(head));
    if (message === 'getBlockByNumber' && data?.blockNumber >= 100) {
      return jsonResponse(ok(data.blockNumber > head ? null : { number: data.blockNumber, status: 'confirmed', hash: blockHash(data.blockNumber),
        content: { timestamp: Math.floor(T0 / 1000) + data.blockNumber, previousHash: blockHash(data.blockNumber - 1), ordered_transactions: tx && data.blockNumber === 101 ? [tx.hash] : [] } }));
    }
    return drop(row);
  };
  const input = evidenceInput(world);
  const sent = await inWalletPass(world, () => world.wallet.paymentEvidenceAdapter.signCreate(input));
  await inWalletPass(world, () => world.wallet.paymentEvidenceAdapter.broadcast(sent));
  const message = `Build e6af8f4 has no last block for a signed write. Keep the data directory. Check hash ${sent.txHash} until it runs or a qualified build proves its end.`;
  // Obtain the approval while the reservation is still sendable. Readback
  // then closes dispatch on this build without settling the reservation.
  const { approval } = await world.wallet.paymentEvidenceAdapter.approveSendAhead(sent);
  assert.ok(approval);
  const refusal = { code: 'retained_transaction_invalid', message };
  for (const at of [111, 127]) {
    head = at;
    const adapter = world.wallet.paymentEvidenceAdapter, state = await adapter.readTransactionState(sent);
    assert.deepEqual([state, state.cause, state.confirmationWaitReason], [{ state: 'pending' }, undefined, message]);
    await assert.rejects(adapter.approveSendAhead(sent), refusal);
    if (at === 111) await assert.rejects(inWalletPass(world, () => adapter.broadcast(sent, { approval })), refusal);
    await assert.rejects(inWalletPass(world, () => adapter.broadcast(sent)), error => {
      assert.deepEqual([error.code, error.message, error.cause.code], [refusal.code, message, refusal.code]);
      return true;
    });
    assert.equal(world.approval.settled.size, 0);
    // The reason stands for these bytes only.
    await assert.rejects(inWalletPass(world, () => adapter.approveSendAhead({ ...sent, txHash: 'f'.repeat(64) })), error => error.message !== message);
    assert.deepEqual(notices.splice(0), [`Seller wallet held. ${message}\n`]);
    assert.equal(world.node.broadcasts.length, 1);
    await world.restart();
  }
  if (failed) return;
  // The same write can still execute. Read its block and program after restart.
  const [tx] = world.node.broadcasts;
  world.node.head = 128;
  world.node.blockOf = () => 128;
  world.node.nonce = tx.content.nonce;
  world.node.applied.set(tx.hash, structuredClone(tx));
  replyTo(world.node, 'getNetworkInfo', () => jsonResponse(ok(recordedNetworkInfo())));
  assert.deepEqual(await world.wallet.paymentEvidenceAdapter.readTransactionState(sent), { state: 'applied' });
  assert.deepEqual([spentIds(world).length, world.node.broadcasts.length], [1, 1]);
});

test('seller wallet keeps a payment evidence CREATE held on recorded e6af8f4 network info, also with verified deployment evidence on the same connection', async t => {
  const { createHash } = await import('node:crypto');
  const { shippedEvidenceReader } = await import('./helpers/shipped-build-evidence.mjs');
  const { ENDPOINT } = await import('./helpers/seller-node-wallet-world.mjs');
  const { recordedNetworkInfo } = await import('./helpers/recorded-testnet-node.mjs');
  const { nodeBroadcastAnswer } = await import('../../../test/helpers/node-transaction-answer.mjs');
  let allowEvidence = true, evidenceReads = 0;
  let head = 100;
  const blockHash = n => createHash('sha256').update(`TEST-seller-block-${n}`).digest('hex');
  const world = await sellerWalletWorld(t, {
    options: {
      readDeploymentEvidence: async opts => {
        if (!allowEvidence) throw new Error('TEST-evidence-unavailable');
        evidenceReads++;
        return shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => T0 } })(opts);
      },
    },
  });
  // Intercept getNetworkInfo (recorded e6af8f4 with no referenceBlockRoom10), getLastBlockNumber, getBlockByNumber, getTxByHash, and drop broadcastTx.
  world.node.reply = row => {
    const call = row.body?.params?.[0];
    if (call?.message === 'getNetworkInfo') return jsonResponse(ok(recordedNetworkInfo()));
    if (call?.extra === 'broadcastTx') return jsonResponse(nodeBroadcastAnswer(call.data.response.data.transaction.hash));
    if (call?.message === 'getLastBlockNumber') return jsonResponse(ok(head));
    if (call?.message === 'getBlockByNumber' && call.data?.blockNumber >= 100) {
      return call.data.blockNumber > head ? jsonResponse(ok(null)) : jsonResponse(ok({
        number: call.data.blockNumber, status: 'confirmed', hash: blockHash(call.data.blockNumber),
        content: { timestamp: Math.floor(T0 / 1000) + call.data.blockNumber, previousHash: blockHash(call.data.blockNumber - 1), ordered_transactions: [] },
      }));
    }
    if (call?.message === 'getTransactionStatus') return jsonResponse({ result: 404, response: { state: 'unknown', checkedThroughBlock: head }, require_reply: false, extra: { reason: 'not_found' } });
    if (call?.message === 'getTxByHash') return jsonResponse({ result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock: head } });
    return undefined;
  };
  const input = evidenceInput(world);
  const first = await inWalletPass(world, () => world.wallet.paymentEvidenceAdapter.signCreate(input));
  await inWalletPass(world, () => world.wallet.paymentEvidenceAdapter.broadcast(first));
  assert.equal(world.node.broadcasts.length, 1);

  // At head = 111, readback cannot prove an end on this build. The bytes stay held.
  head = 111;
  assert.deepEqual(await world.wallet.paymentEvidenceAdapter.readTransactionState(first), { state: 'pending' });
  await assert.rejects(inWalletPass(world, () => world.wallet.paymentEvidenceAdapter.broadcast(first)), { code: 'retained_transaction_invalid' });

  // At head = 127 (16 blocks past closing): without deployment evidence, stays held on e6af8f4.
  head = 127;
  allowEvidence = false;
  assert.deepEqual(await world.wallet.paymentEvidenceAdapter.readTransactionState(first), { state: 'pending' });

  // With verified deployment evidence for e6af8f4 on the same connection it stays held too: that build has no last block for a signed write.
  allowEvidence = true;
  const readsBefore = evidenceReads;
  // With verified deployment evidence for e6af8f4 on the same connection it stays held too, because this build has no last block for a
  // signed write: the same bytes come back, another record waits, and nothing more is signed, sent or released.
  allowEvidence = true;
  const { confirms, broadcasts } = world.node, before = [confirms.length, broadcasts.length, [...world.approval.settled]];
  for (const read of ['the first read', 'the second read']) {
    assert.deepEqual(await world.wallet.paymentEvidenceAdapter.readTransactionState(first), { state: 'pending' }, read);
    assert.deepEqual(await inWalletPass(world, () => world.wallet.paymentEvidenceAdapter.signCreate(input)), first, `${read}: no replacement is signed`);
    await assert.rejects(inWalletPass(world, () => world.wallet.paymentEvidenceAdapter.signCreate(evidenceInput(world, 'b'))), { code: 'signer_lane_busy' }, read);
    assert.deepEqual([confirms.length, broadcasts.length, [...world.approval.settled]], before, read);
  }
  assert.equal(broadcasts.length, 1);
  const held = await world.wallet.paymentEvidenceAdapter.readTransactionState(first);
  assert.deepEqual(held, { state: 'pending' });
  assert.equal(held.cause, undefined);
  assert.match(held.confirmationWaitReason, /Build e6af8f4 has no last block.*Keep the data directory.*hash/);
  assert.ok(held.confirmationWaitReason.includes(first.txHash));
  assert.ok(evidenceReads > readsBefore, 'the verified evidence was read');
  assert.deepEqual(await inWalletPass(world, () => world.wallet.paymentEvidenceAdapter.signCreate(input)), first, 'the kept bytes are answered, never new ones');
  assert.deepEqual([world.approval.prepared.length, world.node.broadcasts.length], [1, 1], 'nothing more is signed or sent');
  assert.deepEqual(world.node.broadcasts.map(tx => tx.hash), [first.txHash]);
});

test('only an explicit negative confirmation with a null projection marks an unknown answer as refused', async t => {
  const world = await sellerWalletWorld(t), adapter = world.wallet.paymentEvidenceAdapter;
  const signed = await inWalletPass(world, () => adapter.signCreate(evidenceInput(world)));
  for (const [data, marked] of [
    [{ valid: true, transaction: null }, undefined],
    [{ valid: false }, undefined],
    [{ valid: false, transaction: {} }, undefined],
    [{ valid: 'false', transaction: null }, undefined],
    [{ valid: false, transaction: null }, true],
  ]) {
    replyTo(world.node, 'confirmTx', () => jsonResponse(ok({ data })));
    await assert.rejects(inWalletPass(world, () => adapter.broadcast(signed)), error => {
      assert.equal(error.code, 'outcome_unknown');
      assert.equal(error.cause.code, 'node_reply_invalid');
      assert.equal(error.cause.confirmationRefused, marked);
      return true;
    });
  }
  assert.equal(world.node.broadcasts.length, 0);
});

async function heldRecord(t) {
  const { recordedNetworkInfo } = await import('./helpers/recorded-testnet-node.mjs');
  const world = await sellerWalletWorld(t);
  let head = 100, data;
  world.node.reply = row => {
    const call = row.body?.params?.[0];
    if (call?.message === 'getNetworkInfo') return jsonResponse(ok(recordedNetworkInfo()));
    if (call?.message === 'getLastBlockNumber') return jsonResponse(ok(head));
    if (call?.message === 'getTxByHash') return jsonResponse({ result: 400, response: 'error', require_reply: false, extra: null });
    if (call?.extra === 'confirmTx') {
      if (data?.transaction?.hash === call.data.hash) return jsonResponse(ok({
        data: { ...data, reference_block: call.data.content.reference_block },
        signature: { type: 'ed25519', data: '0x' + '5'.repeat(128) },
        rpc_public_key: { type: 'ed25519', data: '0x' + '6'.repeat(64) },
      }));
      return jsonResponse(ok({ data }));
    }
  };
  const adapter = world.wallet.paymentEvidenceAdapter;
  const signed = await inWalletPass(world, () => adapter.signCreate(evidenceInput(world)));
  head = 127;
  const state = await adapter.readTransactionState(signed);
  assert.deepEqual(state, { state: 'pending' });
  assert.match(state.confirmationWaitReason, /no last block/);
  assert.ok(state.confirmationWaitReason.includes(signed.txHash));
  const send = answer => {
    data = answer;
    return inWalletPass(world, () => adapter.broadcast(signed));
  };
  return { world, send, signed, message: state.confirmationWaitReason };
}

test('the guarded wallet reports the held payment record on a refused confirmation', async t => {
  const { world, send, message } = await heldRecord(t);
  await assert.rejects(send({ valid: false, transaction: null }), error => {
    assert.equal(error.code, 'outcome_unknown');
    assert.equal(error.message, message);
    assert.ok(error.cause?.confirmationRefused || error.cause?.cause?.confirmationRefused);
    return true;
  });
  assert.deepEqual([world.node.confirms.length, world.node.broadcasts.length], [1, 0]);
});

test('the guarded wallet keeps the adapter error and its confirmation details as the cause', async t => {
  const { send, signed, message } = await heldRecord(t);
  const transaction = JSON.parse(signed.signedTransaction);
  for (const [projection, code, marked] of [
    [transaction, 'confirm_rejected', undefined],
    [null, 'outcome_unknown', true],
    [{}, 'outcome_unknown', undefined],
  ]) {
    await assert.rejects(send({ valid: false, message: 'TEST refused', gas_operation: null, transaction: projection }), error => {
      assert.equal(error.message, message);
      assert.equal(Object.keys(error).includes('cause'), false);
      assert.equal(error.cause.code, code);
      assert.equal(error.cause.cause.confirmationRefused, marked);
      if (code === 'confirm_rejected') assert.equal(error.cause.cause.message, 'TEST refused');
      else assert.equal(error.cause.cause.code, 'node_reply_invalid');
      return true;
    });
  }
});

test('seller wallet ends a write that never ran on a node build with an execution window once the window after its own closing block has passed, and signs one replacement at the same number', async t => {
  const { createHash } = await import('node:crypto');
  const { nodeBroadcastAnswer } = await import('../../../test/helpers/node-transaction-answer.mjs');
  let head = 100;
  const blockHash = n => createHash('sha256').update(`TEST-window-block-${n}`).digest('hex');
  const node = Object.assign(replayNode(), { version: '1.0.0-rc.33', room10: true });
  const notFound = (response, extra) => jsonResponse({ result: 404, response, require_reply: false, extra: { reason: 'not_found', ...extra } });
  // The node takes every write and never puts one in a block; it names the height it searched, and links each block to the one before.
  node.reply = row => {
    const call = row.body?.params?.[0];
    if (call?.extra === 'broadcastTx') return jsonResponse(nodeBroadcastAnswer(call.data.response.data.transaction.hash));
    if (call?.message === 'getLastBlockNumber') return jsonResponse(ok(head));
    if (call?.message === 'getBlockByNumber' && call.data?.blockNumber >= 100) {
      return call.data.blockNumber > head ? jsonResponse(ok(null)) : jsonResponse(ok({
        number: call.data.blockNumber, status: 'confirmed', hash: blockHash(call.data.blockNumber),
        content: { timestamp: Math.floor(T0 / 1000) + call.data.blockNumber, previousHash: blockHash(call.data.blockNumber - 1), ordered_transactions: [] },
      }));
    }
    if (call?.message === 'getTransactionStatus') return notFound({ state: 'unknown', checkedThroughBlock: head }, {});
    if (call?.message === 'getTxByHash') return notFound(null, { checkedThroughBlock: head });
    return undefined;
  };
  const world = await sellerWalletWorld(t, { node, deployment: windowDeployment(t) }), input = evidenceInput(world), { paymentEvidenceAdapter: adapter } = world.wallet;
  const outcomes = () => [...world.approval.settled.values()];
  const first = await inWalletPass(world, () => adapter.signCreate(input));
  await inWalletPass(world, () => adapter.broadcast(first));
  assert.deepEqual([JSON.parse(first.signedTransaction).content.reference_block, node.broadcasts.length], [100, 1]);

  // Closed at block 111, 11 blocks past the signed reference block; block 127 ends its window and margin.
  for (head of [111, 126]) assert.deepEqual([await adapter.readTransactionState(first), outcomes()], [{ state: 'pending' }, []], `at block ${head}`);
  head = 127;
  assert.deepEqual(await adapter.readTransactionState(first), { state: 'never-executed', numberUsedBy: null, sameLogicalAddress: false });
  assert.deepEqual([outcomes(), node.broadcasts.length], [['released'], 1]);
  await assert.rejects(inWalletPass(world, () => adapter.broadcast(first)), { code: 'retained_transaction_invalid' }, 'the ended bytes are never sent again');
  const next = await inWalletPass(world, () => adapter.signCreate(input));
  assert.deepEqual([next.nonce, next.txHash !== first.txHash, outcomes(), node.broadcasts.length], [first.nonce, true, ['released'], 1]);
});
