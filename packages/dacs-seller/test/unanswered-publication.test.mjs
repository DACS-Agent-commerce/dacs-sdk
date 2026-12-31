// A CREATE whose wallet request never answered: the key may have signed it with nothing saved, so nothing is signed at its account number
// again until the chain proves that no transaction signed for it can run.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { anchorFixture } from './helpers/anchor-isolated-fixture.mjs';
import { WINDOW_BUILD, scriptedChain } from './helpers/asked-line-world.mjs';
import { sourceBinding } from './helpers/d5-policy-fixtures.mjs';
import { JOB, seller } from './helpers/protocol-fixture.mjs';
import { jobId, jobRecords, listingRecord } from './helpers/wallet-journal-room-world.mjs';
import { createNeverSignedProof } from '../src/devnet-demo/never-signed-line.mjs';
import { NEVER_ASKED, UNANSWERED, askedOf } from '../src/devnet-demo/retained-create-recovery.mjs';

const refusal = (code) => ({ success: false, error: { code } });
const { buyerVet, commitment, delivery, evidence } = await jobRecords(seller, JOB, { report: 'TEST' });
const listing = listingRecord(seller), KINDS = [listing, buyerVet, commitment, delivery, evidence];

async function world(options) {
  const w = await anchorFixture({ artifactKinds: KINDS.map(({ artifactKind }) => artifactKind), vetMode: 'counterparty', ...options }), asked = [];
  w.controls.request = (request) => { asked.push(request.transaction.content.nonce); return w.answer?.() ?? refusal('wallet-refused'); };
  const rowOf = async (input) => (await w.journal.entries()).map(([, row]) => row).find((row) => row.input?.logicalAddress === input.logicalAddress);
  return Object.assign(w, { asked, rowOf, publish: (input) => w.open().publish(input) });
}
// The process ends inside the wallet request: the row stays as it was saved before the key was called.
const interrupted = (w) => { w.answer = () => { throw new Error('TEST the process ended'); }; };

for (const input of KINDS) test(`a ${input.artifactKind} whose wallet request never answered is not signed again, nor is any other write at its number`, async () => {
  const w = await world();
  interrupted(w);
  await assert.rejects(w.publish(input), /TEST the process ended/);
  const row = await w.rowOf(input);
  assert.deepEqual([row.stage, row.requestState, askedOf(row), w.asked], ['intent', 'entered', UNANSWERED, [1]]);
  w.answer = undefined;
  const approvals = w.captured.length, answer = await w.publish(input);
  assert.equal(answer.status, 'indeterminate');
  assert.match(answer.reason, /did not answer for .* at account number 1, so a signed transaction may exist/);
  const other = (await jobRecords(seller, jobId(2), { report: 'TEST' })).delivery;
  await assert.rejects(w.publish(other), { code: 'indeterminate' });
  assert.deepEqual([w.asked, w.captured.length], [[1], approvals], 'neither the operator nor the key is asked again');
  assert.deepEqual(await w.rowOf(input), row);
});

for (const vetMode of [undefined, 'tp1-g3-orchestrator']) test(`an ordinary seller asks again for a write whose request never answered, as in Phase 0 (mode ${vetMode ?? 'not named'})`, async () => {
  for (const input of KINDS) {
    const w = await world({ vetMode });
    interrupted(w);
    await assert.rejects(w.publish(input), /TEST the process ended/);
    const row = await w.rowOf(input);
    assert.deepEqual([row.stage, row.requestState, w.asked], ['intent', undefined, [1]], input.artifactKind);
    w.answer = undefined;
    assert.equal((await w.publish(input)).status, 'indeterminate');
    assert.deepEqual([w.asked, (await w.rowOf(input)).requestState], [[1, 1], undefined], input.artifactKind);
  }
});

test('the mark of an unanswered request holds its own write and says nothing of the one that replaces it', () => {
  const [first, second] = ['a', 'b'].map((digit) => ({ hash: digit.repeat(64) })), row = { stage: 'intent', requestState: 'entered', asked: true };
  assert.deepEqual([askedOf(row), askedOf(row, first)], [UNANSWERED, NEVER_ASKED]);
  const replacement = { ...row, supersedes: first };
  assert.deepEqual([askedOf(replacement), askedOf(replacement, first), askedOf(replacement, second)], [UNANSWERED, UNANSWERED, NEVER_ASKED]);
});

test('a write the wallet answered without a signature is asked again at the same number, as before', async () => {
  for (const input of KINDS) {
    const w = await world();
    for (const asked of [[1], [1, 1]]) {
      assert.equal((await w.publish(input)).status, 'indeterminate');
      assert.deepEqual([w.asked, (await w.rowOf(input)).requestState], [asked, undefined], input.artifactKind);
    }
  }
});

// What the hold says of its key: reached, or nothing. The wallet then answers, and no answer without success says what the key did.
const ANSWERS = { 'wallet-refused': refusal('wallet-refused'), operator_closing: refusal('operator_closing'), user_rejected: refusal('user_rejected'),
  internal_error: refusal('internal_error'), 'no answer at all': null };
for (const [says, reached] of [['reached', true], ['not said to be reached or not', undefined]]) {
  test(`no answer without success ends the hold of a write whose key was ${says}`, async () => {
    for (const input of KINDS) for (const [name, answer] of Object.entries(ANSWERS)) {
      const w = await world(), message = `${input.artifactKind}: ${name}`;
      w.controls.keyReached = () => reached;
      w.controls.request = (request) => { w.asked.push(request.transaction.content.nonce); return answer; };
      const first = await w.publish(input);
      assert.equal(first.status, 'indeterminate', message);
      assert.match(first.reason, new RegExp(`^${answer?.error.code ?? 'wallet-response-missing'}: the wallet did not answer for .* at account number 1`), message);
      const row = await w.rowOf(input), approvals = w.captured.length;
      assert.deepEqual([row.stage, row.requestState, row.error, askedOf(row)], ['intent', 'entered', undefined, UNANSWERED], message);
      assert.equal((await w.publish(input)).status, 'indeterminate', message);
      const other = (await jobRecords(seller, jobId(2), { report: 'TEST' })).delivery;
      await assert.rejects(w.publish(other), { code: 'indeterminate' }, message);
      assert.deepEqual([w.asked, w.captured.length, await w.rowOf(input)], [[1], approvals, row], `${message}: nothing is asked, signed or changed`);
    }
  });
}

test('in policy mode a write is held too once its hold says that the key was reached, whether the wallet answers or ends', async () => {
  for (const input of KINDS) for (const ends of [false, true]) {
    const w = await world(), message = `${input.artifactKind}: ${ends ? 'ends' : 'answers'}`;
    w.controls.reconcileApprovals = async () => ({ released: [], held: [] });
    w.controls.keyReached = () => true;
    if (ends) {
      interrupted(w);
      await assert.rejects(w.publish(input), /TEST the process ended/);
    } else assert.equal((await w.publish(input)).status, 'indeterminate', message);
    const row = await w.rowOf(input);
    assert.deepEqual([row.stage, row.requestState], ['intent', 'entered'], message);
    w.answer = undefined;
    assert.equal((await w.publish(input)).status, 'indeterminate', message);
    assert.deepEqual([w.asked, await w.rowOf(input)], [[1], row], message);
  }
});

test('a request that ended before the key was reached is not held', async () => {
  const w = await world();
  interrupted(w);
  w.controls.keyReached = () => false;
  await assert.rejects(w.publish(delivery), /TEST the process ended/);
  assert.equal((await w.rowOf(delivery)).requestState, undefined);
  w.answer = undefined;
  await w.publish(delivery);
  assert.deepEqual(w.asked, [1, 1]);
});

test('in policy mode only a Listing carries the mark: the ledger keeps the line of every other key call', async () => {
  for (const [input, state] of [[listing, 'entered'], [delivery, undefined]]) {
    const w = await world();
    w.controls.reconcileApprovals = async () => ({ released: [], held: [] });
    interrupted(w);
    await assert.rejects(w.publish(input), /TEST the process ended/);
    assert.equal((await w.rowOf(input)).requestState, state, input.artifactKind);
  }
});

for (const refused of [false, true]) test(`${refused ? 'a write refused after its key was reached' : 'an unanswered write'} is freed only after its whole window was read with the number unused`, async (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-unanswered-'))), ledger = join(directory, 'ledger');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(ledger, '');
  const { network, chainIdentity } = sourceBinding, w = await world({ pins: { network, chainIdentity } });
  const chain = scriptedChain({ head: 200, searched: true });
  let held = true;
  const prove = createNeverSignedProof({ pins: sourceBinding, address: w.owner, chain: chain.proof, journal: { entries: w.sourceJournal.entries },
    stateLock: { path: join(directory, 'lock'), held: () => held } });
  w.controls.proveUnanswered = (line) => prove(line, ledger, []);
  if (refused) {
    w.controls.keyReached = () => true;
    assert.equal((await w.publish(delivery)).status, 'indeterminate');
    w.controls.keyReached = undefined;
  } else {
    interrupted(w);
    await assert.rejects(w.publish(delivery), /TEST the process ended/);
  }
  w.answer = undefined;
  const stays = async (block) => {
    assert.equal((await w.publish(delivery)).status, 'indeterminate');
    const row = await w.rowOf(delivery);
    assert.deepEqual([row.requestState, row.unansweredBlock?.number, w.asked], ['entered', block, [1]]);
  };
  held = false;
  await stays(undefined);
  held = true;
  await stays(200);
  assert.equal((await w.rowOf(delivery)).unansweredBlock.build, WINDOW_BUILD);
  chain.head = 215;
  await stays(200);
  chain.head = 216;
  chain.number = 1;
  await stays(200);
  chain.number = 0;
  // Another write needs the number: its publication ends the hold by the same proof.
  const other = (await jobRecords(seller, jobId(2), { report: 'TEST' })).delivery;
  await w.publish(other);
  const freed = await w.rowOf(delivery);
  assert.deepEqual([freed.stage, freed.asked, freed.requestState, freed.unansweredBlock, w.asked], ['intent', true, undefined, undefined, [1, 1]]);
});
