// A publication and the reads that prove its absence over a wallet's dispatch history with a gap, and over a whole one: a gap keeps the
// hold, a whole history ends it as before, also for an anchor opened again over the same journals.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import * as core from '@kynesyslabs/dacs';
import { networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { isProvenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { readListingCreateHistory } from '../src/cli/seller-composition.mjs';
import { LISTING_RESUME_ACTION } from '../src/devnet-demo/retained-resume.mjs';
import { NEVER_ASKED, NOT_SAID, askedOf, replacementIdOf, signedHashOf } from '../src/devnet-demo/retained-create-recovery.mjs';
import { anchorFixture, recordCommitmentApprovals, signSdkCreate } from './helpers/anchor-isolated-fixture.mjs';
import { fixtureListing } from './fixtures/listings.mjs';
import { seller } from './helpers/protocol-fixture.mjs';
import { messageHistory, historyRow, signedHistory, signedTransaction } from './helpers/signed-history.mjs';
import { provableEnds } from './helpers/transport-tries.mjs';

const JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAW', UNKNOWN = { code: 'indeterminate', message: /^it is unknown whether this (?:CREATE|replacement) was signed/ };
const LOST = 'c'.repeat(64);

// A finality commitment whose wallet request ended without a signature (`stage` unsigned) or was open when the process ended (intent).
async function commitmentWorld(stage) {
  const w = await anchorFixture(), logicalAddress = core.finalityCommitmentAddress(JOB), input = { logicalAddress, artifact: await w.artifact(JOB), artifactKind: 'FinalityCommitmentRecord' };
  w.controls.approvedCreateRequests = async () => stage === null ? [] : [{ request: { content: { logicalAddress } }, approved: false }];
  assert.equal((await w.open().publish(input)).status, 'indeterminate');
  const [key, row] = [...w.journal.rows].find(([name]) => name.startsWith('demo/artifact/'));
  if (stage === null) w.journal.rows.delete(key); else await w.journal.put(key, { ...row, stage });
  const lane = nativeWalletLaneKey(w.source.pins, w.owner), transaction = signedTransaction({ from: w.owner, nonce: 1 });
  const put = async (rows) => { for (const [name, record] of rows) await w.sourceJournal.put(name, record); };
  return { ...w, input, key, row, lane, put, asked: () => w.captured.length,
    rowsOf: (fields) => signedHistory(transaction, { lane, operationId: key, ...fields }) };
}
const unnamed = (rows) => rows.map(([key, record]) => { const nameless = { ...record }; delete nameless.operationId; return [key, nameless]; });
// The gaps of a history, and what a whole one may hold beside the publication.
const GAPS = {
  'a record of the operation without its signed record': (w, operationId) => w.rowsOf({ operationId, states: ['confirm-started'] }),
  'a signed record that names no operation': (w, operationId) => unnamed(w.rowsOf({ operationId, states: ['signed'] })),
  'signed bytes of no transaction': (w, operationId) => [historyRow({ lane: w.lane, operationId, bytes: Buffer.from('TEST') })],
};
const reads = (w) => ({ read: () => w.open().read(w.input), readRetained: () => w.open().readRetained(w.input), 'readRetained, proof of no intent': () => w.open().readRetained({ ...w.input, proofOfNoIntent: true }),
  unsignedProof: () => w.open().unsignedProof(w.input) });

for (const [gap, rows] of Object.entries(GAPS)) for (const stage of ['unsigned', 'intent', null]) {
  test(`with ${gap}, a publication ${stage === null ? 'without a row' : `at ${stage}`} is not proven unsigned and is not asked again`, async () => {
    const w = await commitmentWorld(stage), asked = w.asked();
    await w.put(rows(w, w.key));
    for (const round of ['at once', 'opened again']) {
      for (const [name, read] of Object.entries(reads(w))) {
        const answer = await read().catch((error) => error);
        assert.equal(isProvenUnsignedAbsence(answer), false, `${name} ${round}`);
        if (stage === null && name === 'readRetained') assert.equal(answer.status, 'absent', round);
        else if (answer !== null) assert.deepEqual([answer.code, UNKNOWN.message.test(answer.message)], ['indeterminate', true], `${name} ${round}: ${answer.reason ?? answer.message}`);
      }
      await assert.rejects(w.open().publish(w.input), UNKNOWN, round);
    }
    assert.equal(w.asked(), asked, 'the wallet is not asked');
  });
}

for (const stage of ['unsigned', 'intent', null]) test(`with a whole history, a publication ${stage === null ? 'without a row' : `at ${stage}`} is proven unsigned and asked again`, async () => {
  for (const beside of [false, true]) {
    const w = await commitmentWorld(stage), asked = w.asked();
    if (beside) {
      const other = signedTransaction({ from: w.owner, nonce: 1, reference_block: 1 });
      w.source.binding = async ({ hash }) => {
        assert.equal(hash, other.hash);
        return w.controls.nonce === 0 ? { disposition: 'pending' } : { disposition: 'included', receipt: { hash } };
      };
      await w.put([...signedHistory(other, { lane: w.lane, operationId: 'demo/artifact/TEST-other' }), ...messageHistory({ pinVersion: networkIdentityRecord().pinVersion })]);
    }
    for (const round of ['at once', 'opened again']) for (const [name, read] of Object.entries(reads(w))) {
      if (stage !== null || name !== 'readRetained') assert.equal(isProvenUnsignedAbsence(await read()), true, `${name} ${round}`);
    }
    if (beside) {
      assert.match((await w.open().publish(w.input)).reason, /wallet-number-held/);
      assert.equal(w.asked(), asked, 'the other signature still holds the number');
      w.controls.nonce = 1;
    }
    assert.equal((await w.open().publish(w.input)).status, 'indeterminate');
    assert.equal(w.asked(), asked + 1, 'the wallet is asked once more');
  }
});

// The same publication as the replacement of a signed CREATE that the chain proves can never run.
async function replacementWorld(stage) {
  const w = await commitmentWorld(stage), lost = signedTransaction({ ...w.row.transaction.content, reference_block: 1 });
  await w.sourceJournal.put(`source/${lost.hash}`, { stage: 'signed', hash: lost.hash, signedTransaction: lost });
  await w.journal.put(w.key, { ...w.row, stage, supersedes: { hash: lost.hash, transaction: w.row.transaction, earlier: [] } });
  w.source.binding = async () => ({ disposition: 'pending' });
  await provableEnds(w).over();
  return { ...w, operationId: replacementIdOf(lost.hash) };
}
for (const stage of ['unsigned', 'intent']) {
  test(`a replacement at ${stage} is not signed again while the history has a gap`, async () => {
    for (const [gap, rows] of Object.entries(GAPS)) {
      const w = await replacementWorld(stage), asked = w.asked();
      await w.put(rows(w, w.operationId));
      for (const round of ['at once', 'opened again']) await assert.rejects(w.open().publish(w.input), UNKNOWN, `${gap} ${round}`);
      assert.equal(w.asked(), asked, `${gap}: the wallet is not asked`);
    }
  });
  test(`a replacement at ${stage} is asked for once with a whole history, and never once its signature is recorded`, async () => {
    const w = await replacementWorld(stage), asked = w.asked();
    assert.equal((await w.open().publish(w.input)).status, 'indeterminate');
    assert.equal(w.asked(), asked + 1);
    await w.put(signedHistory(signedTransaction((await w.journal.get(w.key)).transaction.content), { lane: w.lane, operationId: w.operationId }));
    for (let round = 0; round < 2; round += 1) {
      const answer = await w.open().publish(w.input);
      assert.equal(answer.status, 'indeterminate');
      assert.equal(answer.reason, 'the signed CREATE has no matching recorded approval');
      assert.equal(answer.noResend, true);
    }
    assert.equal(w.asked(), asked + 1, 'the wallet is not asked again');
  });
}

// Shows that unreadable replacement bytes leave the intent unchanged and ask for no approval.
test('a replacement with unreadable signed bytes keeps its intent and asks for no approval', async () => {
  const w = await replacementWorld('intent'), before = w.asked();
  await w.put([historyRow({ lane: w.lane, operationId: w.operationId, bytes: Buffer.from('TEST') })]);
  const intent = await w.journal.get(w.key);
  await assert.rejects(w.open().publish(w.input), { code: 'indeterminate', message: /^it is unknown whether this replacement was signed/ });
  assert.deepEqual(await w.journal.get(w.key), intent);
  assert.equal(w.asked(), before);
});

test('the explicit resume says that a history with a gap is not known, and that a whole one signed nothing', async () => {
  const w = await anchorFixture({ artifactKinds: ['Listing'], signRpc: () => assert.fail('TEST no RPC signature') }), artifact = fixtureListing(seller, { now: 1800000000000 });
  const input = { logicalAddress: core.listingAddress(seller.claim, artifact.listingId, artifact.listingVersion), artifact, artifactKind: 'Listing' };
  await w.open().publish(input);
  const key = [...w.journal.rows.keys()].find((name) => name.startsWith('demo/artifact/')), lane = nativeWalletLaneKey(w.source.pins, w.owner);
  const resume = () => w.open().resumeRetained({ ...input, explicit: LISTING_RESUME_ACTION, currentAuthorization: () => true });
  for (let round = 0; round < 2; round += 1) await assert.rejects(resume(), { code: 'not_resumable' });
  const [[name, record]] = signedHistory(signedTransaction({ from: w.owner, nonce: 1 }), { lane, operationId: key, states: ['confirm-started'] });
  await w.sourceJournal.put(name, record);
  for (let round = 0; round < 2; round += 1) await assert.rejects(resume(), UNKNOWN);
});

test('the Listing history refuses a gap where it finds no signed Listing CREATE, and answers a whole history as before', async () => {
  const w = await anchorFixture(), lane = nativeWalletLaneKey(w.source.pins, w.owner), logicalAddress = 'dacs1:listing:TEST-listing:1', operationId = 'demo/artifact/TEST';
  const create = signedTransaction({ from: w.owner, nonce: 1, type: 'storageProgram', data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', metadata: { logicalAddress, artifactKind: 'Listing' } }] });
  const other = signedHistory(signedTransaction({ from: w.owner, nonce: 2 }), { lane, operationId: 'demo/artifact/TEST-other' }), rows = signedHistory(create, { lane, operationId });
  const [signedKey, signedRecord] = rows[0], none = { signed: null, records: [], submission: null };
  const read = (entries) => readListingCreateHistory({ transport: { journal: { entries: async () => entries } }, address: w.owner, logicalAddress });
  const gaps = {
    'no signed record': rows.slice(1),
    'bytes that are not the record\'s own': [[signedKey, { ...signedRecord, bytes: Buffer.from('TEST').toString('base64') }]],
    'no bytes': [[signedKey, { ...signedRecord, bytes: undefined }]],
    'a gap in another CREATE': other.slice(1),
  };
  for (const [gap, entries] of Object.entries(gaps)) for (let round = 0; round < 2; round += 1) {
    await assert.rejects(read(entries), (error) => error.code === 'listing_publication_unresolved' && error.detail === 'history-unavailable' && error.cause !== undefined, gap);
  }
  const message = messageHistory({ pinVersion: networkIdentityRecord().pinVersion });
  for (const entries of [[], other, [...other, ...message]]) assert.deepEqual(await read(entries), none);
  const found = await read([...rows, ...other, ...message]);
  assert.deepEqual([found.signed.tx, found.signed.operationId, found.records.length], [create, operationId, 2]);
});

test('a Listing whose CREATE ended with proof is free only while the other records of the wallet are whole and name their operation', async () => {
  const w = await anchorFixture(), lane = nativeWalletLaneKey(w.source.pins, w.owner), otherLane = nativeWalletLaneKey(w.source.pins, `0x${LOST}`), logicalAddress = 'dacs1:listing:TEST-listing:1';
  const metadata = { logicalAddress, artifactKind: 'Listing', artifactBinding: { version: '1' } };
  const create = signedTransaction({ from: w.owner, nonce: 1, type: 'storageProgram', data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', metadata }] });
  const rows = signedHistory(create, { lane, operationId: 'demo/artifact/TEST' }), row = { hash: create.hash, nonce: 1, signedTransaction: create, storageWriteTries: { count: 1, lastAt: 1 } };
  // The transport's own proof: every block of the window was read and the account number is still unused.
  const ended = [`devnet/native-transfer/${create.hash}`, { ...row, stage: 'failed', closing: { build: '1.0.0-rc.33', block: { number: 20, hash: 'f'.repeat(64) } }, failure: { blockNumber: 20, nonceFence: 0 } }];
  const read = (entries) => readListingCreateHistory({ transport: { journal: { entries: async () => entries } }, address: w.owner, logicalAddress });
  const other = (fields) => signedHistory(signedTransaction({ from: w.owner, nonce: 2 }), { lane, operationId: 'demo/artifact/TEST-other', ...fields });
  for (const beside of [[], other(), other({ lane: otherLane })]) assert.deepEqual(await read([...rows, ended, ...beside]), { signed: null, records: [], submission: null });
  // Both rows of the write name its closing block without the node build it was read on: it has not ended.
  const unended = { ...ended[1], closing: { block: ended[1].closing.block } };
  assert.equal((await read([...rows, [lane, unended], [ended[0], unended]])).signed.tx.hash, create.hash);
  assert.equal((await read([...rows, [lane, ended[1]], ended])).signed, null);
  const messageLane = 'wallet-message:38ebf47c-8e04-4ac7-8c39-a3faa01dbff9';
  for (const [gap, beside] of Object.entries({
    'no signed record': other({ states: ['confirm-started'] }),
    'no operation': unnamed(other()),
    'no operation on another wallet lane': unnamed(other({ lane: otherLane })),
    'no operation on the ended CREATE': unnamed(rows),
    'a transaction on the lane of a message': other({ lane: messageLane, operationId: messageLane }),
  })) await assert.rejects(read([...(gap.endsWith('ended CREATE') ? [] : rows), ended, ...beside]), { code: 'listing_publication_unresolved', detail: 'history-unavailable' }, gap);
});

test('signedHashOf answers the hash of a whole history, null only for a second record that covers it, and fails indeterminate otherwise', async () => {
  const pins = { network: 'TEST-network', chainIdentity: 'a'.repeat(64) }, owner = seller.address, operationId = replacementIdOf(LOST), lane = nativeWalletLaneKey(pins, owner);
  const made = signedTransaction({ from: owner, nonce: 3 }), rows = signedHistory(made, { lane, operationId });
  const read = (entries, second) => signedHashOf({ entries: async () => entries }, { pins, owner, operationId, second });
  for (const second of [undefined, NOT_SAID, NEVER_ASKED]) {
    assert.equal(await read(rows, second), made.hash);
    for (const gap of [rows.slice(1), unnamed(rows), unnamed(rows.slice(1))]) await assert.rejects(read(gap, second), UNKNOWN);
  }
  for (const second of [NOT_SAID, NEVER_ASKED]) assert.equal(await read([], second), null);
  await assert.rejects(read([]), UNKNOWN);
});

test('a publication row says that the wallet was never asked only once its request ended, or before its replacement was prepared', () => {
  const lost = { hash: LOST };
  for (const stage of ['closing', 'unsigned', 'denied']) assert.equal(askedOf({ stage, supersedes: lost }, lost), NEVER_ASKED, stage);
  assert.equal(askedOf({ stage: 'issued', hash: LOST }, lost), NEVER_ASKED, 'the row of the CREATE that is replaced');
  for (const [row, supersedes] of [[null], [undefined, lost], [{ stage: 'intent' }], [{ stage: 'intent', supersedes: lost }, lost], [{ stage: 'issued' }], [{}]]) assert.equal(askedOf(row, supersedes), NOT_SAID, JSON.stringify(row));
});

test('a publication stays held across a journal restart when a wallet signature cannot be verified', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'TEST-publication-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const open = async (mode) => {
    const w = await anchorFixture();
    for (const name of ['journal', 'sourceJournal']) Object.assign(w[name], openDurableWalletJournal({ path: join(directory, name + '.sqlite'), mode }));
    w.controls.approvedCreateRequests = async () => [{ request: { content: { logicalAddress: core.finalityCommitmentAddress(JOB) } }, approved: false }];
    return w;
  };
  const first = await open('create'), input = { logicalAddress: core.finalityCommitmentAddress(JOB), artifact: await first.artifact(JOB), artifactKind: 'FinalityCommitmentRecord' };
  try {
    assert.equal((await first.open().publish(input)).status, 'indeterminate');
    const [key, row] = (await first.journal.entries()).find(([name]) => name.startsWith('demo/artifact/'));
    await first.journal.put(key, { ...row, stage: 'unsigned' });
    const lane = nativeWalletLaneKey(first.source.pins, first.owner), tx = signedTransaction({ from: first.owner, nonce: 2 });
    const signature = signedTransaction({ from: first.owner, nonce: 1 }).signature;
    for (const entry of signedHistory({ ...tx, signature }, { lane, operationId: 'demo/artifact/TEST-other' })) await first.sourceJournal.put(...entry);
    await assert.rejects(first.open().unsignedProof(input), UNKNOWN);
  } finally { first.sourceJournal.close(); first.journal.close(); }

  const next = await open('open');
  try {
    const before = await next.journal.entries();
    await assert.rejects(next.open().publish(input), UNKNOWN);
    assert.equal(next.captured.length, 0);
    assert.deepEqual(await next.journal.entries(), before);
  } finally { next.sourceJournal.close(); next.journal.close(); }
});

const NEXT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const networkInfo = (activated) => ({ chainId: 42, forks: { osDenomination: { activated: true }, signatureDomain: { activated, activationHeight: 1 } } });

// Ask the anchor to publish one order. The wallet records the signed bytes before confirmation and keeps only the last accepted CREATE.
// A CREATE it accepted was sent, so its history says that too; a failed confirmation sent nothing.
async function firstOrder(w, replaced, bound) {
  const lane = nativeWalletLaneKey(w.source.pins, w.owner), hashes = [], states = ['signed', 'confirm-started', ...(replaced ? ['dispatch-started'] : [])];
  let operationId;
  w.controls.readNetworkInfo = async () => networkInfo(bound);
  w.controls.runCreate = Object.assign(async (operation, work) => {
    operationId = operation.operationId;
    return work({ guardedSigner: (sign) => sign });
  }, { recordStoppedBeforePass: () => {} });
  w.source.binding = async () => ({ disposition: 'pending' });
  if (replaced) recordCommitmentApprovals(w);
  const { over } = provableEnds(w, { identifyUsed: true });
  w.controls.request = async ({ transaction }) => {
    const intent = (await w.journal.entries()).find(([key]) => key.startsWith('demo/artifact/'))[1];
    assert.deepEqual(intent.signatureDomain, { activated: bound, chainId: bound ? 42 : null });
    assert.equal(intent.stage, 'intent');
    const writer = bound ? { signBytes: (hash) => seller.signBytes(Buffer.concat([Buffer.from('demos-tx:v1:42:'), hash])) } : seller;
    const tx = await signSdkCreate(transaction, { writer, referenceBlock: hashes.length ? 28 : 1 });
    hashes.push(tx.hash);
    for (const entry of signedHistory(tx, { lane, operationId, states })) await w.sourceJournal.put(...entry);
    if (!replaced) return { success: false, error: { code: 'internal_error' } };
    await w.journal.put(`demo/wallet/${lane}`, { stage: 'broadcast-accepted', hash: tx.hash, signatureDomain: intent.signatureDomain, signedTransaction: tx });
    return { success: true, data: { hash: tx.hash } };
  };
  const anchor = w.open();
  assert.equal((await w.publish(anchor, JOB)).status, 'indeterminate');
  if (replaced) {
    await over();
    assert.equal((await w.publish(anchor, JOB)).status, 'indeterminate');
    assert.equal(operationId, replacementIdOf(hashes[0]));
    w.controls.nonce = 1;
  }
  assert.equal(hashes.length, replaced ? 2 : 1);
  const rows = await w.journal.entries(), [key, row] = rows.find(([name]) => name.startsWith('demo/artifact/'));
  assert.equal(replaced ? row.supersedes.hash : row.stage, replaced ? hashes[0] : 'unsigned');
  assert.equal(rows.some(([, value]) => value.hash === hashes[0]), false);
  return { anchor, key, row, over, lastHash: hashes.at(-1) };
}

for (const replaced of [false, true]) for (const restart of [false, true]) for (const form of ['chain', 'bare hash', 'different chain']) {
  test(`a second order after ${replaced ? 'a replaced CREATE' : 'a failed confirmation'} ${restart ? 'on restart' : 'in the same session'} with ${form} history`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'TEST-order-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const open = async (mode) => {
      const w = await anchorFixture();
      for (const name of ['journal', 'sourceJournal']) Object.assign(w[name], openDurableWalletJournal({ path: join(directory, name + '.sqlite'), mode }));
      return w;
    };
    let w = await open('create');
    const close = () => { w.sourceJournal.close(); w.journal.close(); };
    try {
      const { anchor, key, row, over, lastHash } = await firstOrder(w, replaced, form !== 'bare hash');
      if (form === 'different chain') await w.journal.put(key, { ...row, signatureDomain: { activated: true, chainId: 43 } });
      if (restart) {
        close();
        w = await open('open');
        w.controls.nonce = replaced ? 1 : 0;
        w.source.binding = async () => ({ disposition: 'pending' });
        w.controls.readNetworkInfo = async () => networkInfo(form !== 'bare hash');
      }
      // Only the replacement was accepted. Its account number alone proves no inclusion.
      const readBack = w.source.binding;
      if (replaced) w.source.binding = async (query) => query.hash === lastHash
        ? { disposition: 'included', receipt: { hash: lastHash } } : readBack(query);
      const current = restart ? w.open() : anchor, requests = [];
      w.controls.request = async ({ jobId }) => { requests.push(jobId); return { success: false, error: { code: 'internal_error' } }; };
      if (form === 'different chain') {
        await assert.rejects(w.publish(current, NEXT), UNKNOWN);
        assert.deepEqual(requests, []);
      } else {
        if (!replaced) {
          const history = await w.sourceJournal.entries(), asks = w.captured.length;
          await assert.rejects(w.publish(current, JOB), { code: 'approval_bytes_mismatch',
            message: 'this seller has no record of approved CREATE requests; nothing was sent' });
          assert.equal(w.captured.length, asks, 'no operator question without a recorded approval');
          assert.deepEqual(await w.sourceJournal.entries(), history);
          assert.deepEqual(await w.journal.get(key), row);
          assert.deepEqual(requests, [], 'the signed CREATE is not requested twice');
          assert.match((await w.publish(current, NEXT)).reason, /wallet-number-held/);
          assert.deepEqual(requests, [], 'a failed confirmation still holds the number');
          const signed = history.find(([, record]) => record.state === 'signed')[1];
          const tx = JSON.parse(Buffer.from(signed.bytes, 'base64'));
          await w.sourceJournal.put('source/' + tx.hash, { stage: 'signed', hash: tx.hash, signedTransaction: tx });
          if (restart) await provableEnds(w).over(); else await over();
        }
        const next = await w.publish(current, NEXT);
        assert.equal(next.status, 'indeterminate');
        assert.deepEqual(requests, [NEXT], next.reason);
      }
    } finally { close(); }
  });
}

test('Listing history verifies the CREATE hash and signature before reporting it signed', async () => {
  const w = await anchorFixture(), lane = nativeWalletLaneKey(w.source.pins, w.owner), operationId = 'demo/artifact/TEST';
  const logicalAddress = 'dacs1:listing:TEST:1', metadata = { logicalAddress, artifactKind: 'Listing' };
  const tx = signedTransaction({ from: w.owner, nonce: 1, type: 'storageProgram', data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', metadata }] }, seller, 'demos-tx:v1:42:');
  const read = (transaction) => {
    const rows = [...signedHistory(transaction, { lane, operationId }), [operationId, { signatureDomain: { activated: true, chainId: 42 } }]];
    return readListingCreateHistory({ transport: { journal: { entries: async () => rows } }, address: w.owner, logicalAddress });
  };
  assert.deepEqual((await read(tx)).signed.tx, tx);
  for (const change of [{ content: { ...tx.content, nonce: 2 } }, { signature: signedTransaction({ from: w.owner, nonce: 2 }).signature }]) {
    await assert.rejects(read({ ...tx, ...change }), { code: 'listing_publication_unresolved', detail: 'history-unavailable' });
  }
});

test('Listing history authenticates the domain saved only on the artifact intent before transport', async t => {
  const w = await anchorFixture(), lane = nativeWalletLaneKey(w.source.pins, w.owner), operationId = 'demo/artifact/TEST';
  const logicalAddress = 'dacs1:listing:TEST:1', metadata = { logicalAddress, artifactKind: 'Listing' };
  const tx = signedTransaction({ from: w.owner, nonce: 1, type: 'storageProgram',
    data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', metadata }] }, seller, 'demos-tx:v1:42:');
  const rows = signedHistory(tx, { lane, operationId, states: ['signed'] });
  const transport = { journal: { entries: async () => rows } };
  const read = (entries, at = logicalAddress) => readListingCreateHistory({
    transport, artifactJournal: { entries }, address: w.owner, logicalAddress: at,
  });
  const intent = { signatureDomain: { activated: true, chainId: 42 } };
  const saved = async () => [[operationId, intent]];
  const refused = { code: 'listing_publication_unresolved', detail: 'history-unavailable' };
  await assert.rejects(read(async () => []), refused);
  await assert.rejects(read(async () => [['other/key', intent]]), refused);
  await assert.rejects(read(async () => [[operationId, { signatureDomain: { activated: true, chainId: 43 } }]]), refused);
  await assert.rejects(read(async () => { throw new Error('TEST journal unavailable'); }), refused);
  const history = await read(saved);
  assert.deepEqual(history.signed.tx, tx);
  assert.equal(history.submission, null);
  assert.equal((await read(saved, 'dacs1:listing:OTHER:1')).signed, null);
  await assert.rejects(read(async () => [], 'dacs1:listing:OTHER:1'), refused);

  const dir = await mkdtemp(join(tmpdir(), 'listing-domain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reopen = async (name, records) => {
    const path = join(dir, name + '.sqlite');
    const writer = openDurableWalletJournal({ path, mode: 'create' });
    try { for (const [key, record] of records) await writer.put(key, record); }
    finally { writer.close(); }
    return openDurableWalletJournal({ path, mode: 'open' });
  };
  const journal = await reopen('transport', rows), artifactJournal = await reopen('artifacts', await saved());
  try {
    const recovered = await readListingCreateHistory({ transport: { journal }, artifactJournal, address: w.owner, logicalAddress });
    assert.deepEqual(recovered.signed.tx, tx);
    assert.equal(recovered.submission, null);
    assert.deepEqual(await artifactJournal.entries(), await saved());
    assert.deepEqual(await journal.entries(), rows);
  } finally { journal.close(); artifactJournal.close(); }
});
