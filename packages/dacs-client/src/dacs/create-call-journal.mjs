// A CREATE can have a direct or scoped call, in either journal. The raw wallet lane and
// the call use the same network, chain and owner. Only one store can own the request.
import { createJournals } from '../wallet/journal-identity.mjs';
import { keyCallLane, walletLaneKey } from '../wallet/wallet-lane.mjs';
import { reject } from './sr2-program-lookup.mjs';

export async function savedCreateCall(plan, journal, source) {
  const { stores, withLock } = createJournals(journal, source.journal);
  const direct = keyCallLane({ ...source.pins, address: plan.owner, nativeAddress: plan.nativeAddress });
  let found;
  for (const store of stores) {
    for (const key of [walletLaneKey(direct), direct]) {
      const row = await store.get(key);
      if (row === undefined) continue;
      if (!row || found) reject('agreement_handoff_unproven', 'The wallet needs one readable CREATE call.');
      found = { row, key, store };
    }
  }
  if (!found) return null;
  const { key, row, store } = found;
  // The number locks cover the re-read of the exact call and all closing writes.
  const calls = {
    withWalletLock: (name, work) => withLock(name, async () => {
      const current = await savedCreateCall(plan, journal, source);
      if (current?.store !== store || current.key !== key || current.row.requestId !== row.requestId
        || current.row.hash !== row.hash) reject('agreement_handoff_issued', 'The wallet needs the original CREATE call.');
      return work();
    }),
    get: name => store.get(name),
    put: (name, value) => store.put(name, value),
  };
  return { key, row, calls, store, direct: key === direct };
}
