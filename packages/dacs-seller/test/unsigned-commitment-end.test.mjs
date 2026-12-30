// When the timed pass ends a commitment that has no signed bytes: only on the proof that nothing was signed for its address, past the
// deadline, under the wallet's number lock and on the same record.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, finalityCommitmentAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { provenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { expiredAgreement, markClosedCommitment, sweepCommitments, trackCommitments } from '../src/devnet-demo/commitment-close.mjs';
import { bindCommitmentWindow, commitmentKey } from '../src/devnet-demo/commitment-window.mjs';

const pins = { network: 'demos-testnet', chainIdentity: 'a'.repeat(64) }, claim = `did:demos:agent:${'b'.repeat(64)}`, address = `0x${'b'.repeat(64)}`;
const jobId = '01J8N4YV7YVYQ4DB7M8T000701', agreementHash = 'c'.repeat(64), DEADLINE = 1_000_000, PAST = DEADLINE - 60_000;
const lane = nativeWalletLaneKey(pins, address), logicalAddress = finalityCommitmentAddress(jobId);

// One asked and unsigned commitment. `s.prove` answers the seller's proof, with the wallet's number lock held in `s.locked`.
function shop({ stage = 'unsigned', reader = true } = {}) {
  const input = { logicalAddress, artifact: { jobId, agreementHash }, artifactKind: 'FinalityCommitmentRecord', writer: claim };
  const content = { ...pins, data: ['storageProgram', { metadata: { logicalAddress, artifactKind: input.artifactKind, artifactBinding: { writer: claim, jobId } } }] };
  const key = commitmentKey(content), row = { stage, inputHash: sha256Hex(canonicalize(input)), input, transaction: { content } };
  const artifacts = new Map([[key, row]]), source = new Map();
  const view = rows => ({ get: async name => structuredClone(rows.get(name)), entries: async () => structuredClone([...rows]),
    put: async () => assert.fail('the end writes no record'), withWalletLock: async (name, work) => work() });
  const s = { key, row, artifacts, source, now: PAST, owned: true, locked: false, proofs: 0, prove: async () => provenUnsignedAbsence('TEST') };
  const transport = { pins, journal: view(source), async withWalletNonceLock(scope, work) {
    s.onLock?.();
    assert.deepEqual(scope, { owner: address, ...pins });
    s.locked = true;
    try { return await work(); } finally { s.locked = false; }
  } };
  const artifactJournal = view(artifacts), unused = () => assert.fail('nothing was signed');
  bindCommitmentWindow(artifactJournal, () => ({ agreementHash, agreement: { terms: { deadline: DEADLINE } } }), () => s.now);
  trackCommitments({ session: { address, transport, artifactJournal }, claim, chain: {}, stateLock: { held: () => s.owned },
    withheldReopen: { eligibility: unused }, approve: { releaseUnsent: unused }, authenticate: unused,
    unsignedProof: reader ? async request => {
      assert.deepEqual([request, s.locked], [{ logicalAddress, artifactKind: input.artifactKind }, true]);
      s.proofs++;
      return s.prove();
    } : undefined }, () => s.steady ?? 0);
  const stop = new AbortController();
  return Object.assign(s, { artifactJournal, transport, stop, ended: () => expiredAgreement(artifactJournal, jobId),
    sweep: (startup = false) => sweepCommitments(artifactJournal, undefined, startup, stop.signal) });
}
const change = (s, fields) => s.artifacts.set(s.key, { ...s.row, ...fields });

for (const stage of ['intent', 'unsigned']) test(`a commitment kept as ${stage} ends on the proof once its deadline is over`, async () => {
  const s = shop({ stage });
  s.now = PAST - 1;
  await s.sweep();
  assert.deepEqual([s.ended(), s.proofs], [undefined, 0]);
  s.now = PAST;
  await s.sweep();
  assert.deepEqual([s.ended(), s.proofs], [agreementHash, 1]);
  assert.deepEqual(s.artifacts.get(s.key), s.row);
});

for (const [what, arrange, proofs = 1] of [
  ['no proof', s => { s.prove = async () => null; }],
  ['an answer that is not the proof', s => { s.prove = async () => ({ status: 'absent', reason: 'TEST' }); }],
  ['records that cannot be read', s => { s.prove = async () => { throw new Error('TEST unreadable'); }; }],
  ['a record that changes during the proof', s => { const { prove } = s; s.prove = async () => { change(s, { stage: 'intent' }); return prove(); }; }],
  ['a record that is gone after the proof', s => { const { prove } = s; s.prove = async () => { s.artifacts.delete(s.key); return prove(); }; }],
  ['a clock that is before the deadline after the proof', s => { const { prove } = s; s.prove = async () => { s.now = PAST - 1; return prove(); }; }],
  ['a turn stopped while waiting for the number lock', s => { s.onLock = () => s.stop.abort(); }, 0],
  ['a turn stopped during the proof', s => { const { prove } = s; s.prove = async () => { s.stop.abort(); return prove(); }; }],
  ['a state lock lost while waiting for the number lock', s => { s.onLock = () => { s.owned = false; }; }, 0],
  ['a state lock that was lost during the proof', s => { const { prove } = s; s.prove = async () => { s.owned = false; return prove(); }; }],
  ['a closing mark', s => change(s, { commitmentClose: { hash: 'd'.repeat(64) } }), 0],
  ['an input that does not match its hash', s => change(s, { inputHash: 'd'.repeat(64) }), 0],
  ['a different address in the transaction under its own key', s => {
    const row = structuredClone(s.row), { content } = row.transaction;
    content.data[1].metadata.logicalAddress = finalityCommitmentAddress('01J8N4YV7YVYQ4DB7M8T000702');
    s.artifacts.delete(s.key);
    s.artifacts.set(commitmentKey(content), row);
  }, 0],
  ['a different job in the hashed input', s => {
    const input = structuredClone(s.row.input);
    input.artifact.jobId = '01J8N4YV7YVYQ4DB7M8T000702';
    change(s, { input, inputHash: sha256Hex(canonicalize(input)) });
  }, 0],
  ['a record of another address', s => change(s, { transaction: { content: { ...s.row.transaction.content, network: 'TEST' } } }), 0],
]) test(`${what} keeps an unsigned commitment`, async () => {
  const s = shop();
  arrange(s);
  await s.sweep();
  assert.deepEqual([s.ended(), s.proofs], [undefined, proofs]);
});

test('the seller checks its commitment answer each time it uses the unsigned proof', async () => {
  const s = shop();
  await s.sweep();
  const end = read => expiredAgreement(s.artifactJournal, jobId, read);
  assert.equal(end(() => ({ state: 'pending' })), agreementHash);
  assert.equal(end(() => ({ state: 'completed' })), undefined);
  assert.equal(end(() => { throw new Error('TEST awaiting the journal'); }), undefined);
  assert.equal(end(() => null), undefined);
  assert.equal(end(() => ({ state: 'ended' })), agreementHash);
});

test('the unsigned end waits for readable operations on both commitment routes', async () => {
  const s = shop();
  await s.sweep();
  for (const route of [paths.commitments, paths.commitmentSignature]) {
    const end = read => expiredAgreement(s.artifactJournal, jobId, path => path === route ? read() : { state: 'none' });
    assert.equal(end(() => ({ state: 'completed' })), undefined);
    assert.equal(end(() => { throw new Error('TEST awaiting the journal'); }), undefined);
    assert.equal(end(() => null), undefined);
    assert.equal(end(() => ({ state: 'pending' })), agreementHash);
  }
});

test('an ended unsigned commitment is proven again on every pass and withdrawn when that fails to confirm it', async () => {
  const s = shop();
  await s.sweep();
  await s.sweep();
  assert.deepEqual([s.ended(), s.proofs], [agreementHash, 2]);
  s.prove = async () => null;
  await s.sweep();
  assert.equal(s.ended(), undefined);
});

test('a record of a signing attempt withdraws the end before the next proof answers', async () => {
  const s = shop();
  await s.sweep();
  assert.equal(s.ended(), agreementHash);
  s.source.set(`eb/${'e'.repeat(64)}`, { operationId: s.key, lane, state: 'signed' });
  await s.sweep(true);
  assert.equal(s.ended(), undefined);
});

test('an unreadable approval decision withdraws the unsigned end during review', async () => {
  const s = shop();
  await s.sweep();
  assert.equal(s.ended(), agreementHash);
  s.prove = async () => { throw new SyntaxError('TEST incomplete decision'); };
  await s.sweep();
  assert.equal(s.ended(), undefined);
});

test('a record of the same operation on another lane withdraws the end before the next proof', async () => {
  const s = shop();
  await s.sweep();
  assert.equal(s.ended(), agreementHash);
  s.source.set(`eb/${'f'.repeat(64)}`, { operationId: s.key, lane: 'TEST-other', state: 'signed' });
  await s.sweep(true);
  assert.deepEqual([s.ended(), s.proofs], [undefined, 1]);
});

test('only a sweep with a proof reader takes the number lock for an unsigned end', async () => {
  for (const reader of [false, true]) {
    const s = shop({ reader });
    let locks = 0;
    s.onLock = () => { locks++; };
    if (reader) await markClosedCommitment(s.artifactJournal, s.key);
    else await s.sweep();
    assert.deepEqual([locks, s.proofs, s.ended()], [0, 0, undefined]);
  }
});

for (const name of ['transport', 'artifact']) test(`an unreadable ${name} journal withdraws the unsigned end before review`, async () => {
  const s = shop();
  await s.sweep();
  assert.equal(s.ended(), agreementHash);
  const journal = name === 'transport' ? s.transport.journal : s.artifactJournal;
  journal.entries = async () => { throw new Error('TEST journal unavailable'); };
  if (name === 'transport') await s.sweep(true);
  else await assert.rejects(s.sweep(true), /TEST journal unavailable/);
  assert.deepEqual([s.ended(), s.proofs], [undefined, 1]);
});
