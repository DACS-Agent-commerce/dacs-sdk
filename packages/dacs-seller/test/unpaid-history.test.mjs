import test from 'node:test';
import assert from 'node:assert/strict';
import { checkUnpaidHistory } from '../src/devnet-demo/unpaid-history.mjs';

const hash = 'b'.repeat(64);
const transfer = (to, recipient = to) => ({
  type: 'native', to, data: ['native', { nativeOperation: 'send', args: [recipient, '1'] }],
});

function history() {
  const seen = [], saved = [];
  const input = {
    unpaid: { payee: 'seller', ref: { blockNumber: 10 } },
    closingBlock: { number: 200, hash, account: 2 },
    head: 216, first: 1, last: 5,
    normalize: value => value.toLowerCase(),
    read: async nonce => {
      seen.push(nonce);
      return { content: transfer('other'), blockNumber: 201, blockHash: hash };
    },
    blockAt: async number => ({ number, hash }),
    confirm: async () => true,
    finalized: async () => true,
    reads: { accountNumber: async () => input.last, head: async () => input.head },
    save: async (mark, progress) => {
      assert.deepEqual(mark, input.closingBlock);
      saved.push(structuredClone(progress));
    },
  };
  return { input, seen, saved };
}

test('each interrupted read keeps only the contiguous checked numbers for the next sweep', async () => {
  const { input, seen, saved } = history();
  const read = input.read;
  for (const stop of [3, 5]) {
    input.read = async nonce => {
      const used = await read(nonce);
      if (nonce === stop) throw new DOMException('proof deadline', 'TimeoutError');
      return used;
    };
    await assert.rejects(checkUnpaidHistory(input), { name: 'TimeoutError' });
    input.unpaid.progress = saved.at(-1);
    assert.deepEqual(input.unpaid.progress, { first: 1, through: stop - 1, block: { number: 201, hash } });
  }
  input.read = read;
  input.last++;
  assert.deepEqual(await checkUnpaidHistory(input), { proven: true, head: 216, first: 1, last: 6 });
  assert.deepEqual(seen, [2, 3, 3, 4, 5, 5, 6]);
  assert.equal(saved.length, 2);
});

test('the checkpoint needs its confirmed block and a matching account range', async () => {
  const { input, seen, saved } = history();
  input.confirm = async () => seen.length < 2;
  assert.deepEqual(await checkUnpaidHistory(input), {});
  assert.equal(saved[0].through, 2);
  input.confirm = async () => true;
  for (const change of [{ first: 2 }, { through: 6 }, { through: 2.5 }, { block: { number: 201, hash: 'c'.repeat(64) } }]) {
    input.unpaid.progress = { ...saved[0], ...change };
    assert.deepEqual(await checkUnpaidHistory(input), {});
  }
  assert.deepEqual(seen, [2, 3]);
});

test('an interruption during the last observation requires fresh final checks', async () => {
  const { input, seen, saved } = history();
  input.finalized = async () => { throw new DOMException('proof deadline', 'TimeoutError'); };
  await assert.rejects(checkUnpaidHistory(input), { name: 'TimeoutError' });
  input.unpaid.progress = saved[0];
  assert.equal(saved[0].through, 5);
  input.finalized = async () => false;
  assert.deepEqual(await checkUnpaidHistory(input), {});
  input.finalized = async () => true;
  assert.equal((await checkUnpaidHistory(input)).proven, true);
  assert.deepEqual(seen, [2, 3, 4, 5]);
});

for (const [label, content, number] of [
  ['a payment before the mark', transfer('seller'), 199],
  ['a payment in the mark block', transfer('SELLER'), 200],
  ['a payment after the mark', transfer('seller'), 201],
  ['another transaction kind', { ...transfer('other'), type: 'other' }, 201],
  ['another payload kind', { ...transfer('other'), data: ['other', transfer('other').data[1]] }, 201],
  ['two different recipients', transfer('other', 'seller'), 201],
  ['an unreadable number', null, 201],
]) {
  test(`${label} keeps the place and stops the checkpoint before that number`, async () => {
    const { input, seen, saved } = history();
    const read = input.read;
    input.read = async nonce => nonce === 3 ? content && { content, blockNumber: number, blockHash: hash } : read(nonce);
    assert.deepEqual(await checkUnpaidHistory(input), { historyMissing: content === null });
    assert.equal(saved[0].through, 2);
    input.unpaid.progress = saved[0];
    assert.deepEqual(await checkUnpaidHistory(input), { historyMissing: content === null });
    assert.deepEqual(seen, [2]);
    assert.equal(saved.length, 1);
  });
}
