import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FATE_UNPROVEN, proveNeverExecuted } from '@kynesyslabs/dacs/substrate';

// Wire forms follow test/helpers/reference-block-node.mjs, dacs/chain.mjs slotRow
// and substrate/knownNodes.ts. The fork pair uses the node's activationHeight.
const version = '1.0.0-rc.35';
const clean = { version, commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false };
const active = (activationHeight = 0) => ({ activated: true, activationHeight });
const gate = { l2psSettlement: active(88) };
const hash = 'a1'.repeat(32), other = 'b2'.repeat(32), address = '0x' + 'c'.repeat(64);
const blockHash = n => n.toString(16).padStart(64, '0');
const ok = response => ({ result: 200, response, extra: null, require_reply: false });
const tx = { hash: other, status: 'confirmed', blockNumber: 104, content: {
  from: address, from_ed25519_address: address, nonce: '5',
  gcr_edits: [{ type: 'nonce', operation: 'add', account: address, amount: 1 }],
} };
function trial({ nodeVersion = clean, first = gate, last = first, number = 4, rows = [], body = tx,
  listed = true, late = false, bare = false, head = 116, signed = true, endVersion = nodeVersion } = {}) {
  const calls = [];
  let info = 0, page = false, freed = 0;
  const call = async (message, data) => {
    calls.push(message);
    const n = data.blockNumber;
    switch (message) {
      case 'getNetworkInfo': return ok({ nodeVersion: info ? endVersion : nodeVersion,
        forks: { referenceBlockRoom10: { activated: true }, ...(info++ ? last : first) } });
      case 'getLastBlockNumber': return ok(head);
      case 'getBlockByNumber': return ok({ number: n, status: 'confirmed', hash: blockHash(n),
        content: { previousHash: blockHash(n - 1), ordered_transactions: listed && n === body.blockNumber ? [other] : [] } });
      case 'getAddressNonce': return ok(number);
      case 'getTransactionHistory':
        page = true;
        assert.deepEqual(data, { address, type: 'all', start: 0, limit: 10 });
        return rows === null ? { ...ok(null), result: 503 } : ok(rows);
      case 'getTransactionStatus':
        if (data.hash === other || (late && page)) return ok({ state: 'included', blockNumber: body.blockNumber });
        return { ...ok({ state: 'unknown', checkedThroughBlock: head }), result: 404, extra: { reason: 'not_found' } };
      case 'getTxByHash':
        if (data.hash === other || (late && page)) return ok({ ...body, hash: data.hash === hash ? hash : body.hash });
        return { ...ok(null), result: 404, extra: { reason: 'not_found', checkedThroughBlock: head } };
      default: throw new Error(message);
    }
  };
  const input = { hash: bare ? null : hash, nonce: 5, address, buyerPayment: !bare,
    ...(bare || !signed ? {} : { signedReference: 89 }), closingBlock: { number: 100, hash: blockHash(100) },
    pins: { network: 'demos-testnet', chainIdentity: 'd'.repeat(64) },
    reads: { connection: async () => 'same', call, failedMatches: () => false }, signal: new AbortController().signal };
  return { calls, async run(held) {
    const proof = proveNeverExecuted(input).then(() => { freed++; });
    if (held) await assert.rejects(proof, e => e.code === FATE_UNPROVEN && !!e.cause?.message);
    else await proof;
    assert.equal(freed, held ? 0 : 1);
    assert.ok(calls.every(m => m.startsWith('get')));
  } };
}

for (const [label, nodeVersion] of Object.entries({
  legacy: { version: '0.9.8' }, earlier: { version: '1.0.0-rc.33' }, dirty: { ...clean, dirty: true },
  unknown: { ...clean, commit: '0'.repeat(40) }, missing: { version, dirty: false }, unclean: { ...clean, dirty: undefined },
})) {
  test('held build ' + label, () => trial({ nodeVersion }).run(true));
  test('held final build ' + label, () => trial({ endVersion: nodeVersion }).run(true));
  test('held without hash on ' + label, () => trial({ bare: true, first: { l2psSettlement: active() }, nodeVersion }).run(true));
}
for (const [label, first] of Object.entries({
  missing: {}, off: { l2psSettlement: { activated: false }, l2psGate: { activated: false } },
  invalid: { l2psSettlement: active('0') }, negative: { l2psSettlement: active(-1) },
  partial: { l2psSettlement: { activated: true } }, fractional: { l2psSettlement: active(1.5) },
  late: { l2psSettlement: active(90) },
})) test('held fork ' + label, () => trial({ first }).run(true));
test('same fork changed height', () => trial({ last: { l2psSettlement: active(87) } }).run(true));
test('cannot switch forks', () => trial({ last: { l2psGate: active(88) } }).run(true));
test('only settlement active', () => trial({ first: { l2psSettlement: active(88) } }).run(false));
test('no signed hash still needs a fork', () => trial({ bare: true, first: {} }).run(true));
test('no hash and stable unused number', () => trial({ bare: true, first: { l2psSettlement: active() } }).run(false));
test('no hash cannot use the consumer exception', () => trial({ bare: true, first: { l2psSettlement: active() }, number: 5, rows: [tx] }).run(true));

for (const [label, options] of Object.entries({
  unknown: { number: 5 }, unreadable: { number: null }, missingPage: { number: 6, rows: null },
  unexplained: { rows: [tx] }, own: { rows: [{ hash }] }, malformed: { rows: [{ ...tx, hash: undefined }] },
  conflicting: { number: 5, rows: [tx, { ...tx, hash: 'd'.repeat(64) }] },
  missingBlock: { number: 5, rows: [tx], listed: false },
  earlierBlock: { number: 5, rows: [tx], body: { ...tx, blockNumber: 88 } },
  futureBlock: { number: 5, rows: [tx], body: { ...tx, blockNumber: 117 } },
  wrongBody: { number: 5, rows: [tx], body: { ...tx, hash } },
  wrongNumber: { number: 5, rows: [tx], body: { ...tx, content: { ...tx.content, nonce: 6 } } },
  wrongSender: { number: 5, rows: [tx], body: { ...tx, content: { ...tx.content, from: 'different' } } },
  lateInclusion: { late: true },
})) test('held counter-check ' + label, () => trial(options).run(true));

for (const [label, options] of Object.entries({
  empty: {}, unavailable: { rows: null }, lower: { number: 2 },
  newer: { rows: Array.from({ length: 10 }, (_, i) => ({ ...tx, hash: blockHash(i), content: { ...tx.content, nonce: i + 6 } })) },
  named: { number: 5, rows: [tx] },
  later: { head: 130, number: 7, rows: [{ ...tx, blockNumber: 122 }], body: { ...tx, blockNumber: 122 } },
})) test('settlement alone allows a complete proof ' + label, async () => {
  const t = trial(options);
  await t.run(false);
  assert.ok(t.calls.indexOf('getAddressNonce') > t.calls.indexOf('getBlockByNumber'));
  assert.equal(t.calls.filter(m => m === 'getTransactionHistory').length, 1);
  assert.ok(t.calls.lastIndexOf('getTransactionStatus') > t.calls.indexOf('getTransactionHistory'));
  assert.ok(t.calls.lastIndexOf('getTxByHash') > t.calls.indexOf('getTransactionHistory'));
});
