// The seller wallet's payment-evidence journal on its own: what the agent
// relies on from anchorEvidence and reconcilePaymentEvidence (DACS-4 PC-7(b)).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import DatabaseSync from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDeliverableWalletJournal, createPaymentEvidenceWalletJournal } from '../src/index.mjs';
import { verifyDemosSignature } from '../src/dacs/demos-claims.mjs';
import { evidenceResendCheck, isPaymentEvidenceWalletJournalPair } from '../src/dacs/payment-evidence-wallet-journal.mjs';
import { deliverableInput, evidenceInput, keepUncheckedCreate, newWalletChainState, walletChain } from './helpers/payment-evidence-wallet-chain.mjs';
import { SDK_WALLET_ADDRESS, sdkRegeneratesSignedCreate, sdkSignedCreate } from './helpers/payment-evidence-wallet-sdk.mjs';

const CRASH_CHILD = fileURLToPath(new URL('./helpers/payment-evidence-wallet-crash.mjs', import.meta.url));

// A wallet over one account on a chain with the node's nonce rule
// (helpers/payment-evidence-wallet-chain.mjs), signing with the pinned SDK.
// `calls.signed` lists the hash of each signature signCreate answered, in
// order, and `calls.signedContents` its signed content. `file: true` keeps the
// chain in a file; `reload()` reads it again after another process changed it.
// A fault that is a function runs when that wallet call is made, before it answers.
function wallet(t, { file = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wallet-journal-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const chainFile = file ? join(dir, 'chain.json') : null;
  if (chainFile) writeFileSync(chainFile, JSON.stringify(newWalletChainState()));
  let node = walletChain({ file: chainFile });
  const reload = () => { node = walletChain({ file: chainFile }); return node; };
  const path = join(dir, 'journal.sqlite'), calls = { sign: 0, signed: [], signedContents: [], broadcast: [], reads: [], networkInfo: 0 }, faults = { sign: [], broadcast: [], nonce: [], state: [], networkInfo: [] };
  // The node's getNetworkInfo answer, which a test may change; the signature-domain fork starts inactive.
  const network = { answer: { forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } } };
  // The hashes the chain proves can never be executed while their number is unused.
  const over = new Set(), proofs = new Map();
  const input = (extra = {}) => evidenceInput(node.claim, extra);
  const open = (extra = {}) => createPaymentEvidenceWalletJournal({ path, readTimeoutMs: 200,
    signCreate: async (asked) => {
      calls.sign++;
      const fault = faults.sign.shift();
      if (typeof fault === 'function') fault();
      if (fault === 'throw') throw new Error('TEST wallet failed before signing');
      if (fault === 'malformed') return { signedTransaction: '', txHash: 'not-a-hash' };
      if (fault === 'no-nonce') { const { nonce: _nonce, ...answer } = await node.signCreate(asked); return answer; }
      const answer = await node.signCreate(asked, fault === 'stale-nonce' ? { nonce: 1 } : typeof fault === 'object' ? fault : {});
      calls.signed.push(answer.txHash);
      calls.signedContents.push(JSON.parse(answer.signedTransaction).content);
      return answer;
    },
    broadcast: async ({ signedTransaction, txHash: hash }) => {
      calls.broadcast.push(signedTransaction);
      const fault = faults.broadcast.shift();
      if (typeof fault === 'function') fault();
      if (fault === 'throw') throw new Error('TEST node unreachable');
      if (fault !== 'drop') node.land(hash);
    },
    readAccountNonce: async () => {
      calls.reads.push('nonce');
      const fault = faults.nonce.shift();
      if (typeof fault === 'function') fault();
      if (fault === 'throw') throw new Error('TEST nonce read failed');
      if (fault === 'hang') return new Promise(() => {});
      if (fault === 'malformed') return '7';
      return { nonce: node.accountNonce(), blockHeight: node.accountNonce() };
    },
    readTransactionState: async ({ txHash: hash }) => {
      calls.reads.push('state');
      const fault = faults.state.shift();
      if (typeof fault === 'function') fault();
      if (fault === 'throw') throw new Error('TEST state read failed');
      if (fault === 'malformed') return 'unknown';
      if (over.has(hash)) return { state: 'never-executed', numberUsedBy: null, sameLogicalAddress: false,
        ...(proofs.has(hash) ? { proof: proofs.get(hash) } : {}) };
      return { state: node.transactionState(hash), checkedThroughBlock: node.accountNonce() };
    },
    readNetworkInfo: async () => {
      calls.networkInfo++;
      const fault = faults.networkInfo.shift();
      if (fault === 'throw') throw new Error('TEST network info read failed');
      if (fault === 'hang') return new Promise(() => {});
      return network.answer;
    }, ...extra });
  return { dir, path, chainFile, calls, faults, network, over, proofs, get chain() { return node.chain; }, other: () => node.other(), reload, open, input };
}

test('an address is signed once: the kept signed CREATE is broadcast again as the same bytes, also after the journal is reopened', async (t) => {
  const w = wallet(t);
  let journal = w.open();
  assert.deepEqual(await journal.reconcilePaymentEvidence(w.input()), { status: 'unsigned', reason: 'the wallet journal keeps no live signed CREATE for this address' });
  w.faults.broadcast.push('throw');
  await assert.rejects(journal.anchorEvidence(w.input()), /TEST node unreachable/, 'a broadcast that fails after signing throws');
  journal.close();
  journal = w.open();
  t.after(() => journal.close());
  const [first] = w.calls.signed;
  assert.deepEqual(await journal.reconcilePaymentEvidence(w.input()), { status: 'rebroadcast', txHash: first }, 'signed and kept, nonce not overtaken: broadcast again, never unsigned');
  assert.deepEqual(await journal.anchorEvidence(w.input()), { status: 'applied', txHash: first }, 'a second anchor reports the retained applied CREATE');
  const applied = await journal.reconcilePaymentEvidence(w.input());
  assert.deepEqual([applied.status, applied.txHash], ['applied', first], 'applied transactions stay live without another broadcast');
  assert.equal(w.calls.sign, 1, 'signed once');
  assert.equal(new Set(w.calls.broadcast).size, 1, 'every broadcast is the same signed bytes');
});

// A lost or replaced journal file keeps nothing of an anchor the earlier one
// sent: it never answers `unsigned` about an attempt whose transaction it
// did not keep. Its id is its file's; the live CREATE's projection reads back.
test('a journal asked about a transaction it never kept refuses; its id and the live projection belong to its file', async (t) => {
  const w = wallet(t);
  let journal = w.open();
  const id = journal.journalId;
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(await journal.readSignedProjection(w.input()), null, 'nothing kept, nothing to read');
  const { txHash } = await journal.anchorEvidence(w.input());
  const projection = await journal.readSignedProjection(w.input());
  assert.equal(projection.hash, txHash, 'the live kept CREATE');
  assert.equal(JSON.stringify(projection), w.calls.broadcast.at(-1), 'exactly the bytes broadcast');
  assert.deepEqual(await journal.reconcilePaymentEvidence({ ...w.input(), attempt: { outcome: 'sent', answer: { status: 'submitted', txHash } } }), { status: 'applied', txHash }, 'its own applied attempt is answered');
  journal.close();
  journal = w.open();
  assert.equal(journal.journalId, id, 'the same file is the same journal');
  journal.close();
  rmSync(w.path);
  journal = w.open();
  t.after(() => journal.close());
  assert.notEqual(journal.journalId, id, 'a new file is another journal');
  await assert.rejects(journal.reconcilePaymentEvidence({ ...w.input(), attempt: { outcome: 'sent', answer: { status: 'submitted', txHash } } }), { code: 'wallet_journal_unknown_attempt' });
  assert.deepEqual(await journal.reconcilePaymentEvidence(w.input()), { status: 'unsigned', reason: 'the wallet journal keeps no live signed CREATE for this address' }, 'asked about no attempt, it holds nothing');
  assert.equal(w.calls.sign, 1, 'nothing signed anew');
});

test('nothing signed is unsigned: a throw before signing or a signature that is not one keeps nothing, so the evidence can be anchored again', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  w.faults.sign.push('throw', 'malformed', 'no-nonce');
  await assert.rejects(journal.anchorEvidence(w.input()), /TEST wallet failed before signing/);
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_sign_invalid' });
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_sign_invalid' }, 'a signature without its nonce is not kept');
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'unsigned');
  assert.deepEqual(w.calls.broadcast, [], 'nothing was broadcast');
  assert.deepEqual(await journal.anchorEvidence(w.input()), { status: 'submitted', txHash: w.calls.signed.at(-1) });
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'applied');
});

// The fate of a kept CREATE is read by its hash and its nonce, so a wallet
// whose answer names another hash or nonce than its signed bytes, or whose
// bytes are not this evidence's CREATE signed by the writer, would let the
// journal supersede a transaction that can still land and sign the evidence
// twice. Such an answer is refused before anything is kept or broadcast.
test('a signCreate answer that is not the signed CREATE it names is refused: nothing is kept or broadcast, and the evidence is still unsigned', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  for (const [label, change, message] of [['a txHash the bytes do not hash to', { txHash: 'a7'.repeat(32) }, /does not hash to its txHash/],
    ['a nonce the bytes do not carry', { claimedNonce: 9 }, /carries another nonce/], ['other evidence', { artifact: { TEST: 'other evidence' } }, /not this evidence's storage CREATE/],
    ['another writer\'s address', { edit: (content) => { content.from = content.from_ed25519_address = `0x${'b8'.repeat(32)}`; } }, /not signed by the writer/],
    ['a signature that does not verify', { signature: `0x${'00'.repeat(64)}` }, /not signed by the writer/]]) {
    w.faults.sign.push(change);
    await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_sign_invalid', message }, label);
    assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'unsigned', `${label}: nothing is kept`);
  }
  assert.deepEqual(w.calls.broadcast, [], 'nothing was broadcast');
  const db = new DatabaseSync(w.path, { readonly: true });
  try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM evidence_creates').get().n, 0); } finally { db.close(); }
  assert.equal((await journal.anchorEvidence(w.input())).status, 'submitted', 'a true signature is kept and sent');
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'applied');
});

const CHAIN_BOUND = (chainId) => (hash) => `demos-tx:v1:${chainId}:${hash}`;
const activeFork = (chainId, activationHeight = 0) => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } }, chainId });

test('a CREATE the node already executed stays applied after the fork activates, and a superseded one does not block a new signature', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  const { txHash } = await journal.anchorEvidence(w.input());
  w.network.answer = activeFork(7, 100);
  assert.deepEqual(await journal.reconcilePaymentEvidence(w.input()), { status: 'applied', txHash }, 'reconcile');
  assert.deepEqual(await journal.anchorEvidence(w.input()), { status: 'applied', txHash }, 'anchor');
  assert.deepEqual(await journal.ensureEvidence({ ...w.input(), expectedJournalId: journal.journalId }), { status: 'applied', txHash }, 'ensure');
  assert.equal(w.calls.sign, 1, 'nothing was signed again');
  assert.equal(w.calls.broadcast.length, 1, 'nothing was broadcast again');

  const v = wallet(t), other = v.open();
  t.after(() => other.close());
  v.faults.broadcast.push('drop');
  const first = (await other.anchorEvidence(v.input())).txHash;
  v.other();
  v.over.add(first);
  v.network.answer = activeFork(7, 100);
  v.faults.sign.push({ signedOver: CHAIN_BOUND('7') });
  assert.equal((await other.reconcilePaymentEvidence(v.input())).status, 'unsigned', 'the CREATE proven over is superseded');
  const second = (await other.anchorEvidence(v.input())).txHash;
  assert.notEqual(second, first, 'signed anew under the active fork');
  assert.equal(v.calls.sign, 2);
});

test('a kept CREATE that may still be sent is refused for the other domain, and an unread fate does not excuse it', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  w.faults.broadcast.push('drop');
  await journal.anchorEvidence(w.input());
  w.network.answer = activeFork(7, 100);
  w.faults.state.push('throw');
  await assert.rejects(journal.reconcilePaymentEvidence(w.input()), { code: 'wallet_journal_conflict' });
  assert.equal(w.calls.broadcast.length, 1, 'the kept bytes were not sent again');
});

test('a CREATE signed over the bare hash is kept while the node signature-domain fork is inactive', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  assert.equal((await journal.anchorEvidence(w.input())).status, 'submitted');
});

test('a CREATE signed over the domain-separated message is kept once the node signature-domain fork is active', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  w.network.answer = activeFork(7);
  w.faults.sign.push({ signedOver: CHAIN_BOUND('7') });
  assert.equal((await journal.anchorEvidence(w.input())).status, 'submitted');
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'applied');
});

test('a CREATE signed over the bare hash is refused once the fork is active, and a domain-separated one while it is inactive', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  w.network.answer = activeFork(7);
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_sign_invalid', message: /not signed by the writer/ }, 'the bare hash under an active fork');
  w.network.answer = { forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } };
  w.faults.sign.push({ signedOver: CHAIN_BOUND('7') });
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_sign_invalid', message: /not signed by the writer/ }, 'the chain-bound message under an inactive fork');
  assert.deepEqual(w.calls.broadcast, [], 'nothing was broadcast');
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'unsigned', 'nothing was kept');
});

test('a kept CREATE signed over the bare hash is refused, and not broadcast again, once the fork is active and nothing proves its fate', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  w.faults.broadcast.push('throw');
  await assert.rejects(journal.anchorEvidence(w.input()), /TEST node unreachable/);
  w.network.answer = activeFork(7, 100);
  await assert.rejects(journal.reconcilePaymentEvidence(w.input()), { code: 'wallet_journal_conflict' }, 'the index reaches block 0, the fork begins at block 100');
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_journal_conflict' });
  const pending = w.open({ readTransactionState: async () => 'pending' });
  t.after(() => pending.close());
  w.network.answer = activeFork(7, 1);
  await assert.rejects(pending.reconcilePaymentEvidence(w.input()), { code: 'wallet_journal_conflict' }, 'a CREATE the node still holds may be executed');
  assert.equal(w.calls.broadcast.length, 1, 'the kept bytes were not sent again');
  assert.equal(w.calls.sign, 1, 'nothing was signed again');
});

// The change of the form ends nothing: a bare-hash CREATE the node dropped or still holds as pending stays held however far
// a fenced answer reaches past the block the fork begins at, and only the chain's proof that it can never be executed frees it.
for (const held of ['absent', 'pending']) {
  test(`a bare-hash CREATE the node ${held === 'absent' ? 'never had' : 'holds as pending'} is refused, and kept, however far past the fork's activation height a fenced answer reaches`, async (t) => {
    const w = wallet(t), journal = w.open();
    t.after(() => journal.close());
    w.faults.broadcast.push('drop');
    const first = (await journal.anchorEvidence(w.input())).txHash;
    if (held === 'pending') w.chain.pending.push(first);
    const proof = (nonce, blockHeight, checkedThroughBlock) => w.open({ readAccountNonce: async () => ({ nonce, blockHeight }), readTransactionState: async () => ({ state: held, checkedThroughBlock }) });
    const refused = async (label, handle) => {
      t.after(() => handle.close());
      for (const ask of [handle.reconcilePaymentEvidence, handle.anchorEvidence]) await assert.rejects(ask(w.input()), { code: 'wallet_journal_conflict' }, label);
    };
    w.network.answer = activeFork(7, 5);
    await refused('the answer stops one block before the activation height', proof(0, 4, 4));
    await refused('the answer stops short of the nonce snapshot', proof(0, 9, 5));
    // A nonce the account reached proves nothing either: the CREATE stays live, so its nonce is never given to a new signature.
    await refused('the nonce was reached', proof(1, 55, 55));
    await refused('the answer reaches the activation height', proof(0, 5, 5));
    await refused('the answer stops one block before the last block of the activation window', proof(0, 54, 54));
    await refused('the answer reaches the last block of the activation window', proof(0, 55, 55));
    await refused('the answer reaches far past the activation height', proof(0, 500, 500));
    assert.equal(w.calls.sign, 1, 'nothing was signed again');
    assert.equal(w.calls.broadcast.length, 1, 'the kept bytes were not sent again');
    w.over.add(first);
    assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'unsigned', 'the chain proves that it can never be executed');
  });
}

// The fork activates while a CREATE signed over the bare hash was not executed, whether the node dropped it or still holds it
// as pending. It stays held, and is replaced in the new form once the chain proves that it can never be executed. Each route
// that reads the kept CREATE is covered.
for (const [route, run] of [
  ['reconcile, then anchor', async (journal, w) => { assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'unsigned'); return journal.anchorEvidence(w.input()); }],
  ['anchor', (journal, w) => journal.anchorEvidence(w.input())],
  ['ensure', (journal, w) => journal.ensureEvidence({ ...w.input(), expectedJournalId: journal.journalId })],
]) for (const held of ['absent', 'pending']) {
  test(`a bare-hash CREATE the node ${held === 'absent' ? 'never had' : 'still holds as pending'} is held once the fork activates, and replaced at its own nonce on the chain's proof: ${route}`, async (t) => {
    const w = wallet(t), journal = w.open();
    t.after(() => journal.close());
    w.faults.broadcast.push('drop');
    const first = (await journal.anchorEvidence(w.input())).txHash;
    if (held === 'pending') w.chain.pending.push(first);
    w.network.answer = activeFork(7);
    await assert.rejects(run(journal, w), { code: 'wallet_journal_conflict', message: /earlier signature form; it stays held until the chain proves/ });
    assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [1, 1], 'nothing was signed or sent while it is held');
    w.over.add(first);
    w.faults.sign.push({ nonce: 1, signedOver: CHAIN_BOUND('7') });
    const { status, txHash } = await run(journal, w);
    assert.equal(status, 'submitted');
    assert.notEqual(txHash, first, 'signed anew over the chain-bound message');
    assert.deepEqual(w.calls.signedContents.map((content) => content.nonce), [1, 1], 'the freed nonce was taken');
    assert.equal(w.calls.broadcast.length, 2, 'the bare-hash bytes were never sent again');
    assert.deepEqual(await journal.reconcilePaymentEvidence(w.input()), { status: 'applied', txHash });
    assert.equal((await journal.readSignedProjection(w.input())).hash, txHash);
  });
}

test('a replaced bare-hash CREATE keeps its record, and a failed or restarted retry can still take its nonce', async (t) => {
  const w = wallet(t);
  let journal = w.open();
  w.faults.broadcast.push('drop');
  const first = (await journal.anchorEvidence(w.input())).txHash;
  w.network.answer = activeFork(7);
  w.over.add(first);
  const answer = await journal.reconcilePaymentEvidence(w.input());
  assert.deepEqual([answer.status, answer.txHash], ['unsigned', first]);
  assert.match(answer.reason, /can never be executed/);
  w.faults.sign.push('throw');
  await assert.rejects(journal.anchorEvidence(w.input()), /TEST wallet failed before signing/);
  journal.close();
  journal = w.open();
  t.after(() => journal.close());
  w.faults.sign.push({ nonce: 1, signedOver: CHAIN_BOUND('7') });
  const { status, txHash } = await journal.anchorEvidence(w.input());
  assert.equal(status, 'submitted');
  assert.notEqual(txHash, first);
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'applied');
});

test('a replacement signed over the bare hash again is refused once the fork is active, and nothing is kept for it', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  w.faults.broadcast.push('drop');
  w.over.add((await journal.anchorEvidence(w.input())).txHash);
  w.network.answer = activeFork(7);
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'unsigned');
  w.faults.sign.push({ nonce: 1 });
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_sign_invalid', message: /not signed by the writer/ });
  assert.equal(await journal.readSignedProjection(w.input()), null, 'no live CREATE was kept');
  assert.equal(w.calls.broadcast.length, 1);
});

test('a journal reads the node network answer for each call and keeps the cause of a failed read', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  w.faults.networkInfo.push('throw');
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_signature_domain_unreadable', message: /TEST network info read failed/ });
  w.faults.networkInfo.push('hang');
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_signature_domain_unreadable', message: /timed out/ });
  for (const answer of [null, { forks: {} }, activeFork(null), activeFork(-1), activeFork('7'), activeFork(7, null), activeFork(7, -1), activeFork(7, '0')]) {
    w.network.answer = answer;
    await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_signature_domain_unreadable', message: /getNetworkInfo/ }, JSON.stringify(answer));
  }
  assert.equal(w.calls.sign, 0, 'nothing was signed');
  assert.deepEqual(w.calls.broadcast, [], 'nothing was broadcast');
  w.network.answer = { forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } };
  assert.equal((await journal.anchorEvidence(w.input())).status, 'submitted', 'the next call reads the node again');
  assert.equal(w.calls.networkInfo, 11);
});

test('a kept CREATE is not reconciled or broadcast again while the node network answer is unreadable', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  w.faults.broadcast.push('throw');
  await assert.rejects(journal.anchorEvidence(w.input()), /TEST node unreachable/);
  w.faults.networkInfo.push('throw');
  await assert.rejects(journal.reconcilePaymentEvidence(w.input()), { code: 'wallet_signature_domain_unreadable' });
  assert.equal(w.calls.broadcast.length, 1, 'the kept bytes were not sent again');
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'rebroadcast', 'a readable answer lets the same bytes go out again');
});

test('a kept CREATE signed over the domain-separated message is still the same evidence when the journal is reopened', async (t) => {
  const w = wallet(t);
  w.network.answer = activeFork(7);
  let journal = w.open();
  w.faults.sign.push({ signedOver: CHAIN_BOUND('7') });
  w.faults.broadcast.push('throw');
  await assert.rejects(journal.anchorEvidence(w.input()), /TEST node unreachable/);
  journal.close();
  journal = w.open();
  t.after(() => journal.close());
  const [first] = w.calls.signed;
  assert.deepEqual(await journal.anchorEvidence(w.input()), { status: 'submitted', txHash: first }, 'the kept bytes are sent again, not refused as other evidence');
  assert.equal(w.calls.sign, 1, 'signed once');
});

test('a CREATE signed over any other message than the one the node fork selects is refused', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  w.network.answer = activeFork(7);
  const other = 'ab'.repeat(32);
  for (const [label, signedOver] of [['another chain id', CHAIN_BOUND('8')], ['another version', (hash) => `demos-tx:v2:7:${hash}`], ['another prefix', (hash) => `demos-evm:v1:7:${hash}`],
    ['no chain id', (hash) => `demos-tx:v1::${hash}`], ['two chain id fields', (hash) => `demos-tx:v1:7:7:${hash}`], ['a leading-zero chain id', CHAIN_BOUND('07')],
    ['a leading byte', (hash) => ` ${hash}`], ['a trailing byte', (hash) => `${hash}\n`], ['another hash', () => CHAIN_BOUND('7')(other)], ['upper-case hex', (hash) => hash.toUpperCase()]]) {
    w.faults.sign.push({ signedOver });
    await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_sign_invalid', message: /not signed by the writer/ }, label);
    assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'unsigned', `${label}: nothing is kept`);
  }
  assert.deepEqual(w.calls.broadcast, [], 'nothing was broadcast');
});

test('a journal made with a caller-supplied signature chain id is refused', async (t) => {
  const w = wallet(t);
  for (const signatureChainId of ['7', '', 7, null]) {
    assert.throws(() => w.open({ signatureChainId }), { name: 'TypeError', message: /getNetworkInfo/ }, String(signatureChainId));
  }
});

test('a journal made with a network info reader that is not a function is refused', async (t) => {
  const w = wallet(t);
  for (const readNetworkInfo of [null, 'node', {}]) {
    assert.throws(() => w.open({ readNetworkInfo }), { name: 'TypeError', message: /readNetworkInfo/ }, String(readNetworkInfo));
  }
});

test('a journal made without a network info reader keeps only a CREATE signed over the bare hash', async (t) => {
  const w = wallet(t), journal = w.open({ readNetworkInfo: undefined });
  t.after(() => journal.close());
  w.faults.sign.push({ signedOver: CHAIN_BOUND('7') });
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_sign_invalid', message: /not signed by the writer/ }, 'the chain-bound message');
  assert.deepEqual(w.calls.broadcast, [], 'nothing was broadcast');
  assert.equal((await journal.anchorEvidence(w.input())).status, 'submitted', 'the bare hash');
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'applied');
  assert.equal(w.calls.networkInfo, 0, 'no network answer was asked for');
});

// The kept bytes must be a CREATE the node can execute and the SR-2 readback
// (demos-sr2-adapter.mjs authenticate) can read back as this evidence: exactly
// the signed projection (node 61b8e75 validateTransaction refuses a truthy
// top-level `status`, which the signature does not cover), at the storage
// address the writer, the program name and the nonce derive, from the writer on
// both sender fields, with the readback's salt, encoding and metadata, and the
// SDK's signature encoding. Kept otherwise, the CREATE could never land or read
// back, and while its nonce is not overtaken it would never be superseded.
test('a signed CREATE the node or the readback would refuse is not kept: exact projection, derived address, both senders, salt, encoding, metadata and signature encoding', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  const meta = (key, value) => ({ edit: (content) => { content.data[1].metadata[key] = value; } });
  const NOT_EVIDENCE = /not this evidence's storage CREATE/, NOT_AT = /not at the storage address/, PROJECTION = /not exactly the signed projection/, NOT_SIGNED = /not signed by the writer/;
  for (const [label, change, message] of [
    ['a truthy top-level status', { wrap: (signed) => ({ ...signed, status: 'confirmed' }) }, PROJECTION],
    ['an empty top-level status', { wrap: (signed) => ({ ...signed, status: '' }) }, PROJECTION],
    ['another top-level member', { wrap: (signed) => ({ ...signed, blockNumber: 7 }) }, PROJECTION],
    ['another signature member', { wrap: (signed) => ({ ...signed, signature: { ...signed.signature, publicKey: 'TEST' } }) }, PROJECTION],
    ['another destination', { edit: (content) => { content.to = `stor-${'c4'.repeat(20)}`; } }, NOT_AT],
    ['another storage address in the operation', { edit: (content) => { content.data[1].storageAddress = `stor-${'c4'.repeat(20)}`; } }, NOT_AT],
    ['a nonce edited after the address was derived', { nonce: 40, edit: (content) => { content.nonce = 41; } }, NOT_AT],
    ['another from_ed25519_address', { edit: (content) => { content.from_ed25519_address = `0x${'b8'.repeat(32)}`; } }, NOT_SIGNED],
    ['no from_ed25519_address', { edit: (content) => { delete content.from_ed25519_address; } }, NOT_SIGNED],
    ['a salt', { edit: (content) => { content.data[1].salt = 'TEST'; } }, NOT_EVIDENCE],
    ['another encoding', { edit: (content) => { content.data[1].encoding = 'raw'; } }, NOT_EVIDENCE],
    ['another artifact kind', meta('artifactKind', 'Deliverable'), NOT_EVIDENCE],
    ['another content hash', meta('contentHash', 'f2'.repeat(32)), NOT_EVIDENCE],
    ['another envelope hash', meta('envelopeHash', 'f3'.repeat(32)), NOT_EVIDENCE],
    ['no metadata', { edit: (content) => { delete content.data[1].metadata; } }, /is not a signed Demos transaction/],
    ['a base64url signature', { wrap: (signed) => ({ ...signed, signature: { type: 'ed25519', data: Buffer.from(signed.signature.data.slice(2), 'hex').toString('base64url') } }) }, NOT_SIGNED],
    ['an upper-case hex signature', { wrap: (signed) => ({ ...signed, signature: { type: 'ed25519', data: `0x${signed.signature.data.slice(2).toUpperCase()}` } }) }, NOT_SIGNED]]) {
    w.faults.sign.push(change);
    await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_sign_invalid', message }, label);
    assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'unsigned', `${label}: nothing is kept`);
  }
  assert.deepEqual(w.calls.broadcast, [], 'nothing was broadcast');
  assert.equal((await journal.anchorEvidence(w.input())).status, 'submitted', 'the exact projection at the derived address is kept and sent');
  assert.equal(w.calls.broadcast.length, 1);
});

// What the pinned SDK's Demos.sign really signs for the evidence CREATE: before
// and after the node's denomination fork (number or string amount, fees and
// balance edits), with the node's fee or the SDK's own, for a storage fee of one
// and of two 10240-byte chunks, and with the SR-2 source binding the signer adds
// before signing. Each whose whole debit is at most the 50 DEM ceiling per write
// is kept and sent as signed, and the SDK regenerates its edits and bytes (the
// node's check): the journal compares only the ceiling with the node's fee, so
// up to it the journal refuses none the node takes, and one unit above it the
// journal refuses a CREATE the node would take.
// A whole debit of exactly 50 DEM: the fees plus 1 DEM of gas and 1 DEM of storage fee per chunk.
const NODE_FEE = { networkFee: 2, rpcFee: 3 }, TWO_CHUNK_ARTIFACT = { artifact: { TEST: 'e'.repeat(12_000) } };
const CEILING_FEE = { networkFee: 18, rpcFee: 30 }, TWO_CHUNK_CEILING_FEE = { networkFee: 17, rpcFee: 30 };
for (const [label, sign, extra] of [
  ['before the denomination fork, with the SDK fee', {}],
  ['before the denomination fork, with the node fee', { nodeFee: NODE_FEE }],
  ['after the denomination fork, with the SDK fee', { postFork: true }],
  ['after the denomination fork, with the node fee', { postFork: true, nodeFee: NODE_FEE }],
  ['for a two-chunk artifact before the denomination fork', {}, TWO_CHUNK_ARTIFACT],
  ['for a two-chunk artifact after the denomination fork', { postFork: true, nodeFee: NODE_FEE }, TWO_CHUNK_ARTIFACT],
  ['with the SR-2 source binding', { nodeFee: NODE_FEE, prepare: (content) => {
    Object.assign(content, { network: 'TEST-network', chainIdentity: 'TEST-chain' }); content.data[1].metadata.networkBinding = { network: 'TEST-network' };
  } }],
  ['before the denomination fork, with a whole debit exactly at the ceiling', { nodeFee: CEILING_FEE }],
  ['after the denomination fork, with a whole debit exactly at the ceiling', { postFork: true, nodeFee: CEILING_FEE }],
  ['for a two-chunk artifact before the denomination fork, with a whole debit exactly at the ceiling', { nodeFee: TWO_CHUNK_CEILING_FEE }, TWO_CHUNK_ARTIFACT],
  ['for a two-chunk artifact after the denomination fork, with a whole debit exactly at the ceiling', { postFork: true, nodeFee: TWO_CHUNK_CEILING_FEE }, TWO_CHUNK_ARTIFACT],
]) test(`the CREATE the SDK signs ${label} is kept and sent as signed`, async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  w.faults.sign.push(sign);
  const { status, txHash } = await journal.anchorEvidence(w.input(extra));
  assert.equal(status, 'submitted');
  const kept = await journal.readSignedProjection(w.input(extra));
  assert.equal(JSON.stringify(kept), w.calls.broadcast[0], 'the exact signed projection is broadcast');
  assert.equal(kept.content.reference_block, 1, 'the signed projection keeps the SDK reference height');
  assert.equal(kept.content.amount, sign.postFork ? '0' : 0);
  assert.equal(await sdkRegeneratesSignedCreate(kept.content), true, 'the SDK regenerates its edits and bytes');
  assert.equal((await journal.reconcilePaymentEvidence(w.input(extra))).txHash, txHash);
  assert.equal(w.calls.sign, 1);
});
// One unit above the ceiling: a whole DEM before the fork (its fees are whole-DEM numbers), one OS after it.
const oneOsMore = (content) => { content.transaction_fee.rpc_fee = String(BigInt(content.transaction_fee.rpc_fee) + 1n); };
for (const [label, sign, debitOs, extra] of [
  ['before the denomination fork, with a whole debit one DEM above the ceiling', { nodeFee: { ...CEILING_FEE, rpcFee: 31 } }, '51000000000'],
  ['after the denomination fork, with a whole debit one OS above the ceiling', { postFork: true, nodeFee: CEILING_FEE, edit: oneOsMore }, '50000000001'],
  ['for a two-chunk artifact before the denomination fork, with a whole debit one DEM above the ceiling', { nodeFee: { ...TWO_CHUNK_CEILING_FEE, rpcFee: 31 } }, '51000000000', TWO_CHUNK_ARTIFACT],
  ['for a two-chunk artifact after the denomination fork, with a whole debit one OS above the ceiling', { postFork: true, nodeFee: TWO_CHUNK_CEILING_FEE, edit: oneOsMore }, '50000000001', TWO_CHUNK_ARTIFACT],
]) test(`the CREATE the SDK signs ${label} is refused before retention and never broadcast`, async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  w.faults.sign.push(sign);
  await assert.rejects(journal.anchorEvidence(w.input(extra)), { code: 'wallet_sign_invalid', message: new RegExp(`a debit of ${debitOs} OS \\(fee, storage fee and gas\\), above the 50 DEM ceiling per write`) });
  assert.equal(await sdkRegeneratesSignedCreate(w.calls.signedContents[0]), true, 'the node would take it');
  assert.equal(await journal.readSignedProjection(w.input(extra)), null, 'nothing is kept');
  assert.equal(w.calls.broadcast.length, 0, 'nothing is broadcast');
  assert.equal((await journal.reconcilePaymentEvidence(w.input(extra))).status, 'unsigned');
});
// A fee the journal cannot sum exactly is refused, never skipped. After the fork
// only canonical OS strings are taken (see hostileCreateEdits).
for (const [label, networkFee] of [['a fractional DEM number', 2.5], ['a DEM number above the safe integers', 2 ** 53]]) {
  test(`a node fee of ${label} before the denomination fork cannot be summed exactly and is refused before retention`, async (t) => {
    const w = wallet(t), journal = w.open();
    t.after(() => journal.close());
    w.faults.sign.push({ nodeFee: { networkFee, rpcFee: 0 } });
    await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_sign_invalid', message: /a fee that cannot be summed exactly/ });
    assert.equal(await journal.readSignedProjection(w.input()), null);
    assert.equal(w.calls.broadcast.length, 0);
  });
}

test('the pair check names only one journal\'s own anchorEvidence and reconcilePaymentEvidence', async (t) => {
  const a = wallet(t).open(), b = wallet(t).open();
  t.after(() => { a.close(); b.close(); });
  assert.equal(isPaymentEvidenceWalletJournalPair(a.anchorEvidence, a.reconcilePaymentEvidence), true);
  for (const [label, anchor, reconcile] of [['two journals', a.anchorEvidence, b.reconcilePaymentEvidence], ['swapped', a.reconcilePaymentEvidence, a.anchorEvidence],
    ['a wrapper', (input) => a.anchorEvidence(input), a.reconcilePaymentEvidence], ['scripted', async () => ({ status: 'refused' }), async () => ({ status: 'unsigned' })], ['none', undefined, undefined]]) {
    assert.equal(isPaymentEvidenceWalletJournalPair(anchor, reconcile), false, label);
  }
});

// A replacement requires the proof of the kept CREATE, also after reopening the journal.
test('a dropped CREATE ends on its own proof: unsigned, then signed anew once and applied, also after the journal is reopened', async (t) => {
  for (const reopen of [false, true]) {
    const w = wallet(t);
    let journal = w.open();
    w.faults.broadcast.push('drop');
    const first = (await journal.anchorEvidence(w.input())).txHash;
    assert.equal(first, w.calls.signed[0]);
    assert.equal(w.chain.applied.length, 0, 'the node never applied it');
    w.other();
    assert.equal(w.chain.accountNonce, 2, 'another write of the wallet landed above the kept nonce');
    if (reopen) { journal.close(); journal = w.open(); }
    const held = { code: 'wallet_journal_conflict', message: new RegExp(`the kept signed CREATE ${first} stays held, nothing is signed again: its account number 1 is used`) };
    for (const ask of [journal.reconcilePaymentEvidence, journal.anchorEvidence]) await assert.rejects(ask(w.input()), held);
    assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [1, 1], 'nothing is signed or sent while it is held');
    assert.deepEqual(w.calls.reads, ['nonce', 'state', 'nonce', 'state'], 'the account nonce is read before the transaction state');
    w.over.add(first);
    const before = w.calls.reads.length;
    const answer = await journal.reconcilePaymentEvidence(w.input());
    assert.deepEqual(w.calls.reads.slice(before), ['nonce', 'state'], 'the account nonce is read before the transaction state');
    assert.equal(answer.status, 'unsigned', JSON.stringify(answer));
    assert.equal(answer.txHash, first, 'it names the superseded CREATE');
    assert.match(answer.reason, /can never be executed/);
    journal.close(); journal = w.open();
    // The agent still holds the earlier attempt: its checkpoint was lost.
    const replay = await journal.reconcilePaymentEvidence({ ...w.input(), attempt: { answer: { txHash: first } } });
    assert.equal(replay.status, 'unsigned', 'superseded stays superseded');
    assert.equal(replay.txHash, first, 'the durable answer still names the transaction the agent must release');
    if (reopen) { journal.close(); journal = w.open(); }
    const second = (await journal.anchorEvidence(w.input())).txHash;
    assert.equal(second, w.calls.signed[1], 'signed anew');
    assert.ok(w.chain.applied.includes(second), 'the new signature lands');
    assert.deepEqual(await journal.reconcilePaymentEvidence(w.input()), { status: 'applied', txHash: second }, 'the applied CREATE is live, never superseded');
    assert.deepEqual(await journal.anchorEvidence(w.input()), { status: 'applied', txHash: second }, 'and is not signed or broadcast again');
    assert.equal(w.calls.sign, 2, 'signed once more, once');
    const db = new DatabaseSync(w.path), rows = db.prepare('SELECT tx_hash, nonce, superseded_at IS NOT NULL AS superseded FROM evidence_creates ORDER BY nonce').all().map((row) => ({ ...row }));
    db.close();
    assert.deepEqual(rows, [{ tx_hash: first, nonce: 1, superseded: 1 }, { tx_hash: second, nonce: 3, superseded: 0 }], 'the dead row is kept, marked superseded');
    journal.close();
  }
});

test('a kept CREATE that can still land, is pending, or cannot be read is never superseded: the same bytes stay live', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  w.faults.broadcast.push('drop');
  const kept = (await journal.anchorEvidence(w.input())).txHash;
  const expectLive = async (label) => {
    const answer = await journal.reconcilePaymentEvidence(w.input());
    assert.equal(answer.status === 'rebroadcast' || answer.status === 'pending', true, `${label}: ${JSON.stringify(answer)}`);
    assert.equal(answer.txHash, kept, label);
    return answer;
  };
  // Nonce not overtaken: absence cannot supersede a CREATE that can still land.
  w.faults.broadcast.push('drop');
  await expectLive('account nonce below the kept nonce');
  assert.deepEqual(w.calls.reads, ['nonce', 'state']);
  w.other();
  w.chain.pending.push(kept);
  w.faults.broadcast.push('drop');
  await expectLive('pending in the mempool');
  w.chain.pending.length = 0;
  for (const [label, fault] of [['nonce read throws', ['nonce', 'throw']], ['nonce read never answers', ['nonce', 'hang']], ['nonce read answers no integer', ['nonce', 'malformed']],
    ['state read throws', ['state', 'throw']], ['state read answers another state', ['state', 'malformed']]]) {
    w.faults[fault[0]].push(fault[1]);
    w.faults.broadcast.push('drop');
    const answer = await expectLive(label);
    assert.match(answer.reason, /could not be read/, `${label}: the read's cause is kept`);
  }
  assert.equal(w.calls.sign, 1, 'never signed anew');
  assert.equal(new Set(w.calls.broadcast).size, 1);
  await assert.rejects(journal.reconcilePaymentEvidence(w.input()), { code: 'wallet_journal_conflict', message: /stays held/ }, 'once every read answers, it is held and not sent');
  assert.deepEqual([w.calls.sign, (await journal.readSignedProjection(w.input())).hash], [1, kept]);
  w.over.add(kept);
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'unsigned', 'the CREATE the chain proves over is superseded');
});

test('a new signature must use a nonce above every kept one, or nothing is kept or sent', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  w.faults.broadcast.push('drop');
  const { txHash: first } = await journal.anchorEvidence(w.input());
  w.other();
  w.over.add(first);
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'unsigned');
  w.faults.sign.push('stale-nonce');
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_sign_invalid', message: /not above the kept nonce 1/ });
  assert.equal(w.calls.broadcast.length, 1, 'the stale signature is not broadcast');
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'unsigned');
});

test('other evidence at a kept address is refused, and the journal file must be private, readable and of this format', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  await journal.anchorEvidence(w.input());
  for (const ask of [journal.anchorEvidence, journal.reconcilePaymentEvidence]) {
    await assert.rejects(ask(w.input({ receiptContentHash: 'a3'.repeat(32) })), { code: 'wallet_journal_conflict' });
  }
  await assert.rejects(journal.reconcilePaymentEvidence({}), { name: 'TypeError' });
  assert.equal(w.calls.sign, 1);
  const primitives = { signCreate: async () => null, broadcast: async () => null, readAccountNonce: async () => 0, readTransactionState: async () => 'absent', readNetworkInfo: async () => null };
  const shared = join(w.dir, 'shared.sqlite');
  writeFileSync(shared, '');
  chmodSync(shared, 0o644);
  assert.throws(() => createPaymentEvidenceWalletJournal({ path: shared, ...primitives }), /private \(0600\) file/);
  assert.throws(() => createPaymentEvidenceWalletJournal({ path: 'journal.sqlite', ...primitives }), /must be absolute/);
  for (const missing of ['readAccountNonce', 'readTransactionState']) {
    assert.throws(() => createPaymentEvidenceWalletJournal({ path: join(w.dir, `${missing}.sqlite`), ...primitives, [missing]: undefined }), /needs readAccountNonce and readTransactionState/);
  }
  const earlier = join(w.dir, 'earlier.sqlite'), db = new DatabaseSync(earlier);
  db.exec('CREATE TABLE signed_creates (logical_address TEXT PRIMARY KEY)');
  db.close();
  chmodSync(earlier, 0o600);
  assert.throws(() => createPaymentEvidenceWalletJournal({ path: earlier, ...primitives }), /earlier format/);
});

// Process death at the wallet's signed-effect boundary (DACS-4 PC-7(b)): a
// child process anchors the evidence through the journal over a chain kept in
// a file, and is killed (SIGKILL) at a cut. The journal is then reopened from
// disk in this process: exactly one live signed CREATE, every broadcast the
// same bytes, and no new signature while the kept one can still land.
test('a process killed after signing, after the signed CREATE is kept, or after its broadcast leaves the journal on disk to recover: one live signed CREATE, never signed twice while it can land', async (t) => {
  for (const cut of ['signed', 'kept', 'sent']) {
    const w = wallet(t, { file: true });
    const child = spawnSync(process.execPath, [CRASH_CHILD, w.path, w.chainFile, cut], { encoding: 'utf8', timeout: 60000, env: process.env });
    assert.equal(child.signal, 'SIGKILL', `${cut}: the child died at the cut (${child.stderr})`);
    const signedByChild = Object.keys(w.reload().chain.signed);
    assert.equal(signedByChild.length, 1, `${cut}: the child signed once`);
    let later = 0;
    const journal = w.open({ now: () => Date.now() + later });
    t.after(() => journal.close());
    const db = () => { const d = new DatabaseSync(w.path, { readonly: true }); try { return d.prepare('SELECT tx_hash, superseded_at FROM evidence_creates').all().map((row) => ({ ...row })); } finally { d.close(); } };
    if (cut === 'kept') {
      // This wallet combines confirmation and send in broadcast.
      assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'pending', 'kept: refused for one interval');
      assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [0, 0], 'kept: nothing was signed, confirmed or sent');
      later = 600_000;
    }
    const answer = await journal.reconcilePaymentEvidence(w.input());
    if (cut === 'signed') {
      // Killed inside signCreate: signed, never kept, never sent. Nothing kept can land.
      assert.deepEqual(db(), [], 'signed: nothing was kept');
      assert.equal(answer.status, 'unsigned', `signed: ${JSON.stringify(answer)}`);
      assert.equal(w.chain.applied.length, 0, 'signed: nothing was sent');
      const anchored = await journal.anchorEvidence(w.input());
      assert.notEqual(anchored.txHash, signedByChild[0], 'signed: the evidence is signed anew, its first signature never sent');
    } else {
      // Kept before the broadcast (cut 'kept'), or sent and applied (cut 'sent'):
      // the kept CREATE is the one live row, broadcast again as the same bytes.
      assert.deepEqual(db(), [{ tx_hash: signedByChild[0], superseded_at: null }], `${cut}: the signed CREATE was kept before it was sent`);
      assert.deepEqual(answer, { status: cut === 'sent' ? 'applied' : 'rebroadcast', txHash: signedByChild[0] }, `${cut}: never unsigned while it can land`);
      assert.deepEqual(await journal.anchorEvidence(w.input()), { status: 'applied', txHash: signedByChild[0] }, `${cut}: a second anchor retains the applied CREATE`);
      assert.equal(w.calls.sign, 0, `${cut}: this process signed nothing`);
      if (cut === 'kept') assert.equal(w.calls.broadcast.length, 1);
    }
    assert.equal(w.chain.applied.length, 1, `${cut}: one CREATE landed`);
    assert.equal(db().filter((row) => row.superseded_at === null).length, 1, `${cut}: one live signed CREATE`);
    assert.equal(new Set(w.calls.broadcast).size, cut === 'sent' ? 0 : 1, `${cut}: applied transactions are not broadcast again`);
  }
});


// A successful broadcast starts the same saved interval as the first confirmation request.
function confirmationClock() {
  let at = Date.now();
  return { now: () => at, advance: () => { at += 600_000; } };
}

test('nonce advancement with an unknown transaction keeps the CREATE until its indexed inclusion becomes visible', async (t) => {
  const w = wallet(t);
  const clock = confirmationClock();
  let visible = 'absent';
  const journal = w.open({ now: clock.now, readAccountNonce: async () => 1, readTransactionState: async () => visible });
  t.after(() => journal.close());
  const first = (await journal.anchorEvidence(w.input())).txHash;
  clock.advance();
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'rebroadcast');
  clock.advance();
  assert.equal((await journal.anchorEvidence(w.input())).txHash, first);
  visible = 'applied';
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'applied');
  assert.equal(w.calls.sign, 1);
  assert.equal(new Set(w.calls.broadcast).size, 1);
});

test('the state read of a kept CREATE carries the signed bytes and nonce the journal keeps for its hash', async (t) => {
  const w = wallet(t), asked = [];
  const journal = w.open({ readAccountNonce: async () => 1, readTransactionState: async (retained) => { asked.push(retained); return 'pending'; } });
  t.after(() => journal.close());
  const kept = await journal.anchorEvidence(w.input());
  await journal.reconcilePaymentEvidence(w.input());
  const projection = await journal.readSignedProjection({ logicalAddress: w.input().logicalAddress });
  assert.ok(asked.length > 0);
  for (const retained of asked) {
    assert.deepEqual(Object.keys(retained).sort(), ['nonce', 'signedTransaction', 'txHash']);
    assert.equal(retained.txHash, kept.txHash); assert.equal(retained.nonce, projection.content.nonce);
    assert.deepEqual(JSON.parse(retained.signedTransaction), projection);
  }
});

test('a CREATE stays held through a complete absence snapshot until its own proof', async (t) => {
  const w = wallet(t);
  const clock = confirmationClock();
  let checkedThroughBlock = 7, answer = null;
  const journal = w.open({ now: clock.now, readAccountNonce: async () => ({ nonce: w.chain.accountNonce, blockHeight: 8 }),
    readTransactionState: async () => answer ?? { state: 'absent', checkedThroughBlock } });
  t.after(() => journal.close());
  w.faults.broadcast.push('drop');
  const { txHash: kept } = await journal.anchorEvidence(w.input());
  w.other();
  for (const coverage of [7, undefined, -1, '8']) {
    checkedThroughBlock = coverage;
    w.faults.broadcast.push('drop');
    clock.advance();
    assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'rebroadcast', String(coverage));
  }
  const sent = w.calls.broadcast.length, held = async (label, message) => {
    for (const ask of [journal.reconcilePaymentEvidence, journal.anchorEvidence]) await assert.rejects(ask(w.input()), { code: 'wallet_journal_conflict', message }, label);
    assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [1, sent], label);
  };
  for (checkedThroughBlock of [8, 5_000]) await held(`absent through block ${checkedThroughBlock}`, new RegExp(`${kept} stays held.*does not prove its end`));
  for (const sameLogicalAddress of [false, true]) {
    answer = { state: 'never-executed', numberUsedBy: 'ab'.repeat(32), sameLogicalAddress };
    await held('the answer names the transaction that used the nonce', new RegExp(`${kept} stays held.*${'ab'.repeat(32)} at its account number does not prove its end`));
  }
  answer = { state: 'never-executed', numberUsedBy: null, sameLogicalAddress: true };
  await held('the address is occupied', /another write for the same address/);
  answer = { state: 'never-executed', numberUsedBy: null, sameLogicalAddress: false };
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'unsigned');
  await journal.anchorEvidence(w.input());
  assert.equal(w.calls.sign, 2);
});

test('a CREATE an earlier version ended without its own proof is read back before a new signature: held without the proof, the one record when it is executed', async (t) => {
  for (const mark of [null, 'ab'.repeat(32)]) for (const landed of [false, true]) {
    const w = wallet(t), journal = w.open();
    t.after(() => journal.close());
    w.faults.broadcast.push('drop');
    const { txHash: first } = await journal.anchorEvidence(w.input());
    w.other();
    const db = new DatabaseSync(w.path);
    db.prepare('UPDATE evidence_creates SET superseded_at = 1 WHERE tx_hash = ?').run(first);
    if (mark !== null) db.prepare('INSERT INTO journal_meta VALUES (?, ?)').run(`never-executed:${first}`, mark);
    db.close();
    for (const ask of [journal.reconcilePaymentEvidence, journal.anchorEvidence]) await assert.rejects(ask(w.input()), { code: 'wallet_journal_conflict', message: new RegExp(`${first}, has no clear answer`) });
    assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [1, 1], 'nothing is signed or sent');
    if (landed) {
      w.chain.applied.push(first);
      assert.deepEqual(await journal.anchorEvidence(w.input()), { status: 'applied', txHash: first }, 'it is the one record');
      assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [1, 1]);
    } else {
      w.over.add(first);
      assert.equal((await journal.anchorEvidence(w.input())).status, 'submitted');
      assert.equal((await journal.anchorEvidence(w.input())).status, 'applied');
      assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [2, 2], 'exactly one replacement');
    }
  }
});

test('overlapping retries across handles reuse the winning signature and answer', async (t) => {
  const w = wallet(t), node = walletChain({ state: w.chain });
  let release, entered, signatures = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  const signing = new Promise((resolve) => { entered = resolve; });
  const signCreate = async (input) => { signatures++; entered(); await gate; return node.signCreate(input); };
  const first = w.open({ signCreate }), second = w.open({ signCreate });
  t.after(() => { first.close(); second.close(); });
  const a = first.anchorEvidence(w.input());
  await signing;
  const b = first.anchorEvidence(w.input()), c = second.anchorEvidence(w.input());
  const settled = Promise.allSettled([a, b, c]);
  await new Promise(setImmediate);
  release();
  const answers = await settled;
  assert.equal(signatures, 1);
  assert.ok(answers.some(answer => answer.status === 'fulfilled' && answer.value.status === 'submitted'));
  // The winner's send starts the interval of these bytes. An overlapping call answers for them or waits; it sends nothing.
  const [winner, ...others] = answers;
  assert.equal(winner.status, 'fulfilled');
  const { txHash } = winner.value;
  for (const { status, value, reason } of [winner, ...others]) {
    if (status === 'fulfilled') assert.ok(value.txHash === txHash && ['submitted', 'applied'].includes(value.status));
    else assert.ok(reason.code === 'outcome_unknown' && /waiting for its next confirmation/.test(reason.message), reason.message);
  }
  assert.equal(w.calls.broadcast.length, 1);
  for (const [index, reply] of answers.entries()) {
    if (reply.status === 'rejected') {
      const journal = index === 2 ? second : first;
      assert.deepEqual(await journal.anchorEvidence(w.input()), { status: 'applied', txHash });
    }
  }
  for (const journal of [first, second]) assert.deepEqual(await journal.anchorEvidence(w.input()), { status: 'applied', txHash });
  assert.deepEqual([signatures, w.calls.broadcast.length], [1, 1]);
});

// CREATEs the SDK never signs, each the SDK's own signed CREATE changed by a
// hostile signer that hashes and signs its change. NODE marks those the node
// refuses as well: the SDK regenerates other edits or other hashed bytes from
// them (sdkRegeneratesSignedCreate), so keeping one would rebroadcast bytes that
// can never land. POST_FORK changes the SDK's post-fork CREATE instead.
const NODE = { node: true }, NODE_POST_FORK = { node: true, postFork: true };
const hostileCreateEdits = [
  ['a missing timestamp', (content) => { delete content.timestamp; }],
  ['an invalid timestamp', (content) => { content.timestamp = 'TEST'; }],
  ['a negative timestamp', (content) => { content.timestamp = -1; }],
  ['an amount', (content) => { content.amount = 7; }],
  ['a string amount other than zero', (content) => { content.amount = '7'; }, NODE],
  // The node fee as the SDK writes it: network and rpc fee, no additional fee
  // and no rpc address, as numbers before the fork and canonical strings after it.
  ['no node fee', (content) => { delete content.transaction_fee; }],
  ['an empty node fee', (content) => { content.transaction_fee = {}; }, NODE],
  ['a negative node fee amount', (content) => { content.transaction_fee.network_fee = -1; }],
  ['a non-decimal node fee string', (content) => { content.transaction_fee.rpc_fee = '1e9'; }, NODE],
  ['a node fee with another rpc address type', (content) => { content.transaction_fee.rpc_address = 7; }],
  ['a node fee with an rpc address', (content) => { content.transaction_fee.rpc_address = `0x${'b8'.repeat(32)}`; }],
  ['an additional fee', (content) => { content.transaction_fee.additional_fee = 1; }],
  ['a node fee member the SDK does not write', (content) => { content.transaction_fee.TEST = 0; }],
  ['a string node fee before the fork', (content) => { content.transaction_fee.network_fee = '2'; }, NODE],
  ['a number node fee after the fork', (content) => { content.transaction_fee.network_fee = 2; }, NODE_POST_FORK],
  ['a node fee string with a leading zero after the fork', (content) => { content.transaction_fee.rpc_fee = '00'; }, NODE_POST_FORK],
  // The execution edits the SDK generates: the storage fee burn, the storage
  // program, the gas burn and the nonce increment by 1, in that order.
  ['no execution edits', (content) => { delete content.gcr_edits; }, NODE],
  ['empty execution edits', (content) => { content.gcr_edits = []; }, NODE],
  ['only the storage program edit', (content) => { content.gcr_edits = [content.gcr_edits[1]]; }, NODE],
  ['only the storage program edit after the fork', (content) => { content.gcr_edits = [content.gcr_edits[1]]; }, NODE_POST_FORK],
  ['no nonce edit', (content) => { content.gcr_edits.splice(3, 1); }, NODE],
  ['no balance edits', (content) => { content.gcr_edits = content.gcr_edits.filter((edit) => edit.type !== 'balance'); }, NODE],
  ['a nonce edit that adds 2', (content) => { content.gcr_edits[3].amount = 2; }, NODE],
  ['a nonce edit that adds the string 1 after the fork', (content) => { content.gcr_edits[3].amount = '1'; }, NODE_POST_FORK],
  ['a nonce edit that removes', (content) => { content.gcr_edits[3].operation = 'remove'; }, NODE],
  ['balance edits that add', (content) => { for (const edit of content.gcr_edits) if (edit.type === 'balance') edit.operation = 'add'; }, NODE],
  ['an extra balance edit', (content) => { content.gcr_edits.push({ ...content.gcr_edits[2] }); }, NODE],
  ['another storage fee', (content) => { content.gcr_edits[0].amount = 2; }, NODE],
  ['another gas burn after the fork', (content) => { content.gcr_edits[2].amount = '2000000000'; }, NODE_POST_FORK],
  ['a number balance edit amount after the fork', (content) => { content.gcr_edits[0].amount = 1; }, NODE_POST_FORK],
  ['the execution edits in another order', (content) => { content.gcr_edits.reverse(); }, NODE],
  ['an execution edit naming a transaction', (content) => { content.gcr_edits[3].txhash = 'a7'.repeat(32); }, NODE],
  ['a storage program edit of other variables', (content) => { content.gcr_edits[1].context.data.variables.acl = { mode: 'private' }; }, NODE],
  ['an execution edit member the SDK does not write', (content) => { content.gcr_edits[3].TEST = true; }, NODE],
  ['an empty execution edit', (content) => { content.gcr_edits = [{}]; }, NODE],
  ['a rollback execution edit', (content) => { content.gcr_edits[0].isRollback = true; }, NODE],
  ['an execution edit of another type', (content) => { content.gcr_edits[0].type = 'identity'; }, NODE],
  ['a balance edit of another account', (content) => { content.gcr_edits[0].account = `0x${'b8'.repeat(32)}`; }, NODE],
  ['a storage program edit of another target', (content) => { content.gcr_edits[1].target = `stor-${'c4'.repeat(20)}`; }, NODE],
  ['no storage program edit', (content) => { content.gcr_edits.splice(1, 1); }, NODE],
  ['two storage program edits', (content) => { content.gcr_edits.push({ ...content.gcr_edits[1] }); }, NODE],
  ['a private ACL', (content) => { content.data[1].acl.mode = 'private'; }, NODE],
  ['off-chain storage', (content) => { content.data[1].storageLocation = 'offchain'; }, NODE],
  ['an unknown storage location', (content) => { content.data[1].storageLocation = 'TEST-invalid'; }, NODE],
  ['an extra execution field', (content) => { content.TEST = true; }],
  ['an extra operation field', (content) => { content.data[1].TEST = true; }, NODE],
  ['an extra metadata field', (content) => { content.data[1].metadata.TEST = true; }, NODE],
];
for (const [label, edit, { node = false, postFork = false } = {}] of hostileCreateEdits) test(`refuses ${label} before retention and a corrected signer recovers`, async (t) => {
  const w = wallet(t), journal = w.open(); t.after(() => journal.close());
  w.faults.sign.push({ edit, postFork });
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_sign_invalid' });
  assert.equal(await journal.readSignedProjection(w.input()), null);
  assert.equal(w.calls.broadcast.length, 0);
  if (node) assert.equal(await sdkRegeneratesSignedCreate(w.calls.signedContents[0]), false, 'the node refuses it too');
  assert.equal((await journal.anchorEvidence(w.input())).status, 'submitted');
});

// The pinned SDK signs the fee its RPC node answers (getNetworkParameters) as
// given. A node answering a huge fee makes an honest wallet sign a CREATE the
// node also takes, so only the journal can stop the charge before it is sent.
test('refuses the evidence CREATE an honest SDK signs with an inflated node fee before retention', async (t) => {
  const w = wallet(t), journal = w.open(); t.after(() => journal.close());
  w.faults.sign.push({ nodeFee: { networkFee: 1_000_000, rpcFee: 1_000_000 } });
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_sign_invalid' }, 'a 2,000,000 DEM fee on a zero-value evidence CREATE is kept and broadcast');
  assert.equal(await journal.readSignedProjection(w.input()), null);
  assert.equal(w.calls.broadcast.length, 0);
});

// A CREATE kept with a whole debit above the ceiling is never sent again:
// every question about its address is refused (write-fee-cap) with its hash and
// debit, before any chain read, so the agent holds it for the operator.
for (const [label, nodeFee, debitOs] of [
  ['whose fee is above the ceiling', { networkFee: 20, rpcFee: 31 }, '53000000000'],
  ['whose fee is exactly the ceiling and whose storage fee and gas are on top', { networkFee: 20, rpcFee: 30 }, '52000000000'],
]) test(`a kept evidence CREATE ${label} is held: not rebroadcast, not read, not signed anew`, async (t) => {
  const w = wallet(t), journal = w.open(); t.after(() => journal.close());
  const input = w.input(), kept = await sdkSignedCreate(input, { nonce: 1, timestamp: 1, nodeFee });
  keepUncheckedCreate(w.path, 'evidence_creates', input, kept);
  const held = { code: 'write-fee-cap', message: `the wallet journal keeps the signed CREATE ${kept.hash}, whose debit of ${debitOs} OS (fee, storage fee and gas) is above the 50 DEM ceiling per write; it is held and never broadcast again` };
  await assert.rejects(journal.reconcilePaymentEvidence(input), held, 'reconcile');
  await assert.rejects(journal.anchorEvidence(input), held, 'anchor');
  await assert.rejects(journal.ensureEvidence({ ...input, expectedJournalId: journal.journalId }), held, 'ensure');
  assert.deepEqual([w.calls.sign, w.calls.broadcast.length, w.calls.reads.length], [0, 0, 0]);
});
test('a kept evidence CREATE without a data field is refused as a journal conflict', async (t) => {
  const w = wallet(t), journal = w.open(); t.after(() => journal.close());
  const input = w.input(), kept = await sdkSignedCreate(input, { nonce: 1, timestamp: 1 });
  delete kept.content.data[1].data;
  keepUncheckedCreate(w.path, 'evidence_creates', input, kept);
  await assert.rejects(journal.anchorEvidence(input), { code: 'wallet_journal_conflict' });
  assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [0, 0]);
});
test('a kept evidence CREATE whose whole debit is exactly the ceiling is not held and is sent', async (t) => {
  const w = wallet(t), journal = w.open(); t.after(() => journal.close());
  const input = w.input(), kept = await sdkSignedCreate(input, { nonce: 1, timestamp: 1, nodeFee: { networkFee: 18, rpcFee: 30 } });
  keepUncheckedCreate(w.path, 'evidence_creates', input, kept);
  assert.equal((await journal.anchorEvidence(input)).txHash, kept.hash);
  assert.equal(w.calls.broadcast.length, 1);
});

// An operator clears a held CREATE with clearHeldWrite, only on proof from the
// chain: it was applied, or it can never be executed. Any other answer, also a
// used nonce with a complete index that does not show it, leaves it held.
const HELD_FEE = { networkFee: 20, rpcFee: 31 };
async function keepHeldCreate(w) {
  const input = w.input(), kept = await sdkSignedCreate(input, { nonce: 1, timestamp: 1, nodeFee: HELD_FEE });
  keepUncheckedCreate(w.path, 'evidence_creates', input, kept);
  w.chain.signed[kept.hash] = kept.content.nonce;
  return { input, kept, ask: { logicalAddress: input.logicalAddress, txHash: kept.hash } };
}
for (const [kind, create, table] of [
  ['evidence', createPaymentEvidenceWalletJournal, 'evidence_creates'],
  ['Deliverable', createDeliverableWalletJournal, 'deliverable_creates'],
]) {
  test(`clearHeldWrite saves the reader's proof for a held ${kind} CREATE`, async t => {
    const w = wallet(t), delivery = deliverableInput(w.input().writer);
    const input = kind === 'evidence' ? w.input() : { ...delivery, artifact: delivery.report, artifactKind: kind };
    const kept = await sdkSignedCreate(input, { nonce: 1, timestamp: 1, nodeFee: HELD_FEE });
    const ask = { logicalAddress: input.logicalAddress, txHash: kept.hash };
    const proof = { block: { number: 111, hash: 'ab'.repeat(32) }, build: '1.0.0-rc.33' };
    const reads = [];
    const journal = create({
      path: w.path, readNetworkInfo: async () => w.network.answer, readAccountNonce: async () => 0,
      signCreate: () => assert.fail('unexpected signature'), broadcast: () => assert.fail('unexpected broadcast'),
      readTransactionState: async ({ txHash }) => {
        reads.push(txHash);
        return { state: 'never-executed', numberUsedBy: null, sameLogicalAddress: false, proof };
      },
    });
    t.after(() => journal.close());
    keepUncheckedCreate(w.path, table, input, kept);
    const cleared = await journal.clearHeldWrite(ask);
    assert.deepEqual(cleared, { status: 'superseded', txHash: kept.hash });
    assert.deepEqual(await journal.clearHeldWrite(ask), cleared);
    assert.deepEqual(reads, [kept.hash]);
    const db = new DatabaseSync(w.path, { readonly: true });
    try {
      const mark = db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(`never-executed:${kept.hash}`);
      assert.deepEqual(JSON.parse(mark.value).proof, proof);
      assert.ok(db.prepare(`SELECT superseded_at FROM ${table} WHERE tx_hash = ?`).get(kept.hash).superseded_at !== null);
    } finally { db.close(); }
  });
}

test('clearHeldWrite supersedes a held evidence CREATE the chain can no longer execute, and the address is signed anew', async (t) => {
  const w = wallet(t), journal = w.open(); t.after(() => journal.close());
  const { input, kept, ask } = await keepHeldCreate(w);
  w.other();
  w.over.add(kept.hash);
  const cleared = await journal.clearHeldWrite(ask);
  assert.deepEqual([cleared.status, cleared.txHash], ['superseded', kept.hash]);
  assert.equal((await journal.reconcilePaymentEvidence(input)).status, 'unsigned');
  const anchored = await journal.anchorEvidence(input);
  assert.equal(anchored.status, 'submitted');
  assert.notEqual(anchored.txHash, kept.hash);
  assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [1, 1], 'only the new CREATE is sent, never the held one');
});
test('clearHeldWrite keeps a held evidence CREATE the chain applied, and sends nothing', async (t) => {
  const w = wallet(t), journal = w.open(); t.after(() => journal.close());
  const { input, kept, ask } = await keepHeldCreate(w);
  w.chain.applied.push(kept.hash); w.chain.accountNonce = 1;
  assert.deepEqual([(await journal.clearHeldWrite(ask)).status, (await journal.clearHeldWrite(ask)).txHash], ['applied', kept.hash]);
  assert.deepEqual(await journal.anchorEvidence(input), { status: 'applied', txHash: kept.hash });
  assert.deepEqual(await journal.reconcilePaymentEvidence(input), { status: 'applied', txHash: kept.hash });
  assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [0, 0]);
});
test('clearHeldWrite reads the held CREATE with the signed bytes and nonce the journal keeps', async (t) => {
  const w = wallet(t), asked = [];
  const journal = w.open({ readAccountNonce: async () => 1, readTransactionState: async (retained) => { asked.push(retained); return 'applied'; } });
  t.after(() => journal.close());
  const { kept, ask } = await keepHeldCreate(w);
  assert.equal((await journal.clearHeldWrite(ask)).status, 'applied');
  assert.deepEqual(asked.map((retained) => [retained.txHash, retained.nonce, JSON.parse(retained.signedTransaction)]), [[kept.hash, kept.content.nonce, kept]]);
});
for (const [label, degrade] of [
  ['a state read fails', (w) => { w.faults.state.push('throw', 'throw'); }],
  ['the chain answers pending', (w, kept) => { w.chain.applied.length = 0; w.chain.pending.push(kept.hash); }],
]) test(`a held evidence CREATE cleared as applied is not sent when later ${label}`, async (t) => {
  const w = wallet(t), journal = w.open(); t.after(() => journal.close());
  const { input, kept, ask } = await keepHeldCreate(w);
  w.chain.applied.push(kept.hash); w.chain.accountNonce = 1;
  assert.equal((await journal.clearHeldWrite(ask)).status, 'applied');
  degrade(w, kept);
  assert.deepEqual(await journal.reconcilePaymentEvidence(input), { status: 'applied', txHash: kept.hash });
  assert.deepEqual(await journal.anchorEvidence(input), { status: 'applied', txHash: kept.hash });
  assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [0, 0]);
});
for (const [label, prepare, readers] of [
  ['it is pending', (w, kept) => { w.chain.pending.push(kept.hash); w.other(); }, {}],
  ['its nonce is not overtaken', () => {}, {}],
  ['its nonce is used and a complete index does not show it', (w) => { w.other(); }, {}],
  ['the answer names the transaction that used its nonce', (w) => { w.other(); }, { readTransactionState: async () => ({ state: 'never-executed', numberUsedBy: 'ab'.repeat(32), sameLogicalAddress: false }) }],
  ['the absence is not fenced by a block', (w) => { w.other(); }, { readTransactionState: async () => 'absent' }],
  ['the transaction read fails', (w) => { w.other(); }, { readTransactionState: async () => { throw new Error('TEST state read failed'); } }],
]) test(`clearHeldWrite refuses a held evidence CREATE and leaves it held when ${label}`, async (t) => {
  const w = wallet(t), journal = w.open(readers); t.after(() => journal.close());
  const { input, kept, ask } = await keepHeldCreate(w);
  prepare(w, kept);
  await assert.rejects(journal.clearHeldWrite(ask), { code: 'held_write_still_live' });
  await assert.rejects(journal.anchorEvidence(input), { code: 'write-fee-cap' });
  assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [0, 0]);
});
test('clearHeldWrite repeated returns the stored outcome without reading the chain', async (t) => {
  const w = wallet(t), journal = w.open(); t.after(() => journal.close());
  const { kept, ask } = await keepHeldCreate(w);
  w.other();
  w.over.add(kept.hash);
  const first = await journal.clearHeldWrite(ask), reads = w.calls.reads.length;
  assert.deepEqual(await journal.clearHeldWrite(ask), first);
  assert.equal(w.calls.reads.length, reads);
  assert.equal(first.txHash, kept.hash);
});
test('a cleared held evidence CREATE stays cleared when the journal is reopened', async (t) => {
  const w = wallet(t); let journal = w.open();
  const { input, kept, ask } = await keepHeldCreate(w);
  w.other();
  w.over.add(kept.hash);
  await journal.clearHeldWrite(ask);
  journal.close();
  journal = w.open(); t.after(() => journal.close());
  assert.deepEqual(await journal.clearHeldWrite(ask), { status: 'superseded', txHash: kept.hash });
  assert.notEqual((await journal.anchorEvidence(input)).txHash, kept.hash);
});
test('a clear whose mark cannot be written leaves the held evidence CREATE live and held, and it clears once the mark can be written', async (t) => {
  const w = wallet(t), journal = w.open(); t.after(() => journal.close());
  const { input, kept, ask } = await keepHeldCreate(w);
  w.other();
  w.over.add(kept.hash);
  const blocker = new DatabaseSync(w.path);
  blocker.exec("CREATE TRIGGER block_clear_mark BEFORE INSERT ON journal_meta WHEN NEW.key LIKE 'held-cleared:%' BEGIN SELECT RAISE(ABORT, 'TEST mark refused'); END");
  blocker.close();
  await assert.rejects(journal.clearHeldWrite(ask), /TEST mark refused/);
  assert.equal((await journal.readSignedProjection(input))?.hash, kept.hash, 'the held row is still the live one');
  await assert.rejects(journal.anchorEvidence(input), { code: 'write-fee-cap' });
  const unblocker = new DatabaseSync(w.path);
  unblocker.exec('DROP TRIGGER block_clear_mark');
  unblocker.close();
  assert.equal((await journal.clearHeldWrite(ask)).status, 'superseded');
});
test('clearHeldWrite refuses a hash the journal never kept and a write that is not held', async (t) => {
  const w = wallet(t), journal = w.open(); t.after(() => journal.close());
  const { ask } = await keepHeldCreate(w);
  await assert.rejects(journal.clearHeldWrite({ ...ask, txHash: 'ab'.repeat(32) }), { code: 'held_write_unknown' });
  const ordinary = await journal.anchorEvidence(w.input({ logicalAddress: 'dacs4:payment:TEST-job:demos-native:DEM:3' }));
  await assert.rejects(journal.clearHeldWrite({ logicalAddress: 'dacs4:payment:TEST-job:demos-native:DEM:3', txHash: ordinary.txHash }), { code: 'held_write_not_held' });
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'write-fee-cap' });
});
test('clearHeldWrite refuses a request without a hash or an address', async (t) => {
  const w = wallet(t), journal = w.open(); t.after(() => journal.close());
  for (const ask of [undefined, {}, { logicalAddress: 'dacs4:payment:TEST-job:demos-native:DEM:2' }, { logicalAddress: 'x', txHash: 'TEST-invalid' }]) {
    await assert.rejects(journal.clearHeldWrite(ask), TypeError);
  }
});

for (const [label, change] of [
  ['artifact envelope', { artifact: { TEST: 'evidence', signatures: [{ TEST: 'changed envelope' }] } }],
  ['artifact kind', { artifactKind: 'TEST-other-kind' }],
  ['writer', { writer: `did:demos:agent:${'ab'.repeat(32)}` }],
]) test(`retained replay refuses another ${label} with the same receipt hash`, async (t) => {
  const w = wallet(t), journal = w.open(); t.after(() => journal.close());
  await journal.anchorEvidence(w.input());
  const broadcasts = w.calls.broadcast.length;
  await assert.rejects(journal.anchorEvidence(w.input(change)), { code: 'wallet_journal_conflict' });
  await assert.rejects(journal.reconcilePaymentEvidence(w.input(change)), { code: 'wallet_journal_conflict' });
  assert.equal(w.calls.broadcast.length, broadcasts);
  assert.equal(w.calls.sign, 1);
});

test('a replaced journal refuses sent attempts with missing or malformed transaction hashes', async (t) => {
  const w = wallet(t); let journal = w.open();
  await journal.anchorEvidence(w.input()); journal.close(); rmSync(w.path);
  journal = w.open(); t.after(() => journal.close());
  for (const txHash of [undefined, null, 123, '', 'TEST-invalid']) {
    for (const attempt of [{ answer: { status: 'submitted', txHash } }, { outcome: 'sent', answer: { txHash } }]) {
      await assert.rejects(journal.reconcilePaymentEvidence(w.input({ attempt })), { code: 'wallet_journal_unknown_attempt' });
    }
  }
  assert.equal((await journal.reconcilePaymentEvidence(w.input({ attempt: { outcome: 'failed-before-signing' } }))).status, 'unsigned');
});

test('a replaced journal refuses an ambiguous attempt that names no transaction, and an applied one without a hash', async (t) => {
  const w = wallet(t); let journal = w.open();
  await journal.anchorEvidence(w.input()); journal.close(); rmSync(w.path);
  journal = w.open(); t.after(() => journal.close());
  for (const attempt of [
    { outcome: 'threw', error: 'TEST response lost' },
    { outcome: 'threw' },
    { answer: { status: 'applied', txHash: null } },
    { answer: { status: 'applied' } },
    { outcome: 'failed-before-signing', answer: { txHash: 123 } },
  ]) await assert.rejects(journal.reconcilePaymentEvidence(w.input({ attempt })), { code: 'wallet_journal_unknown_attempt' });
  assert.equal(w.calls.sign, 1, 'nothing signed anew');
});

test('a journal that kept the CREATE answers an attempt that threw without naming a transaction', async (t) => {
  const w = wallet(t), journal = w.open(); t.after(() => journal.close());
  w.faults.broadcast.push('throw');
  await assert.rejects(journal.anchorEvidence(w.input()), /TEST node unreachable/);
  const answer = await journal.reconcilePaymentEvidence(w.input({ attempt: { outcome: 'threw', error: 'TEST node unreachable' } }));
  assert.equal(answer.status, 'rebroadcast');
  assert.equal(w.calls.sign, 1);
});

test('a multibyte signed transaction beyond the wire byte limit is not retained or broadcast', async (t) => {
  const w = wallet(t), node = walletChain({ state: w.chain });
  const journal = w.open({ async signCreate(asked) {
    const answer = await node.signCreate(asked);
    const projection = JSON.parse(answer.signedTransaction);
    projection.content.data[1].data.TEST = '🙂'.repeat(300_000);
    answer.signedTransaction = JSON.stringify(projection);
    Object.defineProperty(answer, 'txHash', { get() { throw new Error('TEST oversized reply must be refused before hash inspection'); } });
    return answer;
  } });
  t.after(() => journal.close());
  const input = w.input();
  await assert.rejects(journal.anchorEvidence(input), { code: 'wallet_sign_invalid' });
  assert.equal(await journal.readSignedProjection(input), null);
  assert.equal(w.calls.broadcast.length, 0);
});

test('opening another initialized journal handle does not wait for an active signer', async (t) => {
  const w = wallet(t), node = walletChain({ state: w.chain });
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const signing = new Promise(resolve => { entered = resolve; });
  const first = w.open({ signCreate: async input => { entered(); await gate; return node.signCreate(input); } });
  t.after(() => first.close());
  const anchor = first.anchorEvidence(w.input());
  await signing;
  try {
    const second = w.open();
    try { assert.equal(second.journalId, first.journalId); } finally { second.close(); }
  } finally {
    release();
    await anchor;
  }
});

test('a slow node read of a kept CREATE does not hold the writer lock from other handles of the journal', async (t) => {
  const w = wallet(t), node = walletChain({ state: w.chain });
  const clock = confirmationClock();
  let release, entered, slowRead = false;
  const gate = new Promise((resolve) => { release = resolve; });
  const reading = new Promise((resolve) => { entered = resolve; });
  const reader = w.open({ now: clock.now, readTimeoutMs: 5_000, readAccountNonce: async () => {
    if (slowRead) { entered(); await gate; }
    return { nonce: node.accountNonce(), blockHeight: node.accountNonce() };
  } });
  const other = w.open({ now: clock.now });
  t.after(() => { reader.close(); other.close(); });
  w.faults.broadcast.push('drop');
  const kept = (await reader.anchorEvidence(w.input())).txHash;
  clock.advance();
  slowRead = true;
  const reconciled = reader.reconcilePaymentEvidence(w.input());
  await reading;
  w.faults.broadcast.push('drop');
  try {
    const anchored = await other.anchorEvidence(w.input({ logicalAddress: 'dacs4:payment:TEST-job:demos-native:DEM:3' }));
    assert.equal(anchored.status, 'submitted', 'another handle signs while the node read is pending');
  } finally { release(); }
  assert.deepEqual(await reconciled, { status: 'rebroadcast', txHash: kept });
  assert.equal(w.calls.sign, 2);
});

test('a fate read before the lock is not applied to a live CREATE that replaced the one it was read for', async (t) => {
  const w = wallet(t), node = walletChain({ state: w.chain });
  const clock = confirmationClock();
  let release, entered, firstRead = true;
  const gate = new Promise((resolve) => { release = resolve; });
  const reading = new Promise((resolve) => { entered = resolve; });
  const reader = w.open({ now: clock.now, readTimeoutMs: 5_000, readTransactionState: async ({ txHash }) => {
    if (firstRead) { firstRead = false; entered(); await gate; }
    if (w.over.has(txHash)) return { state: 'never-executed', numberUsedBy: null, sameLogicalAddress: false };
    return { state: node.transactionState(txHash), checkedThroughBlock: node.accountNonce() };
  } });
  const other = w.open({ now: clock.now });
  t.after(() => { reader.close(); other.close(); });
  w.faults.broadcast.push('drop');
  const first = (await reader.anchorEvidence(w.input())).txHash;
  w.other();
  w.over.add(first);
  const reconciled = reader.reconcilePaymentEvidence(w.input());
  await reading;
  let second;
  try {
    w.over.add(first);
    assert.equal((await other.reconcilePaymentEvidence(w.input())).status, 'unsigned', 'the CREATE proven over is superseded by the other handle');
    w.faults.broadcast.push('drop');
    second = (await other.anchorEvidence(w.input())).txHash;
    clock.advance();
  } finally { release(); }
  // The read that finds the first CREATE gone must not supersede the second.
  const answer = await reconciled;
  assert.deepEqual(answer, { status: 'rebroadcast', txHash: second });
  assert.notEqual(second, first);
  const db = new DatabaseSync(w.path), live = db.prepare('SELECT tx_hash FROM evidence_creates WHERE superseded_at IS NULL').all().map((row) => row.tx_hash);
  db.close();
  assert.deepEqual(live, [second]);
});

test('a read made before the lock that meets a busy journal is refused as wallet_journal_busy', async (t) => {
  const w = wallet(t), journal = w.open();
  t.after(() => journal.close());
  w.faults.broadcast.push('drop');
  await journal.anchorEvidence(w.input());
  const holder = new DatabaseSync(w.path);
  t.after(() => holder.close());
  holder.exec('BEGIN EXCLUSIVE');
  await assert.rejects(journal.reconcilePaymentEvidence(w.input()), { code: 'wallet_journal_busy' });
});

test('a superseded named attempt cannot broadcast or answer for its live successor after reopen', async (t) => {
  const w = wallet(t);
  let journal = w.open();
  w.faults.broadcast.push('drop');
  const first = await journal.anchorEvidence(w.input());
  w.other();
  w.over.add(first.txHash);
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'unsigned');
  const second = await journal.anchorEvidence(w.input());
  journal.close(); journal = w.open(); t.after(() => journal.close());
  const broadcasts = w.calls.broadcast.length;
  await assert.rejects(journal.reconcilePaymentEvidence(w.input({ attempt: { outcome: 'sent', answer: first } })), { code: 'wallet_journal_stale_attempt' });
  assert.equal(w.calls.broadcast.length, broadcasts);
  assert.equal((await journal.readSignedProjection(w.input())).hash, second.txHash);
  assert.equal((await journal.reconcilePaymentEvidence(w.input({ attempt: { answer: second } }))).txHash, second.txHash);
  assert.equal(w.calls.sign, 2);
});


for (const method of ['anchorEvidence', 'reconcilePaymentEvidence']) for (const nonce of ['current', 'stale', 'unavailable']) test(`an applied CREATE is retained without duplicate broadcasts on ${method} with ${nonce} nonce`, async (t) => {
  const w = wallet(t);
  const broadcast = async ({ signedTransaction, txHash }) => {
    assert.equal(w.chain.applied.includes(txHash), false, 'the node rejects duplicate applied hashes');
    w.calls.broadcast.push(signedTransaction);
    // A qualified broadcaster lands this transaction once.
    w.chain.applied.push(txHash); w.chain.accountNonce = w.chain.signed[txHash];
  };
  const open = () => w.open({ broadcast, ...(nonce === 'current' ? {} : { readAccountNonce: async () => {
    if (nonce === 'unavailable') throw new Error('TEST nonce unavailable');
    return 0;
  } }) });
  let journal = open();
  const first = await journal.anchorEvidence(w.input());
  assert.equal(first.status, 'submitted');
  journal.close(); journal = open();
  t.after(() => journal.close());
  assert.deepEqual(await journal[method](w.input()), { status: 'applied', txHash: first.txHash });
  assert.equal(w.calls.sign, 1);
  assert.equal(w.calls.broadcast.length, 1);
  assert.equal((await journal.readSignedProjection(w.input())).hash, first.txHash);
});

test('initialization killed before journal ID insertion rolls back the schema and reopens', (t) => {
  const w = wallet(t, { file: true });
  const child = spawnSync(process.execPath, [CRASH_CHILD, w.path, w.chainFile, 'initialize'], { encoding: 'utf8', timeout: 60000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const db = new DatabaseSync(w.path);
  try { assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'evidence_creates'").get(), undefined); }
  finally { db.close(); }
  const journal = w.open();
  const id = journal.journalId;
  journal.close();
  const reopened = w.open();
  assert.equal(reopened.journalId, id);
  reopened.close();
});

test('an empty schema interrupted before its journal ID can finish initialization', (t) => {
  const w = wallet(t), initialized = w.open();
  initialized.close();
  const db = new DatabaseSync(w.path);
  db.prepare("DELETE FROM journal_meta WHERE key = 'journal-id'").run();
  db.close();
  const journal = w.open();
  assert.match(journal.journalId, /^[0-9a-f]{32}$/);
  journal.close();
});

test('simultaneous first opens serialize initialization and retain one journal ID', async (t) => {
  const w = wallet(t), barrier = new SharedArrayBuffer(4);
  const starts = [], answers = [], exits = [];
  for (let index = 0; index < 2; index++) {
    const worker = new Worker(new URL('./helpers/payment-evidence-wallet-initialize.mjs', import.meta.url), { workerData: { path: w.path, barrier } });
    t.after(() => worker.terminate());
    starts.push(new Promise((resolve, reject) => {
      worker.once('error', reject);
      worker.on('message', (message) => { if (message.ready) resolve(); });
    }));
    answers.push(new Promise((resolve, reject) => {
      worker.once('error', reject);
      worker.on('message', (message) => { if (!message.ready) resolve(message); });
    }));
    exits.push(new Promise((resolve, reject) => { worker.once('error', reject); worker.once('exit', resolve); }));
  }
  await Promise.all(starts);
  Atomics.store(new Int32Array(barrier), 0, 1); Atomics.notify(new Int32Array(barrier), 0);
  const results = await Promise.all(answers);
  assert.equal(results[0].error, undefined); assert.equal(results[1].error, undefined);
  assert.match(results[0].journalId, /^[0-9a-f]{32}$/);
  assert.equal(results[0].journalId, results[1].journalId);
  assert.deepEqual(await Promise.all(exits), [0, 0]);
});

test('a first open that cannot get the writer lock in time is refused as wallet_journal_busy', (t) => {
  const w = wallet(t), holder = new DatabaseSync(w.path);
  chmodSync(w.path, 0o600);
  holder.exec('BEGIN IMMEDIATE');
  t.after(() => holder.close());
  assert.throws(() => w.open(), { code: 'wallet_journal_busy' });
});

// Every wallet call has a deadline: a signer that never settles must not hold
// the journal's writer lock, and a broadcast that never settles leaves the kept
// CREATE live for reconcile.
test('a signCreate that never settles is refused at the deadline: nothing is kept and the journal answers again', async (t) => {
  const w = wallet(t), node = walletChain({ state: w.chain });
  let stopped = false;
  const hung = w.open({ signCreate: (_input, { signal }) => { signal.addEventListener('abort', () => { stopped = true; }); return new Promise(() => {}); } });
  const other = w.open();
  t.after(() => { hung.close(); other.close(); });
  await assert.rejects(hung.anchorEvidence(w.input()), { code: 'wallet_sign_timeout' });
  assert.ok(stopped, 'the signer is told to stop');
  assert.equal((await hung.reconcilePaymentEvidence(w.input())).status, 'unsigned', 'the same handle is not wedged');
  assert.equal((await other.reconcilePaymentEvidence(w.input())).status, 'unsigned', 'another handle is not locked out');
  assert.equal(await hung.readSignedProjection(w.input()), null, 'nothing was kept');
  assert.equal(node.chain.signed && Object.keys(w.chain.signed).length, 0, 'nothing was signed');
  assert.equal((await other.anchorEvidence(w.input())).status, 'submitted');
});

test('a broadcast that never settles is a timeout that keeps the signed CREATE; reconcile answers pending for it', async (t) => {
  const w = wallet(t);
  let stopped = false;
  const journal = w.open({ broadcast: (_sent, { signal }) => { signal.addEventListener('abort', () => { stopped = true; }); return new Promise(() => {}); } });
  t.after(() => journal.close());
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_broadcast_timeout' });
  assert.ok(stopped, 'the broadcast is told to stop');
  const kept = await journal.readSignedProjection(w.input());
  assert.ok(kept, 'the signed CREATE is kept');
  const answer = await journal.reconcilePaymentEvidence(w.input());
  assert.deepEqual([answer.status, answer.txHash], ['pending', kept.hash]);
  assert.equal(w.calls.sign, 1, 'never signed again');
});

test('a journal in a directory others can write, or reached through a symbolic link, is refused before a file is made', (t) => {
  const w = wallet(t), open = (path) => createPaymentEvidenceWalletJournal({ path, readTimeoutMs: 200, signCreate() {}, broadcast() {}, readAccountNonce() {}, readTransactionState() {}, readNetworkInfo() {} });
  const shared = join(w.dir, 'shared'), linked = join(w.dir, 'linked');
  mkdirSync(shared); chmodSync(shared, 0o777);
  symlinkSync(w.dir, linked);
  assert.throws(() => open(join(shared, 'journal.sqlite')), /not writable by others/);
  chmodSync(shared, 0o770);
  assert.throws(() => open(join(shared, 'journal.sqlite')), /not writable by others/, 'a writable group is not private either');
  assert.throws(() => open(join(linked, 'journal.sqlite')), /without symbolic links/);
  assert.equal(existsSync(join(shared, 'journal.sqlite')), false, 'no file was made');
  chmodSync(shared, 0o700);
  open(join(shared, 'journal.sqlite')).close();
});

for(const failedSigner of [false,true])test(`owning journal recovers an unknown empty attempt after restart, signer failed=${failedSigner}`,async t=>{
 const w=wallet(t);let journal=w.open(),id=journal.journalId;
 if(failedSigner){w.faults.sign.push('throw');await assert.rejects(journal.anchorEvidence(w.input()),/before signing/);}
 const attempt={outcome:'unknown'};
 await assert.rejects(journal.reconcilePaymentEvidence({...w.input(),attempt}),{code:'wallet_journal_unknown_attempt'});
 journal.close();journal=w.open();t.after(()=>journal.close());
 const result=await journal.ensureEvidence({...w.input(),expectedJournalId:id,attempt});
 assert.equal(result.status,'submitted');assert.equal(w.calls.signed.length,1);assert.equal(w.chain.applied.length,1);
 assert.equal((await journal.ensureEvidence({...w.input(),expectedJournalId:id,attempt})).status,'applied');
 assert.equal(w.calls.signed.length,1);
});

for(const expected of [undefined,'TEST-other-owner'])test(`owner-checked evidence refuses a missing or changed journal owner ${expected}`,async t=>{
 const w=wallet(t),journal=w.open();t.after(()=>journal.close());
 await assert.rejects(journal.ensureEvidence({...w.input(),expectedJournalId:expected}),{code:'wallet_journal_changed'});
 assert.equal(w.calls.sign,0);assert.equal(w.calls.broadcast.length,0);
});

test('owner-checked preparation rechecks the job authorization right before signing, and again before broadcasting',async t=>{
 const w=wallet(t),journal=w.open();t.after(()=>journal.close());
 await assert.rejects(journal.ensureEvidence({...w.input(),expectedJournalId:journal.journalId,authorize:async()=>false}),{code:'wallet_not_authorized'});
 assert.equal(w.calls.sign,0);
 let checks=0;
 await assert.rejects(journal.ensureEvidence({...w.input(),expectedJournalId:journal.journalId,authorize:()=>++checks===1}),{code:'wallet_not_authorized'});
 assert.equal(w.calls.sign,0,'withdrawn after entry: nothing is signed');assert.equal(await journal.readSignedProjection(w.input()),null);
 await journal.ensureEvidence({...w.input(),expectedJournalId:journal.journalId,authorize:()=>true});
 assert.equal(w.calls.signed.length,1);assert.equal(w.calls.broadcast.length,1);assert.equal(w.chain.applied.length,1);
});

test('authorization withdrawn while the wallet signs keeps that one signature and broadcasts nothing until it is back',async t=>{
 const w=wallet(t),journal=w.open();t.after(()=>journal.close());
 let allowed=true;const input={...w.input(),expectedJournalId:journal.journalId,authorize:()=>allowed};
 w.faults.sign.push(()=>{allowed=false;});
 await assert.rejects(journal.ensureEvidence(input),{code:'wallet_not_authorized'});
 assert.equal(w.calls.sign,1);assert.equal(w.calls.broadcast.length,0);assert.ok(await journal.readSignedProjection(w.input()));
 allowed=true;await journal.ensureEvidence(input);
 assert.equal(w.calls.signed.length,1);assert.equal(w.calls.broadcast.length,1);assert.equal(w.chain.applied.length,1);
});

// The kept CREATE's fate is read before a successor is signed, and those reads take time.
// Authorization lost during either read, as a refusal or as a thrown fence error, signs
// nothing, leaves the dead CREATE live (the supersession is part of the refused step), and
// once authorization is back exactly one successor is signed and applied.
for(const [read,lost] of [['nonce','withdrawn'],['state','withdrawn'],['nonce','fenced'],['state','fenced']])test(`authorization ${lost} during the kept CREATE's ${read} read signs no successor`,async t=>{
 const w=wallet(t),journal=w.open();t.after(()=>journal.close());
 w.faults.broadcast.push('drop');const first=await journal.anchorEvidence(w.input());w.other();w.other();
 w.over.add(first.txHash);
 let gone=false;
 const authorize=()=>{if(gone&&lost==='fenced')throw Object.assign(new Error('TEST job fence lost'),{code:'seller_state_fenced'});return !gone;};
 const input={...w.input(),expectedJournalId:journal.journalId,attempt:{outcome:'sent',answer:first},authorize};
 w.faults[read].push(()=>{gone=true;});
 await assert.rejects(journal.ensureEvidence(input),{code:lost==='fenced'?'seller_state_fenced':'wallet_not_authorized'});
 assert.equal(w.calls.sign,1,'no successor is signed');assert.equal(w.calls.broadcast.length,1);
 assert.equal((await journal.readSignedProjection(w.input())).hash,first.txHash,'the dead CREATE stays the live row');
 const db=new DatabaseSync(w.path,{readonly:true});
 try{assert.equal(db.prepare('SELECT COUNT(*) AS n FROM evidence_creates WHERE superseded_at IS NOT NULL').get().n,0);}finally{db.close();}
 gone=false;const retried=await journal.ensureEvidence(input);
 assert.equal(w.calls.sign,2,'one successor once authorization is back');assert.notEqual(retried.txHash,first.txHash);assert.equal(w.chain.applied.length,1);
});

test('a broadcast is made only while authorized: a withdrawal queued by the answer that permitted it cannot come between the check and the broadcast',async t=>{
 const w=wallet(t),clock=confirmationClock(),journal=w.open({now:clock.now});t.after(()=>journal.close());
 w.faults.broadcast.push('drop');const first=await journal.anchorEvidence(w.input());
 clock.advance();
 // The first answer permits the signing lease's own check; the second permits the broadcast and queues the withdrawal.
 let allowed=true,asked=0,broadcastsWithdrawn=0;
 const authorize=()=>{const answer=allowed;if(++asked===2)queueMicrotask(()=>{allowed=false;});return answer;};
 w.faults.broadcast.push(()=>{if(!allowed)broadcastsWithdrawn++;});
 const result=await journal.ensureEvidence({...w.input(),expectedJournalId:journal.journalId,attempt:{outcome:'sent',answer:first},authorize});
 assert.equal(broadcastsWithdrawn,0,'no broadcast after the withdrawal');assert.equal(result.txHash,first.txHash);assert.equal(w.calls.sign,1);
});

for(const [label,authorize] of [['rejects',async()=>{throw new Error('TEST authorization failed');}],['resolves true',async()=>true],['a truthy value',()=>1]])test(`evidence authorization that answers ${label} is not true: nothing is signed or sent and nothing is left unhandled`,async t=>{
 const w=wallet(t),journal=w.open();t.after(()=>journal.close());
 await assert.rejects(journal.ensureEvidence({...w.input(),expectedJournalId:journal.journalId,authorize}),{code:'wallet_not_authorized'});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(w.calls.sign,0);assert.equal(w.calls.broadcast.length,0);assert.equal(await journal.readSignedProjection(w.input()),null);
});

test('evidence is re-checked after the wallet signs: a refused re-check sends nothing, keeps the signed CREATE, and keeps its own code',async t=>{
 const w=wallet(t),journal=w.open();t.after(()=>journal.close());
 let verified=true;
 const input={...w.input(),expectedJournalId:journal.journalId,authorize:()=>true,recheck:async()=>{if(!verified)throw Object.assign(new Error('TEST transfer no longer verifies'),{code:'TEST-transfer-gone'});}};
 w.faults.sign.push(()=>{verified=false;});
 await assert.rejects(journal.ensureEvidence(input),{code:'TEST-transfer-gone'});
 assert.equal(w.calls.sign,1);assert.equal(w.calls.broadcast.length,0);
 const kept=await journal.readSignedProjection(w.input());assert.ok(kept);
 verified=true;const sent=await journal.ensureEvidence(input);
 assert.equal(w.calls.sign,1,'the kept CREATE is sent, not signed anew');assert.equal(sent.txHash,kept.hash);assert.equal(w.calls.broadcast.length,1);
});

test('a kept CREATE is re-checked after its fate is read, and authorized in the same step as its broadcast',async t=>{
 const w=wallet(t),clock=confirmationClock(),journal=w.open({now:clock.now});t.after(()=>journal.close());
 w.faults.broadcast.push('drop');const first=await journal.anchorEvidence(w.input());
 clock.advance();
 const order=[];
 w.faults.nonce.push(()=>{order.push('nonce');});w.faults.state.push(()=>{order.push('state');});w.faults.broadcast.push(()=>{order.push('broadcast');});
 await journal.ensureEvidence({...w.input(),expectedJournalId:journal.journalId,attempt:{outcome:'sent',answer:first},
   authorize:()=>{order.push('authorize');return true;},recheck:async()=>{order.push('recheck');}});
 // The authorization asked before the wallet may sign can come before or after the reads; the one after the re-check is the broadcast's.
 const cut=order.indexOf('recheck'),before=order.slice(0,cut);
 assert.deepEqual(order.slice(cut),['recheck','authorize','broadcast']);
 assert.deepEqual(before.filter(step=>step!=='authorize'),['nonce','state']);
 assert.ok(before.filter(step=>step==='authorize').length<=1);
});

test('an evidence re-check that is not a function is refused before anything is signed',async t=>{
 const w=wallet(t),journal=w.open();t.after(()=>journal.close());
 await assert.rejects(journal.ensureEvidence({...w.input(),expectedJournalId:journal.journalId,authorize:()=>true,recheck:true}),TypeError);
 assert.equal(w.calls.sign,0);assert.equal(w.calls.broadcast.length,0);
});

test('a withdrawal while the wallet reads the nonce does not end the process and signs no successor',t=>{
 const w=wallet(t),child=spawnSync(process.execPath,[fileURLToPath(new URL('./helpers/payment-evidence-authorization-withdrawn.mjs',import.meta.url)),w.path],{encoding:'utf8',timeout:60000});
 assert.equal(child.status,0,child.stderr);assert.deepEqual(JSON.parse(child.stdout),{signs:1,code:'wallet_not_authorized'});
});

test('an accepted legacy name survives a lost successor broadcast answer',async t=>{
 const w=wallet(t);let journal=w.open();
 w.faults.broadcast.push('drop');const first=await journal.anchorEvidence(w.input());w.other();w.other();
 w.over.add(first.txHash);
 const attempt={outcome:'sent',answer:first},input={...w.input(),expectedJournalId:journal.journalId,attempt};
 w.faults.broadcast.push('throw');await assert.rejects(journal.ensureEvidence(input),/unreachable/);
 const kept=await journal.readSignedProjection(w.input());assert.notEqual(kept.hash,first.txHash);journal.close();
 journal=w.open();t.after(()=>journal.close());
 const result=await journal.ensureEvidence(input);assert.equal(result.txHash,kept.hash);assert.equal(w.calls.signed.length,2);assert.equal(w.chain.applied.length,1);
});

for(const attempt of [{outcome:'sent'},{outcome:'unknown',answer:{txHash:null}},{outcome:'unknown',answer:{txHash:'TEST-malformed'}},{outcome:'sent',answer:{txHash:'a'.repeat(64)}}])test(`owner recovery rejects an unbound legacy answer ${JSON.stringify(attempt)}`,async t=>{
 const w=wallet(t),journal=w.open();t.after(()=>journal.close());
 await journal.ensureEvidence({...w.input(),expectedJournalId:journal.journalId});
 await assert.rejects(journal.ensureEvidence({...w.input(),expectedJournalId:journal.journalId,attempt}),{code:'wallet_journal_unknown_attempt'});
 assert.equal(w.calls.signed.length,1);assert.equal(w.calls.broadcast.length,1);
});

for(const cut of ['checkpoint','signing','committed','broadcast','answer'])test(`owner checkpoint survives process interruption at ${cut}`,async t=>{
 const w=wallet(t,{file:true}),checkpoint=join(w.dir,'work.json'),initialized=w.open(),owner=initialized.journalId;initialized.close();
 const child=spawnSync(process.execPath,[fileURLToPath(new URL('./helpers/payment-evidence-owner-crash.mjs',import.meta.url)),w.path,w.chainFile,checkpoint,cut],{encoding:'utf8',timeout:60000});
 assert.equal(child.signal,'SIGKILL',child.stderr);const work=JSON.parse(readFileSync(checkpoint,'utf8'));assert.equal(work.expectedJournalId,owner);w.reload();
 let later=0;const journal=w.open({now:()=>Date.now()+later});t.after(()=>journal.close());
 if (cut === 'committed') {
   await assert.rejects(journal.ensureEvidence(work), { code: 'outcome_unknown' });
   assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [0, 0], 'nothing signed, confirmed or sent');
   later = 600_000;
 }
 const answer=await journal.ensureEvidence(work);
 assert.ok(['submitted','applied'].includes(answer.status));assert.equal(w.chain.applied.length,1);
 const projection=await journal.readSignedProjection(work);assert.equal(projection.hash,answer.txHash);assert.deepEqual(work.artifact,w.input().artifact);
 assert.equal((await journal.ensureEvidence(work)).status,'applied');assert.equal(w.chain.applied.length,1);
 assert.equal(new Set(w.calls.broadcast).size,w.calls.broadcast.length?1:0);
 if (cut === 'committed') assert.deepEqual([answer.status, w.calls.sign, w.calls.broadcast.length], ['submitted', 0, 1]);
});


test('concurrent owner-checked handles reuse the CREATE prepared under the signing lock',async t=>{
 const w=wallet(t),node=walletChain({state:w.chain});let enter,release,signs=0;
 const entered=new Promise(resolve=>{enter=resolve;}),gate=new Promise(resolve=>{release=resolve;});t.after(()=>release());
 const first=w.open({signCreate:async input=>{signs++;enter();await gate;return node.signCreate(input);}}),second=w.open();t.after(()=>{first.close();second.close();});
 const input={...w.input(),expectedJournalId:first.journalId,attempt:{outcome:'unknown'}},one=first.ensureEvidence(input);await entered;const two=second.ensureEvidence(input);release();
 const [a,b]=await Promise.all([one,two]);assert.equal(a.txHash,b.txHash);assert.equal(signs+w.calls.sign,1);assert.equal(w.chain.applied.length,1);assert.equal(new Set(w.calls.broadcast).size,1);
});

function proveDuringWait(w, txHash) {
  w.over.add(txHash);
  w.proofs.set(txHash, { block: { number: 111, hash: 'ab'.repeat(32) }, build: '1.0.0-rc.33' });
}

function assertProgressOnly(w, txHash) {
  const db = new DatabaseSync(w.path);
  try {
    const row = db.prepare('SELECT value FROM journal_meta WHERE key = ?').get('never-executed:' + txHash);
    assert.deepEqual(JSON.parse(row?.value ?? 'null')?.proof, w.proofs.get(txHash));
    assert.deepEqual(db.prepare('SELECT tx_hash, superseded_at, nonce_free FROM evidence_creates').all(),
      [{ tx_hash: txHash, superseded_at: null, nonce_free: 0 }]);
    assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [1, 1]);
  } finally { db.close(); }
}

test('a proven evidence CREATE waits a full day and its hash must still check out', async t => {
  let at = 1_800_000_000_000;
  const w = wallet(t), now = () => at, journal = w.open({ now });
  t.after(() => journal.close());
  w.faults.broadcast.push('drop');
  const { txHash } = await journal.anchorEvidence(w.input());
  const db = new DatabaseSync(w.path);
  try {
    db.prepare('INSERT OR REPLACE INTO journal_meta (key,value) VALUES (?,?)').run(
      'confirmation-wait:' + txHash, JSON.stringify({ count: 8, lastAt: now(), code: 'outcome_unknown' }));
  } finally { db.close(); }
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'outcome_unknown', message: /waiting for its next confirmation/ });
  proveDuringWait(w, txHash);
  at += 86_399_999;
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'outcome_unknown' });
  assertProgressOnly(w, txHash);
  at++;
  assert.equal((await journal.reconcilePaymentEvidence(w.input())).status, 'unsigned');
  w.over.delete(txHash);
  await assert.rejects(journal.anchorEvidence(w.input()), /no clear answer/);
  assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [1, 1]);
  w.over.add(txHash);
  w.network.answer = activeFork(7);
  w.faults.sign.push({ nonce: 1, signedOver: CHAIN_BOUND('7') });
  const replacement = await journal.anchorEvidence(w.input());
  assert.notEqual(replacement.txHash, txHash);
  assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [2, 2]);
});

async function checkReplacement(w, journal, txHash, finishWait) {
  w.network.answer = activeFork(7);
  w.faults.sign.push({ nonce: 1, signedOver: CHAIN_BOUND('7') });
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_journal_conflict', message: /earlier signature form/ });
  assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [1, 1]);
  proveDuringWait(w, txHash);
  await finishWait();
  assertProgressOnly(w, txHash);
  const result = await journal.anchorEvidence(w.input());
  assert.equal(result.status, 'submitted');
  assert.notEqual(result.txHash, txHash);
  assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [2, 2]);
  const sent = JSON.parse(w.calls.broadcast[1]);
  assert.equal(sent.hash, result.txHash);
  assert.equal(sent.content.nonce, 1);
  assert.equal(verifyDemosSignature({
    address: SDK_WALLET_ADDRESS, message: CHAIN_BOUND('7')(sent.hash), signature: sent.signature.data,
  }), true);
  assert.deepEqual(await journal.anchorEvidence(w.input()), { status: 'applied', txHash: result.txHash });
  assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [2, 2]);
}

// The reader can report never-executed without returning a reusable block proof.
test('a saved confirmation wait covers lane recovery and replacement after reopen', async t => {
  const w = wallet(t);
  let at = 1_800_000_000_000;
  const now = () => at, firstJournal = w.open({ now });
  w.faults.broadcast.push('drop');
  const { txHash } = await firstJournal.anchorEvidence(w.input());
  const original = JSON.parse(w.calls.broadcast[0]), canSend = evidenceResendCheck(firstJournal);
  assert.equal(canSend(original), false);
  at += 600_000;
  assert.equal(canSend(original), true);
  assert.equal(canSend({ ...original, signature: null }), false);
  firstJournal.close();
  const db = new DatabaseSync(w.path);
  try {
    db.prepare('INSERT OR REPLACE INTO journal_meta (key,value) VALUES (?,?)').run(
      'confirmation-wait:' + txHash, JSON.stringify({ count: 0, lastAt: at, code: 'confirm_rejected' }));
  } finally { db.close(); }
  const journal = w.open({ now });
  t.after(() => journal.close());
  assert.equal(evidenceResendCheck(journal)(original), false);
  w.network.answer = activeFork(7);
  w.over.add(txHash);
  assert.equal(w.proofs.has(txHash), false);
  at += 599_999;
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'outcome_unknown', message: /waiting for its next confirmation/ });
  assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [1, 1]);
  at++;
  w.faults.sign.push({ nonce: 1, signedOver: CHAIN_BOUND('7') });
  const result = await journal.anchorEvidence(w.input());
  assert.notEqual(result.txHash, txHash);
  assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [2, 2]);
  assert.equal(evidenceResendCheck(journal)(original), false);
});

test('after reopen proof progresses but the saved wait still covers lane recovery and replacement', async t => {
  const w = wallet(t);
  let at = 1_800_000_000_000;
  const now = () => at, firstJournal = w.open({ now });
  w.faults.broadcast.push('drop');
  const { txHash } = await firstJournal.anchorEvidence(w.input());
  const original = JSON.parse(w.calls.broadcast[0]), canSend = evidenceResendCheck(firstJournal);
  assert.equal(canSend(original), false);
  at += 599_999;
  await assert.rejects(firstJournal.anchorEvidence(w.input()), { code: 'outcome_unknown', message: /waiting for its next confirmation/ });
  assert.deepEqual([w.calls.sign, w.calls.broadcast.length], [1, 1]);
  at++;
  assert.equal(canSend(original), true);
  assert.equal(canSend({ ...original, signature: null }), false);
  firstJournal.close();
  const db = new DatabaseSync(w.path);
  try {
    db.prepare('INSERT OR REPLACE INTO journal_meta (key,value) VALUES (?,?)').run(
      'confirmation-wait:' + txHash, JSON.stringify({ count: 0, lastAt: at, code: 'confirm_rejected' }));
  } finally { db.close(); }
  const journal = w.open({ now });
  t.after(() => journal.close());
  assert.equal(evidenceResendCheck(journal)(original), false);
  at += 599_999;
  await assert.rejects(journal.anchorEvidence(w.input()), { code: 'confirm_rejected', message: /waiting for its next confirmation/ });
  await checkReplacement(w, journal, txHash, async () => {
    await assert.rejects(journal.anchorEvidence(w.input()), { code: 'outcome_unknown', message: /waiting for its next confirmation/ });
    at++;
  });
  assert.equal(evidenceResendCheck(journal)(original), false);
});

test('a damaged confirmation wait holds the proven CREATE until the repaired interval ends', async t => {
  let at = 1_800_000_000_000;
  const w = wallet(t), journal = w.open({ now: () => at });
  t.after(() => journal.close());
  w.faults.broadcast.push('drop');
  const { txHash } = await journal.anchorEvidence(w.input());
  const db = new DatabaseSync(w.path);
  try {
    const damage = () => db.prepare('UPDATE journal_meta SET value = ? WHERE key = ?')
      .run('{', 'confirmation-wait:' + txHash);
    assert.equal(damage().changes, 1);
    await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_journal_conflict', message: /saved confirmation time cannot be read/ });
    await assert.rejects(journal.anchorEvidence(w.input()), { code: 'outcome_unknown', message: /waiting for its next confirmation/ });
    const repaired = db.prepare('SELECT value FROM journal_meta WHERE key = ?').get('confirmation-wait:' + txHash);
    // The failed live retry repaired the wait. Leave it unreadable at the proof step too.
    assert.equal(damage().changes, 1);
    await checkReplacement(w, journal, txHash, async () => {
      await assert.rejects(journal.anchorEvidence(w.input()), { code: 'wallet_journal_conflict', message: /saved confirmation time cannot be read/ });
      assertProgressOnly(w, txHash);
      db.prepare('UPDATE journal_meta SET value = ? WHERE key = ?').run(repaired.value, 'confirmation-wait:' + txHash);
      at += 599_999;
      await assert.rejects(journal.anchorEvidence(w.input()), { code: 'outcome_unknown' });
      at++;
    });
  } finally { db.close(); }
});
