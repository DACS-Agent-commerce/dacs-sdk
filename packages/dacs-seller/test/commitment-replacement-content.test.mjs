// The replacement of an order's commitment has one content from the moment it is saved, before the wallet is asked for it. The seller
// stamps a commitment with a new time on every request, so what a later request brings differs from what was saved: the saved content
// goes out, once, or nothing is signed and the answer says why.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as core from '@kynesyslabs/dacs';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { DEVNET_DEMO_ARTIFACT_POLICY } from '../src/dacs/devnet-source.mjs';
import { createOperatorBuyerAccess } from '../src/devnet-demo/buyer-access.mjs';
import { NEVER_ASKED, NOT_SAID, askedOf, replacementIdOf, signedCreateOf } from '../src/devnet-demo/retained-create-recovery.mjs';
import { savedReplacementInput, savedWriteTime, signedReplacementReason } from '../src/devnet-demo/saved-replacement.mjs';
import { passThroughRunCreate, unreachableReopen } from './helpers/anchor-isolated-fixture.mjs';
import { HOUR_MS, JOB, START, contentsPerNumber, replacementWorld, signedOf, signedRow } from './helpers/commitment-replacement-world.mjs';
import { privateModule } from './helpers/private-module.mjs';
import { buyer as fixtureBuyer, seller as fixtureSeller } from './helpers/protocol-fixture.mjs';
import { signedHistory, signedTransaction } from './helpers/signed-history.mjs';

const { assembleArtifactAnchor } = await privateModule(new URL('../src/devnet-demo/artifact-anchor.mjs', import.meta.url), ['assembleArtifactAnchor']);

const SAVED_SENT = /^the replacement was published with its saved content, stamped (\S+), and not with this request's; read it back$/;
const settled = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));
/** The saved record of the order is on the chain once, and no account number was given two contents. */
async function assertSentOnce(w, createdAt) {
  assert.deepEqual(w.chain.map(({ content }) => content.data[1].data.createdAt), [createdAt], 'one commitment on the chain');
  assert.deepEqual([contentsPerNumber(w.asked), contentsPerNumber(w.keyed)], [{ 1: 1 }, { 1: 1 }], 'one content for the number');
  const [, { stage, hash, supersedes }] = await w.row();
  assert.deepEqual([stage, hash, supersedes.hash], ['verified', w.chain[0].hash, w.lostHash]);
}

// What the key signed before the stop.
for (const [point, signed] of Object.entries({ 'after the save': 0, 'while the operator is asked': 0, 'when the key is asked': 0, 'after the signature': 1 })) {
  test(`a commitment's replacement stopped ${point} goes out once with its saved content an hour later`, async () => {
    const w = await replacementWorld();
    w.cut(point);
    assert.match((await settled(w.publish())).error?.message, /TEST the process ended/);
    const [, saved] = await w.row();
    assert.deepEqual([saved.stage, saved.input.artifact.createdAt, w.keyed.length], ['intent', START, signed], 'the content was saved first');
    w.clock.time += HOUR_MS;
    const { value, error } = await settled(w.publish());
    assert.equal(error, undefined, `${error?.code} ${error?.message}`);
    assert.equal(value.status, 'indeterminate');
    assert.equal(Date.parse(SAVED_SENT.exec(value.reason)?.[1]), START, value.reason);
    assert.equal(w.keyed.length, signed + 1);
    for (const write of w.keyed) {
      assert.deepEqual(write, w.keyed[0], 'the same bytes give the same signature');
      assert.equal(core.canonicalize(write.content), core.canonicalize(saved.transaction.content), 'the key signed the saved write');
    }
    await assertSentOnce(w, START);
    // A request that brings the saved record is answered with it, and another one is refused.
    w.clock.time = START;
    assert.equal((await w.publish()).status, 'present');
    w.clock.time += HOUR_MS;
    assert.equal((await settled(w.publish())).error?.code, 'conflict');
    assert.equal(w.keyed.length, signed + 1, 'nothing more is signed');
  });
}

for (const [point, signed] of Object.entries({ 'when the key is asked': 0, 'after the signature': 1 })) {
  test(`a two-sided commitment's replacement stopped ${point} is held at its number, and the key is not asked again`, async () => {
    const w = await replacementWorld({ vetMode: 'counterparty' });
    w.cut(point);
    assert.match((await settled(w.publish())).error?.message, /TEST the process ended/);
    const [, saved] = await w.row();
    for (let hour = 0; hour < 2; hour += 1) {
      const { value, error } = await settled(w.publish());
      assert.deepEqual([value?.status, error], ['indeterminate', undefined]);
      assert.match(value.reason, /did not answer for FinalityCommitmentRecord .* at account number 1/);
      w.clock.time += HOUR_MS;
    }
    assert.deepEqual([w.asked.length, w.keyed.length, w.chain, (await w.row())[1]], [1, signed, [], saved]);
  });
}

test('a replacement whose save fails asks nobody, and the next request makes it with its own content', async () => {
  const w = await replacementWorld();
  w.cut('before the save');
  assert.match((await settled(w.publish())).error?.message, /TEST the process ended/);
  assert.deepEqual([w.asked.length, w.keyed.length, (await w.row())[1].supersedes], [0, 0, undefined], 'nothing is asked or signed');
  w.clock.time += HOUR_MS;
  assert.equal((await w.publish()).status, 'present');
  await assertSentOnce(w, START + HOUR_MS);
});

test('a request with the saved record publishes the saved write too, and is answered with it', async () => {
  const w = await replacementWorld(), artifact = await w.artifact('01ARZ3NDEKTSV4RRFFQ69G5FAW');
  w.cut('after the signature');
  await settled(w.publish());
  w.clock.time += HOUR_MS;
  const [, { input }] = await w.row();
  assert.deepEqual(input.artifact, artifact);
  assert.equal((await w.open().publish({ ...input, authorize: async () => true })).status, 'present');
  await assertSentOnce(w, START);
});

test('a successful continuation of a recorded replacement cannot give the saved receipt to a re-stamped request', async () => {
  const w = await replacementWorld({ recorded: true });
  w.cut('after the signature is recorded');
  assert.match((await settled(w.publish())).error.message, /TEST the process ended/);
  const [, saved] = await w.row();
  w.clock.time += HOUR_MS;
  w.controls.proofRead = () => undefined; // The head is still 28, within the signed reference window.
  const { assembleArtifactAnchor: assemble } = await privateModule(new URL('../src/devnet-demo/artifact-anchor.mjs', import.meta.url),
    ['assembleArtifactAnchor'], source => source.replace('resume:resumeRetainedCreate,', 'resume:ports.resume,'));
  let resumed = 0;
  const anchor = assemble({
    runCreate: passThroughRunCreate, stopped: () => false, qualify: async () => 'TEST',
    withheldReopen: { ...unreachableReopen(), eligibility: async () => ({ status: 'never-transmitted' }) },
    sourceCapability: w.source, journal: w.journal, readNetworkInfo: w.controls.readNetworkInfo,
    buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: false, custodyBuyer: fixtureBuyer.claim, buyerForJob: () => fixtureBuyer.address }),
    network: w.source.pins.network, signer: { claim: fixtureSeller.claim, sign: fixtureSeller.signBytes }, now: () => w.clock.time,
    approvedCreateRequests: w.controls.approvedCreateRequests,
    walletFactory: () => ({ getPublicAccount: () => ({ address: w.owner }), guardsSigning: true,
      getWriteProfile: () => ({ demoArtifactPublication: { policy: DEVNET_DEMO_ARTIFACT_POLICY } }),
      approveAhead: async () => assert.fail('no new approval'), request: async () => assert.fail('no new signature') }),
  }, { reader: w.controls.reader, signRpc: async () => 'TEST rpc authentication', resume: async ({ continuation }) => {
    resumed++;
    assert.equal(continuation.projection.hash, w.keyed[0].hash);
    return { status: 'present', receipt: { contentHash: saved.input.receiptContentHash } };
  } });
  const result = await anchor.publish({ ...saved.input, artifact: await w.artifact(JOB), authorize: async () => true,
    operationClass: 'job-create', currentAuthorization: () => true, resend: true });
  assert.equal(resumed, 1, result.reason);
  assert.equal(result.status, 'indeterminate');
  assert.equal(Date.parse(SAVED_SENT.exec(result.reason)?.[1]), START);
  assert.equal(result.receipt, undefined);
});

test('a recorded signature is not made again, and one that differs from the saved content is held with that reason', async () => {
  const w = await replacementWorld({ recorded: true });
  w.cut('after the signature is recorded');
  await settled(w.publish());
  const [, saved] = await w.row(), signed = w.keyed[0];
  w.clock.time += HOUR_MS;
  for (let run = 0; run < 2; run += 1) {
    const { value } = await settled(w.publish());
    assert.deepEqual([value?.status, value?.reason], ['indeterminate', `the signed CREATE ${signed.hash} awaits chain proof of non-execution on a node with a bounded execution window`]);
  }
  assert.deepEqual([w.asked.length, w.keyed.length, w.chain, (await w.row())[1]], [1, 1, [], saved], 'nothing is asked, signed or changed');

  const other = await replacementWorld({ recorded: true });
  other.cut('while the operator is asked');
  await settled(other.publish());
  const [, kept] = await other.row(), changed = structuredClone(kept);
  changed.transaction.content.data[1].data.createdAt += 1;
  const different = signedOf(changed);
  await other.sourceJournal.put(...signedRow(other, `demo/replacement/${other.lostHash}`, different));
  other.clock.time += HOUR_MS;
  const { value, error } = await settled(other.publish());
  assert.equal(value, undefined);
  assert.deepEqual(other.chain, []);
  assert.equal(error?.code, 'indeterminate');
  assert.match(error.message, /^the signed job CREATE does not authenticate for its publication$/);
  assert.deepEqual([other.asked.length, other.keyed.length, (await other.row())[1]], [1, 0, kept], 'nothing is asked, signed or changed');
});

test('a signature recorded while the operator decides stops the other request before the key', async () => {
  const w = await replacementWorld();
  w.controls.approval = async (request) => { await w.sourceJournal.put(...signedRow(w, `demo/replacement/${w.lostHash}`, signedOf(request))); };
  const { error } = await settled(w.publish());
  assert.equal(error?.code, 'indeterminate');
  assert.match(error.message, /was signed and no record says that it was sent/);
  assert.deepEqual([w.keyed.length, w.chain.length], [0, 0]);
});

// What another process can leave in the wallet's records while the operator decides. Only whole records of other operations show that
// nothing else was signed for the replacement.
const BESIDE = (() => {
  const other = 'demo/artifact/TEST-other', messageLane = 'wallet-message:38ebf47c-8e04-4ac7-8c39-a3faa01dbff9';
  const otherLane = (w) => nativeWalletLaneKey(w.source.pins, `0x${'c'.repeat(64)}`), own = (w) => nativeWalletLaneKey(w.source.pins, w.owner);
  const rows = (w, fields) => signedHistory(signedTransaction({ from: w.owner, nonce: 9 }), { lane: own(w), operationId: other, ...fields });
  const unnamed = (found) => found.map(([key, row]) => { const record = { ...row }; delete record.operationId; return [key, record]; });
  return {
    'a dispatch record without its signed one': [true, (w) => rows(w, { states: ['confirm-started'] })],
    'a record that names no operation': [true, (w) => unnamed(rows(w))],
    'a record that names no operation on another wallet lane': [true, (w) => unnamed(rows(w, { lane: otherLane(w) }))],
    'a dispatch record without its signed one on another wallet lane': [true, (w) => rows(w, { lane: otherLane(w), states: ['confirm-started'] })],
    'unverified signed bytes on another wallet lane': [true, (w) => signedHistory({ ...signedTransaction({ from: w.owner, nonce: 9 }), signature: signedTransaction({ from: w.owner, nonce: 8 }).signature }, { lane: otherLane(w), operationId: other })],
    'a record that does not match its key': [true, (w) => rows(w).map(([key, record]) => [key, { ...record, passId: 'TEST-other-pass' }])],
    'a signed transaction on the lane of a message': [true, (w) => rows(w, { lane: messageLane, operationId: messageLane })],
    'whole records of another operation': [false, (w) => rows(w)],
    'whole records of another operation on another wallet lane': [false, (w) => rows(w, { lane: otherLane(w) })],
  };
})();
for (const [beside, [held, rowsOf]] of Object.entries(BESIDE)) {
  test(`with ${beside} saved while the operator decides, an approved replacement ${held ? 'is not signed, also an hour later' : 'is signed once'}`, async () => {
    const w = await replacementWorld();
    w.controls.approval = async () => { for (const [key, record] of rowsOf(w)) await w.sourceJournal.put(key, record); };
    if (!held) {
      assert.equal((await w.publish()).status, 'present');
      return assertSentOnce(w, START);
    }
    for (let run = 0; run < 2; run += 1) {
      const { error } = await settled(w.publish());
      assert.equal(error?.code, 'indeterminate', error?.message);
      assert.match(error.message, /^it is unknown whether this replacement was signed: .*; this call signed nothing\. A person must decide:/);
      assert.deepEqual([w.asked.length, w.keyed.length, w.chain.length, (await w.row())[1].stage], [1, 0, 0, 'intent']);
      w.clock.time += HOUR_MS;
    }
  });
}

test('a row of an older release is published when it holds the content, and held when it does not', async () => {
  const stopped = async (change) => {
    const w = await replacementWorld();
    w.cut('when the key is asked');
    await settled(w.publish());
    const [key, value] = await w.row();
    delete value.signatureDomain;
    delete value.asked;
    change(value);
    await w.journal.put(key, value);
    w.clock.time += HOUR_MS;
    return { w, key, value };
  };
  const { w } = await stopped(() => {});
  assert.match((await w.publish()).reason, SAVED_SENT);
  await assertSentOnce(w, START);
  const WITHOUT = {
    'the record': (value) => { delete value.input.artifact; },
    'the hash of the record': (value) => { delete value.inputHash; },
    'the time of the record': (value) => { delete value.input.artifact.createdAt; },
    'the time of the write': (value) => { delete value.transaction.content.timestamp; },
    'the number of the write': (value) => { delete value.transaction.content.nonce; },
    'the record in the write': (value) => { value.transaction.content.data[1].data = {}; },
  };
  for (const [name, change] of Object.entries(WITHOUT)) {
    const old = await stopped(change);
    // Neither the clock nor a restart ends the hold.
    for (let run = 0; run < 2; run += 1) {
      const { error } = await settled(old.w.publish());
      assert.equal(error?.code, 'indeterminate', `${name}: ${error?.message}`);
      assert.match(error.message, /^the content saved for this replacement is not known, so the wallet may have signed another one; this call signed nothing$/, name);
      old.w.clock.time += HOUR_MS;
    }
    assert.deepEqual([old.w.asked.length, old.w.keyed.length, await old.w.journal.get(old.key)], [1, 0, old.value], `${name}: nothing is asked, signed or changed`);
  }
});

test('a saved write that cannot be built again as it was is held, and a used number keeps the replacement held', async () => {
  const held = await replacementWorld();
  held.cut('when the key is asked');
  await settled(held.publish());
  const [key, value] = await held.row();
  value.transaction.content.amount = 1;
  await held.journal.put(key, value);
  const { error } = await settled(held.publish());
  assert.deepEqual([error?.code, held.asked.length, held.keyed.length], ['conflict', 1, 0], error?.message);
  assert.match(error.message, /^the write saved for this replacement and the one built for it differ/);

  const w = await replacementWorld();
  w.cut('after the signature');
  await settled(w.publish());
  const [, saved] = await w.row();
  w.controls.nonce = 1;
  w.clock.time += HOUR_MS;
  const used = await settled(w.publish());
  assert.equal(used.error?.code, 'indeterminate');
  assert.match(used.error.message, /the account number was used without an identified transaction/);
  assert.deepEqual([w.asked.length, contentsPerNumber(w.keyed), w.chain.length, (await w.row())[1]], [1, { 1: 1 }, 0, saved]);
});

test('a used number gives the saved record a new write (Phase 0)', async () => {
  const w = await replacementWorld();
  w.use(1);
  w.cut('after the signature');
  await settled(w.publish());
  // A node that is behind gives an earlier number: nothing is saved over the write at the later one.
  w.controls.nonce = 0;
  const [, saved] = await w.row(), behind = await settled(w.publish());
  assert.deepEqual([behind.error?.code, w.asked.length, (await w.row())[1]], ['indeterminate', 1, saved], behind.error?.message);
  w.controls.nonce = 2;
  w.clock.time += HOUR_MS;
  assert.match((await w.publish()).reason, SAVED_SENT);
  assert.deepEqual(w.keyed.map(({ content }) => [content.nonce, content.data[1].data.createdAt]), [[2, START], [3, START]]);
  assert.deepEqual([contentsPerNumber(w.keyed), w.chain.length], [{ 2: 1, 3: 1 }, 1]);
});

test('a first commitment that was never signed still takes the time of the request', async () => {
  const w = await replacementWorld({ lost: false });
  w.cut('when the key is asked');
  await settled(w.publish());
  w.clock.time += HOUR_MS;
  assert.equal((await w.publish()).status, 'present');
  assert.equal(w.chain[0].content.data[1].data.createdAt, START + HOUR_MS);
});

test('two sellers over one journal that both have an approval sign the replacement once', async () => {
  const w = await replacementWorld();
  let open = 0, both;
  const waiting = new Promise((resolve) => { both = resolve; });
  w.controls.approval = async () => { open += 1; if (open === 2) both(); await waiting; };
  const first = settled(w.publish());
  while (open === 0) await new Promise(setImmediate);
  w.clock.time += HOUR_MS;
  const outcomes = [await settled(w.publish()), await first];
  assert.deepEqual([w.asked.length, w.keyed.length], [2, 1], outcomes.map(({ value, error }) => value?.reason ?? value?.status ?? error?.code).join(', '));
  assert.equal(outcomes.filter(({ error }) => error?.code === 'approval_request_changed').length, 1);
  await assertSentOnce(w, START);
  assert.equal(core.canonicalize(w.asked[0].transaction), core.canonicalize(w.asked[1].transaction));
});

for (const stage of ['closing', 'unsigned', 'intent']) {
  test(`a replacement at ${stage} with another transportBinding ${stage === 'intent' ? 'is refused as a conflict' : 'takes the new write and signs once'}`, async () => {
    const w = await replacementWorld();
    w.cut(stage === 'intent' ? 'when the key is asked' : 'while the operator is asked');
    await settled(w.publish());
    const [key, saved] = await w.row();
    if (stage !== 'intent') await w.journal.put(key, { ...saved, stage, error: stage === 'closing' ? 'operator_closing' : 'wallet-refused' });
    w.source.transportBinding = { endpoint: 'https://other.invalid' };
    w.clock.time += HOUR_MS;
    const outcome = await settled(w.publish());
    if (stage === 'intent') {
      assert.equal(outcome.error?.code, 'conflict');
      assert.match(outcome.error.message, /^the write saved for this replacement and the one built for it differ at account number 1/);
      assert.deepEqual([w.asked.length, w.keyed.length, w.chain.length], [1, 0, 0]);
    } else {
      assert.equal(outcome.error, undefined, `${outcome.error?.code} ${outcome.error?.message}`);
      assert.match(outcome.value.reason, SAVED_SENT);
      assert.deepEqual(w.keyed[0].content.data[1].metadata.networkBinding, { endpoint: 'https://other.invalid' });
      assert.equal(w.keyed[0].content.timestamp, saved.transaction.content.timestamp);
      assert.deepEqual(w.chain.map(({ content }) => content.data[1].data.createdAt), [START], 'one commitment on the chain');
      assert.deepEqual([w.asked.length, contentsPerNumber(w.asked), contentsPerNumber(w.keyed)], [2, { 1: 2 }, { 1: 1 }], 'one signed content for the number');
      const [, { stage: endStage, hash, supersedes }] = await w.row();
      assert.deepEqual([endStage, hash, supersedes.hash], ['verified', w.chain[0].hash, w.lostHash]);
    }
  });
}

test('savedWriteTime refuses an account number before the saved one, keeps the saved time at it, and uses now after it', () => {
  const row = { transaction: { content: { nonce: 2, timestamp: START } } };
  assert.throws(() => savedWriteTime(row, 1, START + HOUR_MS), { code: 'indeterminate', message: /^the next account number 1 is before 2, the one saved for this replacement; this call signed nothing$/ });
  assert.equal(savedWriteTime(row, 2, START + HOUR_MS), START);
  assert.equal(savedWriteTime(row, 3, START + HOUR_MS), START + HOUR_MS);
});

test('savedReplacementInput refuses a row whose receipt content hash does not match or whose artifact fails valid', async () => {
  const w = await replacementWorld();
  const artifact = await w.artifact('01ARZ3NDEKTSV4RRFFQ69G5FAW');
  const input = { logicalAddress: core.finalityCommitmentAddress('01ARZ3NDEKTSV4RRFFQ69G5FAW'), artifact, artifactKind: 'FinalityCommitmentRecord', writer: w.seller, receiptContentHash: core.contentHash(artifact) };
  const row = { input, inputHash: core.sha256Hex(core.canonicalize(input)), transaction: { content: { nonce: 2, timestamp: START, data: ['storageProgram', { data: structuredClone(artifact) }] } } };
  const opts = { restampedOnly: () => true, valid: () => true };
  assert.deepEqual(savedReplacementInput(row, input, opts), input);
  const badHashInput = { ...input, receiptContentHash: '0'.repeat(64) };
  const badHashRow = { ...row, input: badHashInput, inputHash: core.sha256Hex(core.canonicalize(badHashInput)) };
  assert.throws(() => savedReplacementInput(badHashRow, badHashInput, opts), { code: 'indeterminate', message: /^the content saved for this replacement is not known/ });
  assert.throws(() => savedReplacementInput(row, input, { ...opts, valid: () => false }), { code: 'indeterminate', message: /^the content saved for this replacement is not known/ });
});

test('a signed replacement recorded for a new supersedes reports that no record says it was sent', async () => {
  const w = await replacementWorld({ recorded: true });
  w.cut('after the signature is recorded');
  await settled(w.publish());
  const [key, saved] = await w.row(), rep1 = w.keyed[0];
  w.clock.time += HOUR_MS;
  await w.journal.put(key, { ...saved, stage: 'issued', hash: rep1.hash, signedTransaction: rep1, supersedes: { ...saved.supersedes, earlier: [] } });
  await w.sourceJournal.put(`devnet/native-transfer/${rep1.hash}`, {
    stage: 'failed', hash: rep1.hash, nonce: rep1.content.nonce, signedTransaction: rep1,
    storageWriteTries: { count: 1, lastAt: START },
    closing: { build: '1.0.0-rc.33', block: { number: 39, hash: '39'.padStart(64, 'b') } },
    failure: { blockNumber: 39, nonceFence: rep1.content.nonce - 1, neverExecuted: true },
  });
  const changed = structuredClone(saved);
  changed.transaction.content.nonce = rep1.content.nonce + 1;
  changed.transaction.content.data[1].data.createdAt += 1;
  const rep2 = signedOf(changed);
  await w.sourceJournal.put(...signedRow(w, replacementIdOf(rep1.hash), rep2));
  const origBinding = w.source.binding;
  w.source.binding = async (query) => query.hash === rep1.hash
    ? { disposition: 'failed', hash: rep1.hash, noResend: true, resolved: true, neverExecuted: true, nonce: rep1.content.nonce }
    : origBinding(query);
  const { value, error } = await settled(w.publish());
  assert.equal(error, undefined, `${error?.code} ${error?.message}`);
  assert.deepEqual([value.status, value.reason], ['indeterminate', `the replacement ${rep2.hash} was signed and no record says that it was sent; it is not signed again, a person must decide`]);
});

test('signedCreateOf says this call signed nothing when the dispatch history has a gap', async () => {
  const pins = { network: 'local-only', chainIdentity: 'local-only' }, owner = `0x${'a'.repeat(64)}`;
  const operationId = replacementIdOf('c'.repeat(64)), lane = nativeWalletLaneKey(pins, owner), artifactHash = 'd'.repeat(64);
  const journal = { entries: async () => [[`eb/${encodeURIComponent(lane)}/${artifactHash}/p1/confirm-started`, { lane, artifactHash, passId: 'p1', state: 'confirm-started', operationId }]] };
  await assert.rejects(() => signedCreateOf(journal, { pins, owner, operationId }), {
    code: 'indeterminate',
    message: /^it is unknown whether this replacement was signed: .*; this call signed nothing\. A person must decide:/,
  });
});

// Process A saves a replacement intent at nonce 1 and stops when asking the key (before eb/).
// Process B stops before asking the key; Process C tries a different transportBinding at nonce 1.
for (const stop of ['signature-domain-changed', 'nonce-lane-changed-issue', 'nonce-lane-changed-prepare', 'sign-authorization-open']) {
  test(`an intent that may have been asked stays intent after ${stop} so a different write is refused`, async () => {
    const w = await replacementWorld();
    const info = (activated) => ({ chainId: 42, forks: { osDenomination: { activated: true }, signatureDomain: { activated, activationHeight: 1 } } });
    w.controls.readNetworkInfo = async () => info(false);
    w.cut('when the key is asked');
    assert.match((await settled(w.publish())).error?.message, /TEST the process ended/);
    const [key, saved] = await w.row();
    assert.deepEqual([saved.stage, saved.transaction.content.nonce], ['intent', 1]);
    let bOutcome, restore = () => {};
    if (stop === 'signature-domain-changed') {
      let reads = 0;
      w.controls.readNetworkInfo = async () => info(++reads > 1);
      bOutcome = await settled(w.publish());
      assert.equal(bOutcome.error?.code, 'indeterminate');
      assert.match(bOutcome.error.message, /signature domain changed/);
    } else if (stop === 'nonce-lane-changed-issue') {
      w.controls.approval = async () => { await w.sourceJournal.put('other-lane', { stage: 'observed', signedTransaction: { content: { from: w.owner, nonce: 1 } } }); };
      bOutcome = await settled(w.publish());
      assert.equal(bOutcome.error?.code, 'indeterminate');
      assert.match(bOutcome.error.message, /nonce lane changed/);
      restore = async () => { w.sourceJournal.rows.delete('other-lane'); w.controls.approval = undefined; };
    } else if (stop === 'nonce-lane-changed-prepare') {
      const origPut = w.journal.put;
      w.journal.put = async (k, v) => {
        const res = await origPut(k, v);
        if (k === key && v.stage === 'intent') await w.sourceJournal.put('other-lane', { stage: 'observed', signedTransaction: { content: { from: w.owner, nonce: 1 } } });
        return res;
      };
      bOutcome = await settled(w.publish());
      assert.equal(bOutcome.error?.code, 'indeterminate');
      assert.match(bOutcome.error.message, /nonce lane changed/);
      restore = async () => { w.sourceJournal.rows.delete('other-lane'); w.journal.put = origPut; };
    } else {
      const buyerAccess = createOperatorBuyerAccess({ openBuyerAccess: false, custodyBuyer: fixtureBuyer.claim, buyerForJob: () => fixtureBuyer.address });
      const anchor = assembleArtifactAnchor({
        runCreate: passThroughRunCreate, stopped: () => false, qualify: async () => 'TEST', withheldReopen: unreachableReopen(),
        sourceCapability: w.source, journal: w.journal, buyerAccess, readNetworkInfo: w.controls.readNetworkInfo,
        network: w.source.pins.network, signer: { claim: fixtureSeller.claim, sign: fixtureSeller.signBytes }, now: () => w.clock.time,
        walletFactory: () => ({
          getPublicAccount: () => ({ address: w.owner }),
          getWriteProfile: () => ({ demoArtifactPublication: { policy: DEVNET_DEMO_ARTIFACT_POLICY } }),
          guardsSigning: true,
          approveAhead: async () => ({ answer: { success: false, error: { code: 'sign-authorization-open', message: 'TEST nonce held' } } }),
          request: async () => assert.fail('TEST wallet.request must not be called'),
        }),
      }, { reader: w.controls.reader });
      const answer = await anchor.publish({ logicalAddress: core.finalityCommitmentAddress(JOB), artifact: await w.artifact(JOB), artifactKind: 'FinalityCommitmentRecord', operationClass: 'job-create', currentAuthorization: () => true });
      assert.equal(answer.status, 'indeterminate');
      assert.match(answer.reason, /^sign-authorization-open:/);
    }
    const [, afterB] = await w.row();
    assert.equal(afterB.stage, 'intent', `${stop}: row keeps intent stage`);
    await restore();
    w.source.transportBinding = { endpoint: 'https://other.invalid' };
    w.controls.readNetworkInfo = async () => info(false);
    w.clock.time += HOUR_MS;
    const cOutcome = await settled(w.publish());
    assert.equal(cOutcome.error?.code, 'conflict', `${stop}: ${cOutcome.error?.message ?? cOutcome.value?.reason}`);
    assert.match(cOutcome.error.message, /^the write saved for this replacement and the one built for it differ at account number 1/);
    assert.deepEqual([w.keyed.length, w.chain.length], [0, 0], `${stop}: nothing signed or sent`);
  });
}

test('a replacement already marked unsigned stays unsigned after signature-domain-changed and accepts a new transportBinding', async () => {
  const w = await replacementWorld();
  const info = (activated) => ({ chainId: 42, forks: { osDenomination: { activated: true }, signatureDomain: { activated, activationHeight: 1 } } });
  w.controls.readNetworkInfo = async () => info(false);
  w.cut('while the operator is asked');
  await settled(w.publish());
  const [key, saved] = await w.row();
  await w.journal.put(key, { ...saved, stage: 'unsigned', error: 'wallet-refused' });
  let reads = 0;
  w.controls.readNetworkInfo = async () => info(++reads > 1);
  const bOutcome = await settled(w.publish());
  assert.equal(bOutcome.error?.code, 'indeterminate');
  assert.match(bOutcome.error.message, /signature domain changed/);
  assert.deepEqual([(await w.row())[1].stage, (await w.row())[1].error], ['unsigned', 'signature-domain-changed']);
  w.source.transportBinding = { endpoint: 'https://other.invalid' };
  w.controls.readNetworkInfo = async () => info(false);
  w.clock.time += HOUR_MS;
  const cOutcome = await settled(w.publish());
  assert.equal(cOutcome.error, undefined, `${cOutcome.error?.code} ${cOutcome.error?.message}`);
  assert.match(cOutcome.value.reason, SAVED_SENT);
  assert.deepEqual(w.keyed[0].content.data[1].metadata.networkBinding, { endpoint: 'https://other.invalid' });
  assert.equal(w.keyed.length, 1);
});

test('signedReplacementReason reports differences in amount, network, chainIdentity and treats post-fork zero amount as equal', () => {
  const base = { type: 'storageProgram', from: '0x' + 'a'.repeat(64), from_ed25519_address: '0x' + 'a'.repeat(64), to: 'stor-1', amount: 0, network: 'testnet', chainIdentity: 'chain-1', nonce: 2, timestamp: START, data: ['storageProgram', {}] };
  const saved = { content: base }, hash = 'e'.repeat(64);
  const differs = `the replacement ${hash} was signed and differs from the content saved for it; the signed one counts, nothing else is signed, a person must decide`;
  const unsent = `the replacement ${hash} was signed and no record says that it was sent; it is not signed again, a person must decide`;
  assert.equal(signedReplacementReason({ hash, content: { ...base, amount: '0', transaction_fee: { network_fee: '1' }, gcr_edits: [], reference_block: 10 } }, saved), unsent);
  for (const [label, change] of [
    ['type', { type: 'other' }], ['from', { from: '0x' + 'b'.repeat(64) }],
    ['from_ed25519_address', { from_ed25519_address: '0x' + 'b'.repeat(64) }],
    ['amount', { amount: 1 }], ['string amount', { amount: '1' }], ['network', { network: 'other' }],
    ['chainIdentity', { chainIdentity: 'chain-2' }], ['to', { to: 'stor-2' }],
    ['nonce', { nonce: 3 }], ['timestamp', { timestamp: START + 1 }], ['data', { data: ['storageProgram', { other: true }] }],
  ]) {
    assert.equal(signedReplacementReason({ hash, content: { ...base, ...change } }, saved), differs, label);
  }
});

test('the replacement waits for the journal to record the wallet request before signing', async () => {
  const w = await replacementWorld(), { put } = w.journal;
  w.journal.put = async (key, row) => {
    if (row.supersedes && row.asked) throw new Error('TEST request save unavailable');
    await put(key, row);
  };
  await assert.rejects(w.publish(), /TEST request save unavailable/);
  const [, saved] = await w.row();
  assert.deepEqual([saved.stage, saved.asked, w.asked.length, w.keyed.length, w.chain.length], ['intent', undefined, 1, 0, 0]);
  w.journal.put = put;
  w.source.transportBinding = { endpoint: 'https://other.invalid' };
  await assert.rejects(w.publish(), { code: 'conflict' });
  assert.deepEqual((await w.row())[1], saved);
});

test('the wallet request stays recorded through preparation, issue and verification', async () => {
  const w = await replacementWorld(), { put } = w.journal, stages = [];
  w.cut('when the key is asked');
  await assert.rejects(w.publish(), /TEST the process ended/);
  assert.equal((await w.row())[1].asked, true);
  w.journal.put = async (key, row) => {
    if (row.supersedes) {
      assert.equal(row.asked, true, row.stage);
      stages.push(row.stage);
    }
    await put(key, row);
  };
  assert.equal((await w.publish()).status, 'present');
  assert.equal(stages[0], 'intent');
  assert.ok(stages.includes('issued'));
  assert.equal(stages.at(-1), 'verified');
  await assertSentOnce(w, START);
});

test('a saved wallet request applies to its replacement across approval outcomes', () => {
  const supersedes = { hash: 'a'.repeat(64) }, next = { hash: 'b'.repeat(64) };
  for (const stage of ['closing', 'unsigned', 'denied']) {
    const row = { stage, supersedes };
    assert.equal(askedOf(row, supersedes), NEVER_ASKED);
    assert.equal(askedOf({ ...row, asked: true }, supersedes), NOT_SAID);
    assert.equal(askedOf({ ...row, asked: true }, next), NEVER_ASKED);
  }
  assert.equal(askedOf({ stage: 'intent', supersedes }, supersedes), NOT_SAID);
});

test('a declined replacement retains the earlier intent and the operator decision', async () => {
  const w = await replacementWorld();
  w.cut('after the signature');
  await assert.rejects(w.publish(), /TEST the process ended/);
  const [key, row] = await w.row();
  delete row.asked;
  await w.journal.put(key, row);
  w.controls.approvalAnswer = { success: false, error: { code: 'user_rejected' } };
  assert.equal((await w.publish()).status, 'rejected');
  const [, denied] = await w.row();
  assert.deepEqual([denied.stage, denied.error, askedOf(denied, denied.supersedes)], ['denied', 'user_rejected', NOT_SAID]);
  w.controls.approvalAnswer = undefined;
  assert.equal((await w.publish()).status, 'rejected');
  assert.deepEqual([w.asked.length, w.keyed.length, w.chain.length], [2, 1, 0]);
});

test('a used number with no named user keeps the CREATE held', async () => {
  const w = await replacementWorld();
  w.use(1, { named: false });
  w.controls.proofRead = (message) => (message === 'getTransactionHistory'
    ? { result: 200, response: [], require_reply: false, extra: null }
    : undefined);
  const { error } = await settled(w.publish());
  assert.equal(error?.code, 'indeterminate');
  assert.match(error.message, /the account number was used without an identified transaction/);
  assert.deepEqual([w.asked.length, w.keyed.length, w.chain.length], [0, 0, 0]);
});
