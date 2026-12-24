// The operator's approval of a seller CREATE is taken before its create pass, through the shipped Listing publisher over the
// production wallet-session port, the client's scripted node and the kit's real manual approval ledger: a slow operator no
// longer runs out the pass's window, the pass uses the approval once and only for the approved bytes, and nothing is held
// while the operator decides. Counters sit on the node's execute stages and on the transaction-signature spy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { inWalletPass, jsonResponse, ok, privateDataDirectory, replayNode, replyTo, settlingApproval, spyTransactionSignatures, T0, writesOf } from './helpers/seller-node-wallet-world.mjs';
import { approvalLedgerLines, forkUntilKilled, manualApprovalFor, walletSessionWorld } from './helpers/seller-wallet-session-world.mjs';

// Imported after the world helpers, which install the client's purchase-admission hook first.
const { railAuthority } = await import('./helpers/effect-path-controls.mjs');
const { agreementRequest } = await import('../../dacs-client/test/helpers/tp1-node-fixture.mjs');
const { createDevnetDemoListingPublisher } = await import('../src/devnet-demo/listing.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const guard = await import('../src/kit-operation-guard.mjs');

const CRASH_CHILD = new URL('./helpers/seller-approval-crash-child.mjs', import.meta.url);
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const chainOf = (error) => { const links = []; for (let link = error; link instanceof Error && links.length < 16; link = link.cause) links.push(link); return links; };
// A settled publication: its value, or its error with the codes and the messages of its cause chain.
const settled = (promise) => promise.then((value) => ({ value }),
  (error) => ({ error, codes: chainOf(error).map(({ code }) => code), text: chainOf(error).map(({ code, message }) => `${code}: ${message}`).join(' <- ') }));
const fees = (networkFee) => jsonResponse(ok({ networkFee, rpcFee: 0, additionalFee: 0 }));

// A finalized world over the production port whose approval is `approve` (the kit's manual approval answered by `operator` by
// default) on a clock the test moves, with the Listing publisher over its port. `stop.flag` is the world's synchronous stop.
async function listingWorld(t, { operator = async () => true, approve, stopped, directory = privateDataDirectory(t), node = replayNode(), journalMode = 'create' } = {}) {
  const signatures = await spyTransactionSignatures(t.mock);
  const clock = { offset: 0, now: () => T0 + clock.offset }, stop = { flag: false };
  const world = await walletSessionWorld(t, { directory, node, stopped: stopped ?? (() => stop.flag), options: { clock, journalMode, ...(approve ? { approve, approvalMode: 'manual' } : {}) },
    ...(approve ? {} : { manualOperator: (ask) => operator(ask) }) });
  // The holds the wallet gives the publication's create passes, in order. The pass is branded and the hold is built inside the
  // wallet, so each hold is seen where it is frozen.
  const holds = [], freeze = Object.freeze;
  t.mock.method(Object, 'freeze', (value) => {
    const frozen = Reflect.apply(freeze, Object, [value]);
    if (frozen !== null && typeof frozen === 'object' && ['approvalHash', 'requestText', 'revision', 'release'].every((key) => Object.hasOwn(frozen, key))) holds.push(frozen);
    return frozen;
  });
  const { session } = await world.finalize();
  const publish = createDevnetDemoListingPublisher({ anchor: world.port.artifactAnchor, sign: (bytes) => world.signer.signBytes(bytes),
    scanOwnListings: async () => ({ status: 'ok', anchors: [] }), loadRailResolution: railAuthority, runCreate: world.port.runCreate });
  const publishListing = () => { const draft = fixtureListing(world.signer, { now: T0 }); delete draft.signature; return publish(draft); };
  const effects = () => ({ signatures: signatures.length, confirmTx: world.node.confirms.length, broadcastTx: world.node.broadcasts.length });
  // The Listing's stored intent: the anchor journal's one Listing publication row.
  const intent = async () => (await session.artifactJournal.entries()).find(([key, row]) => key.startsWith('demo/artifact/') && row?.input?.artifactKind === 'Listing')?.[1] ?? null;
  return { world, session, clock, stop, signatures, holds, publishListing, effects, intent, manualLines: () => world.ledgerLines().filter((line) => line.decision !== undefined) };
}

// `hold`, which a publication that has returned gave its pass, is ended: a pass on it refuses write-fee-cap without opening, and
// nothing more is signed.
async function assertHoldEnded(w, hold, label) {
  assert.equal(typeof hold?.revision, 'function', `${label}: the publication gave its pass a hold`);
  const before = w.effects();
  const refused = await settled(w.world.port.runCreate({ operationId: 'TEST-returned-hold', lane: 'TEST-returned-hold', operationClass: 'job-create', currentAuthorization: () => true, approvalRef: hold },
    () => assert.fail('the pass opened')));
  assert.ok(refused.codes?.includes('write-fee-cap'), `${label}: the hold of a returned publication refuses at withFence: ${refused.text}`);
  assert.deepEqual(w.effects(), before, `${label}: nothing more was signed or sent`);
}

for (const approvalMs of [2000, 10001, 30000]) {
  test(`a manual approval that takes ${approvalMs} ms on the session clock is taken before the create pass, and the Listing CREATE is signed, confirmed and broadcast once`, async (t) => {
    let monotonic = 0;
    const realNow = performance.now.bind(performance);
    t.mock.method(performance, 'now', () => realNow() + monotonic);
    const shown = [];
    const w = await listingWorld(t, { operator: async ({ approvalHash }) => { shown.push(approvalHash); w.clock.offset += approvalMs; monotonic += approvalMs; return true; } });
    const outcome = await settled(w.publishListing());
    assert.equal(outcome.error, undefined, `the publisher resolves its authenticated finalized receipt: ${outcome.text}`);
    assert.equal(outcome.value?.listing?.listingId, 'fixture-report');
    assert.deepEqual(w.effects(), { signatures: 1, confirmTx: 1, broadcastTx: 1 });
    const lines = w.manualLines();
    assert.deepEqual(lines.map(({ decision }) => decision), ['approved'], 'one manual decision line');
    assert.deepEqual([lines[0].approvalHash, sha256(lines[0].requestBytes)], [shown[0], shown[0]], 'the line keeps the bytes whose hash the operator was shown');
    assert.equal(shown.length, 1);
  });
}

test('an approval given for one request\'s exact bytes refuses not-authorized when the create pass presents other bytes, and nothing is signed or sent', async (t) => {
  const shown = [];
  const w = await listingWorld(t, { operator: async ({ approvalHash }) => { shown.push(approvalHash); return true; } });
  let feeReads = 0;
  replyTo(w.world.node, 'getNetworkParameters', () => fees(++feeReads === 1 ? 1 : 2));
  const first = await settled(w.publishListing());
  assert.match(first.text ?? '', /not-authorized/, 'the publisher rejects with the pass\'s refusal');
  assert.deepEqual([(await w.intent())?.stage, (await w.intent())?.error], ['unsigned', 'not-authorized'], 'the intent stays askable');
  assert.deepEqual([w.effects(), w.world.executeStages()], [{ signatures: 0, confirmTx: 0, broadcastTx: 0 }, 0]);
  assert.deepEqual([shown.length, w.manualLines().length], [1, 1], 'the operator was asked once, about bytes A, and decided once');
  const second = await settled(w.publishListing());
  assert.equal(second.error, undefined, second.text);
  assert.equal(shown.length, 2, 'the next publication asks about bytes B');
  assert.notEqual(shown[1], shown[0]);
  assert.deepEqual(w.effects(), { signatures: 1, confirmTx: 1, broadcastTx: 1 });
});

test('while the operator decides, no effect pass is open and the wallet nonce lane and the session connection fence are free', async (t) => {
  const free = [];
  const w = await listingWorld(t, { operator: async () => {
    const lane = { owner: w.session.address, network: w.session.transport.pins.network, chainIdentity: w.session.transport.pins.chainIdentity };
    free.push(await w.session.transport.withWalletNonceLock(lane, () => true));
    const lease = await Promise.race([w.session.acquireConnectionFence(), new Promise((resolve) => setImmediate(() => resolve(null)))]);
    free.push(lease !== null);
    lease?.release();
    return true;
  } });
  const outcome = await settled(w.publishListing());
  assert.equal(outcome.error, undefined, outcome.text);
  assert.deepEqual(free, [true, true], 'the lane ran its work and the fence was granted at once');
  assert.deepEqual(w.effects(), { signatures: 1, confirmTx: 1, broadcastTx: 1 });
});

test('an approval is used once by its own publication\'s request: another job\'s request, a second use and a hold whose publish returned each refuse with nothing signed, and the next publication asks again', async (t) => {
  const approve = settlingApproval();
  const w = await listingWorld(t, { approve });
  const wallet = w.session.walletFactory({ anchorJournal: w.session.artifactJournal });
  const pass = { owner: w.session, wallet: w.session };
  const requestOf = (jobId) => agreementRequest({ session: { wallet }, node: w.world.node }, { jobId });
  const ownRequest = await requestOf('01M5YKPJG0248H248H248H248H'), otherRequest = await requestOf('01M5YKPJG0248H248H248H248J');
  const { approval } = await wallet.approveAhead(ownRequest);
  assert.equal(typeof approval?.revision, 'function', 'the decision gave a hold');
  const reads = w.world.node.reads.length;
  const other = await inWalletPass(pass, () => wallet.request(otherRequest, { approval }));
  assert.equal(other?.error?.code, 'not-authorized', `another job's request: ${JSON.stringify(other)}`);
  const readsAfterOther = w.world.node.reads.length;
  const again = await inWalletPass(pass, () => wallet.request(ownRequest, { approval }));
  assert.equal(again?.error?.code, 'not-authorized', `a second use: ${JSON.stringify(again)}`);
  assert.equal(w.world.node.reads.length, readsAfterOther, 'the second use never called the wallet');
  assert.ok(readsAfterOther > reads);
  assert.equal(w.effects().signatures, 0);
  const asked = approve.accepted.length, heldBefore = w.holds.length;
  assert.equal((await settled(w.publishListing())).error, undefined);
  assert.equal(approve.accepted.length, asked + 1, 'the Listing publication prompts again');
  assert.equal(w.effects().signatures, 1);
  // The hold a returned publication gave its pass is ended with it: used again, it refuses and the pass never opens.
  assert.equal(w.holds.length, heldBefore + 1, 'the publication was given one hold');
  await assertHoldEnded(w, w.holds.at(-1), 'a publication that signed');

  // The same when the publication returns before its pass, with the hold unused: a wallet nonce taken while the operator decided.
  const early = await listingWorld(t, { operator: async () => { early.world.node.nonce += 1; return true; } });
  const refusedEarly = await settled(early.publishListing());
  assert.match(refusedEarly.text ?? '', /nonce lane changed during CREATE reservation/, refusedEarly.text);
  assert.equal(early.holds.length, 1, 'the publication was given one hold');
  await assertHoldEnded(early, early.holds[0], 'a publication that refused before its pass');
});

test('a hold finished for a pass that sent without using it settles its approval from that pass\'s proof: spent for an included write, still held for no proof, released when released unused, and settled once', async (t) => {
  const included = { disposition: 'included', receipt: { hash: 'TEST-hash' } };
  for (const [label, end, expected] of [['included', (hold) => hold.finish({ data: { writeProof: included } }), ['spent']], ['no proof', (hold) => hold.finish({ data: { writeProof: undefined } }), ['unknown']],
    ['released unused', (hold) => hold.release(), ['released']]]) {
    const approve = settlingApproval();
    const w = await listingWorld(t, { approve });
    const wallet = w.session.walletFactory({ anchorJournal: w.session.artifactJournal });
    const { approval } = await wallet.approveAhead(await agreementRequest({ session: { wallet }, node: w.world.node }, { jobId: '01M5YKPJG0248H248H248H248H' }));
    assert.equal(typeof approval?.finish, 'function', `${label}: the decision gave a hold`);
    await end(approval);
    await approval.finish({ data: { writeProof: included } });
    await approval.release();
    assert.deepEqual(writesOf(approve).map(({ outcome }) => outcome), expected, `${label}: the approval was settled once`);
    assert.equal(approval.revision(), null, `${label}: the hold is ended`);
  }
});

test('a shutdown that ends the approval before the pass leaves the intent askable as closing and signs nothing', async (t) => {
  const directory = privateDataDirectory(t);
  let controller = new AbortController(), asked = 0;
  const manual = manualApprovalFor({ t, directory, now: () => T0, signal: () => controller.signal,
    operator: () => { asked += 1; if (asked === 1) { controller.abort(); return new Promise(() => {}); } return true; } });
  const w = await listingWorld(t, { directory, approve: manual.approve });
  const first = await settled(w.publishListing());
  assert.match(first.text ?? '', /operator_closing/, first.text);
  assert.deepEqual([(await w.intent())?.stage, (await w.intent())?.error], ['closing', 'operator_closing']);
  assert.equal(w.effects().signatures, 0);
  controller = new AbortController();
  assert.equal((await settled(w.publishListing())).error, undefined);
  assert.deepEqual([asked, w.effects().signatures], [2, 1], 'the next publication asks again and signs once');
});

test('approveAhead checks the kit operation guard and a synchronous stop before it learns the request and again before the operator is asked: guard off refuses kit_operation_guard_off, a stop refuses seller_stopped, and a stop check that answers a promise refuses stop_check_invalid, each with no prompt, no ledger line and nothing signed or sent', async (t) => {
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  // Each cut flips the world's stop or the guard while the node answers `message` (the phase-1 nonce read, or the capture's
  // fee read); the publication refuses `code` before its prompt, and the next publication of a running world signs once.
  const cuts = [
    ['a stop before the capture', 'getAddressNonce', (w) => { w.stop.flag = true; }, 'seller_stopped'],
    ['guard off before the capture', 'getAddressNonce', () => guard.setKitOperationGuardForTest('off'), 'kit_operation_guard_off'],
    ['a stop between the capture and the decision', 'getNetworkParameters', (w) => { w.stop.flag = true; }, 'seller_stopped'],
    ['guard off between the capture and the decision', 'getNetworkParameters', () => guard.setKitOperationGuardForTest('off'), 'kit_operation_guard_off'],
  ];
  for (const [label, message, flip, code] of cuts) {
    let asked = 0;
    const w = await listingWorld(t, { operator: async () => { asked += 1; return true; } });
    let flipped = false, readsAtFlip = null;
    w.world.node.reply = (row) => {
      if (flipped || (row.body?.params[0].message || row.body?.params[0].extra) !== message) return undefined;
      flipped = true; readsAtFlip = w.world.node.reads.length; flip(w); return undefined;
    };
    const outcome = await settled(w.publishListing());
    assert.ok(outcome.codes?.includes(code), `${label}: refused ${code}, got ${outcome.text}`);
    assert.deepEqual([asked, w.manualLines().length, w.effects(), w.world.executeStages()], [0, 0, { signatures: 0, confirmTx: 0, broadcastTx: 0 }, 0], `${label}: no prompt, no line, nothing signed or sent`);
    if (message === 'getAddressNonce') assert.deepEqual(w.world.node.reads.slice(readsAtFlip + 1), [], `${label}: no node call after phase 1`);
    guard.setKitOperationGuardForTest('testnet-tp1');
    w.stop.flag = false;
    w.world.node.reply = null;
    assert.equal((await settled(w.publishListing())).error, undefined, `${label}: the intent stayed askable`);
    assert.deepEqual([asked, w.effects().signatures], [1, 1], `${label}: the next publication asks once and signs once`);
  }
  let asked = 0;
  const w = await listingWorld(t, { operator: async () => { asked += 1; return true; }, stopped: () => Promise.resolve(false) });
  const reads = w.world.node.reads.length;
  const outcome = await settled(w.publishListing());
  assert.ok(outcome.codes?.includes('stop_check_invalid'), `a stop check that answers a promise: ${outcome.text}`);
  const after = w.world.node.reads.slice(reads);
  assert.deepEqual(after.slice(after.lastIndexOf('getAddressNonce')), ['getAddressNonce', 'getNetworkInfo'], `the last node reads are phase 1's nonce read and its read of the signature form in force, so the capture made none: ${after}`);
  assert.deepEqual([asked, w.manualLines().length, w.effects().signatures, w.world.executeStages()], [0, 0, 0, 0]);
});

test('a seller process killed while the operator decides on a CREATE signs and sends nothing, and after a restart the next publication asks the operator again and signs once', async (t) => {
  const directory = privateDataDirectory(t), stateFile = join(privateDataDirectory(t), 'TEST-node-state.json');
  await forkUntilKilled(t, CRASH_CHILD, [directory, stateFile, 'deciding']);
  assert.equal(existsSync(stateFile), false, 'the killed process confirmed and broadcast nothing');
  assert.deepEqual(approvalLedgerLines(directory).filter((line) => line.decision !== undefined), [], 'no manual decision line');
  let asked = 0;
  const w = await listingWorld(t, { directory, node: replayNode(stateFile), journalMode: 'open', operator: async () => { asked += 1; return true; } });
  assert.equal((await w.intent())?.stage, 'intent', 'the stored intent is the one the killed process prepared');
  const outcome = await settled(w.publishListing());
  assert.equal(outcome.error, undefined, outcome.text);
  assert.deepEqual([asked, w.effects()], [1, { signatures: 1, confirmTx: 1, broadcastTx: 1 }], 'the restart asks once and signs, confirms and broadcasts once');
});
