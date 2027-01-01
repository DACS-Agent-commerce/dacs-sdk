// The wallet lane of a planned CREATE: its journal view, its key call row and its exact saves.
import { canonicalize } from '@kynesyslabs/dacs';
import { addressForClaim } from '../signatures.mjs';
import { nativeWalletLaneKey } from '../wallet/effect-history.mjs';
import { hasSignedCopy, namesAddress, namesLogicalAddress, conflictsWithPlan, signedCreateRecords } from './sr2-signed-history.mjs';
import { savedCreateCall } from './create-call-journal.mjs';
import { closeCreateRow, closeUncalledCreate } from './uncalled-create.mjs';
import { SIGNED_MEMBERS, ownWalletCall } from './own-wallet-delivery.mjs';
import { planRequestHash } from './agreement-create-delivery.mjs';
import { retireSignedCreate } from '../wallet/signed-create-retirement.mjs';
import { closedCreate, closeKeyCall, retireKeyCall } from '../wallet/key-calls.mjs';
import { keyCallLane, walletLane, walletLaneKey } from '../wallet/wallet-lane.mjs';
import { DemosSr2Error, signedCreateMatchesPlan } from './demos-sr2-adapter.mjs';
import { holdsSignedCreate } from './sr2-signed-create.mjs';
import { clone, object, exactKeys } from './sr2-artifact-snapshot.mjs';

export class DemosSr2BridgeError extends Error {
  constructor(code, message, options) { super(message, options); this.code = code; }
}
export const fail = (code, message, options) => { throw new DemosSr2BridgeError(code, message, options); };

// The refused CREATEs whose proof did not pass in the call that saw the refusal, by journal: plan id -> the call that asks for the whole
// proof again. Later bridge calls can retry it in this process. After restart the next purchase can retire an ended purchase
// using its saved claim and the wallet's unsigned row.
export const unprovenRefusals = new WeakMap();
// Each issued Agreement can still have a live permit in the session that approved it, even when another bridge proves its number has passed.
export const issuedPermits = new WeakMap();

// The members of a key-call row at each of its stages, as the paid-write approval and a retirement save them.
const KEY_CALL_ROWS = { 'request-taken': ['stage', 'requestHash', 'nonce', 'requestId'], 'key-called': ['stage', 'requestHash', 'requestId', 'hash', 'nonce', 'referenceBlock'], 'key-closed': ['stage', 'requestHash'] };

// Planning, handoff and retirement must all see the same records under the same wallet lock.
// `twoSided` is the kind of the saved order whose plan is released.
export function planLane({ network, journal, sourceCapability, retryUnfetched = false, ownClosed = false, twoSided = false }) {
  const adapterPrefix = 'sr2/adapter/';
  if (!issuedPermits.has(journal)) issuedPermits.set(journal, new Map());
  const permits = issuedPermits.get(journal);
  const lane = (address) => walletLane({ network, chainIdentity: sourceCapability.pins.chainIdentity, address });
  const laneKey = (address) => walletLaneKey(lane(address));
  async function exactPut(key, record) {
    await journal.put(key, clone(record));
    const issued = record.stage === 'handoff-issued' && permits.get(record.planId);
    if (issued) issued.saved = true;
    const retained = await journal.get(key);
    if (!retained || canonicalize(retained) !== canonicalize(record)) fail('journal-error', 'the exact issued stage was not retained');
  }
  const adapterJournal = {
    wallet: journal,
    get: async (id) => clone(await journal.get(adapterPrefix + id)),
    put: async (record) => {
      // Both non-inclusion proofs keep the called key's row and close any unused permit.
      if (record.stage === 'never-included') closeKeyCall(permits.get(record.planId)?.permit, record.nativeAddress);
      await exactPut(adapterPrefix + record.planId, record);
      if (record.stage !== 'handoff-issued') {
        permits.delete(record.planId);
        unprovenRefusals.get(journal)?.delete(record.planId);
      }
    },
    records: async () => (await journal.entries()).filter(([key]) => key.startsWith(adapterPrefix)).map(([, value]) => clone(value)),
    withWalletLock: (key, work) => {
      const [, writer] = JSON.parse(key);
      return journal.withWalletLock(laneKey(addressForClaim(writer)), work);
    },
  };
  const requestHash = plan => planRequestHash(network, plan);
  const rowKey = plan => walletLaneKey(keyCallLane({ network, chainIdentity: sourceCapability.pins.chainIdentity, address: plan.owner, nativeAddress: plan.nativeAddress }));
  const closedRow = plan => ({ stage: 'key-closed', requestHash: requestHash(plan) });
  async function retireCall(plan, call, request) {
    try { return await retireKeyCall(call.calls, sourceCapability, call.key, { ...request, requestId: call.row.requestId, hash: call.row.hash }, hash => signedForCall(plan, hash)); }
    catch (cause) {
      if (cause?.code !== 'agreement_handoff_issued') throw cause;
      throw new DemosSr2Error(cause.code, cause.message, { cause: cause.cause });
    }
  }
  // Retirement can resume after saving the stop mark but before saving its block.
  function retirementCall(row, signed = false) {
    const mark = Object.getOwnPropertyDescriptor(row, 'closing')?.value;
    if (object(mark) && Object.getPrototypeOf(mark) === Object.prototype && Reflect.ownKeys(mark).length === 0) {
      const fields = Object.getOwnPropertyDescriptors(row);
      delete fields.closing;
      row = Object.create(null, fields);
    }
    return ownWalletCall(row, KEY_CALL_ROWS['key-called'], signed, signed);
  }
  function callRequest(plan, checkDelivery, signed = false) {
    const request = { from: plan.owner, to: plan.nativeAddress, nonce: plan.nonce, requestHash: requestHash(plan),
      matches: content => signedCreateMatchesPlan(content, plan) };
    if (checkDelivery) request.checkDelivery = (current, confirmed) => retirementCall(current, signed)
      && checkDelivery(plan, false, confirmed, true);
    return request;
  }
  const seen = new WeakMap();
  const closure = plan => ({ plan, journal, sourceCapability, expected: seen.get(plan), write: () => exactPut(rowKey(plan), closedRow(plan)) });
  const keyCallRow = {
    // `called` holds for any request. A row that was never called proves something only for the plan whose request hash it carries.
    async read(plan, signed = false, saved, refusal) {
      if (plan.stage === 'prepared') {
        const call = await savedCreateCall(plan, journal, sourceCapability);
        if (call && (call.direct || call.store !== journal)) return 'unknown';
      }
      const row = saved ?? await journal.get(rowKey(plan)) ?? null;
      if (!saved) seen.set(plan, canonicalize(row));
      if (retryUnfetched && plan.stage === 'handoff-issued' && (ownClosed || row !== null)
        && !closedCreate(row, requestHash(plan))) throw new DemosSr2Error('agreement_handoff_issued', 'The saved purchase outcome needs its exact closed request.');
      if (row === null) return 'none';
      if (refusal && (refusal.row.requestHash !== requestHash(plan)
        || (row.stage !== 'key-closed' && (refusal.mustBeClosed || canonicalize(row) !== canonicalize(refusal.row))))) return 'unknown';
      if (!Object.hasOwn(KEY_CALL_ROWS, row.stage) || typeof row.requestHash !== 'string' || !/^[0-9a-f]{64}$/.test(row.requestHash)) return 'unknown';
      const fields = [...KEY_CALL_ROWS[row.stage]];
      if (row.stage === 'key-closed' && row.reason === 'key-never-called') fields.push('reason');
      if (row.stage === 'key-called') {
        // An earlier release did not save every member. The signed bytes that the row's hash names then supply it.
        for (const name of signed ? SIGNED_MEMBERS : []) if (!Object.hasOwn(row, name)) fields.splice(fields.indexOf(name), 1);
        for (const name of ['contentJson', 'closing']) if (Object.hasOwn(row, name)) fields.push(name);
      }
      if (!exactKeys(row, fields)) return 'unknown';
      if (row.stage === 'key-called') return 'called';
      if (row.requestHash !== requestHash(plan)) return 'none';
      if (row.stage === 'request-taken' && (row.nonce !== plan.nonce || !Number.isSafeInteger(row.nonce)
        || row.nonce <= 0 || typeof row.requestId !== 'string' || !row.requestId)) return 'unknown';
      if (await signedAtAddress(plan) || await signedInJournal(plan)) return 'called';
      // An unfetched request needs the host's proof again until its plan is saved.
      if (retryUnfetched && !ownClosed && row.stage === 'key-closed') return keyCallRow.keyless ? 'none' : 'closed';
      return 'never-called';
    },
    missing: async plan => (await journal.get(rowKey(plan))) == null,
    keyless: typeof sourceCapability.rpc !== 'function',
    closeUncalled: (plan, record, retirement, persist) =>
      closeUncalledCreate({ ...closure(plan), requestHash: requestHash(plan), record, ownClosed, retirement, persist, twoSided }),
    // A repeat on a retired, unissued purchase can address the exact direct call that blocked it.
    async retireBlocker(plan) {
      const { key, hash, requestHash, requestId } = plan.blockedBy;
      let direct;
      try {
        const store = plan.blockedBy.journalId ? sourceCapability.journal : journal;
        const row = await store.get(key);
        if ((plan.blockedBy.journalId && store.journalId !== plan.blockedBy.journalId)
          || !row || row.hash !== hash || row.requestId !== requestId || row.requestHash !== requestHash || typeof row.contentJson !== 'string') {
          throw new Error('The saved call does not match the direct request.');
        }
        const { to, data } = JSON.parse(row.contentJson), logicalAddress = data?.[1]?.metadata?.logicalAddress;
        if (typeof to !== 'string' || !to) throw new DemosSr2Error('agreement_handoff_issued', 'The original direct call has no storage address. Keep the wallet on hold and check its transaction history.');
        direct = { ...plan, nativeAddress: to, logicalAddress };
      } catch (cause) {
        if (cause instanceof DemosSr2Error) throw cause;
        throw new DemosSr2Error('agreement_handoff_issued', 'The original direct call or its signing content is missing or unreadable. Keep the wallet on hold and check its transaction history.', { cause });
      }
      const { nativeAddress: to } = direct;
      const request = { from: plan.owner, nonce: plan.nonce, to, requestHash,
        matches: content => key === keyCallLane({ ...sourceCapability.pins, address: plan.owner, nativeAddress: to })
          && content.data[1].storageAddress === to && content.data[1].operation === 'CREATE_STORAGE_PROGRAM' };
      const call = await savedCreateCall(direct, journal, sourceCapability);
      if (!call?.direct || call.key !== key || call.row.hash !== hash || call.row.requestId !== requestId
        || call.store !== (plan.blockedBy.journalId ? sourceCapability.journal : journal)) {
        throw new DemosSr2Error('agreement_handoff_issued', 'The direct request changed.');
      }
      await retireCall(direct, call, request);
    },
    async retireSigned(plan, checkDelivery) {
      const call = await savedCreateCall(plan, journal, sourceCapability);
      const { row, key, store = journal } = call ?? {};
      if (checkDelivery && (row?.stage !== 'key-called' || !retirementCall(row, true))) return null;
      if (row && (row.stage !== 'key-called' || await keyCallRow.read(plan, true, row) !== 'called')) return null;
      return retireSignedCreate({ source: sourceCapability, journal: store, plan, walletKey: call?.direct ? lane(plan.owner) : laneKey(plan.owner), row, key,
        direct: call?.direct && { calls: call.calls, scoped: () => journal.get(laneKey(plan.owner)) },
        request: callRequest(plan, checkDelivery, true),
        records: signedCreateRecords({ journal, sourceCapability }, plan.owner), namesAddress });
    },
    async retire(plan, checkDelivery) {
      const call = await savedCreateCall(plan, journal, sourceCapability);
      if (!call) return null;
      if (call.direct && (!checkDelivery || call.row.stage !== 'key-called' || !retirementCall(call.row))) {
        throw new DemosSr2Error('agreement_handoff_issued', 'The direct CREATE needs its own delivery and signing record.');
      }
      if (call.row.stage !== 'key-called' || (checkDelivery && !retirementCall(call.row))) return null;
      return retireCall(plan, call, callRequest(plan, checkDelivery));
    },
    // The row of a request the key was not called for, and never will be.
    async isClosed(plan) { return closedCreate(await journal.get(rowKey(plan)), requestHash(plan)); },
    beforeHandoff: (plan, record) => closeCreateRow({ ...closure(plan), before: record }),
    close: (plan, before) => closeCreateRow({ ...closure(plan), closed: closedRow(plan), before }),
  };
  async function keptInLanes(plan, names = () => false) {
    const laneName = lane(plan.owner);
    for (const store of new Set([journal, sourceCapability.journal])) {
      for (const key of [laneName, walletLaneKey(laneName), nativeWalletLaneKey(sourceCapability.pins, plan.owner)]) {
        const kept = await store.get(key);
        if (kept && (names(kept) || namesLogicalAddress(kept.approved, plan)
          || !kept.signedTransaction || namesAddress(kept.signedTransaction, plan))) return true;
      }
    }
    return false;
  }
  async function signedForCall(plan, hash) {
    for (const store of new Set([journal, sourceCapability.journal])) if (await store.get('devnet/native-transfer/' + hash)) return true;
    return await keptInLanes(plan, kept => kept.hash === hash) || signedAtAddress(plan);
  }
  // Whether neither journal holds any trace of a request for this check record. `plan` can also be a record whose plan was never saved.
  async function neverHandedOut(plan) {
    if (plan.nativeAddress !== undefined) {
      if (await savedCreateCall(plan, journal, sourceCapability)) return false;
    } else for (const store of new Set([journal, sourceCapability.journal])) {
      for (const [, row] of await store.entries()) {
        if (typeof row?.contentJson === 'string' && namesAddress({ content: JSON.parse(row.contentJson) }, plan)) return false;
      }
    }
    return !await keptInLanes(plan) && !await signedAtAddress(plan);
  }
  const signedAtAddress = plan => hasSignedCopy({ journal, sourceCapability }, plan, namesAddress);
  const signedInJournal = plan => hasSignedCopy({ journal, sourceCapability }, plan, holdsSignedCreate(sourceCapability));
  const signedInHistory = plan => typeof sourceCapability.rpc !== 'function' || hasSignedCopy({ journal, sourceCapability }, plan, conflictsWithPlan);
  return { lane, laneKey, adapterJournal, exactPut, requestHash, keyCallRow, signedInJournal, signedInHistory, neverHandedOut };
}
