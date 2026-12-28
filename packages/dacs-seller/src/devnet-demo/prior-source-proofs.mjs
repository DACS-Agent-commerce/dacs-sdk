// Historical dispositions identify writes to review. Only each write's own saved result can release the wallet.
import { isDeepStrictEqual } from 'node:util';
import { isReleasedRow } from './wallet-lane-hold.mjs';

const HASH = /^[a-f0-9]{64}$/;

// Keep these reads separate from the single active writer's recovery. They never request a send.
export async function reviewPriorWrites(pending, source, readBack, fail) {
  const prior = new Map(), active = [];
  for (const row of pending) {
    if (row.stage !== 'failed' || row.failure?.supersededByHash === undefined) {
      active.push(row);
      continue;
    }
    const { hash, signedTransaction: tx } = row;
    if (!HASH.test(hash ?? '') || hash !== tx?.hash || row.nonce !== tx.content?.nonce
        || (prior.has(hash) && !isDeepStrictEqual(prior.get(hash), tx))) {
      fail('indeterminate', 'the retained source transaction needs its exact signed bytes');
    }
    prior.set(hash, tx);
  }
  let waiting;
  for (const [hash, tx] of prior) {
    const result = await readBack(hash);
    const saved = await source.get(`devnet/native-transfer/${hash}`);
    const included = result.disposition === 'included' && result.receipt?.hash === hash && saved?.stage === 'observed';
    const ended = result.disposition === 'failed' && result.resolved === true && result.neverExecuted === true
      && result.noResend === true && result.consumedByHash === undefined && result.hash === hash
      && result.nonce === tx.content.nonce && isReleasedRow(saved);
    if ((!included && !ended) || saved?.hash !== hash || !isDeepStrictEqual(saved.signedTransaction, tx)) waiting ??= hash;
  }
  if (waiting) fail('indeterminate', `the retained seller source transaction ${waiting} awaits its own chain proof`);
  return active;
}
