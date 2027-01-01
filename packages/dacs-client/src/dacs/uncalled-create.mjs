// Exclusive delivery binds the host's request to the session that records each call before entering the key.
import { canonicalize, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { nativeTransferTerms } from '../wallet/devnet-native-transport.mjs';
import { nativeWalletLaneKey } from '../wallet/effect-history.mjs';
import { createJournals, registeredJournal } from '../wallet/journal-identity.mjs';
import { closedPrefix } from '../wallet/later-agreements.mjs';
import { closedCreate, nonceLock, uncalledRequest } from '../wallet/key-calls.mjs';
import { provenEnd, withheldBroadcast } from '../wallet/native-dispatch-history.mjs';
import { keyCallLane, walletLane, walletLaneKey } from '../wallet/wallet-lane.mjs';
import { signedCreateEditsMatch } from './agreement-create-delivery.mjs';
import { savedCreateCall } from './create-call-journal.mjs';
import { hasBoundPinVersion } from './network-binding.mjs';
import { reject } from './sr2-program-lookup.mjs';
import { holdsCreateTransaction, holdsSignedCreate, walletSignatureVerifier } from './sr2-signed-create.mjs';
import { conflictsWithPlan, hasSignedCopy } from './sr2-signed-history.mjs';

const hold = () => reject('agreement_handoff_issued', 'The wallet needs its exact uncalled request and exclusive delivery.');

// A finished native send has no CREATE history. Its own outcome and bytes stay in both rows.
async function finishedPayment(store, saved, pins, plan, verifies) {
  const { signedTransaction: signed, hash, nonce, networkBinding } = saved, { content } = signed;
  const terms = nativeTransferTerms(content);
  if (nonce !== plan.nonce || content.from !== plan.owner || terms?.payer !== plan.owner || !terms.to || !terms.amountOs
    || content.data[1].nativeOperation !== 'send' || content.data[1].metadata?.logicalAddress !== undefined
    || signed.signature?.type !== 'ed25519' || sha256Hex(JSON.stringify(content)) !== hash
    || !['network', 'chainIdentity'].every(key => networkBinding?.[key] === pins[key])
    // A pin rotation on this chain leaves the payment's end bound to its original pin.
    || (networkBinding.pinVersion !== pins.pinVersion && !hasBoundPinVersion(networkBinding))
    || !(provenEnd(saved, signed, networkBinding, nonce) || withheldBroadcast(saved))) return false;
  const intent = await store.get('devnet/native-transfer/' + hash);
  return Boolean(intent) && canonicalize(intent) === canonicalize(saved) && verifies(signed, plan.owner);
}

// The Phase 0 rule of an ordinary order: a signed write that names this CREATE or uses its number holds it.
async function hasNamedCopy({ journal, sourceCapability }, plan) {
  const { pins } = sourceCapability, address = plan.owner, lane = walletLane({ ...pins, address });
  for (const name of [lane, walletLaneKey(lane), nativeWalletLaneKey(pins, address)]) {
    const saved = await journal.get(name);
    if (saved && (!saved.signedTransaction || saved.approved?.logicalAddress === plan.logicalAddress
      || conflictsWithPlan(saved.signedTransaction, plan))) return true;
  }
  return hasSignedCopy({ journal, sourceCapability }, plan, conflictsWithPlan);
}

// Only for a request whose own durable row proves the key was never called.
// Another CREATE at this number still needs its exact signed history. Its call and number stay reserved.
export async function hasUncalledCopy({ journal, sourceCapability, sending = false }, plan) {
  const { pins } = sourceCapability, address = plan.owner;
  const lane = walletLane({ ...pins, address }), scoped = walletLaneKey(lane), native = nativeWalletLaneKey(pins, address), pending = new Set();
  const verifies = walletSignatureVerifier(sourceCapability), holds = holdsSignedCreate(sourceCapability, verifies);
  const editsMatch = signed => {
    const { content } = signed, create = content.data[1], logical = create.metadata.logicalAddress;
    return logical.trim() === logical && create.programName === logicalToStorageProgramName(logical)
      && signedCreateEditsMatch(content.gcr_edits, address, content.to, create);
  };
  for (const store of new Set([journal, sourceCapability.journal])) {
    for (const name of [lane, scoped, native]) {
      const saved = await store.get(name);
      // A durable journal answers null for an absent row.
      if (saved === undefined || saved === null) continue;
      const signed = saved?.signedTransaction, content = signed?.content;
      if (!content || saved.approved?.logicalAddress === plan.logicalAddress || content.to === plan.nativeAddress) return true;
      if (content.type === 'native' && !conflictsWithPlan(signed, plan)) continue;
      if (saved.hash !== signed.hash || saved.nonce !== content.nonce
        || (saved.approved && saved.approved.logicalAddress !== content.data?.[1]?.metadata?.logicalAddress)) return true;
      if (content.type === 'native') {
        if (!sending || name !== native || !await finishedPayment(store, saved, pins, plan, verifies)) return true;
        continue;
      }
      // The bridge restores an included page signature to the wallet lane without adding a dispatch pass.
      if (name === scoped && saved.stage === 'broadcast-accepted' && !conflictsWithPlan(signed, plan)) {
        if (await holdsCreateTransaction(sourceCapability, verifies, signed, plan) || !editsMatch(signed)) return true;
        continue;
      }
      pending.add(Buffer.from(JSON.stringify(signed)).toString('base64'));
    }
  }
  const namesUncalled = async (signed, target, record) => {
    if (record.kind !== 'create' || await holds(signed, target, record) || !editsMatch(signed)) return true;
    pending.delete(record.bytes);
    return false;
  };
  return await hasSignedCopy({ journal, sourceCapability }, plan, namesUncalled) || pending.size !== 0;
}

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
export async function closeUncalledCreate({ plan, journal, sourceCapability, requestHash, expected, record, write, ownClosed, retirement, persist, twoSided = false }) {
  const { pins, journal: source } = sourceCapability, { owner: address, nativeAddress, nonce } = plan;
  const store = registeredJournal(journal);
  if (!store || !registeredJournal(source) || createJournals(journal, source).stores.length !== 1) hold();
  const direct = keyCallLane({ ...pins, address, nativeAddress }), key = walletLaneKey(direct);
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
      if (await (twoSided ? hasUncalledCopy : hasNamedCopy)({ journal, sourceCapability }, plan)) hold();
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
