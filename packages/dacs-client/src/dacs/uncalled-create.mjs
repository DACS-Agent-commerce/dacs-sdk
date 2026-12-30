// Exclusive delivery binds the host's request to the session that records each call before entering the key.
import { canonicalize } from '@kynesyslabs/dacs';
import { nativeWalletLaneKey } from '../wallet/effect-history.mjs';
import { createJournals, registeredJournal } from '../wallet/journal-identity.mjs';
import { closedPrefix } from '../wallet/later-agreements.mjs';
import { closedCreate, nonceLock, uncalledRequest } from '../wallet/key-calls.mjs';
import { keyCallLane, walletLane, walletLaneKey } from '../wallet/wallet-lane.mjs';
import { savedCreateCall } from './create-call-journal.mjs';
import { reject } from './sr2-program-lookup.mjs';
import { hasSignedCopy, namesPlan } from './sr2-signed-history.mjs';

const hold = () => reject('agreement_handoff_issued', 'The wallet needs its exact uncalled request and exclusive delivery.');

// The wallet lane protects the plan. The account number locks protect the comparison with the row seen by that plan.
export async function closeCreateRow({ plan, journal, sourceCapability, expected, closed, write, before }) {
  const { pins, journal: source } = sourceCapability;
  const number = nonceLock(pins, { from: plan.owner, nonce: plan.nonce });
  return createJournals(journal, source).withLock(number, async () => {
    const call = await savedCreateCall(plan, journal, sourceCapability);
    if (call && (call.direct || call.store !== journal || call.row.stage === 'key-called')) hold();
    if (expected !== canonicalize(call?.row ?? null)) hold();
    if (before && before() === false) return false;
    if (closed && !closedCreate(call?.row, closed.requestHash)) await write();
    return true;
  });
}

/** The caller holds the wallet lane. Keep the number locked from the first check through the purchase save. */
export async function closeUncalledCreate({ plan, journal, sourceCapability, requestHash, expected, record, write, ownClosed, retirement, persist }) {
  const { pins, journal: source } = sourceCapability, { owner: address, nativeAddress, nonce } = plan;
  const store = registeredJournal(journal);
  if (!store || !registeredJournal(source) || createJournals(journal, source).stores.length !== 1) hold();
  const lane = walletLane({ ...pins, address }), direct = keyCallLane({ ...pins, address, nativeAddress }), key = walletLaneKey(direct);
  return journal.withWalletLock(nonceLock(pins, { from: address, nonce }), async () => {
    const taken = await journal.get(key);
    if (canonicalize(taken ?? null) !== expected) hold();
    const closed = closedCreate(taken, requestHash) ? taken : { stage: 'key-closed', requestHash };
    // Closure can precede the purchase event. Once the event exists, only its exact closed row can finish the plan.
    const alreadyClosed = expected === canonicalize(closed);
    if (!alreadyClosed && (ownClosed || !uncalledRequest(taken, requestHash, nonce))) hold();
    // Read the durable row synchronously inside each purchase transaction, after the delivery answer.
    const matches = expected => () => {
      const rows = new Map(store.walletEntries(direct, key));
      return !rows.has(direct) && canonicalize(rows.get(key) ?? null) === canonicalize(expected);
    };
    const checkCopies = async () => {
      for (const name of [lane, walletLaneKey(lane), nativeWalletLaneKey(pins, address)]) {
        const saved = await journal.get(name);
        if (saved && (!saved.signedTransaction || saved.approved?.logicalAddress === plan.logicalAddress
          || namesPlan(saved.signedTransaction, plan))) hold();
      }
      if (await hasSignedCopy({ journal, sourceCapability }, plan, namesPlan)) hold();
    };
    await checkCopies();
    if (record(plan, true, false, matches(taken)) !== true) hold();
    const pending = plan.pendingTakenRequestId;
    if ('pendingTakenRequestId' in plan && (!plan.agreementClaim || typeof pending !== 'string' || !pending)) hold();
    // A direct retry can replace the ID of the exact uncalled request. Closing removes that ID from the row.
    if (!alreadyClosed && plan.agreementClaim && pending !== taken.requestId) {
      if (persist) await persist({ ...plan, pendingTakenRequestId: taken.requestId });
      else if (pending) hold();
    }
    if (!alreadyClosed) await write();
    await checkCopies();
    if (record(plan, true, true, matches(closed)) !== true) hold();
    // A pre-existing closed row alone says nothing about a take before the key.
    const id = alreadyClosed ? pending : taken.requestId;
    if (retirement && plan.agreementClaim && id) retirement.closedPrefix = closedPrefix(await store.entries.call(journal), plan, id);
    if (pending) delete plan.pendingTakenRequestId;
    return id;
  });
}
