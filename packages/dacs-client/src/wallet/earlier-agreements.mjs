// Plan updates keep the original insertion position. Record the exact ends
// visible before a scoped take, including the rows consulted by holdsLane.
// This dates the evidence only. The locked reader must still prove each end.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { registeredJournal } from './journal-identity.mjs';
import { keyCallLane, walletLaneKey } from './wallet-lane.mjs';

export const terminalPlan = plan => ['denied-unsigned', 'never-included', 'failed'].includes(plan.stage);
const mark = (requestHash, id) => 'sr2/before-take/' + sha256Hex(canonicalize([requestHash, id]));

function evidence(rows, pins, plan, key, journalId) {
  const prior = [];
  for (const [name, other] of rows) {
    if (!name.startsWith('sr2/adapter/') || other === plan || other?.owner !== plan.owner
      || other.nonce !== plan.nonce || !terminalPlan(other)) continue;
    const lane = keyCallLane({ ...pins, address: plan.owner, nativeAddress: other.nativeAddress });
    const hash = other.transactionHash ?? other.retirement?.proof?.hash;
    prior.push([name, other, rows.get(walletLaneKey(lane)) ?? null,
      hash ? rows.get('devnet/native-transfer/' + hash) ?? null : null]);
  }
  // The intent hash covers JSON field order, so preserve it here too.
  return prior.length ? sha256Hex(JSON.stringify([journalId, key, plan.agreementClaim, prior])) : null;
}

// Called inside the scoped wallet lock, before the first insertion of the
// request. An interrupted write cannot date a retry with a different take ID.
export async function saveEarlierEnds(record, pins, lane, row, to, save) {
  const journal = record.rowStore, local = registeredJournal(journal);
  if (!local || record.journals.stores.length !== 1 || record.copy.params[0].artifactKind !== 'Agreement') return;
  const rows = new Map(await local.entries.call(journal));
  if (rows.has(lane) || rows.has(walletLaneKey(lane))) return;
  const plan = [...rows].find(([name, p]) => name.startsWith('sr2/adapter/') && p?.nativeAddress === to
    && p.stage === 'handoff-issued' && p.artifactKind === 'Agreement' && p.agreementClaim)?.[1];
  if (!plan) return;
  const key = mark(row.requestHash, row.requestId);
  const digest = evidence(rows, pins, plan, key, local.journalId);
  if (digest) await save(journal, key, { digest });
}

export function earlierEnds(rows, index, pins, plan, q, id, ownKey) {
  const key = mark(q.requestHash, id), position = index.get(key);
  if (!(index.get('sr2/adapter/' + plan.planId) < position && position < index.get(ownKey))) return null;
  const before = new Map([...rows].slice(0, position));
  const digest = evidence(before, pins, plan, key, q.walletJournalId);
  const saved = rows.get(key);
  return digest && saved?.digest === digest && Object.keys(saved).length === 1 ? position : null;
}
