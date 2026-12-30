import { createHash } from 'node:crypto';
import { register } from 'node:module';

register('../../fixtures/wire-typescript-loader.mjs', import.meta.url);
const { buildSignedChain, FIXTURE_TX_A: early, FIXTURE_TX_B: inChange, makeValidators, resignBlock, validatorRowOf } =
  await import('./evidence-state/builder.ts');

const sha256 = (...parts) => {
  const digest = createHash('sha256');
  for (const part of parts) digest.update(part);
  return digest.digest('hex');
};
const before = makeValidators(4), after = [...before.slice(1), ...makeValidators(1)];
const built = buildSignedChain({ validators: before, widePoolFrom: null, genesisHash: 'd'.repeat(64), blockCount: 3,
  listAt: index => index === 2 ? after : before, transactionsFor: index => [[], [early], [inChange]][index] });

export const { genesisHash, signing } = built;
export { early, inChange };
const leaf = JSON.stringify({ code: null, hash: early, status: 'confirmed' });
const [start, parent] = built.blocks;
// The old validators sign this block. Its own content names the new list and commits the results of its parent.
const change = resignBlock(built.blocks[2], { ...JSON.parse(built.blocks[2].contentBytes),
  parent_results_root: sha256(Buffer.from([0]), leaf) }, before, signing);
export const blocks = [start, parent, change];
export const point = ({ number, hash }) => ({ height: number, hash });
export const release = { genesisHash, ...point(start) };

const lists = new Map([[start.number, before], [parent.number, before], [change.number, after]]);
const oneShort = { ...change, signatures: Object.fromEntries(Object.entries(change.signatures).slice(0, 2)) };

/** `fault`: the node gives the old list for the last block, or that block has too few signatures. */
export function changeSource(fault) {
  const asks = [];
  return { asks, async fetch(ask) {
    asks.push(ask);
    let response;
    if (ask.ask === 'validators') {
      const list = fault === 'old list' ? before : lists.get(ask.height - 1);
      response = { blockNumber: ask.height - 1, validators: list.map(validatorRowOf) };
    } else if (ask.ask === 'result') {
      response = { hash: early, blockNumber: parent.number, leafIndex: 0, treeSize: 1, committedIn: change.number, leaf, auditPath: [] };
    } else {
      const served = [start, parent, fault === 'too few signatures' ? oneShort : change];
      response = { headers: served.filter(({ number }) => number >= ask.from && number < ask.from + ask.count) };
    }
    return { complete: true, reachedTip: true,
      replies: [{ httpStatus: 200, bytes: Buffer.from(JSON.stringify({ result: 200, response })) }] };
  } };
}

/** An ordinary payment in the block of the change, and one just before it whose result that block commits. */
export const payments = [
  { name: 'in the block of a validator change', txHash: inChange, blockNumber: change.number, finalResultFrom: 'not-active' },
  { name: 'just before a validator change', txHash: early, blockNumber: parent.number, finalResultFrom: parent.number },
];
export const faults = ['old list', 'too few signatures'];
