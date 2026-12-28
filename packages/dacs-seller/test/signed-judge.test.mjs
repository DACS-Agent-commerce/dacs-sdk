// The seller's judge of what its wallet signed: every gap in the wallet's dispatch history is "not known", and only a whole history
// answers "unsigned" or "signed".
import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { createAnchorProjectionChecker, indexKeptSignatureDomains, savedSignatureDomainEntries } from '../src/devnet-demo/artifact-projection-check.mjs';
import { WALLET_MAY_BE_ASKED, judgeSigned } from '../src/devnet-demo/signed-judge.mjs';
import { buyer, seller } from './helpers/protocol-fixture.mjs';
import { messageHistory, signedHistory, historyRow, signedTransaction } from './helpers/signed-history.mjs';

const PINS = { network: 'TEST-network', chainIdentity: 'a'.repeat(64) }, OWNER = seller.address, NONCE = 4;
const LANE = nativeWalletLaneKey(PINS, OWNER), OTHER_LANE = nativeWalletLaneKey(PINS, buyer.address);
const OPERATION = 'demo/artifact/TEST', OTHER = 'demo/artifact/TEST-other';
const own = signedTransaction({ from: OWNER, nonce: NONCE }), later = signedTransaction({ from: OWNER, nonce: NONCE + 1 });
const rowsOf = (transaction, fields) => signedHistory(transaction, { lane: LANE, operationId: OPERATION, ...fields });
const complete = rowsOf(own), another = rowsOf(later, { operationId: OTHER });
const changed = (rows, state, change) => rows.map(([key, record]) => (record.state === state ? [key, { ...record, ...change }] : [key, record]));
const without = (rows, member) => rows.map(([key, record]) => { const kept = { ...record }; delete kept[member]; return [key, kept]; });
const holding = (value) => historyRow({ lane: LANE, operationId: OPERATION, bytes: Buffer.from(value) });
const messageLane = 'wallet-message:38ebf47c-8e04-4ac7-8c39-a3faa01dbff9';
const { pinVersion } = networkIdentityRecord(), message = messageHistory({ pinVersion }), [signature, released] = message;

const QUESTIONS = { operation: { lane: LANE, address: OWNER, operationId: OPERATION }, number: { lane: LANE, address: OWNER, nonce: NONCE }, wallet: { address: OWNER } };
const ASKED_FOR = Object.keys(QUESTIONS);

for (const [gap, rows, asked = ASKED_FOR] of [
  ['a history without its signed record', complete.filter(([, { state }]) => state !== 'signed')],
  ['another operation without its signed record', another.filter(([, { state }]) => state !== 'signed')],
  ['records of the operation over bytes that only another operation signed', [...rowsOf(own, { operationId: OTHER }), ...rowsOf(own, { passId: 'p2', states: ['confirm-started'] })], ['operation']],
  ['a record that names no operation', without(complete, 'operationId')],
  ['a record with an empty operation', complete.map(([key, record]) => [key, { ...record, operationId: '' }])],
  ['a record that has no lane', without(complete, 'lane')],
  ['a record that has no artifact hash', without(complete, 'artifactHash')],
  ['a record that does not match its key', changed(complete, 'confirm-started', { passId: 'p9' })],
  ['signed bytes that do not hash to the artifact', changed(complete, 'signed', { bytes: Buffer.from(JSON.stringify(later)).toString('base64') })],
  ['a signed record without bytes', without(complete, 'bytes')],
  ['signed bytes that are no transaction', [holding('TEST')]],
  ['a signed transaction without its account number', [holding(JSON.stringify(signedTransaction({ from: OWNER, nonce: 'TEST' })))]],
  ['a signed transaction without its hash', [holding(JSON.stringify({ content: own.content }))], ['operation']],
  ['a transaction of another wallet', rowsOf(signedTransaction({ from: buyer.address, nonce: NONCE }, buyer)), ['operation']],
  ['two signed transactions of one operation', [...complete, ...rowsOf(later)], ['operation']],
  ['the operation on another lane', signedHistory(own, { lane: OTHER_LANE, operationId: OPERATION }), ['operation', 'number']],
  ['a record without an operation on another wallet lane', [...complete, ...without(signedHistory(later, { lane: OTHER_LANE, operationId: OTHER }), 'operationId')]],
  ['another operation without its signed record on another wallet lane', [...complete, ...signedHistory(later, { lane: OTHER_LANE, operationId: OTHER, states: ['confirm-started'] })]],
  ['unverified signed bytes on another wallet lane', [...complete, ...signedHistory({ ...later, signature: own.signature }, { lane: OTHER_LANE, operationId: OTHER })]],
  ['a key of another lane over a record of this one', complete.map(([key, record]) => [key.replace(encodeURIComponent(LANE), encodeURIComponent(OTHER_LANE)), record])],
  ['a null record', [[complete[0][0], null]]],
  ['a key without a lane', [...complete, ['eb/TEST-1', { state: 'signed' }]]],
  ['a key whose lane is not encoded', [...complete, ['eb/TEST:1/a/p1/signed', { state: 'signed' }]]],
  ['a message lane with an unreadable record', [...complete, [signature[0], { ...signature[1], lane: 'wallet-message:TEST-2' }]]],
  ['a released message without its signed record', [...complete, released]],
  ['a released message of another artifact', [...complete, signature, historyRow({ lane: messageLane, operationId: messageLane, bytes: Buffer.from('TEST'), state: 'dispatch-started' })]],
  ['a released message of another pass', [...complete, signature, [released[0].replace('/p1/', '/p2/'), { ...released[1], passId: 'p2' }]]],
  ['a released message under another pin version', [...complete, signature, [released[0], { ...released[1], pinVersion: 'TEST-other' }]]],
  ['a message with a state that no release saves', [...complete, signature, [released[0].replace('dispatch-started', 'dispatch-unknown'), { ...released[1], state: 'dispatch-unknown' }]]],
  ['a message without a pin version', [...complete, ...messageHistory({ pinVersion: '' })]],
  ['a signed transaction on a wallet-message lane', signedHistory(own, { lane: messageLane, operationId: messageLane })],
  ['a signed transaction on an unknown lane', signedHistory(own, { lane: 'other:lane', operationId: 'other:lane' })],
  ['rows that are no list', null],
  ['a read that throws', async () => { throw new Error('TEST-journal'); }],
]) test(`${gap} is not known, also when the wallet was never asked`, async () => {
  for (const question of asked) {
    const judged = await judgeSigned(rows, { ...QUESTIONS[question], neverAsked: true });
    assert.equal(judged.verdict, 'not known', question);
    assert.ok(typeof judged.reason === 'string' && judged.reason.length > 0 && judged.reason !== WALLET_MAY_BE_ASKED, `${question}: ${judged.reason}`);
  }
});

test('a whole history without the signature is unsigned only when the second record says that the wallet was never asked', async () => {
  for (const [label, rows] of Object.entries({ 'an empty history': [], 'another operation': another, 'a signed message': [signature], 'a released message': message, 'a message held after signing': messageHistory({ pinVersion, states: ['signed-held'] }),
    'a message withheld at its release': messageHistory({ pinVersion, states: ['dispatch-started', 'dispatch-withheld'] }), 'a message of an earlier pin version': messageHistory({ pinVersion: 'TEST-earlier-pin' }),
     'a journal of other rows': [['devnet/native-wallet/TEST', { stage: 'observed' }]] })) {
    for (const question of ['operation', 'number']) {
      assert.deepEqual(await judgeSigned(rows, { ...QUESTIONS[question], neverAsked: true }), { verdict: 'unsigned' }, `${label}: ${question}`);
      for (const neverAsked of [undefined, false, null, 'TEST', 1]) {
        const { verdict, reason } = await judgeSigned(rows, { ...QUESTIONS[question], neverAsked });
        assert.deepEqual([verdict, reason], ['not known', WALLET_MAY_BE_ASKED], `${label}: ${question} ${neverAsked}`);
      }
    }
  }
});

test('a whole history answers the signed transaction and its hash, whatever the second record says', async () => {
  const twice = [...complete, ...rowsOf(own, { passId: 'p2' })], signed = { verdict: 'signed', transactions: [{ hash: own.hash, content: own.content }] };
  for (const rows of [complete, twice, [...complete, ...another], [...complete, ...message], async () => complete]) {
    for (const neverAsked of [true, false]) assert.deepEqual(await judgeSigned(rows, { ...QUESTIONS.operation, neverAsked }), signed);
  }
  for (const rows of [[...complete, ...another], [...complete, ...message]]) assert.deepEqual(await judgeSigned(rows, QUESTIONS.number), signed);
  assert.deepEqual((await judgeSigned([...complete, ...another, ...message], QUESTIONS.wallet)).transactions.map(({ hash }) => hash), [own.hash, later.hash]);
});

test('a whole verified operation on another wallet lane keeps operation checks working', async () => {
  const otherWallet = signedHistory(signedTransaction({ from: buyer.address, nonce: NONCE }, buyer), { lane: OTHER_LANE, operationId: OTHER });
  assert.deepEqual(await judgeSigned(otherWallet, { ...QUESTIONS.operation, neverAsked: true }), { verdict: 'unsigned' });
  assert.deepEqual(await judgeSigned([...complete, ...otherWallet], { ...QUESTIONS.operation, neverAsked: true }), { verdict: 'signed', transactions: [{ hash: own.hash, content: own.content }] });
});

test('the number of another wallet or another number is not the one asked for', async () => {
  const stranger = signedTransaction({ from: buyer.address, nonce: NONCE }, buyer);
  for (const rows of [another, rowsOf(stranger)]) assert.equal((await judgeSigned(rows, { ...QUESTIONS.number, neverAsked: true })).verdict, 'unsigned');
});

test('the judge changes none of the rows it reads', async () => {
  const rows = structuredClone([...complete, ...another]), before = JSON.stringify(rows);
  for (const question of Object.values(QUESTIONS)) await judgeSigned(rows, question);
  assert.equal(JSON.stringify(rows), before);
});

const saved = { activated: true, chainId: 42 };
const bound = signedTransaction(own.content, seller, 'demos-tx:v1:42:');
const intent = (signatureDomain, key = OPERATION) => [key, { signatureDomain }];
const lost = 'c'.repeat(64);
const kept = (tx, signatureDomain) => [`demo/wallet/${tx.hash}`, { hash: tx.hash, signedTransaction: tx, signatureDomain }];

for (const [question, fields] of Object.entries(QUESTIONS)) {
  const ask = (rows) => judgeSigned(rows, { ...fields, neverAsked: true });
  for (const [label, rows] of [
    ['changed content with its new hash', rowsOf({ ...later, signature: own.signature }, { operationId: OTHER })],
    ['the signature of another transaction of the same key', rowsOf({ ...own, signature: later.signature })],
    ['a signature by another key', rowsOf(signedTransaction(own.content, buyer))],
    ['a hash of different content', rowsOf({ ...own, content: later.content })],
    ['different sender addresses', rowsOf(signedTransaction({ ...own.content, from_ed25519_address: buyer.address }))],
    ['a signature of another type', rowsOf({ ...own, signature: { ...own.signature, type: 'other' } })],
    ['no signature', rowsOf({ ...own, signature: undefined })],
    ['an unreadable signature', rowsOf({ ...own, signature: { type: 'ed25519', data: [] } })],
    ['a chain signature without its domain', rowsOf(bound)],
    ['a domain only in the dispatch record', changed(rowsOf(bound), 'signed', { signatureDomain: saved })],
    ['a domain of another order', [...rowsOf(bound), intent(saved, OTHER)]],
    ['a domain of an unrelated row', [...rowsOf(bound, { operationId: 'other' }), intent(saved, 'other')]],
    ['a different chain on the intent', [...rowsOf(bound), intent({ ...saved, chainId: 43 })]],
    ['a malformed intent domain', [...rowsOf(bound), kept(bound, saved), intent({ activated: true })]],
    ['a hash and intent that disagree', [...rowsOf(bound), kept(bound, saved), intent({ ...saved, chainId: 43 })]],
    ['an intent with another hash', [...rowsOf(bound), [OPERATION, { hash: later.hash, signatureDomain: saved }]]],
    ['a replacement of another CREATE', [...rowsOf(bound, { operationId: `demo/replacement/${lost}` }), [OPERATION, { signatureDomain: saved, supersedes: { hash: later.hash } }]]],
    ['a domain for another transaction', [...rowsOf(bound), kept(later, saved)]],
    ['a different chain id', [...rowsOf(bound), kept(bound, { ...saved, chainId: 43 })]],
    ['a malformed saved domain', [...complete, kept(own, { activated: true })]],
    ['conflicting saved domains', [...rowsOf(bound), kept(bound, saved), ['demo/artifact/TEST', { hash: bound.hash, signatureDomain: { activated: false, chainId: null } }]]],
  ]) test(`${question} is not known with ${label}`, async () => {
    const { verdict, reason } = await ask(rows);
    assert.equal(verdict, 'not known');
    assert.ok(reason && reason !== WALLET_MAY_BE_ASKED);
  });

  test(`${question} finds a chain signature with its saved domain`, async () => {
    const expected = { verdict: 'signed', transactions: [{ hash: bound.hash, content: bound.content }] };
    assert.deepEqual(await ask([...rowsOf(bound), kept(bound, saved)]), expected);
    assert.deepEqual(await ask([...rowsOf(bound), intent(saved)]), expected);
    assert.deepEqual(await ask([...changed(rowsOf(bound), 'signed', { signatureDomain: null }), kept(bound, saved)]), expected);
  });
}

test('each of three CREATEs of one publication is read by the intent that names both replaced ones', async () => {
  const [first, second, third] = ['a', 'b', 'c'].map((note) => signedTransaction({ from: OWNER, nonce: NONCE, note: `TEST-${note}` }, seller, 'demos-tx:v1:42:'));
  const operations = [OPERATION, `demo/replacement/${first.hash}`, `demo/replacement/${second.hash}`], creates = [first, second, third];
  const rowsWith = (supersedes) => [...creates.flatMap((tx, i) => rowsOf(tx, { operationId: operations[i], passId: `p${i}` })), [OPERATION, { hash: third.hash, signatureDomain: saved, supersedes }]];
  const rows = rowsWith({ hash: second.hash, earlier: [first.hash] });
  for (const [i, { hash, content }] of creates.entries()) {
    assert.deepEqual(await judgeSigned(rows, { ...QUESTIONS.operation, operationId: operations[i] }), { verdict: 'signed', transactions: [{ hash, content }] });
  }
  for (const fields of [QUESTIONS.number, QUESTIONS.wallet]) assert.deepEqual((await judgeSigned(rows, fields)).transactions.map(({ hash }) => hash), creates.map(({ hash }) => hash));
  for (const earlier of [undefined, [], [lost], first.hash]) assert.equal((await judgeSigned(rowsWith({ hash: second.hash, earlier }), QUESTIONS.number)).verdict, 'not known');
});

test('a replacement across activation verifies the original in its own saved domain', async () => {
  const operationId = `demo/replacement/${own.hash}`;
  const replacement = signedTransaction({ ...own.content, note: 'new' }, seller, 'demos-tx:v1:42:');
  const bare = { activated: false, chainId: null };
  const transfer = [`devnet/native-transfer/${own.hash}`, { hash: own.hash, signedTransaction: own, signatureDomain: bare }];
  const rows = [...complete, transfer, ...rowsOf(replacement, { operationId, passId: 'p2' })];
  const check = (changes = {}) => judgeSigned([...rows, [OPERATION, { hash: replacement.hash,
    supersedes: { hash: own.hash }, signatureDomain: saved, ...changes }]], QUESTIONS.wallet);
  assert.deepEqual((await check()).transactions.map(tx => tx.hash), [own.hash, replacement.hash]);
  assert.equal((await check({ supersedes: { hash: lost } })).verdict, 'not known');
  assert.equal((await check({ signatureDomain: bare })).verdict, 'not known');
  transfer[1].signatureDomain = saved;
  assert.equal((await check()).verdict, 'not known', 'the original must still verify under its saved domain');
});

test('a replacement uses the domain of the intent naming the CREATE it supersedes', async () => {
  const operationId = `demo/replacement/${lost}`, rows = [...rowsOf(bound, { operationId }), [OPERATION, { signatureDomain: saved, supersedes: { hash: lost } }]];
  for (const fields of [{ ...QUESTIONS.operation, operationId }, QUESTIONS.number, QUESTIONS.wallet]) {
    assert.deepEqual(await judgeSigned(rows, fields), { verdict: 'signed', transactions: [{ hash: bound.hash, content: bound.content }] });
  }
});

test('an expired commitment keeps its signature domain in expiredCommitment and contradicts conflicting records', async () => {
  const expired = (tx, fields = {}, outer = {}) => [OPERATION, {
    stage: 'expired',
    input: { logicalAddress: 'dacs3:commit:TEST' },
    commitmentClose: { proven: true, hash: tx.hash, nonce: tx.content.nonce },
    expiredCommitment: { stage: 'issued', hash: tx.hash, signatureDomain: saved, signedTransaction: tx, ...fields },
    ...outer,
  }];
  // Retired commitment layout: domain and hash live under expiredCommitment.
  const expiredRow = expired(bound), expiredWalletRow = ['demo/wallet/first', {
    stage: 'expired',
    commitmentClose: { proven: true, hash: bound.hash, nonce: bound.content.nonce },
    expiredCommitment: { stage: 'broadcast-started', hash: bound.hash, signatureDomain: saved, signedTransaction: bound },
  }];
  const next = signedTransaction({ from: OWNER, nonce: NONCE + 1, note: 'TEST-next' }, seller, 'demos-tx:v1:42:');
  const nextOp = 'demo/artifact/TEST-next';
  const filtered = (rows) => rows.filter(([key, row]) => !key.startsWith('demo/') || savedSignatureDomainEntries(row).length > 0);
  assert.deepEqual(savedSignatureDomainEntries(expiredRow[1]), [{ hash: bound.hash, signatureDomain: saved }]);
  assert.equal(indexKeptSignatureDomains([], [expiredRow]).get(bound.hash)?.chainId, 42);
  const checker = createAnchorProjectionChecker({ owner: OWNER });
  assert.equal(checker.domainFromRow(expiredRow[1], bound.hash)?.chainId, 42);
  assert.equal(checker.domainFromRow(expiredRow[1], next.hash)?.chainId, null);

  // One expired commitment over demos-tx:v1:<chain>:<hash>, then a new publication proceeds on the same lane.
  const historyWithExpired = filtered([...rowsOf(bound), expiredRow, expiredWalletRow]);
  for (const fields of Object.values(QUESTIONS)) {
    assert.deepEqual(await judgeSigned(historyWithExpired, { ...fields, neverAsked: true }), { verdict: 'signed', transactions: [{ hash: bound.hash, content: bound.content }] });
  }
  assert.deepEqual(await judgeSigned(historyWithExpired, { lane: LANE, address: OWNER, operationId: nextOp, neverAsked: true }), { verdict: 'unsigned' });
  const historyWithNext = filtered([...historyWithExpired, ...rowsOf(next, { operationId: nextOp, passId: 'p2' }), intent(saved, nextOp)]);
  assert.deepEqual(await judgeSigned(historyWithNext, { lane: LANE, address: OWNER, operationId: nextOp, neverAsked: true }), { verdict: 'signed', transactions: [{ hash: next.hash, content: next.content }] });

  // Contradicting or malformed domains stay "not known" across every question.
  const contradictions = [
    ['a wallet row with another domain', [...rowsOf(bound), expiredRow, kept(bound, { activated: true, chainId: 43 })]],
    ['a transfer row with bare domain', [...rowsOf(bound), expiredRow, [`devnet/native-transfer/${bound.hash}`, { hash: bound.hash, signatureDomain: { activated: false, chainId: null } }]]],
    ['a retired transfer row with bare domain', [...rowsOf(bound), expiredRow, [`devnet/native-transfer/${bound.hash}`, { stage: 'failed', expiredCommitment: { hash: bound.hash, signatureDomain: { activated: false, chainId: null } } }]]],
    ['a top-level domain disagreeing on the same row', [...rowsOf(bound), expired(bound, {}, { signatureDomain: { activated: false, chainId: null } })]],
    ['a top-level hash disagreeing on the same row', [...rowsOf(bound), expired(bound, {}, { hash: next.hash, signatureDomain: saved })]],
    ['a malformed domain in expiredCommitment', [...rowsOf(bound), expired(bound, { signatureDomain: { activated: true } })]],
    ['a different hash in expiredCommitment', [...rowsOf(bound), expired(bound, { hash: next.hash })]],
  ];
  for (const [label, rows] of contradictions) {
    for (const [name, fields] of Object.entries(QUESTIONS)) {
      const judged = await judgeSigned(filtered(rows), { ...fields, neverAsked: true });
      assert.equal(judged.verdict, 'not known', `${label} (${name})`);
      assert.ok(judged.reason && judged.reason !== WALLET_MAY_BE_ASKED, `${label} (${name}): ${judged.reason}`);
    }
  }
  const conflictRow = expired(bound, {}, { signatureDomain: { activated: false, chainId: null } })[1];
  assert.equal(checker.domainFromRow(conflictRow, bound.hash), null);
});
