// A signed payment-evidence CREATE the chain never executes: how long it holds the wallet's account number, what ends that hold, and
// what is signed and sent at each step. The real adapter, reservations and native transport run over a scripted chain that keeps the
// node's reference block and account number rules (helpers/evidence-write-chain.mjs). No network, wallet package or funds.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { signatureDomainPrefix } from '../src/dacs/transaction-signature-domain.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { createEvidenceReadback } from '../src/wallet/payment-evidence-readback.mjs';
import { FATE_UNPROVEN } from '../src/wallet/storage-write-fate.mjs';
import { provenUsedNumberContent } from '../src/wallet/used-number-proof.mjs';
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { JOB_IDS } from './helpers/native-create-world.mjs';
import { address, causeText, evidenceAdapter, evidenceChain as makeChain, evidenceOf, memoryJournal, pins, signText } from './helpers/evidence-write-chain.mjs';
import { nativePaymentContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';

// The two absence indexes report how far they searched for a window proof.
const evidenceChain = options => makeChain({ reviewed: true, notFoundMode: '404', ...options });

// Signed at block 100: eligible to close at block 111 (11 blocks past signing), and proven never-executed at 127 (16 blocks past closing).
const REFERENCE = 100, CLOSE_AT = 111, OVER = 127;
const NEVER = { state: 'never-executed', numberUsedBy: null, sameLogicalAddress: false }, PENDING = { state: 'pending' };
// Over as well, while the storage address has the program of another write that this node does not name.
const OTHER_RECORD = { ...NEVER, sameLogicalAddress: true };
const outcome = promise => promise.then(answer => answer.status ?? answer.txHash, error => error.code);
const settlements = ({ approval }, outcomeName) => approval.settlements.filter(row => row.outcome === outcomeName).length;

/** A wallet that signed the evidence of order `a` at block 100 and tried to send it once, with what that try answered in `sent`. */
async function signedOnce({ reviewed = true, before = () => {}, journal } = {}) {
  const chain = evidenceChain({ reviewed, head: REFERENCE }), wallet = evidenceAdapter({ chain, journal });
  const kept = await wallet.adapter.signCreate(evidenceOf('a'));
  before(chain, kept);
  const sent = await outcome(wallet.adapter.broadcast(kept));
  return { chain, wallet, kept, sent, state: (retained = kept) => wallet.adapter.readTransactionState(retained), sign: label => wallet.adapter.signCreate(evidenceOf(label)),
    counts: () => ({ signatures: wallet.signatures, sends: chain.broadcasts.length }) };
}
const dropped = chain => { chain.onBroadcast = () => 'dropped'; };
const droppedStatus = hash => (message, data) => message === 'getTransactionStatus' && data.hash === hash
  ? { result: 200, response: { state: 'dropped' }, extra: null, require_reply: false } : undefined;
// A missing transaction in the fixture indexes is not a dropped status. Model the
// node's explicit answer for this dispatch only, preserving injected read failures.
function reportDropForResend(chain, kept) {
  const reply = chain.reply;
  chain.reply = async (message, data) => {
    const answer = await reply(message, data);
    if (answer !== undefined || message !== 'getTransactionStatus' || data.hash !== kept.txHash || chain.broadcasts.length !== 1) return answer;
    return { result: 200, response: { state: 'dropped' }, extra: null, require_reply: false };
  };
}
const WAYS = [
  { title: 'refused at its confirmation because its reference block is too old', before: chain => chain.later(11), sent: 'outcome_unknown', sends: 0 },
  { title: 'accepted and never put in a block', before: dropped, sent: 'accepted', sends: 1 },
  { title: 'recorded in a block as failed with the status failed', before: chain => { chain.onBroadcast = () => 'fails'; }, sent: 'accepted', sends: 1 },
  { title: 'recorded in a block as failed with the status included', before: chain => { chain.onBroadcast = () => 'fails'; chain.failedState = 'included'; }, sent: 'accepted', sends: 1,
    prove: chain => { chain.failedState = 'failed'; } },
];
for (const { title, before, sent, sends, prove } of WAYS) {
  test(`an evidence write ${title} holds the wallet until it is closed and the chain proves it is over, and then one other is signed at its number`, async () => {
    const r = await signedOnce({ before });
    assert.deepEqual([r.sent, r.counts()], [sent, { signatures: 1, sends }]);
    if (r.chain.head < CLOSE_AT) {
      r.chain.head = CLOSE_AT - 1;
      assert.deepEqual(await r.state(), PENDING, 'before the fair-chance window the write is not closed');
      assert.equal((await r.wallet.reservation()).active.signed.closed, undefined);
    }
    const closeBlock = Math.max(CLOSE_AT, r.chain.head), overBlock = closeBlock + 16;
    r.chain.head = closeBlock;
    assert.deepEqual(await r.state(), PENDING, 'closing alone frees nothing');
    assert.equal((await r.wallet.reservation()).active.signed.closed.block.number, closeBlock);
    assert.equal(await outcome(r.wallet.adapter.broadcast(r.kept)), 'retained_transaction_invalid', 'closed bytes are never confirmed or sent again');
    assert.equal(r.counts().sends, sends);
    r.chain.head = overBlock - 1;
    assert.deepEqual(await r.state(), PENDING, 'one block before the end');
    assert.match(causeText(r.wallet.causes.at(-1)), new RegExp(`once block ${overBlock} is confirmed`));
    assert.equal(await outcome(r.sign('b')), 'signer_lane_busy', 'another order waits');
    assert.equal((await r.wallet.reservation()).active.signed.txHash, r.kept.txHash);

    r.chain.later();
    if (prove) {
      assert.deepEqual([await r.state(), (await r.wallet.reservation()).active.signed.txHash], [PENDING, r.kept.txHash], 'held until its status says that it failed, too');
      prove(r.chain);
    }
    assert.deepEqual(await r.state(), NEVER);
    const { active, floor } = await r.wallet.reservation();
    assert.deepEqual([active, floor <= r.kept.nonce, settlements(r.wallet, 'released'), settlements(r.wallet, 'spent')], [null, true, 1, 0], 'the hold and its approval ended; the number stays free');
    assert.deepEqual(await r.state(), NEVER, 'the same bytes are decided again without their reservation');
    assert.equal(await outcome(r.wallet.adapter.broadcast(r.kept)), 'retained_transaction_invalid', 'the ended bytes are never sent again');

    r.chain.onBroadcast = () => {};
    const next = await r.sign('a');
    assert.deepEqual([next.nonce, next.txHash === r.kept.txHash], [r.kept.nonce, false]);
    assert.equal(await outcome(r.wallet.adapter.broadcast(next)), 'accepted');
    assert.deepEqual(await r.state(next), { state: 'applied' });
    assert.deepEqual([r.chain.programs(evidenceOf('a').logicalAddress), r.counts(), settlements(r.wallet, 'spent')], [[next.txHash], { signatures: 2, sends: sends + 1 }, 1]);
  });
}

test('a drop before the last executable block leaves the original record free to land in that block', async () => {
  const { chain, wallet, kept, state, counts } = await signedOnce({ before: dropped });
  chain.reply = droppedStatus(kept.txHash);
  chain.head = CLOSE_AT - 1;
  assert.deepEqual(await state(), PENDING);
  assert.equal((await wallet.reservation()).active.signed.closed, undefined);
  assert.deepEqual(chain.makeBlock([kept.txHash]).executed, [kept.txHash]);
  chain.later();
  chain.reply = () => undefined;
  assert.deepEqual(await state(), { state: 'applied' });
  assert.deepEqual(chain.programs(evidenceOf('a').logicalAddress), [kept.txHash]);
  assert.deepEqual([counts(), settlements(wallet, 'spent'), settlements(wallet, 'released')], [{ signatures: 1, sends: 1 }, 1, 0]);
});

for (const variant of ['body present', 'stale search', 'extra status field', 'extra body field', '0.9.8', 'unknown build']) {
  test(`a drop cannot close the evidence write with ${variant}`, async () => {
    const chain = evidenceChain({ rule: variant === '0.9.8' ? 'old' : 'new' }), wallet = evidenceAdapter({ chain });
    const kept = await wallet.adapter.signCreate(evidenceOf('a'));
    dropped(chain);
    assert.equal(await outcome(wallet.adapter.broadcast(kept)), 'accepted');
    const drop = droppedStatus(kept.txHash), before = await wallet.reservation();
    chain.reply = (message, data) => {
      if (message === 'getNetworkInfo' && variant === 'unknown build') return otherInfo;
      const status = drop(message, data);
      if (status && variant === 'extra status field') status.response.hash = kept.txHash;
      if (message !== 'getTxByHash' || data.hash !== kept.txHash) return status;
      if (variant === 'body present') return { result: 200, response: chain.broadcasts[0], extra: null, require_reply: false };
      if (variant === 'stale search' || variant === 'extra body field') {
        const extra = { reason: 'not_found', checkedThroughBlock: chain.head };
        if (variant === 'stale search') extra.checkedThroughBlock--;
        else extra.unexpected = true;
        return { result: 404, response: null, extra, require_reply: false };
      }
      return undefined;
    };
    for (const height of [CLOSE_AT, OVER]) {
      chain.head = height;
      assert.deepEqual(await wallet.adapter.readTransactionState(kept), PENDING);
      assert.deepEqual(await wallet.reservation(), before);
    }
    assert.deepEqual([wallet.signatures, chain.broadcasts.length, wallet.approval.settlements.length], [1, 1, 0]);
  });
}

for (const [title, at, rule] of [
  ['the body read reaches a node of the same build', 'getTxByHash', 'new'],
  ['the body read reaches a node without a last block', 'getTxByHash', 'old'],
  ['the closing block read reaches a node of the same build', 'getBlockByNumber', 'new'],
  ['the closing block read reaches a node without a last block', 'getBlockByNumber', 'old'],
]) {
  test(`a drop marks nothing when the connection changes and ${title}`, async () => {
    const { chain, wallet, kept, state, counts } = await signedOnce({ before: dropped });
    const drop = droppedStatus(kept.txHash), before = await wallet.reservation();
    chain.head = CLOSE_AT;
    chain.reply = (message, data) => {
      if (message === at && chain.connection !== 'TEST-next') Object.assign(chain, { connection: 'TEST-next', rule });
      return drop(message, data);
    };
    assert.deepEqual(await state(), PENDING);
    assert.equal(chain.connection, 'TEST-next');
    assert.deepEqual([await wallet.reservation(), counts()], [before, { signatures: 1, sends: 1 }]);
    if (rule === 'old') {
      assert.equal(await outcome(wallet.adapter.broadcast(kept)), 'accepted', 'the same bytes can still be tried again');
      assert.deepEqual(chain.broadcasts.map(tx => JSON.stringify(tx)), [kept.signedTransaction, kept.signedTransaction]);
      assert.equal(wallet.signatures, 1);
      return;
    }
    assert.deepEqual(await state(), PENDING);
    assert.equal((await wallet.reservation()).active.signed.closed.block.number, CLOSE_AT, 'one connection for the whole reading closes the bytes');
    chain.head = OVER;
    assert.deepEqual([await state(), counts()], [NEVER, { signatures: 1, sends: 1 }]);
  });
}

for (const change of ['pending', 'body present', 'listed hash']) {
  test(`a drop cannot end a closed write when the window proof finds ${change}`, async () => {
    const { chain, wallet, kept, state, counts } = await signedOnce({ before: dropped });
    const drop = droppedStatus(kept.txHash);
    chain.reply = drop;
    chain.head = CLOSE_AT;
    assert.deepEqual(await state(), PENDING);
    const closed = await wallet.reservation();
    assert.equal(closed.active.signed.closed.block.number, CLOSE_AT);
    chain.head = OVER;
    let scanned = false, changed = false;
    chain.reply = (message, data) => {
      if (message === 'getBlockByNumber') {
        if (data.blockNumber === OVER) scanned = true;
        if (change === 'listed hash' && data.blockNumber === REFERENCE + 1) {
          changed = true;
          return { result: 200, require_reply: false, extra: null, response: { number: data.blockNumber, status: 'confirmed',
            hash: chain.blockHash(data.blockNumber), content: { previousHash: chain.blockHash(data.blockNumber - 1), ordered_transactions: [kept.txHash] } } };
        }
      }
      if (scanned && data.hash === kept.txHash && (change === 'pending' && message === 'getTransactionStatus'
          || change === 'body present' && message === 'getTxByHash')) {
        changed = true;
        return { result: 200, require_reply: false, extra: null, response: change === 'pending' ? { state: 'pending' } : chain.broadcasts[0] };
      }
      return drop(message, data);
    };
    assert.deepEqual(await state(), PENDING);
    assert.equal(changed, true);
    assert.deepEqual(await wallet.reservation(), closed);
    assert.deepEqual([counts(), settlements(wallet, 'released')], [{ signatures: 1, sends: 1 }, 0]);
  });
}

test('another order signs at the freed number by the same proof, without a separate read of the ended write', async () => {
  const r = await signedOnce({ before: dropped });
  r.chain.head = CLOSE_AT;
  assert.equal(await outcome(r.sign('b')), 'signer_lane_busy', 'first attempt closes the held write without freeing it');
  r.chain.head = OVER;
  r.chain.onBroadcast = () => {};
  assert.equal((await r.sign('b').catch(error => error)).nonce, r.kept.nonce);
  assert.deepEqual([r.wallet.signatures, settlements(r.wallet, 'released')], [2, 1]);
});

test('a busy node holds the write, and the same bytes go out once it answers', async () => {
  const r = await signedOnce({ before: chain => { chain.onConfirm = () => 'busy'; } });
  assert.deepEqual([r.sent, await r.state(), r.counts()], ['outcome_unknown', PENDING, { signatures: 1, sends: 0 }]);
  assert.equal(await outcome(r.sign('b')), 'signer_lane_busy');
  r.chain.onConfirm = () => {};
  assert.equal(await outcome(r.wallet.adapter.broadcast(r.kept)), 'accepted');
  assert.deepEqual([await r.state(), r.counts(), r.chain.programs(evidenceOf('a').logicalAddress)], [{ state: 'applied' }, { signatures: 1, sends: 1 }, [r.kept.txHash]]);
});

test('a write sent under a later reference block than it was signed with closes that much later, and the block is stored before the send', async () => {
  const journal = memoryJournal();
  let storedAtSend = null;
  const chain = evidenceChain({ head: REFERENCE });
  const handle = async body => {
    const answer = await chain.handle(body);
    if (body.method === 'execute' && body.params?.[0]?.extra === 'confirmTx' && answer.response?.data?.valid) {
      answer.response.data.reference_block = chain.head;
    }
    return answer;
  };
  const wallet = evidenceAdapter({ chain, journal, handle, fetchImpl: async (url, init = {}) => (init.method === 'POST' ? Response.json(await handle(JSON.parse(init.body))) : chain.fetchImpl(url, init)) });
  const kept = await wallet.adapter.signCreate(evidenceOf('a'));
  chain.later();
  chain.onBroadcast = () => { storedAtSend = [...journal.rows.values()].at(-1).active.signed.referenceBlock; return 'dropped'; };
  const sent = await outcome(wallet.adapter.broadcast(kept));
  assert.deepEqual([sent, storedAtSend], ['accepted', REFERENCE + 1]);
  chain.head = CLOSE_AT;
  assert.deepEqual(await wallet.adapter.readTransactionState(kept), PENDING, 'not closed before latest reference + 11');
  assert.equal((await wallet.reservation()).active.signed.closed, undefined);
  chain.later();
  assert.deepEqual(await wallet.adapter.readTransactionState(kept), PENDING, 'closed at latest reference + 11');
  assert.equal((await wallet.reservation()).active.signed.closed.block.number, CLOSE_AT + 1);
  chain.head = OVER;
  assert.deepEqual(await wallet.adapter.readTransactionState(kept), PENDING);
  chain.later();
  assert.deepEqual(await wallet.adapter.readTransactionState(kept), NEVER);
});

test('the proof of a failed write reads every block from the reference block saved with its signed bytes, also when it was sent under a later one', async () => {
  const chain = evidenceChain({ head: REFERENCE });
  const handle = async body => {
    const answer = await chain.handle(body);
    if (body.method === 'execute' && body.params?.[0]?.extra === 'confirmTx' && answer.response?.data?.valid) answer.response.data.reference_block = chain.head;
    return answer;
  };
  const wallet = evidenceAdapter({ chain, handle, fetchImpl: async (url, init = {}) => (init.method === 'POST' ? Response.json(await handle(JSON.parse(init.body))) : chain.fetchImpl(url, init)) });
  const kept = await wallet.adapter.signCreate(evidenceOf('a'));
  chain.later();
  chain.onBroadcast = () => 'fails';
  assert.equal(await outcome(wallet.adapter.broadcast(kept)), 'accepted');
  const { projectionText, referenceBlock } = (await wallet.reservation()).active.signed;
  assert.deepEqual([JSON.parse(projectionText).content.reference_block, referenceBlock], [REFERENCE, REFERENCE + 1]);
  chain.head = CLOSE_AT + 1;
  assert.deepEqual(await wallet.adapter.readTransactionState(kept), PENDING);
  chain.head = OVER + 1;
  const read = new Set();
  chain.reply = (message, data) => { if (message === 'getBlockByNumber') read.add(data.blockNumber); };
  assert.deepEqual(await wallet.adapter.readTransactionState(kept), NEVER);
  assert.deepEqual([...read].sort((a, b) => a - b), Array.from({ length: OVER + 2 - REFERENCE }, (_, index) => REFERENCE + index));
  assert.deepEqual([wallet.signatures, chain.broadcasts.length], [1, 1]);
});

test('kept bytes that name no reference block stay held, and neither the confirmed one nor the node supplies it', async () => {
  const readback = createEvidenceReadback({ signer: address, pins, owner: { getContext: async () => ({ connectionId: 'TEST-1' }) }, post: async () => assert.fail('nothing is read') });
  const closing = { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', block: { number: CLOSE_AT, hash: 'c'.repeat(64) } };
  await assert.rejects(readback.verifyNeverExecuted({ hash: 'a'.repeat(64), content: { nonce: 1 } }, closing, new AbortController().signal, REFERENCE),
    error => error.code === FATE_UNPROVEN && /names no reference block/.test(causeText(error)));
});

/** Reads the write of `r` at the block that closes it and at its last block, and returns the two answers. */
async function throughOwnWindow(r, write = r.kept, closeAt = CLOSE_AT) {
  const answers = [];
  for (const head of [closeAt, closeAt + 16]) { r.chain.head = head; answers.push(await r.state(write)); }
  return answers;
}

test('a write whose number another transaction used stays held until its own blocks show that it is over, and the next one is signed past the number', async () => {
  const r = await signedOnce({ before: dropped });
  r.chain.spend();
  r.chain.reply = message => (message === 'getTransactionHistory' ? { result: 503, response: null, require_reply: false, extra: null } : undefined);
  assert.deepEqual(await r.state(), PENDING, 'the history cannot be read');
  r.chain.reply = message => (message === 'getTransactionHistory' ? { result: 200, response: [], require_reply: false, extra: null } : undefined);
  assert.deepEqual(await r.state(), PENDING, 'the history does not show it');
  assert.equal(await outcome(r.sign('b')), 'signer_lane_busy', 'nothing is signed before it is known');
  r.chain.reply = () => {};
  assert.deepEqual([await r.state(), await outcome(r.sign('b'))], [PENDING, 'signer_lane_busy'], 'the other transaction ends nothing');
  r.chain.reply = message => (['getAddressNonce', 'getTransactionHistory'].includes(message) ? { result: 503, response: null, require_reply: false, extra: null } : undefined);
  assert.deepEqual(await throughOwnWindow(r), [PENDING, PENDING], 'without the account number and the history nobody knows who used the number');
  assert.equal((await r.wallet.reservation()).active.signed.txHash, r.kept.txHash);
  r.chain.reply = () => {};
  assert.deepEqual(await r.state(), NEVER, 'the history names the other transaction in a block of the window');
  assert.deepEqual([(await r.wallet.reservation()).floor <= r.kept.nonce, (await r.sign('a')).nonce], [true, r.kept.nonce + 1], 'the next number is read from the chain');
});

/** What the node shows for another transaction at the number of the held write, by name, that does not prove who used the number. */
const UNPROVEN = {
  'a hash that its content does not have': tx => ({ ...tx, hash: 'b'.repeat(64), signature: { type: 'ed25519', data: signText('b'.repeat(64)) } }),
  'a signature the wallet did not make': tx => ({ ...tx, signature: { type: 'ed25519', data: `0x${'7'.repeat(128)}` } }),
  'a true transaction shown with another recipient': tx => ({ ...tx, content: { ...tx.content, to: `0x${'6'.repeat(64)}` } }),
  'a true transaction of the next number shown at this one': ({ content }) => {
    const tx = signedTransaction({ ...content, nonce: content.nonce + 1 }, signText);
    return { ...tx, content };
  },
};
/** Puts a payment of the wallet at the number of the held write into the next block, shown as `shown` makes it, and returns its hash. */
function numberUsed({ chain, kept }, shown = tx => tx) {
  const tx = shown(signedTransaction(nativePaymentContent({ from: address, to: `0x${'5'.repeat(64)}`, amount: '1', nonce: kept.nonce, timestamp: 1_793_102_400_000 }), signText));
  chain.later();
  chain.number = kept.nonce;
  chain.record(tx, 'confirmed');
  return tx.hash;
}
for (const [title, shown] of Object.entries(UNPROVEN)) {
  test(`a number used by ${title} proves nothing: the write stays held and nothing is signed`, async () => {
    const r = await signedOnce({ before: dropped });
    numberUsed(r, shown);
    r.chain.head = OVER;
    assert.deepEqual(await r.state(), PENDING);
    assert.match(causeText(r.wallet.causes.at(-1)), new RegExp(`once block ${OVER + 16} is confirmed`));
    assert.equal(await outcome(r.sign('b')), 'signer_lane_busy');
    assert.deepEqual([(await r.wallet.reservation()).active.signed.txHash, r.counts(), settlements(r.wallet, 'released')], [r.kept.txHash, { signatures: 1, sends: 1 }, 0]);
  });
}

test('a number used by a payment the wallet truly signed proves nothing either: the write ends by its own blocks, and the next one is signed at the next number', async () => {
  const r = await signedOnce({ before: dropped });
  numberUsed(r);
  assert.deepEqual([await r.state(), (await r.wallet.reservation()).active.signed.txHash], [PENDING, r.kept.txHash]);
  assert.deepEqual(await throughOwnWindow(r), [PENDING, NEVER]);
  assert.deepEqual([(await r.wallet.reservation()).active, (await r.sign('b')).nonce, settlements(r.wallet, 'released')], [null, r.kept.nonce + 1, 1]);
});

// The signature form of the network switches at a block: before it a signature covers the bare hash, from it on the chain id too.
const BARE = { activated: false, chainId: null }, CHAIN_BOUND = { activated: true, chainId: 1 }, PREFIX = signatureDomainPrefix(1);
/** The form the signature of the signed bytes has. */
const formOf = ({ signedTransaction, txHash }) => [[BARE, ''], [CHAIN_BOUND, PREFIX]].find(([, prefix]) => JSON.parse(signedTransaction).signature.data === signText(`${prefix}${txHash}`))?.[0];
const savedForm = async wallet => (await wallet.reservation()).active.signed.signatureDomain;

test('a write signed before the switch of the signature form is held, closed and proven over in the form it was saved in, and only then is one signed in the new form', async () => {
  const r = await signedOnce({ before: dropped });
  r.chain.activationHeight = REFERENCE + 1;
  r.chain.head = CLOSE_AT;
  assert.deepEqual([await r.state(), formOf(r.kept), await savedForm(r.wallet)], [PENDING, BARE, BARE]);
  assert.equal((await r.wallet.reservation()).active.signed.closed.block.number, CLOSE_AT, 'the kept bytes are read, so they can be closed');
  r.chain.head = OVER - 1;
  assert.deepEqual([await r.state(), await outcome(r.sign('a')), await outcome(r.sign('b')), r.counts()], [PENDING, 'signer_lane_busy', 'signer_lane_busy', { signatures: 1, sends: 1 }]);
  r.chain.head = OVER;
  assert.deepEqual([await r.state(), await r.state()], [NEVER, NEVER], 'with its reservation and without it');
  r.chain.onBroadcast = () => {};
  const next = await r.sign('a');
  assert.deepEqual([next.nonce, formOf(next), await savedForm(r.wallet), r.counts()], [r.kept.nonce, CHAIN_BOUND, CHAIN_BOUND, { signatures: 2, sends: 1 }]);
  assert.deepEqual([await outcome(r.wallet.adapter.broadcast(next)), await r.state(next), await r.state(next)], ['accepted', { state: 'applied' }, { state: 'applied' }]);
});

test('a write is signed and saved in the form read for its plan when the switch comes during its approval, and the same request then waits for the proof that it is over', async () => {
  const chain = evidenceChain({ head: REFERENCE }), wallet = evidenceAdapter({ chain });
  wallet.approval.script.push(() => { chain.activationHeight = REFERENCE; });
  const kept = await wallet.adapter.signCreate(evidenceOf('a'));
  assert.deepEqual([chain.activationHeight, formOf(kept), await savedForm(wallet)], [REFERENCE, BARE, BARE]);
  assert.deepEqual([await outcome(wallet.adapter.signCreate(evidenceOf('a'))), wallet.signatures, (await wallet.reservation()).active.signed.txHash], ['signer_lane_busy', 1, kept.txHash]);
});

test('bytes signed before the switch and never sent are closed and proven over for their own order, also after a restart, and only then is one signed in the new form', async () => {
  const chain = evidenceChain({ head: REFERENCE }), journal = memoryJournal(), first = evidenceAdapter({ chain, journal }), kept = await first.adapter.signCreate(evidenceOf('a'));
  assert.deepEqual([await first.adapter.signCreate(evidenceOf('a')), first.signatures], [kept, 1], 'before the switch the same bytes come back');
  chain.activationHeight = REFERENCE + 1;
  const wallet = evidenceAdapter({ chain, journal, approval: first.approval }), ask = () => outcome(wallet.adapter.signCreate(evidenceOf('a')));
  for (const [head, closed] of [[CLOSE_AT - 1, undefined], [CLOSE_AT, CLOSE_AT], [OVER - 1, CLOSE_AT]]) {
    chain.head = head;
    assert.deepEqual([await ask(), (await closedMark(wallet))?.block.number, wallet.signatures, settlements(wallet, 'released')], ['signer_lane_busy', closed, 0, 0], `block ${head}`);
  }
  chain.head = OVER;
  const next = await wallet.adapter.signCreate(evidenceOf('a'));
  assert.deepEqual([next.nonce, next.txHash === kept.txHash, formOf(next), wallet.signatures, chain.broadcasts.length], [kept.nonce, false, CHAIN_BOUND, 1, 0]);
  assert.deepEqual(await wallet.adapter.signCreate(evidenceOf('a')), next, 'bytes in the present form come back');
  assert.deepEqual([await outcome(wallet.adapter.broadcast(next)), await wallet.adapter.readTransactionState(next)], ['accepted', { state: 'applied' }]);
  assert.deepEqual(chain.programs(evidenceOf('a').logicalAddress), [next.txHash]);
});

test('an order whose bytes from before the switch were executed gets those bytes back and nothing is signed for it again', async () => {
  const r = await signedOnce();
  r.chain.activationHeight = REFERENCE + 1;
  assert.deepEqual([await r.sign('a'), await r.sign('a'), r.counts()], [r.kept, r.kept, { signatures: 1, sends: 1 }]);
  assert.deepEqual([(await r.sign('b')).nonce, settlements(r.wallet, 'spent')], [r.kept.nonce + 1, 1], 'another order goes on at the next number');
});

test('an order whose bytes are kept over the bare hash waits while the present form cannot be read, and then gets the same bytes back', async () => {
  const r = await signedOnce({ before: dropped }), refused = { result: 500, response: null };
  r.chain.head = OVER;
  r.chain.reply = message => (message === 'getNetworkInfo' ? refused : undefined);
  assert.deepEqual([await outcome(r.sign('a')), await closedMark(r.wallet), r.counts()], ['signer_lane_busy', undefined, { signatures: 1, sends: 1 }]);
  r.chain.reply = () => {};
  assert.deepEqual(await r.sign('a'), r.kept);
});

for (const [form, prefix, activationHeight, proves] of [['bare', '', REFERENCE + 2, true], ['bare', '', REFERENCE + 1, false], ['chain-bound', PREFIX, REFERENCE + 1, false], ['chain-bound', PREFIX, REFERENCE + 2, false]]) {
  test(`a bare-hash write stays held when a ${form} payment uses its number ${activationHeight === REFERENCE + 1 ? 'at' : 'one block before'} activation`, async () => {
    const r = await signedOnce({ before: dropped });
    // This chain's block 101 is not that of the chains before it, so it has a connection of its own.
    Object.assign(r.chain, { activationHeight, connection: `TEST-${form}-${activationHeight}` });
    const other = numberUsed(r, ({ content }) => signedTransaction(content, signText, prefix));
    r.chain.head = OVER;
    assert.equal(await numberProvenBy(r, other), proves ? r.kept.nonce : null);
    assert.deepEqual(await r.state(), PENDING);
    assert.deepEqual([(await r.wallet.reservation()).active === null, r.counts()], [false, { signatures: 1, sends: 1 }]);
    r.chain.head = OVER + 16;
    assert.deepEqual([await r.state(), (await r.wallet.reservation()).active, r.counts()], [NEVER, null, { signatures: 1, sends: 1 }], 'it ends by its own blocks');
  });
}

// A write is put in block 101, right after its reference block; the switch is placed around that block.
const INCLUDED = REFERENCE + 1;
const PLACES = [['one block below the switch', -1], ['at the switch', 0], ['49 blocks after the switch', 49], ['50 blocks after the switch', 50], ['51 blocks after the switch', 51]];
for (const [place, after] of PLACES) {
  test(`kept bytes signed over the bare hash and executed ${place} are applied, with their reservation and without it, and free the wallet`, async () => {
    const r = await signedOnce();
    r.chain.activationHeight = INCLUDED - after;
    assert.deepEqual([formOf(r.kept), await savedForm(r.wallet)], [BARE, BARE]);
    assert.deepEqual([await r.state(), (await r.wallet.reservation()).active, await r.state()], [{ state: 'applied' }, null, { state: 'applied' }]);
    assert.deepEqual([settlements(r.wallet, 'spent'), settlements(r.wallet, 'released'), (await r.sign('b')).nonce, r.chain.broadcasts.length], [1, 0, r.kept.nonce + 1, 1]);
  });

  test(`other bytes with the number of a kept write, signed over the bare hash and executed ${place}, leave it undecided and held`, async () => {
    const r = await signedOnce({ before: dropped }), other = await evidenceAdapter({ chain: r.chain }).adapter.signCreate(evidenceOf('b'));
    assert.deepEqual([other.nonce, formOf(other)], [r.kept.nonce, BARE]);
    r.chain.makeBlock([JSON.parse(other.signedTransaction)]);
    assert.deepEqual([r.chain.head, r.chain.number], [INCLUDED, other.nonce]);
    r.chain.activationHeight = INCLUDED - after;
    r.chain.head = OVER;
    assert.deepEqual(await r.state(), PENDING);
    assert.deepEqual([(await r.wallet.reservation()).active?.signed.txHash, r.counts()], [r.kept.txHash, { signatures: 1, sends: 1 }]);
  });
}

test('kept bytes signed with the chain id are applied in whatever block lists them', async () => {
  const chain = evidenceChain({ head: REFERENCE });
  chain.activationHeight = REFERENCE;
  const wallet = evidenceAdapter({ chain }), kept = await wallet.adapter.signCreate(evidenceOf('a')), state = () => wallet.adapter.readTransactionState(kept);
  assert.deepEqual([formOf(kept), await outcome(wallet.adapter.broadcast(kept))], [CHAIN_BOUND, 'accepted']);
  chain.activationHeight = INCLUDED + 1;
  assert.deepEqual([await state(), await state(), (await wallet.reservation()).active], [{ state: 'applied' }, { state: 'applied' }, null]);
});

test('an answer that is not exactly the kept bytes in a block that lists them proves no execution, at the switch as elsewhere', async () => {
  const altered = {
    'other content': tx => ({ ...tx, content: { ...tx.content, timestamp: tx.content.timestamp + 1 } }),
    'another program': tx => ({ ...tx, content: { ...tx.content, to: `stor-${'6'.repeat(40)}` } }),
    'another reference block': tx => ({ ...tx, attrs: { ...tx.attrs, reference_block: REFERENCE - 1 } }),
    'no reference block': tx => ({ ...tx, attrs: {} }),
    'another signature': tx => ({ ...tx, signature: { type: 'ed25519', data: signText(`${PREFIX}${tx.hash}`) } }),
    'another block': tx => ({ ...tx, blockNumber: tx.blockNumber + 1 }),
  };
  const r = await signedOnce(), read = async (message, data) => { r.chain.reply = () => {}; return r.chain.handle({ method: 'nodeCall', params: [{ message, data }] }); };
  r.chain.activationHeight = INCLUDED;
  const shown = await read('getTxByHash', { hash: r.kept.txHash }), block = await read('getBlockByNumber', { blockNumber: INCLUDED });
  const notListed = { ...block, response: { ...block.response, content: { ...block.response.content, ordered_transactions: [] } } };
  const replies = [...Object.entries(altered).map(([name, change]) => [name, message => (message === 'getTxByHash' ? { ...shown, response: change(shown.response) } : undefined)]),
    ['a block that does not list them', message => (message === 'getBlockByNumber' ? notListed : undefined)]];
  const allPending = async when => { for (const [name, reply] of replies) { r.chain.reply = reply; assert.deepEqual(await r.state(), PENDING, `${name}, ${when}`); } };
  await allPending('with the reservation');
  assert.deepEqual([(await r.wallet.reservation()).active.signed.txHash, await outcome(r.sign('b'))], [r.kept.txHash, 'signer_lane_busy']);
  r.chain.reply = () => {};
  assert.deepEqual([await r.state(), (await r.wallet.reservation()).active], [{ state: 'applied' }, null]);
  await allPending('without it');
  assert.deepEqual(r.counts(), { signatures: 1, sends: 1 });
});

for (const [form, activationHeight] of [['the bare hash', INCLUDED], ['the chain id', REFERENCE]]) {
  test(`without their reservation, kept bytes signed over ${form} are not accepted as executed while the node names no block for its active form`, async () => {
    const chain = evidenceChain({ head: REFERENCE });
    if (activationHeight <= REFERENCE) chain.activationHeight = activationHeight;
    const wallet = evidenceAdapter({ chain }), kept = await wallet.adapter.signCreate(evidenceOf('a')), state = () => wallet.adapter.readTransactionState(kept);
    assert.equal(await outcome(wallet.adapter.broadcast(kept)), 'accepted');
    chain.activationHeight = activationHeight;
    assert.deepEqual([await state(), (await wallet.reservation()).active], [{ state: 'applied' }, null]);
    const { response, ...envelope } = await chain.handle({ method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] });
    for (const signatureDomain of [{ activated: true }, { activated: true, activationHeight: null }, { activated: true, activationHeight: '100' }]) {
      chain.reply = message => (message === 'getNetworkInfo' ? { ...envelope, response: { ...response, forks: { ...response.forks, signatureDomain } } } : undefined);
      assert.deepEqual(await state(), PENDING, JSON.stringify(signatureDomain));
      assert.match(causeText(wallet.causes.at(-1)), /readback_unverified/);
    }
    chain.reply = () => {};
    assert.deepEqual([await state(), wallet.signatures, chain.broadcasts.length], [{ state: 'applied' }, 1, 1], 'once it names that block');
  });
}

test('without their reservation, bytes whose signature is not the wallet\'s in either form are never applied, also when the node shows exactly the same bytes', async () => {
  const r = await signedOnce(), tx = JSON.parse(r.kept.signedTransaction);
  assert.deepEqual([await r.state(), (await r.wallet.reservation()).active], [{ state: 'applied' }, null]);
  const shown = await r.chain.handle({ method: 'nodeCall', params: [{ message: 'getTxByHash', data: { hash: r.kept.txHash } }] });
  // The node shows these bytes whole, the reference block in the content, so only the signature itself can tell them apart.
  const state = (signature) => {
    const bytes = { ...tx, signature: { type: 'ed25519', data: signature } };
    r.chain.reply = message => (message === 'getTxByHash' ? { ...shown, response: { ...shown.response, ...bytes, attrs: {} } } : undefined);
    return r.state({ ...r.kept, signedTransaction: JSON.stringify(bytes) });
  };
  assert.deepEqual(await state(tx.signature.data), { state: 'applied' });
  for (const signature of [signText(`other ${tx.hash}`), signText(`${signatureDomainPrefix(2)}${tx.hash}`), `0x${'1'.repeat(128)}`]) {
    assert.deepEqual([await state(signature), r.wallet.causes.at(-1).code], [PENDING, 'retained_transaction_invalid']);
  }
});

test('a write is not closed while a send of it is running, and is closed by the next read after that send ended', async () => {
  const chain = evidenceChain({ head: REFERENCE });
  let confirmed, release;
  const confirming = new Promise(resolve => { confirmed = resolve; }), released = new Promise(resolve => { release = resolve; });
  const handle = async body => {
    const answer = await chain.handle(body);
    if (body.params[0].extra === 'confirmTx') { confirmed(); await released; }
    return answer;
  };
  const wallet = evidenceAdapter({ chain, handle, fetchImpl: async (url, init = {}) => (init.method === 'POST' ? Response.json(await handle(JSON.parse(init.body))) : chain.fetchImpl(url, init)) });
  const kept = await wallet.adapter.signCreate(evidenceOf('a')), sending = outcome(wallet.adapter.broadcast(kept));
  await confirming;
  chain.head = CLOSE_AT;
  assert.deepEqual([await wallet.adapter.readTransactionState(kept), await closedMark(wallet)], [PENDING, undefined]);
  release();
  assert.equal(await sending, 'outcome_unknown', 'the send itself ran to its end: the node refused the reference block');
  assert.deepEqual([await wallet.adapter.readTransactionState(kept), (await closedMark(wallet)).block.number], [PENDING, CLOSE_AT]);
});

/** The account number the signed transaction `hash` is proven to have used by its own content and signature, or null. */
async function numberProvenBy({ chain, kept }, hash) {
  const read = async (message, data) => (await chain.handle({ method: 'nodeCall', params: [{ message, data }] })).response;
  const { blockNumber } = await read('getTransactionStatus', { hash }) ?? {};
  const content = await provenUsedNumberContent({ transaction: await read('getTxByHash', { hash }), hash, blockNumber, held: JSON.parse(kept.signedTransaction), address, pins, rows: [], readNetworkInfo: () => read('getNetworkInfo', {}) });
  return content === null ? null : content.nonce;
}

test('a write whose number another signed transaction used stays held beside that transaction, however many blocks follow, and is over by its own blocks', async () => {
  const r = await signedOnce({ before: dropped }), elsewhere = evidenceAdapter({ chain: r.chain });
  const other = await elsewhere.adapter.signCreate(evidenceOf('b'));
  assert.deepEqual([other.nonce, await numberProvenBy(r, other.txHash), await r.state()], [r.kept.nonce, null, PENDING], 'neither proof holds');
  assert.deepEqual([await outcome(r.sign('c')), (await r.wallet.reservation()).active.signed.txHash], ['signer_lane_busy', r.kept.txHash], 'the wallet stays held');
  r.chain.onBroadcast = () => {};
  assert.equal(await outcome(elsewhere.adapter.broadcast(other)), 'accepted');
  assert.deepEqual([await numberProvenBy(r, other.txHash), await r.state()], [r.kept.nonce, PENDING]);
  r.chain.head = OVER + CLOSE_AT;
  assert.deepEqual([await numberProvenBy(r, other.txHash), await r.state()], [r.kept.nonce, PENDING], 'these blocks only close it');
  const closing = (await closedMark(r.wallet)).block;
  assert.equal(closing.number, OVER + CLOSE_AT);
  r.chain.head = closing.number + 16;
  assert.deepEqual(await r.state(), NEVER);
  const { active, floor, closedBlocks } = await r.wallet.reservation();
  assert.deepEqual([active, floor <= r.kept.nonce, closedBlocks], [null, true, { [r.kept.txHash]: { ...closing, build: closingBuild, nonce: r.kept.nonce } }]);
});

test('a write that is over stays over by its own blocks once another transaction uses its number, and that second proof signs and sends nothing', async () => {
  const r = await signedOnce({ before: dropped });
  r.chain.head = CLOSE_AT;
  assert.deepEqual(await r.state(), PENDING);
  r.chain.head = OVER;
  assert.deepEqual([await r.state(), await numberProvenBy(r, r.kept.txHash)], [NEVER, null], 'no transaction is shown at the number');
  r.chain.onBroadcast = () => {};
  const other = await r.sign('b');
  assert.deepEqual([other.nonce, await outcome(r.wallet.adapter.broadcast(other)), await r.state(other)], [r.kept.nonce, 'accepted', { state: 'applied' }]);
  const before = [await r.wallet.reservation(), r.counts(), settlements(r.wallet, 'released')];
  assert.deepEqual([await numberProvenBy(r, other.txHash), await r.state()], [r.kept.nonce, NEVER]);
  assert.equal(await outcome(r.wallet.adapter.broadcast(r.kept)), 'retained_transaction_invalid');
  assert.deepEqual([await r.wallet.reservation(), r.counts(), settlements(r.wallet, 'released')], before);
});

test('a write that lands after its replacement was sent is read back as executed, and the replacement as over once its own blocks show it', async () => {
  const r = await signedOnce({ before: dropped });
  r.chain.head = CLOSE_AT;
  assert.deepEqual(await r.state(), PENDING);
  r.chain.head = OVER;
  await r.state();
  const next = await r.sign('a');
  assert.equal(await outcome(r.wallet.adapter.broadcast(next)), 'accepted');
  r.chain.injectConfirmed(r.kept.txHash);
  assert.deepEqual(await r.state(), { state: 'applied' });
  assert.deepEqual([await r.state(next), (await r.wallet.reservation()).active.signed.txHash], [PENDING, next.txHash]);
  assert.deepEqual(await throughOwnWindow(r, next, OVER + 11), [PENDING, OTHER_RECORD]);
  assert.deepEqual([r.chain.programs(evidenceOf('a').logicalAddress), (await r.wallet.reservation()).active, r.counts()], [[r.kept.txHash], null, { signatures: 2, sends: 2 }]);
});

test('a write that is over says that its address has the program of another write, with the hash the node names for it, and stays held while the address cannot be read', async () => {
  const r = await signedOnce({ before: dropped }), { to, data } = JSON.parse(r.kept.signedTransaction).content;
  const other = r.chain.spend({ type: 'storageProgram', to, data: ['storageProgram', { ...data[1], metadata: { ...data[1].metadata, contentHash: 'c'.repeat(64) } }] });
  let answer;
  const { adapter, causes } = evidenceAdapter({ chain: r.chain, journal: r.wallet.journal, approval: r.wallet.approval, fetchImpl: async (url, init = {}) => {
    const reply = await r.chain.fetchImpl(url, init);
    return init.method === 'POST' ? reply : answer(await reply.json());
  } });
  const shown = async reply => { answer = reply; return adapter.readTransactionState(r.kept); };
  const named = createdByTx => program => Response.json({ ...program, createdByTx, interactionTxs: [createdByTx] });
  r.chain.head = CLOSE_AT;
  assert.deepEqual(await shown(named(other)), PENDING);
  r.chain.head = OVER;
  const unclear = { 'no answer': () => Response.json({ error: 'TEST-busy' }, { status: 503 }), 'no program and no refusal': () => Response.json({ success: false }),
    'the program of another address': program => Response.json({ ...program, storageAddress: `stor-${'0'.repeat(40)}` }), 'the write that is over as its creation': named(r.kept.txHash) };
  for (const [title, reply] of Object.entries(unclear)) {
    assert.deepEqual([await shown(reply), (await r.wallet.reservation()).active.signed.txHash], [PENDING, r.kept.txHash], title);
    assert.equal(causes.at(-1).code, 'transaction_not_executed', title);
  }
  assert.deepEqual(await shown(named(other)), { ...OTHER_RECORD, numberUsedBy: other });
  assert.deepEqual([(await r.wallet.reservation()).active, settlements(r.wallet, 'released')], [null, 1], 'the wallet is free for another order');
  for (const reply of [program => Response.json(program), named('TEST')]) assert.deepEqual(await shown(reply), OTHER_RECORD, 'the node names no hash');
  assert.deepEqual(r.counts(), { signatures: 1, sends: 1 });
});

test('a stop between the proof and the end of the hold leaves it held, and the next read ends it once', async () => {
  // The ledger fails, then the journal fails after the ledger settled.
  const journal = memoryJournal(), { put } = journal, r = await signedOnce({ journal, before: dropped });
  r.chain.head = CLOSE_AT;
  assert.deepEqual(await r.state(), PENDING);
  r.chain.head = OVER;
  r.wallet.approval.settleFailures = 1;
  assert.deepEqual([await r.state(), (await r.wallet.reservation()).active?.signed.txHash, settlements(r.wallet, 'released')], [PENDING, r.kept.txHash, 0]);
  journal.put = async () => { throw new Error('TEST-journal-stopped'); };
  assert.deepEqual([await r.state(), (await r.wallet.reservation()).active?.signed.txHash, settlements(r.wallet, 'released')], [PENDING, r.kept.txHash, 1]);
  assert.equal(await outcome(r.wallet.adapter.broadcast(r.kept)), 'retained_transaction_invalid', 'closed bytes are never sent again');
  journal.put = put;
  assert.deepEqual([await r.state(), (await r.wallet.reservation()).active], [NEVER, null]);
  assert.deepEqual([new Set(r.wallet.approval.settled.values()), r.counts()], [new Set(['released']), { signatures: 1, sends: 1 }]);
});

test('a reservation that changed while the proof was read is kept', async () => {
  const r = await signedOnce({ before: dropped });
  r.chain.head = CLOSE_AT;
  assert.deepEqual(await r.state(), PENDING);
  r.chain.head = OVER;
  r.chain.reply = async message => {
    if (message !== 'getLastBlockNumber') return;
    r.chain.reply = () => {};
    await r.wallet.reservations.consume(await r.wallet.reservation(), { status: 'executed', authenticated: true, txHash: r.kept.txHash, projectionText: r.kept.signedTransaction });
  };
  assert.deepEqual(await r.state(), PENDING);
  assert.equal((await r.wallet.reservation()).floor, r.kept.nonce + 1);
});

test('a hold ends only on the proof for exactly its bytes', async () => {
  const r = await signedOnce({ before: dropped }), held = await r.wallet.reservation(), { txHash, projectionText } = held.active.signed;
  const proof = { status: 'never-executed', build: closingBuild, txHash, projectionText, numberUsedBy: null };
  for (const change of [{ status: 'pending' }, { txHash: 'f'.repeat(64) }, { projectionText: `${projectionText} ` }, { numberUsedBy: undefined }, { numberUsedBy: txHash }, { numberUsedBy: 'TEST' }]) {
    assert.equal(await outcome((async () => r.wallet.reservations.retireNeverExecuted(held, { ...proof, ...change }))()), 'signer_execution_unproven', JSON.stringify(change));
  }
  assert.deepEqual([await r.wallet.reservation(), settlements(r.wallet, 'released')], [held, 0]);
});

test('a write executed at reference + 9 or reference + 11 on a room-10 node is applied and never called over', async () => {
  for (const offset of [9, 11]) {
    const r = await signedOnce({ before: dropped });
    r.chain.head = REFERENCE + offset - 1;
    assert.deepEqual(await r.state(), PENDING, `before block reference + ${offset}`);
    r.chain.land(r.kept.txHash);
    assert.equal(r.chain.head, REFERENCE + offset);
    assert.deepEqual(await r.state(), { state: 'applied' }, `executed at reference + ${offset}`);
    assert.deepEqual(r.counts(), { signatures: 1, sends: 1 });
  }
});

function evidenceChild(t, { path, kept, wallet, chain }, mode) {
  const env = { ...process.env }; delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  const child = fork(new URL('./helpers/closing-mark-child.mjs', import.meta.url), [path, mode, JSON.stringify(kept)], { execArgv: [], env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const events = [];
  let waitEvent = null;
  const targets = { ...wallet.approval, handle: chain.handle };
  child.on('message', async msg => {
    if (msg.event) {
      if (waitEvent) { const r = waitEvent; waitEvent = null; r(msg); } else events.push(msg);
      return;
    }
    try { child.send({ id: msg.id, value: await targets[msg.target](...msg.args) }); }
    catch (error) { child.send({ id: msg.id, error: { code: error.code, message: error.message } }); }
  });
  const nextEvent = () => events.length ? Promise.resolve(events.shift()) : new Promise(resolve => { waitEvent = resolve; });
  return { child, nextEvent, exit: once(child, 'exit') };
}

test('after the closing mark, a resend, a second process, a real kill between mark and height, and an in-flight confirmation send zero broadcasts', async (t) => {
  // 1. Real SQLite journal, real second process killed by SIGKILL between mark and height, then second process trying to broadcast.
  const dir = mkdtempSync(join(tmpdir(), 'closing-mark-'));
  const path = join(dir, 'reservations.sqlite');
  const journal = openDurableWalletJournal({ path, mode: 'create', lockTimeoutMs: 5_000 });
  const handles = [journal];
  t.after(() => { for (const h of handles) h.close(); rmSync(dir, { recursive: true, force: true }); });
  const chain = evidenceChain({ head: REFERENCE });
  const wallet = evidenceAdapter({ chain, journal });
  const kept = await wallet.adapter.signCreate(evidenceOf('a'));
  chain.head = CLOSE_AT;

  const runChild = mode => evidenceChild(t, { path, kept, wallet, chain }, mode);

  // Child 1 marks closed and is killed by SIGKILL before saving the height.
  const killed = runChild('kill-after-mark');
  assert.equal((await killed.nextEvent()).event, 'marked');
  const [, signal] = await killed.exit;
  assert.equal(signal, 'SIGKILL');
  const reopened = openDurableWalletJournal({ path, mode: 'open', lockTimeoutMs: 5_000 });
  handles.push(reopened);
  const afterKill = evidenceAdapter({ chain, journal: reopened, approval: wallet.approval });
  assert.deepEqual((await afterKill.reservation()).active.signed.closed, { block: null }, 'mark persisted with null height after SIGKILL');

  // Same process resend and a real second process both see the mark and send 0 confirms and 0 broadcasts.
  assert.equal(await outcome(afterKill.adapter.broadcast(kept)), 'retained_transaction_invalid');
  const second = runChild('broadcast-closed');
  const secondResult = await second.nextEvent();
  await second.exit;
  assert.deepEqual(secondResult, { event: 'done', outcome: { ok: false, code: 'retained_transaction_invalid', message: 'retained_transaction_invalid' } });
  assert.deepEqual([chain.confirms.length, chain.broadcasts.length], [0, 0]);

  // Restarted pass after the kill between mark and height records the current confirmed height then.
  chain.head = CLOSE_AT + 3;
  assert.deepEqual(await afterKill.adapter.readTransactionState(kept), PENDING);
  assert.equal((await afterKill.reservation()).active.signed.closed.block.number, CLOSE_AT + 3);
  assert.deepEqual([chain.confirms.length, chain.broadcasts.length], [0, 0]);

  // 2. An in-flight confirmation whose answer arrives after the closing mark is never broadcast.
  const j2 = memoryJournal(), chain2 = evidenceChain({ head: REFERENCE });
  let releaseConfirm;
  const confirmArrived = new Promise(resolve => { releaseConfirm = resolve; });
  let confirmStarted;
  const confirmInFlight = new Promise(resolve => { confirmStarted = resolve; });
  const handle2 = async body => {
    const answer = await chain2.handle(body);
    if (body.method === 'execute' && body.params?.[0]?.extra === 'confirmTx') {
      confirmStarted();
      await confirmArrived;
    }
    return answer;
  };
  const w2 = evidenceAdapter({ chain: chain2, journal: j2, handle: handle2, fetchImpl: async (_url, init = {}) => Response.json(await handle2(JSON.parse(init.body))) });
  const kept2 = await w2.adapter.signCreate(evidenceOf('a'));
  const pendingSend = w2.adapter.broadcast(kept2);
  await confirmInFlight;
  const closing = w2.reservations.closeSigned(await w2.reservation());
  releaseConfirm();
  await closing;
  assert.equal(await outcome(pendingSend), 'retained_transaction_invalid');
  assert.deepEqual([chain2.confirms.length, chain2.broadcasts.length], [1, 0], 'the in-flight confirmation ended, and zero broadcasts left');
});

test('a confirmation mutated during the approval check is refused with zero broadcasts', async () => {
  const chain = evidenceChain({ head: REFERENCE });
  const journal = memoryJournal();
  const base = evidenceAdapter({ chain, journal });
  const approval = { ...base.approval, confirm: async (_binding, validity) => { validity.response.data.transaction.hash = '0'.repeat(64); return true; } };
  const wallet = evidenceAdapter({ chain, journal, approval });
  const kept = await wallet.adapter.signCreate(evidenceOf('a'));
  assert.equal(await outcome(wallet.adapter.broadcast(kept)), 'approval_required');
  assert.deepEqual([chain.confirms.length, chain.broadcasts.length], [1, 0]);
});

test('height failures keep the write held: stop between mark and height, lower height refused, chain reorg with different hash, and unreadable closing block', async () => {
  // 1. Stop between mark and height (block read fails after mark).
  const r = await signedOnce({ before: dropped });
  r.chain.head = CLOSE_AT;
  r.chain.reply = message => (message === 'getBlockByNumber' ? { result: 503, response: null, require_reply: false, extra: null } : undefined);
  assert.deepEqual(await r.state(), PENDING);
  assert.deepEqual((await r.wallet.reservation()).active.signed.closed, { block: null }, 'mark saved without height');
  r.chain.reply = () => {};
  r.chain.head = CLOSE_AT + 4;
  assert.deepEqual(await r.state(), PENDING);
  const saved = (await r.wallet.reservation()).active.signed.closed.block;
  assert.deepEqual(saved, { number: CLOSE_AT + 4, hash: r.chain.blockHash(CLOSE_AT + 4) });

  // 2. A later pass cannot lower the saved closing height.
  await assert.rejects(
    r.wallet.reservations.recordClosingBlock(await r.wallet.reservation(), { number: CLOSE_AT, hash: r.chain.blockHash(CLOSE_AT) }, closingBuild),
    { code: 'signer_reservation_invalid' },
  );
  assert.deepEqual((await r.wallet.reservation()).active.signed.closed.block, saved);

  // 3. Closing block unreadable keeps the write held even past closing + 16.
  r.chain.head = saved.number + 16;
  r.chain.reply = (message, data) => (message === 'getBlockByNumber' && data.blockNumber === saved.number ? { result: 503, response: null, require_reply: false, extra: null } : undefined);
  assert.deepEqual(await r.state(), PENDING, 'unreadable closing block stays held');
  r.chain.reply = () => {};

  // 4. Chain went backwards past saved closing block and regrew past closing + 16 with a different hash.
  r.chain.reorg(saved.number - 2);
  r.chain.later(25);
  assert.notEqual(r.chain.blockHash(saved.number), saved.hash);
  assert.ok(r.chain.head >= saved.number + 16);
  assert.deepEqual(await r.state(), PENDING, 'reorged chain with different closing block hash stays held');
});

/**
 * A second node of the same chain, `blocks` behind it, that has seen nothing of the wallet. `answers(message, count)` tells which reads it
 * answers, where `count` numbers the reads of that message from 1; the chain itself answers all others.
 */
function nodeBehind(chain, blocks, answers = () => true) {
  const late = evidenceChain({ head: chain.head - blocks }), counts = {};
  chain.reply = async (message, data) => {
    counts[message] = (counts[message] ?? 0) + 1;
    return answers(message, counts[message]) ? late.handle({ method: 'nodeCall', params: [{ message, data }] }) : undefined;
  };
  return late;
}
const closedMark = async wallet => (await wallet.reservation()).active?.signed.closed;

for (const blocks of [17, 40]) {
  test(`a closing block read from a node ${blocks} blocks behind is not saved, and a write executed in the last block it could be is never called over by that node`, async () => {
    const r = await signedOnce({ before: dropped });
    r.chain.head = REFERENCE + 10;
    r.chain.land(r.kept.txHash);
    assert.equal(r.chain.head, CLOSE_AT);
    // Only the head that allows the closing is read from the chain; everything after it comes from the node that is behind.
    const late = nodeBehind(r.chain, blocks, (message, count) => message !== 'getLastBlockNumber' || count > 1);
    assert.deepEqual(await r.state(), PENDING);
    assert.match(causeText(r.wallet.causes.at(-1)), new RegExp(`the node is at block ${CLOSE_AT - blocks}, behind block ${CLOSE_AT}`));
    assert.deepEqual(await closedMark(r.wallet), { block: null }, 'the mark is saved, the block is not');
    late.head = CLOSE_AT - blocks + 16;
    assert.deepEqual([await r.state(), await outcome(r.sign('b')), await closedMark(r.wallet)], [PENDING, 'signer_lane_busy', { block: null }], '16 blocks later on that node');
    r.chain.reply = () => {};
    assert.deepEqual([await r.state(), (await r.wallet.reservation()).active, r.counts()], [{ state: 'applied' }, null, { signatures: 1, sends: 1 }], 'once the node caught up');
  });

  test(`a stop between the closing mark and its block leaves the saved reference block to decide: a node ${blocks} blocks behind closes nothing, and one that catches up does`, async () => {
    const journal = memoryJournal(), r = await signedOnce({ before: dropped, journal });
    // Sent under a later reference block than it was signed with, marked closed, and stopped there.
    const noted = await r.wallet.reservations.noteReferenceBlock(await r.wallet.reservation(), REFERENCE + 3), closeAt = CLOSE_AT + 3;
    await r.wallet.reservations.closeSigned(noted);
    const restarted = evidenceAdapter({ chain: r.chain, journal, approval: r.wallet.approval }), state = () => restarted.adapter.readTransactionState(r.kept);
    r.chain.head = closeAt;
    const late = nodeBehind(r.chain, blocks);
    for (const head of [closeAt - blocks, closeAt - blocks + 16, closeAt - 1]) {
      late.head = head;
      assert.deepEqual([await state(), await closedMark(restarted)], [PENDING, { block: null }], `at block ${head}`);
      assert.match(causeText(restarted.causes.at(-1)), new RegExp(`closing block ${head} is below block ${closeAt}`));
    }
    late.head = closeAt;
    assert.deepEqual([await state(), (await closedMark(restarted)).block.number], [PENDING, closeAt]);
    late.head = closeAt + 15;
    assert.deepEqual(await state(), PENDING);
    late.head = closeAt + 16;
    assert.deepEqual([await state(), restarted.signatures, r.chain.broadcasts.length], [NEVER, 0, 1]);
  });
}

test('a head below one the node answered before closes nothing and saves nothing, also when it is past the execution window', async () => {
  const r = await signedOnce({ before: dropped });
  r.chain.head = 150;
  nodeBehind(r.chain, 17, (message, count) => message === 'getLastBlockNumber' && count > 1);
  assert.deepEqual([await r.state(), await closedMark(r.wallet)], [PENDING, { block: null }], 'the second head is 133');
  r.chain.reply = () => {};
  r.chain.head = 149;
  assert.deepEqual([await r.state(), await closedMark(r.wallet)], [PENDING, { block: null }]);
  r.chain.head = 150;
  assert.deepEqual([await r.state(), (await closedMark(r.wallet)).block.number], [PENDING, 150]);
  r.chain.head = 166;
  assert.deepEqual([await r.state(), r.counts()], [NEVER, { signatures: 1, sends: 1 }]);
});

test('a head whose block the node does not show as confirmed is not remembered: the closing and the proof go on with the next answers', async () => {
  const r = await signedOnce({ before: dropped });
  // One answer names a head far above the chain, and its block cannot be read.
  const oneHighHead = () => {
    let left = 1;
    r.chain.reply = message => (message === 'getLastBlockNumber' && left-- > 0 ? { result: 200, response: 5_000, require_reply: false, extra: null } : undefined);
  };
  r.chain.head = CLOSE_AT;
  oneHighHead();
  assert.deepEqual([await r.state(), await closedMark(r.wallet)], [PENDING, { block: null }], 'the closing that got it saves no block');
  assert.deepEqual([await r.state(), (await closedMark(r.wallet)).block.number], [PENDING, CLOSE_AT]);
  r.chain.head = OVER;
  oneHighHead();
  assert.deepEqual(await r.state(), PENDING, 'the proof that got it does not count');
  // A block the node did show stays the lowest head that counts.
  r.chain.head = OVER - 1;
  assert.deepEqual(await r.state(), PENDING);
  assert.match(causeText(r.wallet.causes.at(-1)), new RegExp(`the node is at block ${OVER - 1}, behind block ${OVER}`));
  r.chain.head = OVER;
  assert.deepEqual([await r.state(), r.counts()], [NEVER, { signatures: 1, sends: 1 }]);
});

test('the last reads of the proof do not count when they come from a node that is behind: the write stays held, and is applied once the node caught up', async () => {
  const r = await signedOnce({ before: dropped });
  r.chain.head = REFERENCE + 4;
  // The write is executed in block 105. The node that is behind stays at block 104 and answers for the write and the account number.
  const late = nodeBehind(r.chain, 0, message => ['getTransactionStatus', 'getTxByHash', 'getAddressNonce'].includes(message));
  r.chain.land(r.kept.txHash);
  r.chain.head = CLOSE_AT;
  assert.deepEqual([await r.state(), (await closedMark(r.wallet)).block.number], [PENDING, CLOSE_AT]);
  r.chain.head = OVER;
  nodeBehind(r.chain, OVER - late.head, (message, count) => ['getTransactionStatus', 'getTxByHash', 'getAddressNonce'].includes(message) || (message === 'getLastBlockNumber' && count > 1));
  assert.deepEqual([await r.state(), await outcome(r.sign('b')), settlements(r.wallet, 'released')], [PENDING, 'signer_lane_busy', 0]);
  assert.match(causeText(r.wallet.causes.at(-1)), new RegExp(`block 105 lists ${r.kept.txHash}, and the node does not show that it failed for good`));
  // Also while that block is shown without the write.
  r.chain.reply = () => {};
  const listed = await r.chain.handle({ method: 'nodeCall', params: [{ message: 'getBlockByNumber', data: { blockNumber: 105 } }] });
  listed.response.content.ordered_transactions = [];
  nodeBehind(r.chain, OVER - late.head, (message, count) => ['getTransactionStatus', 'getTxByHash', 'getAddressNonce'].includes(message) || (message === 'getLastBlockNumber' && count > 1));
  const behind = r.chain.reply;
  r.chain.reply = (message, data) => (message === 'getBlockByNumber' && data.blockNumber === 105 ? listed : behind(message, data));
  assert.deepEqual([await r.state(), await outcome(r.sign('b')), settlements(r.wallet, 'released')], [PENDING, 'signer_lane_busy', 0]);
  assert.match(causeText(r.wallet.causes.at(-1)), new RegExp(`the node does not clearly show that ${r.kept.txHash} was not executed`));
  r.chain.reply = () => {};
  assert.deepEqual([await r.state(), r.counts()], [{ state: 'applied' }, { signatures: 1, sends: 1 }]);
});

const closingBuild = '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a';
const otherInfo = { result: 200, response: { nodeVersion: { version: '2.0.0' }, forks: { referenceBlockRoom10: { activated: true } } }, require_reply: false, extra: null };

for (const mode of ['unlisted', 'changed', 'unreadable', 'reconnected']) {
  test(`closing observations on a node that is ${mode}`, async () => {
    const r = await signedOnce({ before: dropped });
    r.chain.head = CLOSE_AT;
    let read = false;
    r.chain.reply = message => {
      if (message === 'getBlockByNumber') {
        read = true;
        if (mode === 'reconnected') r.chain.connection = 'next';
      }
      if (message !== 'getNetworkInfo') return;
      if (mode === 'unlisted' || (read && mode === 'changed')) return otherInfo;
      if (read && mode === 'unreadable') throw new Error('network info unavailable');
    };
    assert.deepEqual(await r.state(), PENDING);
    assert.deepEqual(await closedMark(r.wallet), { block: null });
    assert.equal(read, mode !== 'unlisted');
  });
}

for (const build of [undefined, '0.9.8', '2.0.0']) {
  test(`a saved closing block with build ${build} remains pending`, async () => {
    const r = await signedOnce({ before: dropped });
    r.chain.head = CLOSE_AT;
    await r.state();
    await rewriteReservation(r.wallet, row => {
      if (build === undefined) delete row.active.signed.closed.build;
      else row.active.signed.closed.build = build;
    });
    r.chain.head = OVER;
    assert.deepEqual(await r.state(), PENDING);
    assert.equal((await closedMark(r.wallet)).block.number, CLOSE_AT);
    assert.equal(await outcome(r.sign('b')), 'signer_lane_busy');
  });
}

test('the closing build follows the block through retirement and later reads', async () => {
  const r = await signedOnce({ before: dropped });
  r.chain.head = CLOSE_AT;
  assert.deepEqual(await r.state(), PENDING);
  const closed = await closedMark(r.wallet);
  assert.equal(closed.build, closingBuild);
  r.chain.head = OVER;
  r.chain.reply = message => message === 'getNetworkInfo' ? otherInfo : undefined;
  assert.deepEqual(await r.state(), PENDING);
  r.chain.reply = () => undefined;
  assert.deepEqual(await r.state(), NEVER);
  const retired = (await r.wallet.reservation()).closedBlocks[r.kept.txHash];
  assert.deepEqual(retired, { ...closed.block, build: closingBuild, nonce: r.kept.nonce });
  assert.deepEqual(await r.state(), NEVER);
  await rewriteReservation(r.wallet, row => { delete row.closedBlocks[r.kept.txHash].build; });
  assert.deepEqual(await r.state(), PENDING);
});

test('a late inclusion on the old rule is applied after a node change', async () => {
  const chain = evidenceChain({ head: REFERENCE, rule: 'old' }), wallet = evidenceAdapter({ chain });
  const kept = await wallet.adapter.signCreate(evidenceOf('a'));
  chain.onBroadcast = () => 'dropped';
  assert.equal(await outcome(wallet.adapter.broadcast(kept)), 'accepted');
  chain.head = CLOSE_AT;
  chain.reply = droppedStatus(kept.txHash);
  assert.deepEqual(await wallet.adapter.readTransactionState(kept), PENDING);
  assert.deepEqual(await closedMark(wallet), undefined);
  chain.head = OVER + 1;
  chain.reply = () => undefined;
  chain.injectConfirmed(kept.txHash);
  chain.rule = 'new';
  chain.room10 = true;
  chain.later(16);
  assert.deepEqual(await wallet.adapter.readTransactionState(kept), { state: 'applied' });
});

test('a reservation ends on an unused number only with a closing block that ends the execution window of its saved reference blocks', async () => {
  const r = await signedOnce({ before: dropped }), { journal, reservations } = r.wallet;
  const marked = await reservations.closeSigned(await r.wallet.reservation()), { txHash, projectionText } = marked.active.signed;
  const block = number => ({ number, hash: r.chain.blockHash(number) }), proof = { status: 'never-executed', build: closingBuild, txHash, projectionText, numberUsedBy: null };
  await assert.rejects(reservations.recordClosingBlock(marked, block(CLOSE_AT - 1), closingBuild), { code: 'signer_reservation_invalid' });
  assert.deepEqual(await r.wallet.reservation(), marked, 'nothing is saved');
  // A saved block below the window does not count either.
  const [key] = [...journal.rows].find(([, row]) => row.active?.signed?.txHash === txHash), low = structuredClone(marked);
  low.active.signed.closed = { build: closingBuild, block: block(CLOSE_AT - 1) };
  await journal.put(key, low);
  assert.equal(await outcome(reservations.retireNeverExecuted(low, proof)), 'signer_execution_unproven');
  await journal.put(key, marked);
  const closed = await reservations.recordClosingBlock(marked, block(CLOSE_AT), closingBuild);
  await assert.rejects(reservations.retireNeverExecuted(closed, { ...proof, build: '0.9.8' }), { code: 'signer_execution_unproven' });
  assert.equal((await reservations.retireNeverExecuted(closed, proof)).active, null);
});

/** Puts `change` of the wallet's saved reservation record into the journal, as a row an earlier version wrote. */
async function rewriteReservation({ journal, reservation }, change) {
  const stored = structuredClone(await reservation()), [key] = [...journal.rows].find(([, row]) => row.signer === stored.signer && row.revision === stored.revision);
  change(stored);
  await journal.put(key, stored);
}

test('an early closing block without a build stays held without replacement after restart', async () => {
  const journal = memoryJournal(), r = await signedOnce({ before: dropped, journal }), early = { number: CLOSE_AT - 1, hash: r.chain.blockHash(CLOSE_AT - 1) };
  await r.wallet.reservations.closeSigned(await r.wallet.reservation());
  await rewriteReservation(r.wallet, row => { row.active.signed.closed = { block: early }; });
  const restarted = evidenceAdapter({ chain: r.chain, journal, approval: r.wallet.approval });
  const saved = await restarted.reservation();
  for (const head of [early.number, early.number + 16, early.number + 32]) {
    r.chain.head = head;
    assert.deepEqual(await restarted.adapter.readTransactionState(r.kept), PENDING);
    assert.deepEqual(await restarted.reservation(), saved);
    assert.deepEqual([await closedMark(restarted), restarted.signatures, r.chain.broadcasts.length, settlements(restarted, 'released')], [{ block: early }, 0, 1, 0]);
  }
});

test('a saved closing block below the last block that can execute the bytes counts as not saved: a new one is read, also after a restart, and the proof counts from it', async () => {
  const journal = memoryJournal(), r = await signedOnce({ before: dropped, journal }), early = { number: CLOSE_AT - 1, hash: r.chain.blockHash(CLOSE_AT - 1) };
  await r.wallet.reservations.closeSigned(await r.wallet.reservation());
  await rewriteReservation(r.wallet, row => { row.active.signed.closed = { block: early, build: closingBuild }; });
  const restarted = evidenceAdapter({ chain: r.chain, journal, approval: r.wallet.approval }), state = () => restarted.adapter.readTransactionState(r.kept);
  r.chain.head = CLOSE_AT - 1;
  assert.deepEqual([await state(), await closedMark(restarted)], [PENDING, { block: early, build: closingBuild }], 'a new block below the last one replaces nothing');
  r.chain.head = early.number + 16;
  const renewed = { number: r.chain.head, hash: r.chain.blockHash(r.chain.head) };
  assert.deepEqual([await state(), await closedMark(restarted)], [PENDING, { block: renewed, build: closingBuild }], 'nothing is proven from the earlier block');
  r.chain.head = renewed.number + 15;
  assert.deepEqual([await state(), await closedMark(restarted)], [PENDING, { block: renewed, build: closingBuild }], 'the new block stays');
  await assert.rejects(async () => restarted.reservations.recordClosingBlock(await restarted.reservation(), { number: r.chain.head, hash: r.chain.blockHash(r.chain.head) }, closingBuild), { code: 'signer_reservation_invalid' });
  r.chain.head = renewed.number + 16;
  assert.deepEqual([await state(), restarted.signatures, r.chain.broadcasts.length], [NEVER, 0, 1]);
});

test('the closing block kept for ended bytes is used only when it ends their execution window: else a new one is saved once no other write holds the wallet', async () => {
  const r = await signedOnce({ before: dropped }), keptBlock = async () => (await r.wallet.reservation()).closedBlocks?.[r.kept.txHash]?.number;
  for (const head of [CLOSE_AT, OVER]) { r.chain.head = head; await r.state(); }
  assert.deepEqual([await r.state(), await keptBlock()], [NEVER, CLOSE_AT]);
  const makeEarly = () => rewriteReservation(r.wallet, row => { row.closedBlocks[r.kept.txHash].number = CLOSE_AT - 1; row.closedBlocks[r.kept.txHash].hash = r.chain.blockHash(CLOSE_AT - 1); });
  await makeEarly();
  assert.deepEqual([await r.state(), await keptBlock()], [PENDING, OVER]);
  r.chain.head = OVER + 16;
  assert.deepEqual([await r.state(), await keptBlock()], [NEVER, OVER]);
  // Another signed write holds the wallet: its record stays as it is, and the ended bytes are undecided until that write ends.
  await makeEarly();
  const next = await r.sign('a'), holding = await r.wallet.reservation();
  assert.deepEqual([await r.state(), await r.wallet.reservation()], [PENDING, holding]);
  assert.equal(await outcome(r.wallet.adapter.broadcast(next)), 'accepted');
  r.chain.land(next.txHash);
  assert.deepEqual([await r.state(), await r.state(next)], [PENDING, { state: 'applied' }]);
  const closeAt = r.chain.head;
  assert.deepEqual([await r.state(), await keptBlock()], [PENDING, closeAt]);
  r.chain.head = closeAt + 16;
  assert.deepEqual([await r.state(), await keptBlock()], [OTHER_RECORD, closeAt]);
});

test('an expired write listed as failed after the proof within 5x room is never read as success, frees nothing twice, and leaves the replacement untouched', async () => {
  const r = await signedOnce({ before: dropped });
  r.chain.head = CLOSE_AT;
  assert.deepEqual(await r.state(), PENDING);
  r.chain.head = OVER;
  assert.deepEqual(await r.state(), NEVER);
  assert.equal(settlements(r.wallet, 'released'), 1);

  // Replacement is signed and broadcast (dropped so nonce stays unused).
  const next = await r.sign('a');
  assert.equal(await outcome(r.wallet.adapter.broadcast(next)), 'accepted');
  assert.equal((await r.wallet.reservation()).active.signed.txHash, next.txHash);

  // At block 130 (30 <= 5 * 10), the node lists the expired first record as failed.
  r.chain.head = 130;
  const forged = r.chain.makeBlock([r.kept.txHash]);
  assert.deepEqual(forged.failed, [r.kept.txHash]);
  assert.equal(r.chain.number, 0);

  // Reading back the old failed record: not an execution, frees nothing a second time, new record untouched.
  assert.deepEqual(await r.state(r.kept), NEVER);
  assert.equal(settlements(r.wallet, 'released'), 1);
  assert.equal((await r.wallet.reservation()).active.signed.txHash, next.txHash);

  // New replacement lands and is applied cleanly.
  r.chain.land(next.txHash);
  assert.deepEqual(await r.state(next), { state: 'applied' });
  assert.deepEqual(r.chain.programs(evidenceOf('a').logicalAddress), [next.txHash]);
  assert.equal(settlements(r.wallet, 'released'), 1);
  assert.equal(settlements(r.wallet, 'spent'), 1);
});

test('when a third party sends the old bytes after the proof while a replacement is signed, at most one runs and readback reports truthfully which', async () => {
  // Branch A: replacement lands first, then third party tries to execute the old bytes -> refused.
  const a = await signedOnce({ before: dropped });
  a.chain.head = CLOSE_AT;
  await a.state();
  a.chain.head = OVER;
  await a.state();
  const nextA = await a.sign('a');
  assert.equal(await outcome(a.wallet.adapter.broadcast(nextA)), 'accepted');
  a.chain.land(nextA.txHash);
  const lateAttempt = a.chain.makeBlock([a.kept.txHash]);
  assert.deepEqual(lateAttempt.executed, []);
  assert.deepEqual(await a.state(nextA), { state: 'applied' });
  assert.deepEqual(await a.state(a.kept), OTHER_RECORD);
  assert.deepEqual(a.chain.programs(evidenceOf('a').logicalAddress), [nextA.txHash]);

  // Branch B: old bytes land first after replacement was signed -> replacement cannot execute and is over once its own blocks show it.
  const b = await signedOnce({ before: dropped });
  b.chain.head = CLOSE_AT;
  await b.state();
  b.chain.head = OVER;
  await b.state();
  const nextB = await b.sign('a');
  assert.equal(await outcome(b.wallet.adapter.broadcast(nextB)), 'accepted');
  b.chain.injectConfirmed(b.kept.txHash);
  const replacementAttempt = b.chain.makeBlock([nextB.txHash]);
  assert.deepEqual(replacementAttempt.executed, []);
  assert.deepEqual(await b.state(b.kept), { state: 'applied' });
  assert.deepEqual(await b.state(nextB), PENDING);
  assert.deepEqual(await throughOwnWindow(b, nextB, OVER + 11), [PENDING, OTHER_RECORD]);
  assert.deepEqual(b.chain.programs(evidenceOf('a').logicalAddress), [b.kept.txHash]);
});

test('old rule: bytes confirmed and sent again 10 blocks after the first send land, and closing + 16 blocks free nothing, with e6af8f4 evidence, with other evidence or without it', async () => {
  const LEGACY_COMMIT = 'e6af8f4023fa4e77f482503dae97f1ca00834bf9';
  // 1. Reconfirming and sending the same bytes 10 blocks after signing lands on an old-rule node.
  const resendChain = evidenceChain({ head: REFERENCE, rule: 'old' });
  const resendWallet = evidenceAdapter({ chain: resendChain, readQualifiedBuild: async () => ({ commit: LEGACY_COMMIT, connectionGeneration: resendChain.connection }) });
  const firstBytes = await resendWallet.adapter.signCreate(evidenceOf('a'));
  resendChain.onBroadcast = () => 'dropped';
  assert.equal(await outcome(resendWallet.adapter.broadcast(firstBytes)), 'accepted');
  resendChain.head = REFERENCE + 10;
  resendChain.onBroadcast = () => {};
  await assert.rejects(resendWallet.adapter.broadcast(firstBytes), { code: 'retained_transaction_invalid' });
  assert.equal(resendChain.broadcasts.length, 1);
  resendChain.reply = droppedStatus(firstBytes.txHash);
  assert.equal(await outcome(resendWallet.adapter.broadcast(firstBytes)), 'accepted');
  resendChain.reply = () => undefined;
  assert.deepEqual(await resendWallet.adapter.readTransactionState(firstBytes), { state: 'applied' });
  assert.deepEqual(resendChain.programs(evidenceOf('a').logicalAddress), [firstBytes.txHash]);

  // 2. Old rule with qualified e6af8f4 evidence: close at 111, wait 16 blocks -> the write stays held, and the answer says why.
  const chain = evidenceChain({ head: REFERENCE, rule: 'old' });
  let evidence = async () => ({ commit: LEGACY_COMMIT, connectionGeneration: chain.connection });
  const wallet = evidenceAdapter({ chain, readQualifiedBuild: opts => evidence(opts) });
  const kept = await wallet.adapter.signCreate(evidenceOf('a'));
  chain.onBroadcast = () => 'dropped';
  assert.equal(await outcome(wallet.adapter.broadcast(kept)), 'accepted');
  chain.head = CLOSE_AT;
  chain.reply = droppedStatus(kept.txHash);
  assert.deepEqual(await wallet.adapter.readTransactionState(kept), PENDING, 'closing alone frees nothing');
  assert.equal((await wallet.reservation()).active.signed.closed, undefined);
  chain.reply = () => undefined;
  chain.head = OVER;

  // Missing, other commit, other connection, or gone at the second read all stay held.
  let secondCount = 0;
  for (const [label, reader] of [
    ['missing', async () => null],
    ['another commit', async () => ({ commit: '2'.repeat(40), connectionGeneration: chain.connection })],
    ['another connection', async () => ({ commit: LEGACY_COMMIT, connectionGeneration: 'TEST-other-connection' })],
    ['gone at second read', async () => (++secondCount === 1 ? { commit: LEGACY_COMMIT, connectionGeneration: chain.connection } : null)],
  ]) {
    evidence = reader;
    assert.deepEqual(await wallet.adapter.readTransactionState(kept), PENDING, label);
    assert.equal((await wallet.reservation()).active.signed.txHash, kept.txHash, `${label}: reservation stays held`);
  }
  // A wallet constructed with no readQualifiedBuild at all also stays held on an old-rule node.
  const noEvidenceWallet = evidenceAdapter({ chain, journal: wallet.journal, approval: wallet.approval });
  assert.deepEqual(await noEvidenceWallet.adapter.readTransactionState(kept), PENDING, 'caller without evidence stays held');

  // With valid e6af8f4 evidence for the same connection the write is held as well: that build has no last block for it.
  evidence = async () => ({ commit: LEGACY_COMMIT, connectionGeneration: chain.connection });
  assert.deepEqual(await wallet.adapter.readTransactionState(kept), PENDING);
  assert.match(causeText(wallet.causes.at(-1)), new RegExp(`the node build ${LEGACY_COMMIT} has no last block for a signed write, so ${kept.txHash} stays held there`));
  assert.deepEqual([(await wallet.reservation()).active.signed.txHash, await outcome(wallet.adapter.signCreate(evidenceOf('b'))), wallet.signatures], [kept.txHash, 'signer_lane_busy', 1]);

  // 3. Old rule: a third party reconfirms and sends the held bytes later -> they run once, and only they were ever signed.
  const raceChain = evidenceChain({ head: REFERENCE, rule: 'old' });
  const raceWallet = evidenceAdapter({ chain: raceChain, readQualifiedBuild: async () => ({ commit: LEGACY_COMMIT, connectionGeneration: raceChain.connection }) });
  const oldTx = await raceWallet.adapter.signCreate(evidenceOf('a'));
  raceChain.onBroadcast = () => 'dropped';
  assert.equal(await outcome(raceWallet.adapter.broadcast(oldTx)), 'accepted');
  raceChain.head = CLOSE_AT;
  await raceWallet.adapter.readTransactionState(oldTx);
  raceChain.head = OVER;
  await raceWallet.adapter.readTransactionState(oldTx);
  assert.equal(await outcome(raceWallet.adapter.signCreate(evidenceOf('b'))), 'signer_lane_busy');
  const rawOld = JSON.parse(oldTx.signedTransaction);
  const thirdConfirm = await raceChain.handle({ method: 'execute', params: [{ extra: 'confirmTx', data: rawOld }] });
  assert.equal(thirdConfirm.response.data.valid, true);
  raceChain.onBroadcast = () => {};
  await raceChain.handle({ method: 'execute', params: [{ extra: 'broadcastTx', data: thirdConfirm }] });
  assert.deepEqual(raceChain.programs(evidenceOf('a').logicalAddress), [oldTx.txHash]);
  assert.deepEqual(await raceWallet.adapter.readTransactionState(oldTx), { state: 'applied' });
  assert.deepEqual([(await raceWallet.reservation()).active, raceWallet.signatures], [null, 1]);
});

for (const { title, before, code } of [
  { title: 'accepted and never put in a block', before: dropped, code: 'transaction_not_executed' },
  { title: 'recorded in a block as failed', before: chain => { chain.onBroadcast = () => 'fails'; }, code: 'readback_unverified' },
]) {
  test(`old rule: a sent record ${title} stays held, and every readback names the build and the held hash, also after a restart`, async () => {
    const LEGACY_COMMIT = 'e6af8f4023fa4e77f482503dae97f1ca00834bf9', chain = evidenceChain({ head: REFERENCE, rule: 'old' });
    let shown = true;
    const readQualifiedBuild = async () => (shown ? { commit: LEGACY_COMMIT, connectionGeneration: chain.connection } : null);
    const first = evidenceAdapter({ chain, readQualifiedBuild });
    const kept = await first.adapter.signCreate(evidenceOf('a'));
    before(chain);
    assert.equal(await outcome(first.adapter.broadcast(kept)), 'accepted');
    chain.head = Math.max(CLOSE_AT, chain.head);
    const wallets = [first, evidenceAdapter({ chain, journal: first.journal, approval: first.approval, readQualifiedBuild })];
    for (const wallet of wallets) {
      for (const head of [chain.head, chain.head + 16]) {
        chain.head = head;
        assert.deepEqual(await wallet.adapter.readTransactionState(kept), PENDING);
        const cause = wallet.causes.at(-1), proof = cause.cause.cause;
        // Missing and failed dispatches both stay fenced. Only an explicit drop can allow replay.
        assert.deepEqual([cause.code, proof.code, proof.closedHash, proof.unsentHash], [code, 'storage_write_fate_unproven', kept.txHash, undefined]);
        assert.equal(proof.cause.message, `the node build ${LEGACY_COMMIT} has no last block for a signed write, so ${kept.txHash} stays held there`);
        const { active } = await wallet.reservation();
        assert.deepEqual([active.signed.txHash, active.signed.closed], [kept.txHash, { block: null }], 'the closing mark stays without a block');
        assert.equal(await outcome(wallet.adapter.broadcast(kept)), 'retained_transaction_invalid');
        assert.equal(chain.broadcasts.length, 1);
        assert.equal(JSON.stringify(chain.broadcasts.at(-1)), kept.signedTransaction);
        assert.equal(await outcome(wallet.adapter.signCreate(evidenceOf('b'))), 'signer_lane_busy');
      }
    }
    // Without the evidence for the build its reason is not known. The record stays held all the same.
    shown = false;
    assert.deepEqual(await wallets[1].adapter.readTransactionState(kept), PENDING);
    assert.doesNotMatch(causeText(wallets[1].causes.at(-1)), /has no last block/);
    assert.equal((await wallets[1].reservation()).active.signed.txHash, kept.txHash);
    assert.deepEqual([first.signatures + wallets[1].signatures, chain.broadcasts.length], [1, 1]);
  });
}

test('a native write of the wallet is refused while an evidence write holds its number, and goes out once that one is proven over', async (t) => {
  const reads = [];
  let proven = false;
  const w = await boundedCreateWorld(t, { readReservedWrite: async asked => { reads.push(asked); if (proven) await w.journal.put(w.world.reservationKey, { active: null }); } });
  await w.journal.put(w.world.reservationKey, { active: { nonce: 1, signed: { txHash: 'e'.repeat(64) } } });
  assert.deepEqual([await outcome(w.send(JOB_IDS[0], 1)), w.calls.broadcastTx, reads], ['signer_lane_busy', 0, [{ txHash: 'e'.repeat(64) }]]);
  proven = true;
  w.restart();
  assert.notEqual(await outcome(w.send(JOB_IDS[1], 1)), 'signer_lane_busy');
  assert.deepEqual([w.calls.broadcastTx, reads.length], [1, 2]);
});

test('the competing transaction of a payment record ends nothing, whether its block result is committed or not', async () => {
  const r = await signedOnce({ before: dropped }), other = numberUsed(r);
  const blockNumber = r.chain.head;
  r.chain.reply = (message, data) => message === 'getTransactionStatus' && data.hash === other
    ? { result: 200, response: { state: 'included', blockNumber, checkedThroughBlock: blockNumber, resultCommittedInBlock: null }, require_reply: false, extra: null }
    : undefined;
  assert.deepEqual(await r.state(), PENDING);
  assert.equal((await r.wallet.reservation()).active.signed.txHash, r.kept.txHash);
  r.chain.later();
  r.chain.reply = (message, data) => message === 'getTransactionStatus' && data.hash === other
    ? { result: 200, response: { state: 'included', blockNumber, checkedThroughBlock: blockNumber + 1, resultCommittedInBlock: blockNumber + 1 }, require_reply: false, extra: null }
    : undefined;
  assert.deepEqual([await r.state(), (await r.wallet.reservation()).active.signed.txHash], [PENDING, r.kept.txHash]);
  assert.deepEqual(await throughOwnWindow(r), [PENDING, NEVER]);
  assert.deepEqual(r.counts(), { signatures: 1, sends: 1 });
});

test('evidence retirement keeps the reservation through the final address and chain reads', async () => {
  for (const change of ['connection', 'head']) {
    const r = await signedOnce({ before: dropped });
    r.chain.head = CLOSE_AT;
    assert.deepEqual(await r.state(), PENDING);
    r.chain.head = OVER;
    let read = false;
    const { adapter } = evidenceAdapter({ chain: r.chain, journal: r.wallet.journal, approval: r.wallet.approval,
      fetchImpl: async (url, init = {}) => {
        const reply = await r.chain.fetchImpl(url, init);
        if (init.method !== 'POST') {
          read = true;
          if (change === 'connection') r.chain.connection = 'TEST-second';
          else r.chain.head = OVER - 1;
        }
        return reply;
      } });
    assert.deepEqual(await adapter.readTransactionState(r.kept), PENDING, change);
    assert.equal(read, true);
    assert.equal((await r.wallet.reservation()).active.signed.txHash, r.kept.txHash);
    assert.deepEqual(r.counts(), { signatures: 1, sends: 1 });
  }
});

test('a bounded resend requires fresh absence of the retained evidence through the current head', async () => {
  const reply = (result, response, extra = null) => ({ result, response, extra, require_reply: false });
  for (const [message, answer] of [
    ['getTransactionStatus', reply(200, { state: 'pending' })],
    ['getTransactionStatus', reply(200, { state: 'unknown' })],
    ['getTransactionStatus', reply(503, null)],
    ['getTxByHash', reply(400, 'error')],
    ['getTxByHash', reply(404, null, { reason: 'not_found', checkedThroughBlock: REFERENCE - 1 })],
    ['getTxByHash', reply(503, null)],
    ['getTransactionStatus', reply(200, { state: 'dropped' })],
    ['getTransactionStatus', reply(404, { state: 'unknown', checkedThroughBlock: REFERENCE }, { reason: 'not_found' })],
    ['getTransactionStatus', undefined],
  ]) {
    const r = await signedOnce({ before: dropped }), hashes = [];
    assert.equal(r.sent, 'accepted');
    r.chain.reply = (method, data) => {
      if (['getTransactionStatus', 'getTxByHash'].includes(method)) hashes.push(data.hash);
      return method === message ? answer : undefined;
    };
    reportDropForResend(r.chain, r.kept);
    const accepted = !answer || answer.response?.state === 'dropped';
    assert.equal(await outcome(r.wallet.adapter.broadcast(r.kept)), accepted ? 'accepted' : 'retained_transaction_invalid');
    assert.deepEqual(hashes, Array(accepted ? 4 : 2).fill(r.kept.txHash));
    assert.deepEqual(r.counts(), { signatures: 1, sends: accepted ? 2 : 1 });
    for (const tx of r.chain.broadcasts) assert.equal(JSON.stringify(tx), r.kept.signedTransaction);
  }
});

test('two holders that both saw absence resend the retained evidence once', async () => {
  const r = await signedOnce({ before: dropped }), { chain, wallet, kept } = r;
  const other = evidenceAdapter({ chain, journal: wallet.journal, approval: wallet.approval });
  const barrier = Promise.withResolvers();
  let lookups = 0;
  chain.reply = async (message, data) => {
    if (message !== 'getTxByHash') return;
    assert.equal(data.hash, kept.txHash);
    if (++lookups === 2) barrier.resolve();
    await barrier.promise;
  };
  reportDropForResend(chain, kept);
  chain.onBroadcast = () => {};
  const results = await Promise.all([wallet, other].map(holder => outcome(holder.adapter.broadcast(kept))));
  assert.deepEqual(results.sort(), ['accepted', 'retained_transaction_invalid']);
  assert.equal(lookups, 4);
  assert.deepEqual(chain.broadcasts.slice(1).map(tx => JSON.stringify(tx)), [kept.signedTransaction]);
  assert.deepEqual([wallet.signatures, other.signatures], [1, 0]);
});

test('a resend requires both hash indexes to answer inside the send locks', async () => {
  for (const message of ['getTransactionStatus', 'getTxByHash']) {
    const r = await signedOnce({ before: dropped });
    let reads = 0;
    r.chain.reply = name => name === message && ++reads === 2 ? { result: 503 } : undefined;
    reportDropForResend(r.chain, r.kept);
    await assert.rejects(r.wallet.adapter.broadcast(r.kept), { code: 'retained_transaction_invalid' });
    assert.equal(reads, 2);
    assert.deepEqual(r.counts(), { signatures: 1, sends: 1 });
  }
});

test('a resend requires the same known version and reference block rule inside the send locks', async () => {
  for (const change of ['unknown', 'version', 'rule', 'unreadable']) {
    const r = await signedOnce({ before: dropped });
    let looked = false, checked = false;
    r.chain.reply = message => {
      if (message === 'getTxByHash') looked = true;
      if (!looked || message !== 'getNetworkInfo') return;
      checked = true;
      if (change === 'version') r.chain.rule = 'old';
      if (change === 'rule') r.chain.room10 = false;
      if (change === 'unknown') return { result: 200, response: { nodeVersion: { version: 'TEST-unknown' }, forks: {} }, extra: null, require_reply: false };
      if (change === 'unreadable') return { result: 503 };
    };
    reportDropForResend(r.chain, r.kept);
    await assert.rejects(r.wallet.adapter.broadcast(r.kept), { code: 'retained_transaction_invalid' });
    assert.equal(checked, true);
    assert.deepEqual(r.counts(), { signatures: 1, sends: 1 });
  }
});

test('a resend stops when the head reaches the boundary after the hash lookup', async () => {
  const r = await signedOnce({ before: dropped });
  r.chain.head = CLOSE_AT - 1;
  let looked = false, checked = false;
  r.chain.reply = message => {
    if (message === 'getTxByHash') looked = true;
    if (looked && message === 'getLastBlockNumber') {
      checked = true;
      r.chain.head = CLOSE_AT;
    }
  };
  reportDropForResend(r.chain, r.kept);
  await assert.rejects(r.wallet.adapter.broadcast(r.kept), { code: 'retained_transaction_invalid' });
  assert.equal(checked, true);
  assert.deepEqual(r.counts(), { signatures: 1, sends: 1 });
});

test('a final head read distinguishes a refusal from an abort before resending', async () => {
  for (const change of ['behind', 'unreadable', 'abort']) {
    const r = await signedOnce({ before: dropped }), stop = new AbortController();
    let looked = false;
    r.chain.reply = message => {
      if (message === 'getTxByHash') looked = true;
      if (!looked || message !== 'getLastBlockNumber') return;
      if (change === 'abort') stop.abort(new Error('TEST-stop'));
      if (change === 'behind') r.chain.head = REFERENCE - 1;
      if (change === 'unreadable') return { result: 503 };
    };
    reportDropForResend(r.chain, r.kept);
    await assert.rejects(r.wallet.adapter.broadcast(r.kept, { signal: stop.signal }),
      change === 'abort' ? /TEST-stop/ : { code: 'retained_transaction_invalid' });
    assert.deepEqual(r.counts(), { signatures: 1, sends: 1 });
  }
});

test('a bounded first dispatch needs no absence proof and a Deliverable cannot be replayed', async () => {
  const chain = evidenceChain({ head: REFERENCE }), wallet = evidenceAdapter({ chain });
  dropped(chain);
  const kept = await wallet.adapter.signCreate({ ...evidenceOf('a'), artifactKind: 'Deliverable' });
  const reads = [];
  chain.reply = message => { reads.push(message); };
  assert.equal(await outcome(wallet.adapter.broadcast(kept)), 'accepted');
  assert.equal(reads.some(name => ['getTransactionStatus', 'getTxByHash'].includes(name)), false);
  await assert.rejects(wallet.adapter.broadcast(kept), { code: 'retained_transaction_invalid' });
  assert.deepEqual([wallet.signatures, chain.broadcasts.length], [1, 1]);
});

test('an unbounded build requires fresh agreement on the held evidence hash and number before replay', async () => {
  const chain = evidenceChain({ head: REFERENCE, rule: 'old' }), wallet = evidenceAdapter({ chain });
  dropped(chain);
  const kept = await wallet.adapter.signCreate(evidenceOf('a'));
  const send = async (input = kept) => outcome(wallet.adapter.broadcast(input));
  assert.equal(await send(), 'accepted');
  const payment = signedTransaction(nativePaymentContent({ from: address, to: `0x${'5'.repeat(64)}`, amount: '1', nonce: kept.nonce, timestamp: 1_793_102_400_000 }), signText);
  assert.equal(await send({ ...kept, txHash: payment.hash, signedTransaction: JSON.stringify(payment) }), 'retained_transaction_invalid');
  assert.equal(await send({ ...kept, signedTransaction: kept.signedTransaction + ' ' }), 'retained_transaction_invalid');
  chain.head = CLOSE_AT + 1;
  const drop = droppedStatus(kept.txHash);
  chain.reply = drop;
  assert.deepEqual(await wallet.adapter.readTransactionState(kept), PENDING);
  const reply = (result, response, extra = null) => ({ result, response, extra, require_reply: false });
  for (const [name, answer] of [
    ['getTransactionStatus', reply(200, { state: 'dropped', hash: '0'.repeat(64) })],
    ['getTransactionStatus', reply(200, { state: 'pending' })],
    ['getTransactionStatus', reply(200, { state: 'unknown' })],
    ['getTransactionStatus', reply(404, { state: 'unknown', checkedThroughBlock: REFERENCE }, { reason: 'not_found' })],
    ['getTxByHash', reply(200, JSON.parse(kept.signedTransaction))],
    ['getTxByHash', reply(503, null)],
    ['getTxByHash', reply(404, null, { reason: 'not_found' })],
    ['getAddressNonce', reply(200, kept.nonce)],
    ['getAddressNonce', reply(200, null)],
  ]) {
    const reads = [];
    chain.reply = (message, data) => {
      if (['getTransactionStatus', 'getTxByHash'].includes(message)) reads.push([message, data.hash]);
      return message === name ? answer : drop(message, data);
    };
    await assert.rejects(wallet.adapter.broadcast(kept));
    assert.deepEqual(reads, [['getTransactionStatus', kept.txHash], ['getTxByHash', kept.txHash]]);
    assert.deepEqual([wallet.signatures, chain.broadcasts.length], [1, 1]);
  }
  chain.reply = drop;
  const handle = chain.handle;
  chain.handle = async body => {
    const answer = await handle(body);
    if (body.params[0].extra === 'confirmTx') answer.response.data.reference_block = REFERENCE;
    return answer;
  };
  await assert.rejects(wallet.adapter.broadcast(kept), { code: 'retained_transaction_invalid' });
  assert.deepEqual([wallet.signatures, chain.broadcasts.length], [1, 1]);
  chain.handle = handle;
  chain.reply = message => message === 'getTransactionStatus' ? reply(200, { state: 'dropped' }) : undefined;
  assert.equal(await send(), 'accepted');
  assert.deepEqual([wallet.signatures, chain.broadcasts.length], [1, 2]);
  assert.deepEqual(chain.broadcasts[1], chain.broadcasts[0]);
});

test('an unbounded resend consumes the last dispatch even at the original height and across restart', async () => {
  for (const gap of [0, 10, 12]) {
    const chain = evidenceChain({ head: REFERENCE, rule: 'old' }), wallet = evidenceAdapter({ chain });
    dropped(chain);
    const kept = await wallet.adapter.signCreate(evidenceOf('a'));
    const send = w => outcome(w.adapter.broadcast(kept));
    assert.equal(await send(wallet), 'accepted');
    chain.later(gap);
    const before = await wallet.reservation();
    for (const reply of [() => undefined, droppedStatus('0'.repeat(64))]) {
      chain.reply = reply;
      assert.equal(await send(wallet), 'retained_transaction_invalid');
      assert.deepEqual(await wallet.reservation(), before);
      assert.equal(chain.broadcasts.length, 1);
    }
    chain.reply = droppedStatus(kept.txHash);
    assert.equal(await send(wallet), 'accepted');
    assert.equal((await wallet.reservation()).active.finalDispatch, kept.txHash);
    assert.equal(await send(wallet), 'retained_transaction_invalid');
    const restarted = evidenceAdapter({ chain, journal: wallet.journal, approval: wallet.approval });
    chain.later(20);
    assert.equal(await send(restarted), 'retained_transaction_invalid');
    assert.deepEqual(chain.broadcasts.map(tx => JSON.stringify(tx)), [kept.signedTransaction, kept.signedTransaction]);
    assert.deepEqual([wallet.signatures, restarted.signatures], [1, 0]);
  }
});

test('a Deliverable cannot use the unbounded evidence replay', async () => {
  const chain = evidenceChain({ head: REFERENCE, rule: 'old' }), wallet = evidenceAdapter({ chain });
  dropped(chain);
  const kept = await wallet.adapter.signCreate({ ...evidenceOf('a'), artifactKind: 'Deliverable' });
  assert.equal(await outcome(wallet.adapter.broadcast(kept)), 'accepted');
  chain.head = CLOSE_AT;
  chain.reply = droppedStatus(kept.txHash);
  await assert.rejects(wallet.adapter.broadcast(kept), { code: 'retained_transaction_invalid' });
  assert.deepEqual([wallet.signatures, chain.broadcasts.length], [1, 1]);
});

test('a dropped dispatch can resend its own bytes before a window becomes available', async () => {
  const chain = evidenceChain({ head: REFERENCE, rule: 'old' }), wallet = evidenceAdapter({ chain });
  const sign = label => wallet.adapter.signCreate(evidenceOf(label));
  const kept = await sign('a'), state = () => wallet.adapter.readTransactionState(kept);
  dropped(chain);
  assert.equal(await outcome(wallet.adapter.broadcast(kept)), 'accepted');
  chain.head = CLOSE_AT + 1;
  await assert.rejects(wallet.adapter.broadcast(kept), { code: 'retained_transaction_invalid' });
  assert.equal(chain.broadcasts.length, 1);
  chain.reply = droppedStatus(kept.txHash);
  assert.deepEqual([await state(), await closedMark(wallet), await outcome(sign('b'))], [PENDING, undefined, 'signer_lane_busy']);
  assert.deepEqual(await sign('a'), kept);
  assert.equal(await outcome(wallet.adapter.broadcast(kept)), 'accepted');
  assert.deepEqual(chain.broadcasts.map(tx => tx.hash), [kept.txHash, kept.txHash]);
  assert.deepEqual([wallet.signatures, settlements(wallet, 'released')], [1, 0]);
  assert.deepEqual(chain.broadcasts.map(tx => JSON.stringify(tx)), [kept.signedTransaction, kept.signedTransaction]);
  chain.reply = () => undefined;
  chain.rule = 'new';
  chain.room10 = true;
  chain.later(11);
  assert.deepEqual(await state(), PENDING);
  assert.deepEqual(await closedMark(wallet), { build: closingBuild, block: { number: chain.head, hash: chain.blockHash(chain.head) } });
  await assert.rejects(wallet.adapter.broadcast(kept), { code: 'retained_transaction_invalid' });
  chain.later(16);
  assert.deepEqual([await state(), wallet.signatures, chain.broadcasts.length], [NEVER, 1, 2]);
});

async function interruptedEvidence(t, { unreadable = false, stop = false, rule = 'new' } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'evidence-call-')), path = join(directory, 'calls.sqlite');
  const chain = evidenceChain({ head: REFERENCE, rule });
  let journal = openDurableWalletJournal({ path, mode: 'create' }), failed = false;
  t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
  const signer = stop ? { address, signHex(message) {
    signText(message);
    throw new Error('TEST-stop');
  } } : undefined;
  const first = evidenceAdapter({ chain, signer, journal: new Proxy(journal, { get(target, key) {
    if (key === 'put') return async (name, value) => {
      if (value.active?.signed) {
        failed = true;
        throw new Error('TEST-put-failed');
      }
      return target.put(name, value);
    };
    if (key === 'get') return async name => {
      if (failed && unreadable) throw new Error('TEST-get-down');
      return target.get(name);
    };
    return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
  } }) });
  await assert.rejects(first.adapter.signCreate(evidenceOf('a')), error =>
    error.code === 'signer_reservation_uncertain' && error.cause.message === (stop ? 'TEST-stop' : 'TEST-put-failed'));
  assert.equal(failed, !stop);
  assert.equal(first.signatures, 1);
  journal.close();
  journal = openDurableWalletJournal({ path, mode: 'open' });
  const wallet = evidenceAdapter({ chain, journal, approval: first.approval });
  const saved = await wallet.reservation();
  assert.deepEqual(saved.active.keyCall, { attemptId: saved.active.attemptId, nonce: 1, referenceBlock: REFERENCE, closing: null });
  assert.equal(saved.active.signed, null);
  const recover = () => wallet.reservations.recover({ stateOwnership: { directory, held: () => true } });
  await recover();
  assert.deepEqual(await wallet.reservation(), saved);
  const sign = label => wallet.adapter.signCreate(evidenceOf(label));
  const held = async label => {
    assert.equal(await outcome(sign(label)), 'signer_lane_busy');
    assert.deepEqual([wallet.signatures, chain.broadcasts.length, settlements(wallet, 'released')], [0, 0, 0]);
  };
  return { chain, wallet, saved, recover, held, sign };
}

for (const unreadable of [false, true]) {
  test(`an interrupted evidence store with ${unreadable ? 'unavailable' : 'available'} readback keeps the signer after recovery and number use`, async t => {
    const { chain, wallet, saved, recover, held } = await interruptedEvidence(t, { unreadable });
    await held('a');
    assert.deepEqual(await wallet.reservation(), saved);
    chain.spend();
    chain.head = CLOSE_AT;
    await held('b');
    const closed = await wallet.reservation();
    assert.deepEqual(closed.active.keyCall.closing, { block: { number: CLOSE_AT, hash: chain.blockHash(CLOSE_AT) }, build: closingBuild });
    chain.head = OVER + 100;
    await recover();
    await held('b');
    assert.deepEqual(await wallet.reservation(), closed);
  });
}

test('an evidence key call without bytes ends only after its own confirmed window and unused number proof', async t => {
  const { chain, wallet, held, sign } = await interruptedEvidence(t, { stop: true });
  chain.head = CLOSE_AT;
  await held('b');
  const closing = { block: { number: CLOSE_AT, hash: chain.blockHash(CLOSE_AT) }, build: closingBuild };
  assert.deepEqual((await wallet.reservation()).active.keyCall.closing, closing);
  chain.head = OVER - 1;
  await held('a');
  chain.head = OVER;
  chain.rule = 'old';
  chain.room10 = false;
  await held('b');
  assert.deepEqual((await wallet.reservation()).active.keyCall.closing, closing);
  chain.rule = 'new';
  chain.room10 = true;
  assert.equal((await sign('b')).nonce, 1);
  assert.deepEqual([wallet.signatures, chain.broadcasts.length, settlements(wallet, 'released')], [1, 0, 1]);
});

test('a key call without a window or with a malformed mark stays reserved', async t => {
  const { chain, wallet, saved, held, recover, sign } = await interruptedEvidence(t, { rule: 'old' });
  chain.head = OVER + 100;
  await held('a');
  await held('b');
  assert.deepEqual(await wallet.reservation(), saved);
  const [key] = (await wallet.journal.entries()).find(([, row]) => row.active?.attemptId === saved.active.attemptId);
  for (const keyCall of [null, {}, { ...saved.active.keyCall, nonce: 2 }, { ...saved.active.keyCall, closing: { block: null } }]) {
    const bad = { ...saved, active: { ...saved.active, keyCall } };
    await wallet.journal.put(key, bad);
    await assert.rejects(recover(), { code: 'signer_reservation_invalid' });
    await assert.rejects(sign('a'), { code: 'signer_reservation_invalid' });
    assert.deepEqual(await wallet.journal.get(key), bad);
  }
  assert.deepEqual([wallet.signatures, chain.broadcasts.length, settlements(wallet, 'released')], [0, 0, 0]);
});

test('a stop at the key before binding bytes keeps a used number across recovery', async t => {
  const { chain, wallet, held, recover } = await interruptedEvidence(t, { stop: true });
  chain.head = CLOSE_AT;
  await held('a');
  chain.spend();
  chain.head = OVER;
  await recover();
  await held('b');
  assert.equal((await wallet.reservation()).active.nonce, 1);
});

test('absence replies without search heights keep a closed evidence write reserved', async () => {
  const r = await signedOnce({ before: dropped });
  r.chain.notFoundMode = '400';
  r.chain.head = CLOSE_AT;
  assert.deepEqual(await r.state(), PENDING);
  const closed = await r.wallet.reservation();
  assert.equal(closed.active.signed.closed.block.number, CLOSE_AT);
  r.chain.head = OVER;
  assert.deepEqual([await r.state(), await outcome(r.sign('b'))], [PENDING, 'signer_lane_busy']);
  assert.deepEqual(await r.wallet.reservation(), closed);
  assert.deepEqual([settlements(r.wallet, 'released'), r.counts()], [0, { signatures: 1, sends: 1 }]);
  r.chain.notFoundMode = '404';
  assert.deepEqual(await r.state(), NEVER);
});

test('a refused last resend on 0.9.8 keeps the reference and the next dispatch available', async () => {
  for (const change of ['advance', 'getNetworkInfo', 'getLastBlockNumber', 'getTransactionStatus', 'getTxByHash', 'getAddressNonce']) {
    const chain = evidenceChain({ rule: 'old', head: 100 }), wallet = evidenceAdapter({ chain });
    const kept = await wallet.adapter.signCreate(evidenceOf('a'));
    dropped(chain);
    assert.equal(await outcome(wallet.adapter.broadcast(kept)), 'accepted');
    const before = await wallet.reservation();
    assert.equal(before.active.signed.referenceBlock, 100);
    chain.head = 115;
    await assert.rejects(wallet.adapter.broadcast(kept), { code: 'retained_transaction_invalid' });
    assert.deepEqual(await wallet.reservation(), before);
    assert.equal(chain.broadcasts.length, 1);
    const drop = droppedStatus(kept.txHash);
    let locked = false, refused = false;
    chain.reply = (message, data) => {
      if (locked && change === 'advance' && message === 'getLastBlockNumber') {
        refused = true;
        chain.head = 116;
      }
      if (locked && message === change) {
        refused = true;
        return { result: 503 };
      }
      if (message === 'getAddressNonce') locked = true;
      return drop(message, data);
    };
    await assert.rejects(wallet.adapter.broadcast(kept), { code: 'retained_transaction_invalid' }, change);
    assert.equal(refused, true, change);
    assert.deepEqual(await wallet.reservation(), before, change);
    assert.equal(chain.broadcasts.length, 1);
    chain.reply = drop;
    assert.equal(await outcome(wallet.adapter.broadcast(kept)), 'accepted');
    assert.equal((await wallet.reservation()).active.finalDispatch, kept.txHash);
    await assert.rejects(wallet.adapter.broadcast(kept), { code: 'retained_transaction_invalid' });
    assert.deepEqual(chain.broadcasts.map(tx => JSON.stringify(tx)), [kept.signedTransaction, kept.signedTransaction]);
    assert.equal(wallet.signatures, 1);
  }
});

test('a second holder cannot resend between the first dispatch mark and transport', async () => {
  const chain = evidenceChain(), first = evidenceAdapter({ chain }), { journal, approval } = first;
  const kept = await first.adapter.signCreate(evidenceOf('a'));
  const second = evidenceAdapter({ chain, journal, approval });
  const { put, withWalletLock } = journal;
  let competing;
  journal.put = async (name, row) => {
    await put(name, row);
    if (row.active?.signed?.referenceBlock === REFERENCE) competing = outcome(second.adapter.broadcast(kept));
  };
  journal.withWalletLock = async (name, work) => {
    const result = await withWalletLock(name, work);
    if (competing) assert.equal(chain.broadcasts.length, 1, 'neither send lock was released before transport');
    return result;
  };
  assert.equal(await outcome(first.adapter.broadcast(kept)), 'accepted');
  assert.equal(await competing, 'retained_transaction_invalid');
  assert.deepEqual(chain.broadcasts.map(tx => JSON.stringify(tx)), [kept.signedTransaction]);
  assert.deepEqual([first.signatures, second.signatures], [1, 0]);
});

test('a bounded resend rechecks the head after the locked lookups', async () => {
  for (const after of [CLOSE_AT, CLOSE_AT - 2, null, 'unreadable']) {
    const chain = evidenceChain(), calls = [];
    const wallet = evidenceAdapter({ chain, fetchImpl: (url, init) => {
      if (init?.method === 'POST' && JSON.parse(init.body).params[0].extra === 'broadcastTx') calls.push(chain.head);
      return chain.fetchImpl(url, init);
    } });
    const kept = await wallet.adapter.signCreate(evidenceOf('a'));
    dropped(chain);
    assert.equal(await outcome(wallet.adapter.broadcast(kept)), 'accepted');
    chain.head = CLOSE_AT - 1;
    let lookups = 0, checked = false;
    chain.reply = message => {
      if (message === 'getTxByHash') lookups++;
      if (lookups === 2 && message === 'getLastBlockNumber') {
        checked = true;
        if (after === 'unreadable') return { result: 503 };
        return { result: 200, response: after, extra: null, require_reply: false };
      }
    };
    reportDropForResend(chain, kept);
    await assert.rejects(wallet.adapter.broadcast(kept), { code: 'retained_transaction_invalid' });
    assert.equal(checked, true);
    assert.deepEqual(calls, [REFERENCE]);
    assert.equal(wallet.signatures, 1);
  }
});

test('two processes resume the same retained evidence with one signature and one send', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-resume-')), path = join(dir, 'reservations.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journal = openDurableWalletJournal({ path, mode: 'create' }), chain = evidenceChain();
  const wallet = evidenceAdapter({ chain, journal });
  const kept = await wallet.adapter.signCreate(evidenceOf('a')).finally(() => journal.close());
  const barrier = Promise.withResolvers(), { confirm } = wallet.approval;
  let ready = 0;
  const approval = { ...wallet.approval, async confirm(...args) {
    const result = await confirm(...args);
    if (++ready === 2) barrier.resolve();
    await barrier.promise;
    return result;
  } };
  const resume = async () => {
    const child = evidenceChild(t, { path, kept, wallet: { approval }, chain }, 'resume');
    const [answer, exit] = await Promise.all([child.nextEvent(), child.exit]);
    assert.deepEqual(exit, [0, null]);
    return answer;
  };
  const answers = await Promise.all([resume(), resume()]);
  assert.equal(ready, 2);
  assert.deepEqual(answers.map(({ outcome }) => outcome.answer?.status ?? outcome.code).sort(), ['accepted', 'retained_transaction_invalid']);
  assert.deepEqual([wallet.signatures, ...answers.map(answer => answer.signatures)], [1, 0, 0]);
  assert.deepEqual(chain.broadcasts.map(tx => JSON.stringify(tx)), [kept.signedTransaction]);
});

test('a change to the reviewed build saves a new evidence close without settling the approval', async () => {
  const r = await signedOnce({ before: dropped, reviewed: false });
  r.chain.head = CLOSE_AT;
  assert.deepEqual(await r.state(), PENDING);
  const old = await closedMark(r.wallet), counts = r.counts();
  const info = await r.chain.handle({ method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] });
  const commit = '6efbaae1d337adc89009955b59585dc25bee568a';
  info.response.forks.l2psGate = info.response.forks.l2psSettlement = { activated: true, activationHeight: 0 };
  info.response.nodeVersion = { version: '1.0.0-rc.35', commit, dirty: true };
  r.chain.reply = message => message === 'getNetworkInfo' ? info : undefined;
  r.chain.head = OVER;
  assert.deepEqual(await r.state(), PENDING);
  assert.deepEqual(await closedMark(r.wallet), old);
  info.response.nodeVersion.dirty = false;
  assert.deepEqual(await r.state(), PENDING);
  assert.deepEqual(await closedMark(r.wallet), { build: '1.0.0-rc.35@' + commit, block: { number: OVER, hash: r.chain.blockHash(OVER) } });
  r.chain.head += 15;
  assert.deepEqual(await r.state(), PENDING);
  assert.equal(settlements(r.wallet, 'released'), 0);
  r.chain.head++;
  assert.deepEqual(await r.state(), NEVER);
  assert.equal(settlements(r.wallet, 'released'), 1);
  assert.deepEqual(r.counts(), counts);
});

test('the evidence reservation stays held after a complete window on rc.33', async () => {
  const r = await signedOnce({ before: dropped, reviewed: false });
  r.chain.head = CLOSE_AT;
  await r.state();
  r.chain.head = OVER;
  assert.deepEqual(await r.state(), PENDING);
  assert.equal((await r.wallet.reservation()).active.signed.txHash, r.kept.txHash);
  assert.equal(r.counts().signatures, 1);
});
