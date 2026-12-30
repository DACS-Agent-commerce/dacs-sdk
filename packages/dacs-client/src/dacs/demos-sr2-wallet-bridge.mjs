import { storageWriteAbsentThrough } from '@kynesyslabs/dacs/substrate';
import { holdsLane } from './sr2-plan.mjs';
import { BUYER_RECORD, BUYER_RECORD_KIND, isBuyerClaim, uncalledBuyerRequests, withBuyerRecord } from '../wallet/buyer-record-create.mjs';
// Bridge to the Node wallet session's explicit storage-anchor kind. The
// session owns approval, SDK signing, confirmation and dispatch, each through
// its effect boundary, and its native transport runs recovery through the same
// boundary. This module owns the retained logical plan and independent native/block
// readback. Only an injected operator signer permits identical recovery of a
// seller evidence CREATE; the user's wallet path remains readback-only.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { bindRequestFeeCeiling, requestFeeCeilingOf, signedGasAndFeesOs } from '../wallet/signed-write-fees.mjs';
import { addressForClaim, verifyDemosSignature } from '../signatures.mjs';
import { storageWriteRpcSigner } from '../devnet-demo/storage-write-recovery.mjs';
import { OPERATOR_CLOSING } from '../devnet-demo/operator-approval.mjs';
import { nativeWalletLaneKey } from '../wallet/effect-history.mjs';
import { hasSignedCopy, namesAddress, namesLogicalAddress, conflictsWithPlan, signedCreateRecords, signedTransactionOf } from './sr2-signed-history.mjs';
import { finishFailedAgreement } from './failed-agreement.mjs';
import { createJournals } from '../wallet/journal-identity.mjs';
import { savedCreateCall } from './create-call-journal.mjs';
import { closeCreateRow, closeUncalledCreate, hasUncalledCopy } from './uncalled-create.mjs';
import { SIGNED_MEMBERS, ownWalletCall } from './own-wallet-delivery.mjs';
export { agreementRequestHash } from './agreement-create-delivery.mjs';
import { agreementRequestHash, planRequestHash, sendRequest, hostSignedCreate, preparedRequest, preparedRetirement, signedCreateChargeMatches, verificationPlan } from './agreement-create-delivery.mjs';
import { retireSignedCreate } from '../wallet/signed-create-retirement.mjs';
import { endedWrite } from '../wallet/create-end.mjs';
import { closedCreate, closeKeyCall, createNonceRefusal, retireKeyCall } from '../wallet/key-calls.mjs';
import { createWalletLaneView, keyCallLane, walletLane, walletLaneKey } from '../wallet/wallet-lane.mjs';
import { deepFreeze } from '../util/deep-freeze.mjs';
import { DemosSr2Error, createDemosSr2Adapter, createInMemoryDemosSr2Journal, demosSr2Contradiction, demosSr2LookupCause, isDemosSr2Contradiction, signedCreateMatchesPlan, verifyReceiptWithCause } from './demos-sr2-adapter.mjs';
import { OS_DENOMINATION_REQUIRED, requireOsDenominationActive } from './os-denomination.mjs';
import { holdsSignedCreate } from './sr2-signed-create.mjs';
import { BARE_HASH_DOMAIN, signatureDomainFromNetworkInfo, signatureDomainFromSavedRecord } from './transaction-signature-domain.mjs';
import { isDevnetAgreementTransport, isDevnetSettlementTransport, isDevnetDeliveryTransport, DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, DEVNET_SETTLEMENT_KIND, DEVNET_DELIVERY_KIND } from '../wallet/devnet-native-transport.mjs';
import { clone, object, exactKeys, snapshot } from './sr2-artifact-snapshot.mjs';

export const SR2_WALLET_KIND = 'dacs-storage-anchor-create';

const missingDomain = 'The saved wallet record has no signature domain. The existing handoff remains held.';
function keptSignatureDomain(record) {
  if (!object(record) || !Object.hasOwn(record, 'signatureDomain')) fail('authorization-required', missingDomain);
  const kept = record.signatureDomain;
  if (!exactKeys(kept, ['activated', 'chainId']) || typeof kept.activated !== 'boolean') {
    fail('authorization-required', 'the kept wallet signature domain is malformed');
  }
  if (!kept.activated) {
    if (kept.chainId !== null) fail('authorization-required', 'the kept wallet signature domain is malformed');
    return BARE_HASH_DOMAIN;
  }
  if (typeof kept.chainId !== 'number' || !Number.isSafeInteger(kept.chainId) || kept.chainId < 0) {
    fail('authorization-required', 'the kept wallet signature domain is malformed');
  }
  return signatureDomainFromSavedRecord(kept);
}

export class DemosSr2BridgeError extends Error {
  constructor(code, message, options) { super(message, options); this.code = code; }
}
const fail = (code, message, options) => { throw new DemosSr2BridgeError(code, message, options); };

/**
 * The `anchor` and `resume` refusal codes that mean no wallet handoff was issued for the plan, so nothing was handed
 * to the wallet, signed or sent. A caller may drop a retained intent on one of them and anchor afresh later.
 */
export const PAID_WRITE_NOT_ISSUED_CODES = Object.freeze(['paid-write-callback-required', 'paid-write-limit-unsupported', 'paid-write-permit-required', 'handoff-not-issued', 'create-handoff-blocked', OS_DENOMINATION_REQUIRED]);

// These wallet answers start the unsigned proof even without a permit. A stop can also occur during confirmation or broadcast, so it starts none: retirement ends that plan by the full proof.
const REFUSED_BEFORE_KEY_CODES = Object.freeze(['write-fee-cap', 'paid_approval_mismatch', 'user_rejected', OS_DENOMINATION_REQUIRED, 'paid_approval_expired', 'paid_approval_height',
  'payment_window_elapsed', 'session_key_expired', 'approval_unreadable', 'approval_scope_changed',
  'node_window_unknown', 'paid_approval_stale', 'stale_plan', 'unsupported', 'not_configured', 'wrong_wallet', 'held_for_review']);
// A direct request needs its own saved key record for answers that can also come after signing.
const needsRequestProof = code => typeof code === 'string' && (code === 'upstream_unavailable' || code === 'payload_mismatch' || code.startsWith('network_binding_'));
const needsPermitProof = code => typeof code === 'string' && (code === 'paid_approval_not_taken' || code === 'create_number_held' || /^journal[-_]/.test(code));

// The refused CREATEs whose proof did not pass in the call that saw the refusal, by journal: plan id -> the call that asks for the whole
// proof again. Later bridge calls can retry it in this process. After restart the next purchase can retire an ended purchase
// using its saved claim and the wallet's unsigned row.
const unprovenRefusals = new WeakMap();
// Each issued Agreement can still have a live permit in the session that approved it, even when another bridge proves its number has passed.
const issuedPermits = new WeakMap();

// The members of a key-call row at each of its stages, as the paid-write approval and a retirement save them.
const KEY_CALL_ROWS = { 'request-taken': ['stage', 'requestHash', 'nonce', 'requestId'], 'key-called': ['stage', 'requestHash', 'requestId', 'hash', 'nonce', 'referenceBlock'], 'key-closed': ['stage', 'requestHash'] };

// The locked CREATE path of each bridge built here, by the bridge object itself. The purchase service takes a first CREATE only
// through this path, so a bridge that would ignore the purchase's claim is never asked. Not reachable from the package's exports.
const createPaths = new WeakMap();
/**
 * Registers `path` as the CREATE path of `bridge` and returns `bridge`. `anchor(input, claim, feeCeilingOs)` calls `claim(create)` under
 * the wallet lock right before it issues, and issues nothing when that throws; without `feeCeilingOs` the limit bound to `input` counts.
 * `observe(planId, input)` only reads that plan's CREATE back; before that it asks again for the proof of a refusal this process has seen.
 */
export const registerCreatePath = (bridge, path) => { createPaths.set(bridge, path); return bridge; };
/** The CREATE path registered for `bridge`, or undefined. */
export const createPathOf = (bridge) => createPaths.get(bridge);

// Planning, handoff and retirement must all see the same records under the same wallet lock.
function planLane({ network, journal, sourceCapability, retryUnfetched = false, ownClosed = false }) {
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
      closeUncalledCreate({ ...closure(plan), requestHash: requestHash(plan), record, ownClosed, retirement, persist }),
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
  async function signedForCall(plan, hash) {
    const laneName = lane(plan.owner);
    for (const store of new Set([journal, sourceCapability.journal])) {
      if (await store.get('devnet/native-transfer/' + hash)) return true;
      for (const key of [laneName, walletLaneKey(laneName), nativeWalletLaneKey(sourceCapability.pins, plan.owner)]) {
        const kept = await store.get(key);
        if (kept && (kept.hash === hash || namesLogicalAddress(kept.approved, plan)
          || !kept.signedTransaction || namesAddress(kept.signedTransaction, plan))) return true;
      }
    }
    return signedAtAddress(plan);
  }
  const signedAtAddress = plan => hasSignedCopy({ journal, sourceCapability }, plan, namesAddress);
  const signedInJournal = plan => hasSignedCopy({ journal, sourceCapability }, plan, holdsSignedCreate(sourceCapability));
  const signedInHistory = plan => typeof sourceCapability.rpc !== 'function' || hasSignedCopy({ journal, sourceCapability }, plan, conflictsWithPlan);
  return { lane, laneKey, adapterJournal, exactPut, requestHash, keyCallRow, signedInJournal, signedInHistory };
}

/**
 * Returns the retirement result without opening a wallet; throws the adapter or journal error on refusal. `recordNotIssued` gets the request hash
 * for the host's proof, whether the refused call already retired the handoff or the wallet's own records prove it unsigned, and whether the
 * journal and the chain confirmed a fetched one.
 */
export function retireUnsentAgreementCreate({ rpcUrl, network, journal, sourceCapability, readAgreementDelivery }, proof, recordNotIssued) {
  const { laneKey, adapterJournal, requestHash, keyCallRow, signedInJournal } = planLane({ network, journal, sourceCapability, retryUnfetched: proof.unfetched, ownClosed: proof.ownClosed });
  const adapter = createDemosSr2Adapter({ rpcUrl, journal: adapterJournal, sourceCapability });
  const prepared = preparedRetirement(proof.hostClaim, { source: sourceCapability, requestHash, keyCallRow, signedInJournal, laneRecord: address => journal.get(laneKey(address)) });
  const signedForUncalled = plan => typeof sourceCapability.rpc !== 'function' || hasUncalledCopy({ journal, sourceCapability, sending: true }, plan);
  return adapter.retireUnsentPlan({ ...proof, keyCallRow, signedInJournal, signedForUncalled, walletRecord: prepared.walletRecord, uncalled: prepared.uncalled, proveEnd: prepared.proveEnd, hostRecord: readAgreementDelivery !== undefined || Boolean(proof.hostClaim),
    recordNotIssued: prepared.recordWith(recordNotIssued) });
}

// The key call fixes the hash even if the process never got the signature back.
// No wallet, permit, plan creation, confirmation or dispatch is reachable here.
export async function recoverBuyerRecord(config, raw) {
  const { network, journal, sourceCapability: source, rpcUrl, now } = config;
  const input = snapshot(raw, fail), { writer, logicalAddress } = input;
  if (input.artifactKind !== BUYER_RECORD || !isDevnetAgreementTransport(source)) fail('invalid', 'expected a buyer record');
  const { adapterJournal, laneKey, exactPut, keyCallRow, requestHash } = planLane(config);
  const adapter = createDemosSr2Adapter({ rpcUrl, journal: adapterJournal, sourceCapability: source, now });
  const plans = (await adapterJournal.records()).filter(p => p.writer === writer && p.logicalAddress === logicalAddress);
  if (plans.length !== 1) return null;
  let [plan] = plans;
  const { planId, owner, nonce } = plan;
  if (planId !== sha256Hex(canonicalize([plan.scope, writer, logicalAddress])) || owner !== addressForClaim(writer)
    || !await adapter.retainedPlan(planId, input)
    || canonicalize(input.artifact) !== canonicalize(plan.artifact)) return null;
  // Only a refusal observed in this process can finish an unsigned handoff.
  // A restart may recheck a completed denial but cannot infer one from a row.
  const retry = unprovenRefusals.get(journal)?.get(planId);
  if (retry && plan.stage === 'handoff-issued') {
    try { await retry(); } catch { /* a called key still needs the window proof */ }
    const current = await adapterJournal.get(planId);
    if (current?.stage === 'denied-unsigned') plan = current;
  }
  if (plan.stage === 'denied-unsigned') {
    if (plan.planId !== planId || plan.writer !== writer || canonicalize(plan.artifact) !== canonicalize(input.artifact)
      || await holdsLane(plan, writer, journal, source)) return null;
    return { ended: { requestHash: requestHash(plan), record: input.artifact } };
  }
  if (!['handoff-issued', 'authorization-issued', 'verified', 'never-included'].includes(plan.stage)) return null;
  const key = laneKey(owner);
  const call = async () => {
    const saved = await savedCreateCall(plan, journal, source);
    if (!saved || saved.direct || saved.store !== journal || saved.row.stage !== 'key-called') return null;
    const { row } = saved, content = JSON.parse(row.contentJson);
    const op = content.data?.[1];
    if (row.requestHash !== requestHash(plan) || row.nonce !== nonce
      || content.type !== 'storageProgram' || op?.operation !== 'CREATE_STORAGE_PROGRAM'
      || op.metadata?.artifactKind !== BUYER_RECORD || op.metadata.logicalAddress !== logicalAddress
      || op.metadata.contentHash !== plan.hash || op.metadata.envelopeHash !== plan.envelopeHash
      || sha256Hex(row.contentJson) !== row.hash || JSON.stringify(content) !== row.contentJson
      || row.referenceBlock !== content.reference_block || !signedCreateMatchesPlan(content, plan)
      || canonicalize(content.data[1].data) !== canonicalize(input.artifact)) return null;
    return row;
  };
  const row = await call();
  if (!row) return null;
  const { hash } = row;
  const read = message => source.readRpc('/', { method: 'nodeCall', params: [{ message, data: { hash } }] });
  const status = await read('getTransactionStatus'), tx = await read('getTxByHash');
  if (status?.result === 200 && status.response?.state === 'included' && tx?.result === 200 && tx.response?.hash === hash) {
    if (plan.stage === 'never-included') return null;
    const wallet = await journal.get(key);
    if (wallet?.hash !== hash || JSON.stringify(wallet.signedTransaction?.content) !== row.contentJson) return null;
    await adapter.adoptWalletAuthorization({ planId, walletRecord: wallet, domain: keptSignatureDomain(wallet) });
    // The adapter's write only authenticates the native read and records the verified plan.
    const receipt = await adapter.write({ ...input, transactionHash: hash });
    if (receipt.transactionRef?.value !== hash) return null;
    await readBackSource(source, owner, hash, BUYER_RECORD);
    await journal.withWalletLock(key, async () => {
      if (canonicalize(await journal.get(key)) !== canonicalize(wallet)) fail('journal-error', 'buyer CREATE changed');
      await exactPut(key, { ...wallet, stage: 'broadcast-accepted', anchorReceipt: receipt, observation: 'native-read-visible' });
    });
    return { receipt };
  }
  if (!storageWriteAbsentThrough(status, tx, 0) || plan.stage === 'verified') return null;
  return journal.withWalletLock(key, async () => {
    if (canonicalize(await adapterJournal.get(planId)) !== canonicalize(plan) || canonicalize(await call()) !== canonicalize(row)) return null;
    if (plan.stage !== 'never-included') {
      let signed, proof;
      try {
        signed = await keyCallRow.retireSigned(plan);
        if (!signed) proof = await keyCallRow.retire(plan);
      } catch (error) {
        if (error.code === 'agreement_handoff_issued') return null;
        throw error;
      }
      if (!signed && !proof) return null;
      const retirement = signed?.retirement ?? { reason: 'key-call-ended', proof };
      const closed = { ...plan, stage: 'never-included', retirement };
      if (await holdsLane(closed, writer, journal, source) || (await call())?.hash !== hash) return null;
      await signed?.release();
      await adapterJournal.put(closed);
    }
    const saved = await adapterJournal.get(planId);
    if (saved?.stage !== 'never-included' || await holdsLane(saved, writer, journal, source)
      || (saved.retirement.reason === 'signed-create-ended' && saved.retirement.proof.hash !== hash)) return null;
    return { ended: { hash, record: input.artifact } };
  });
}

// Only a source that retained this Agreement CREATE has a nonce to release for it.
// An unreadable row is never evidence that the source has no such record.
async function readBackSource(source, address, hash, kind) {
  if (kind === 'Agreement') {
    const { journal } = source, key = nativeWalletLaneKey(source.pins, address);
    const retained = async () => {
      const intent = await journal.get(`devnet/native-transfer/${hash}`);
      const lane = await journal.get(key);
      if ((intent != null && intent.hash !== hash) || (lane != null && !/^[0-9a-f]{64}$/.test(lane.hash))) fail('journal-error', 'the source CREATE record is inconsistent');
      return intent != null || lane?.hash === hash;
    };
    // The transport takes its connection fence before reacquiring the lane to verify inclusion.
    const present = typeof journal.withOwnedOrAcquiredLane === 'function'
      ? await journal.withOwnedOrAcquiredLane(key, retained) : await journal.withWalletLock(key, retained);
    if (!present) return;
  }
  const observed = await source.binding({ phase: 'readback', address, hash });
  if (observed.disposition !== 'included') fail('indeterminate', 'the retained source CREATE must independently read back before releasing its nonce lane');
}

// Keep the evidence private to this read. The passive protocol answer contains only the hash and nonce.
const claimedCreates = new WeakMap();
const closedByHost = plan => plan?.stage === 'denied-unsigned' && plan.retirement?.reason === 'host-closed-unused';

export async function pendingClosedPlan({ journal }, claim) {
  return Boolean(claim?.hostDeliveryId && closedByHost(await journal.get('sr2/adapter/' + claim.planId)));
}

async function retainedCreate({ rpcUrl, network, journal, sourceCapability }, intent, claim, keepHash, signal) {
  const expected = snapshot(intent, fail), { adapterJournal } = planLane({ network, journal, sourceCapability });
  const saved = await createDemosSr2Adapter({ rpcUrl, journal: adapterJournal, sourceCapability }).retainedPlan(claim.planId, expected) && await adapterJournal.get(claim.planId);
  // Verify a late inclusion like a prepared host claim. Only the reader's private copy changes.
  const interrupted = saved?.stage === 'handoff-issued' && claim.hostDeliveryId && saved.handoffMark === 1
    && saved.authorizationProfile === 'embedded-storage-anchor-create' && !('transactionHash' in saved)
    && planRequestHash(network, saved) === claim.requestHash;
  if ((closedByHost(saved) || interrupted) && claim.hostDelivery) {
    saved.stage = 'prepared';
    delete saved.authorizationProfile;
  }
  const held = saved?.stage === 'prepared' && claim.hostDelivery, plan = held ? preparedRequest(saved, claim, sourceCapability.pins, request => planRequestHash(network, request)) : saved;
  if (!plan || (!held && !['handoff-issued', 'authorization-issued', 'verified'].includes(plan.stage)) || plan.nonce !== claim.nonce || plan.nativeAddress !== claim.nativeAddress
    || planRequestHash(network, plan) !== claim.requestHash) return null;
  // Several passes over the same bytes are one artifact. Another one for this plan, or a record that cannot be decoded, settles nothing.
  const artifacts = new Map();
  for await (const record of signedCreateRecords({ journal, sourceCapability }, plan.owner)) {
    const signed = signedTransactionOf(record);
    if (!conflictsWithPlan(signed, plan) || (signed.hash !== keepHash && await endedWrite(sourceCapability, signed, record))) continue;
    if (sha256Hex(Buffer.from(record.bytes, 'base64')) !== record.artifactHash || record.pinVersion !== sourceCapability.pins.pinVersion
      || !signedCreateMatchesPlan(signed.content, plan) || !signedCreateChargeMatches(signed.content, plan, claim.feeCeilingOs)) return null;
    artifacts.set(record.artifactHash, signed);
  }
  const hostSigned = claim.hostDelivery && !artifacts.size && await hostSignedCreate(sourceCapability, plan, claim.feeCeilingOs, signal);
  if (hostSigned) return { plan, signedProjection: hostSigned };
  if (artifacts.size !== 1) return null;
  const [signedProjection] = artifacts.values();
  return { plan, signedProjection };
}

/**
 * Reads the one CREATE a purchase claimed back: from its saved `intent` and `claim`, the retained plan, the signed bytes the wallet
 * recorded, and the chain. Returns `{ txHash, nonce }` only for that exact signed CREATE, executed and included, else null, and throws
 * for what it cannot read. It plans, signs, sends and saves nothing.
 */
export async function readClaimedAgreementCreate({ rpcUrl, network, journal, sourceCapability }, intent, claim, { signal, now } = {}) {
  const retained = await retainedCreate({ rpcUrl, network, journal, sourceCapability }, intent, claim, undefined, signal);
  if (!retained) return null;
  const { plan, signedProjection } = retained;
  const reader = createDemosSr2Adapter({ rpcUrl, sourceCapability, signal, now,
    journal: { ...createInMemoryDemosSr2Journal([verificationPlan(plan)]), put: async () => { throw new Error('the claimed CREATE reader is read-only'); } } });
  const { status, receipt } = await reader.read(plan.logicalAddress, { expectedWriter: plan.writer, expectedArtifactKind: 'Agreement', signedProjection });
  if (status !== 'present') return null;
  const found = { txHash: receipt.transactionRef.value, nonce: plan.nonce };
  claimedCreates.set(found, { ...retained, receipt });
  return found;
}

// A purchase receipt and the wallet observation can have different observation times.
// Authenticate both against the same claimed plan and its original signed history.
export async function verifyIssuedAgreement(config, intent, claim, signed, receipts, now) {
  const retained = await retainedCreate(config, intent, claim);
  if (!retained || canonicalize(retained.signedProjection) !== canonicalize(signed)) return false;
  const { plan } = retained;
  if (plan.stage !== 'verified' || plan.transactionHash !== signed.hash || plan.authorizationMessage !== signed.hash
    || plan.authorizationProfile !== 'embedded-storage-anchor-create' || canonicalize(plan.authorizedTransaction) !== canonicalize(signed)) return false;
  const reader = createDemosSr2Adapter({ rpcUrl: config.rpcUrl, sourceCapability: config.sourceCapability, now,
    journal: createInMemoryDemosSr2Journal([plan]) });
  for (const receipt of receipts) {
    if (await reader.verifyReceipt({ receipt, logicalAddress: intent.logicalAddress, artifact: intent.artifact,
      expectedWriter: intent.writer, artifactKind: 'Agreement', signedProjection: signed }) !== 'valid') return false;
  }
  return true;
}

async function restoredRecord(network, source, plan, signedTransaction, signal) {
  const { hash, signature } = signedTransaction;
  let signatureDomain = BARE_HASH_DOMAIN;
  if (!verifyDemosSignature({ address: plan.owner, message: hash, signature: signature.data })) {
    const reply = await source.readRpc('/', { method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] }, { signal });
    if (reply?.result !== 200) fail('indeterminate', 'the signature domain is unavailable');
    signatureDomain = signatureDomainFromNetworkInfo(reply.response);
  }
  const approved = sendRequest(network, plan, DEVNET_AGREEMENT_KIND, { contentHash: plan.hash, envelopeHash: plan.envelopeHash, unsignedTransaction: plan.payload }).params[0];
  const lane = walletLane({ network, chainIdentity: source.pins.chainIdentity, address: plan.owner });
  return { lane, stage: 'broadcast-started', hash, nonce: plan.nonce, approved, signedTransaction, signatureDomain };
}

/** Finish the authenticated CREATE under the wallet lock, rechecking the retained plan and signed bytes. */
export async function settleClaimedAgreementCreate(config, intent, claim, { found, signal, now, check, saveClosed }) {
  const { network, journal, rpcUrl, sourceCapability } = config;
  const { plan, signedProjection, receipt } = claimedCreates.get(found);
  const { lane: laneFor, adapterJournal, exactPut } = planLane(config);
  const expectedLane = laneFor(plan.owner), key = walletLaneKey(expectedLane), hash = signedProjection.hash;
  return journal.withWalletLock(key, async () => {
    const retained = await retainedCreate(config, intent, claim, undefined, signal);
    if (!retained || plan.planId !== claim.planId || canonicalize(retained.plan) !== canonicalize(plan)
      || JSON.stringify(retained.signedProjection) !== JSON.stringify(signedProjection)
      || (plan.stage === 'verified' && (plan.transactionHash !== hash || JSON.stringify(plan.authorizedTransaction) !== JSON.stringify(signedProjection)))) fail('journal-error', 'the claimed CREATE changed during readback');
    // Authenticate a released plan independently of any later wallet lane. Never write that lane back.
    const released = plan.stage === 'prepared' && plan.retirement?.reason === 'host-closed-unused';
    const lane = released ? null : await journal.get(key);
    check();
    if (lane != null && Object.hasOwn(lane, 'lane') && lane.lane !== expectedLane) fail('journal-error', 'the wallet lane differs from the included CREATE');
    const other = lane && lane.hash !== hash && /^[0-9a-f]{64}$/.test(lane.hash) && Number.isSafeInteger(lane.nonce) && lane.nonce >= 0;
    if (other && plan.stage === 'verified' && lane.nonce > plan.nonce) return receipt;
    const restore = lane == null || (other && lane.stage === 'broadcast-accepted' && lane.nonce < plan.nonce);
    const record = restore ? await restoredRecord(network, sourceCapability, plan, signedProjection, signal) : lane;
    if (record.hash !== hash || record.nonce !== plan.nonce || JSON.stringify(record.signedTransaction) !== JSON.stringify(signedProjection)) {
      fail('journal-error', 'the wallet lane differs from the included CREATE');
    }
    // Stage both plan updates under the wallet lock. Publish them only once all required reads agree.
    const staged = createInMemoryDemosSr2Journal([verificationPlan(plan)]);
    const adapter = createDemosSr2Adapter({ rpcUrl, sourceCapability, signal, now, journal: staged });
    await adapter.adoptWalletAuthorization({ planId: plan.planId, walletRecord: record, domain: keptSignatureDomain(record) });
    const adopted = staged.get(plan.planId);
    const anchorReceipt = await adapter.write({ ...intent, transactionHash: hash });
    if (released) {
      if (!claim.hostDeliveryId || claim.hostDeliveryId !== plan.retirement.mark?.deliveryId) fail('journal-error', 'the saved host release differs');
      check();
      const kept = saveClosed(anchorReceipt);
      if (kept?.transactionRef?.value !== hash) fail('journal-error', 'the purchase did not retain the included CREATE');
      if (canonicalize(kept) !== canonicalize(anchorReceipt)) {
        if (await adapter.verifyReceipt({ ...intent, expectedWriter: plan.writer, receipt: kept }) !== 'valid') fail('journal-error', 'the saved CREATE receipt differs');
        check();
      }
      const verified = staged.get(plan.planId);
      delete verified.retirement;
      await adapterJournal.put({ ...verified, anchorReceipt: kept });
      return kept;
    }
    const accepted = record.stage === 'broadcast-accepted' && !Object.hasOwn(record, 'lane')
      ? { ...record, lane: expectedLane }
      : { ...record, lane: expectedLane, stage: 'broadcast-accepted', anchorReceipt, observation: 'native-read-visible' };
    check();
    await readBackSource(sourceCapability, plan.owner, hash, 'Agreement');
    check();
    if (restore) await exactPut(key, record);
    for (const saved of plan.stage === 'prepared' ? [staged.get(plan.planId)] : [adopted, staged.get(plan.planId)]) {
      check();
      await adapterJournal.put(saved);
    }
    check();
    await exactPut(key, accepted);
    return anchorReceipt;
  });
}

// Candidates alone prove nothing. Retirement checks the session or exclusive delivery under lock.
export async function preparedAgreementPlans({ rpcUrl, network, journal, sourceCapability, readAgreementDelivery }, writer) {
  const { adapterJournal, keyCallRow, requestHash } = planLane({ network, journal, sourceCapability });
  const plans = await createDemosSr2Adapter({ rpcUrl, journal: adapterJournal, sourceCapability }).preparedPlans(writer);
  const candidates = [];
  for (const plan of plans) {
    if (plan.stage === 'prepared') candidates.push(plan);
    else if (((readAgreementDelivery || !keyCallRow.keyless) && await keyCallRow.read(plan) === 'never-called')
      || (readAgreementDelivery && await keyCallRow.missing(plan))) {
      candidates.push({ ...plan, requestHash: requestHash(plan) });
    }
  }
  return candidates;
}

// Inject an atomic journal with async-compatible get(key), put(key,value),
// entries() -> [key,value][], withWalletLock(key,work). No RAM or filesystem
// fallback is installed here. All entries contain only public transaction /
// approval / receipt material; the wallet keeps its secret locally.
//
// `obtainPaidWritePermit(request, { preparePaidWrite, authorizePaidWrite })` is the
// host's paid-write callback. Before the handoff is issued, `anchor` hands it the
// deeply frozen `{ method: 'sendTransaction', params: [createRequest] }` it will send
// and the two paid-write members of the wallet view. For a purchase CREATE the
// members also carry the gas and fee limit as feeCeilingOs. Use it for both
// the prepared write and the pass. The bridge sends the approved request once with
// `{ paidApproval: permit }`. A paid-approval view with no callback refuses
// `paid-write-callback-required`; a callback that throws or returns no object refuses
// `paid-write-permit-required` (its error is the cause). Both leave the plan prepared.
// Any other wallet must have `enforcesFeeCeiling: true` to be given a limit. It takes
// `request(request, { feeCeilingOs })` and refuses before signing when gas and fees are
// above it. Without that member the bridge refuses `paid-write-limit-unsupported`.
export function createDemosSr2WalletBridge({ rpcUrl, network, journal, readAgreementDelivery, walletFactory, obtainPaidWritePermit, sourceCapability = null, signer, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
  if (!isDevnetAgreementTransport(sourceCapability)) fail('profile-held','an opaque source Agreement capability is required');
  const profile = DEVNET_AGREEMENT_PROFILE;
  const mode = 'explicit-pinned-transport-single-node';
  const kindFor = (input) => input.artifactKind === BUYER_RECORD ? BUYER_RECORD_KIND
    : input.artifactKind === 'SettlementEvidence' ? DEVNET_SETTLEMENT_KIND : input.artifactKind === 'Deliverable' ? DEVNET_DELIVERY_KIND : DEVNET_AGREEMENT_KIND;
  const visible = 'native-read-visible';
  if (!journal || ['get', 'put', 'entries', 'withWalletLock'].some((k) => typeof journal[k] !== 'function')) fail('journal-required', 'an explicit shared atomic journal is required');
  if (typeof walletFactory !== 'function') fail('wallet-required', 'an explicit packaged-wallet factory is required');
  if (typeof network !== 'string' || !/^[a-z0-9._-]{1,64}$/.test(network)) fail('invalid', 'an explicit fixture network label is required');
  if (obtainPaidWritePermit !== undefined && typeof obtainPaidWritePermit !== 'function') fail('invalid', 'obtainPaidWritePermit must be a function when it is given');
  const { laneKey, adapterJournal, exactPut, keyCallRow, signedInHistory } = planLane({ network, journal, sourceCapability });
  // The limited CREATEs the wallet is asked for now, by logical address. A wallet saves its signed CREATE in this journal
  // before it sends it, so one above its limit is refused here, whatever the wallet says about keeping the limit.
  const limitedCreates = new Map();
  if (!unprovenRefusals.has(journal)) unprovenRefusals.set(journal, new Map());
  const unproven = unprovenRefusals.get(journal);
  const laneView = createWalletLaneView({ journal });
  const walletJournal = { ...laneView, put: async (lane, record) => {
    const content = record?.signedTransaction?.content;
    const limited = limitedCreates.get(content?.data?.[1]?.metadata?.logicalAddress);
    if (limited) {
      const fees = signedGasAndFeesOs(content.transaction_fee);
      limited.refused = fees === null || fees > BigInt(limited.feeCeilingOs);
      if (limited.refused) fail('write-fee-cap', 'the signed CREATE costs more gas and fees than its limit; it was not saved and must not be sent');
    }
    return laneView.put(lane, record);
  } };
  const adapter = createDemosSr2Adapter({ rpcUrl, journal: adapterJournal, sourceCapability, fetchImpl, now });
  const receiptCheck = (receipt, input) => verifyReceiptWithCause(adapter, { receipt, logicalAddress: input.logicalAddress, artifact: input.artifact,
    expectedWriter: input.writer, artifactKind: input.artifactKind, deliveryBinding: input.deliveryBinding });
  const wallet = walletFactory({ anchorJournal: walletJournal });
  if (!wallet || ['request', 'getPublicAccount', 'getWriteProfile'].some((k) => typeof wallet[k] !== 'function')) fail('wallet-required', 'the packaged wallet contract is unavailable');
  const paidApprovalView = typeof wallet.preparePaidWrite === 'function' && typeof wallet.authorizePaidWrite === 'function';
  const keepsFeeLimit = () => paidApprovalView || wallet.enforcesFeeCeiling === true;

  function owner(input) {
    const account = wallet.getPublicAccount();
    if (!account?.address) fail('wallet-locked', 'the embedded wallet is locked');
    if (addressForClaim(input.writer) !== account.address) fail('wrong-writer', 'this anchor belongs to another wallet');
    const capability = wallet.getWriteProfile();
    const kind=kindFor(input);
    if (sourceCapability && input.artifactKind === 'SettlementEvidence' && !isDevnetSettlementTransport(sourceCapability)) fail('profile-held','the separate source SettlementEvidence publication policy is absent');
    if (sourceCapability && input.artifactKind === 'Deliverable' && !isDevnetDeliveryTransport(sourceCapability)) fail('profile-held','the separate source Deliverable publication policy is absent');
    if (capability?.profile !== profile || capability.network !== network || !capability.transactionKinds?.includes(kind)) fail('profile-held', 'the explicit wallet anchor kind is unavailable or held');
    return account.address;
  }
  function result(status, extra = {}) { return { ...extra, status, evidenceMode: mode, finality: 'not-established' }; }

  async function finish(input, plan, address) {
    const key = laneKey(address);
    const record = await journal.get(key);
    // A verified older anchor may be read while a newer lane is occupied, but
    // it must never overwrite or release that newer lane's authority.
    if (plan.stage === 'verified' && record?.hash !== plan.transactionHash) {
      const readback = await adapter.read(input.logicalAddress, { expectedWriter: input.writer, expectedArtifactKind: input.artifactKind, expectedDeliveryBinding:input.deliveryBinding });
      // An authenticated readback that holds other content, or a receipt the
      // adapter finds contradicted, is a contradiction; anything else not
      // reauthenticated is refused unmarked (the source change).
      if (readback.status === 'present' && (readback.receipt.contentHash !== input.receiptContentHash || sha256Hex(canonicalize(readback.artifact)) !== sha256Hex(canonicalize(input.artifact)))) throw demosSr2Contradiction('verified anchor content changed');
      const checked = readback.status === 'present' ? await receiptCheck(readback.receipt, input) : null;
      if (checked?.verdict === 'invalid') throw demosSr2Contradiction('verified anchor receipt is contradicted');
      if (checked?.verdict !== 'valid') fail('invalid', 'verified anchor content changed or is not reauthenticated', checked?.cause === undefined ? undefined : { cause: checked.cause });
      return result(visible, { plan, ...readback });
    }
    await adapter.adoptWalletAuthorization({ planId: plan.planId, walletRecord: record, domain: keptSignatureDomain(record) });
    const signRpc=storageWriteRpcSigner(signer,input.writer);
    if(sourceCapability && signRpc && input.artifactKind==='SettlementEvidence') {
      await sourceCapability.recoverStorageWrite({signedTransaction:record.signedTransaction,signRpc});
    }
    const receipt = await adapter.write({ ...input, transactionHash: record.hash });
    const readback = await adapter.read(input.logicalAddress, { expectedWriter: input.writer, expectedArtifactKind: input.artifactKind, expectedDeliveryBinding:input.deliveryBinding });
    // Independent observations can have different observedAt values. Verify
    // each portable receipt against current inclusion/native facts instead of
    // treating equal wall-clock observations as a finality condition.
    if (readback.status !== 'present') fail('indeterminate', 'independent native receipt readback is not established');
    for (const observed of [receipt, readback.receipt]) {
      const { verdict, cause } = await receiptCheck(observed, input);
      if (verdict !== 'valid') fail('indeterminate', 'independent native receipt readback is not established', cause === undefined ? undefined : { cause });
    }
    await journal.withWalletLock(key, async () => {
      const current = await journal.get(key);
      if (current?.hash !== record.hash || canonicalize(current.signedTransaction) !== canonicalize(record.signedTransaction)) fail('journal-error', 'the wallet lane changed during receipt readback');
      await exactPut(key, { ...current, stage: 'broadcast-accepted', anchorReceipt: receipt, observation: visible });
    });
    await readBackSource(sourceCapability, address, record.hash, input.artifactKind);
    return result(visible, { plan: { ...plan, stage: 'verified', transactionHash: record.hash }, ...readback });
  }

  // the source change: a readback refusal is rejected only for the adapter's authenticated
  // contradiction or the wallet lane's own refusals. A node answer that does
  // not authenticate (unmarked invalid), another chain identity or any other
  // fault is indeterminate and stays readback-only. An indeterminate result
  // keeps the error a failed source read threw as `cause`, and names the
  // retained wallet plan as the CREATE it read back.
  function observationError(error, plan) {
    const status = isDemosSr2Contradiction(error) || ['wrong-writer', 'conflict', 'authorization-required'].includes(error?.code) ? 'rejected' : 'indeterminate';
    const cause = status === 'indeterminate' ? demosSr2LookupCause(error) ?? (error instanceof DemosSr2BridgeError ? error.cause : undefined) : undefined;
    if (error instanceof DemosSr2BridgeError && error.message === missingDomain)
      return result(status, { code: error.code, reason: missingDomain, plan, projectionAttribution: 'retained-wallet-plan' });
    return result(status, { code: error?.code ?? 'observation-error', ...(plan ? { plan, projectionAttribution: 'retained-wallet-plan' } : {}), ...(cause === undefined ? {} : { cause }) });
  }

  // the source change: with no plan retained (the first anchor, or recovery after the
  // adapter's plan is lost), planWrite reads the logical address. Its `invalid`
  // and a failed source read follow the readback rule above: rejected only for
  // a marked contradiction, otherwise indeterminate. Its other refusals still
  // throw to the caller.
  async function planned(input) {
    await retryUnproven();
    try { return { plan: await adapter.planWrite(input) }; }
    catch (error) { if (error?.code === 'invalid' || demosSr2LookupCause(error) !== undefined) return { refused: observationError(error) }; throw error; }
  }

  async function permitFor(request, feeCeilingOs) {
    let permit;
    const members = Object.freeze({ preparePaidWrite: wallet.preparePaidWrite, authorizePaidWrite: wallet.authorizePaidWrite,
      ...(feeCeilingOs === undefined ? {} : { feeCeilingOs }) });
    try { permit = await obtainPaidWritePermit(request, members); } catch (cause) { fail('paid-write-permit-required', 'the host paid-write callback gave no permit', { cause }); }
    if (permit === null || typeof permit !== 'object') fail('paid-write-permit-required', 'the host paid-write callback gave no permit');
    return permit;
  }

  async function checkBeforeHandoff({ walletAddress: from, nonce, planId }) {
    const source = sourceCapability.journal ?? journal;
    const local = await createNonceRefusal(journal, source, sourceCapability.pins, { from, nonce });
    const refusal = local ?? (createJournals(journal, source).stores.length > 1 && await createNonceRefusal(source, source, sourceCapability.pins, { from, nonce }));
    if (!refusal) return;
    // A recorded blocker can be retired only through the journal that holds it.
    if (refusal.key?.startsWith('[') && refusal.row.requestId && refusal.row.hash && refusal.row.requestHash
      && (local || (source.journalId && typeof refusal.row.contentJson === 'string'))) {
      const { hash, requestHash, requestId } = refusal.row;
      await journal.withWalletLock(laneKey(from), async () => {
        const plan = await adapterJournal.get(planId);
        if (plan?.stage === 'prepared' && plan.owner === from && plan.nonce === nonce) {
          await adapterJournal.put({ ...plan, blockedBy: { key: refusal.key, hash, requestHash, requestId, ...(!local && { journalId: source.journalId }) } });
        }
      });
    }
    fail('create-handoff-blocked', 'An earlier CREATE holds this wallet number, so no handoff was issued. Check it or cancel this purchase and call retireUnsentAgreementPlan.');
  }

  // The host approves a read-only preview while the plan is still prepared, so a refusal burns nothing. The handoff is
  // issued only after that, and the previewed object is sent only when the issued handoff yields the same request.
  async function sendWithPermit(input, kind, target, feeCeilingOs, claim, hostDelivery) {
    const request = deepFreeze(limitedRequest(input, kind, await adapter.previewStorageAnchorHandoff(target), feeCeilingOs));
    const permit = await permitFor(request, feeCeilingOs);
    const assertApproved = (handoff) => { if (canonicalize(sendRequest(network, input, kind, handoff)) !== canonicalize(request)) fail('paid-write-request-changed', 'the issued handoff differs from the request the host approved'); };
    const permits = issuedPermits.get(journal);
    let handoff, issued;
    try {
      await checkBeforeHandoff(target);
      handoff = await adapter.takeStorageAnchorHandoff(target, candidate => {
        assertApproved(candidate);
        const identity = kind === BUYER_RECORD_KIND ? claim() : claim?.(createIdentity(request, candidate));
        if (input.artifactKind === 'Agreement') {
          issued = { permit, saved: false };
          permits.set(candidate.planId, issued);
        }
        return identity;
      });
    } catch (error) {
      // Only this call's completed write can need a retry. Neither readback failure hands the request to the wallet.
      if (issued && permits.get(target.planId) === issued) {
        if (!issued.saved) permits.delete(target.planId);
        else if (!hostDelivery) unproven.set(target.planId, () => retireHandoff(input, permit, true));
      }
      throw error;
    }
    assertApproved(handoff);
    return { handoff, permit, answer: await wallet.request(request, { paidApproval: permit }) };
  }

  // The request a handoff yields, with the CREATE's gas and fee limit bound to it.
  function limitedRequest(input, kind, handoff, feeCeilingOs) {
    const request = sendRequest(network, input, kind, handoff);
    if (feeCeilingOs !== undefined) bindRequestFeeCeiling(request, feeCeilingOs);
    return request;
  }

  // What the caller's claim is told about the exact CREATE that is about to be issued, with the limit bound to its request.
  function createIdentity(request, { planId, nativeAddress }) {
    const [create] = request.params, { nonce, chainIdentity } = create.transaction.content, feeCeilingOs = requestFeeCeilingOf(request);
    return { planId, nonce, nativeAddress, request, requestHash: agreementRequestHash(create), ...(feeCeilingOs === undefined ? {} : { feeCeilingOs }),
      scope: { jobId: create.jobId, writer: create.owner, logicalAddress: create.logicalAddress, agreementHash: create.contentHash, envelopeHash: create.envelopeHash, network, chainIdentity } };
  }

  // `claim`, given only through the registered CREATE path, is the caller's one-use decision under the wallet lock.
  async function anchor(raw, givenCeilingOs, claim, hostClaim) {
    // A wallet refusal cannot speak for a request retained by the host. Only retirement checks its delivery record.
    const hostDelivery = hostClaim || readAgreementDelivery !== undefined;
    // A host bridge that passes on only the input still carries the limit bound to it.
    const feeCeilingOs = givenCeilingOs ?? requestFeeCeilingOf(raw);
    const input = snapshot(raw, fail);
    if (input.artifactKind === BUYER_RECORD || isBuyerClaim(claim)) {
      if (!paidApprovalView || !obtainPaidWritePermit) fail('paid-write-callback-required', 'buyer records require paid approval');
      return withBuyerRecord(walletJournal, claim, input, feeCeilingOs, fail,
        () => issue(input, feeCeilingOs, claim, hostDelivery));
    }
    return issue(input, feeCeilingOs, claim, hostDelivery);
  }
  async function issue(input, feeCeilingOs, claim, hostDelivery) {
    const kind=kindFor(input);
    const address = owner(input);
    const { plan, refused } = await planned(input);
    if (refused) return refused;
    if (plan.stage !== 'prepared') {
      // A retry only reconciles the retained record. It does not call request.
      try { return await finish(input, plan, address); } catch (error) { return observationError(error, plan); }
    }
    const target = { planId: plan.planId, walletAddress: address, network, nonce: plan.nonce };
    if (!obtainPaidWritePermit && paidApprovalView) fail('paid-write-callback-required', 'this wallet sends a paid write only with the host paid-write callback');
    if (feeCeilingOs !== undefined && !keepsFeeLimit()) {
      fail('paid-write-limit-unsupported', 'this wallet does not say it keeps the fee limit of a purchase write; nothing was issued');
    }
    await requireOsDenominationActive(async () => {
      const answer = await sourceCapability.readRpc('/', { method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] });
      if (answer?.result !== 200) fail(OS_DENOMINATION_REQUIRED, 'the node did not report the OS denomination fork as active; nothing was issued');
      return answer.response;
    }, { errorFactory: (message, cause) => new DemosSr2BridgeError(OS_DENOMINATION_REQUIRED, message, cause === undefined ? undefined : { cause }) });
    const limited = { feeCeilingOs, refused: false };
    if (feeCeilingOs !== undefined) limitedCreates.set(input.logicalAddress, limited);
    let handoff, permit, answer;
    try {
      if (obtainPaidWritePermit) ({ handoff, permit, answer } = await sendWithPermit(input, kind, target, feeCeilingOs, claim, hostDelivery));
      else {
        const requestOf = (issued) => limitedRequest(input, kind, issued, feeCeilingOs);
        await checkBeforeHandoff(target);
        handoff = await adapter.takeStorageAnchorHandoff(target, claim && ((candidate) => claim(createIdentity(requestOf(candidate), candidate))));
        const request = requestOf(handoff);
        answer = feeCeilingOs === undefined ? await wallet.request(request) : await wallet.request(request, { feeCeilingOs });
      }
    } catch (error) { if (!limited.refused) throw error; } finally { limitedCreates.delete(input.logicalAddress); }
    // Refused at the save: the CREATE is signed and the node has seen it, so the handoff stays issued.
    if (limited.refused) return result('rejected', { plan: handoff ?? plan, code: 'write-fee-cap' });
    if (!answer?.success) {
      const code = answer?.error?.code, refusedEarly = REFUSED_BEFORE_KEY_CODES.includes(code) || (permit !== undefined && needsPermitProof(code));
      const requestProof = needsRequestProof(code);
      if (!hostDelivery && input.artifactKind === 'Agreement' && (refusedEarly || requestProof)) handoff = await retireRefused(input, handoff, permit, requestProof && permit === undefined);
      if (input.artifactKind === BUYER_RECORD && uncalledBuyerRequests.has(permit)) {
        handoff = await retireRefused(input, handoff, permit, true);
      }
      // A stopped host can still prove exclusive possession of an unfetched request. Close this permit first.
      if (code === 'writes_stopped' && input.artifactKind === 'Agreement' && permit && claim) {
        const saved = await adapterJournal.get(plan.planId);
        if (saved?.stage === 'handoff-issued' && await keyCallRow.missing(saved) && closeKeyCall(permit, saved.nativeAddress)
          && !await signedInRecords(saved)) return result('rejected', { plan: handoff, code, stoppedBeforeRequest: true });
      }
      // An unknown outcome remains unknown even when a fixture may have
      // applied it. An explicit later anchor/resume performs readback only.
      // A shutdown cut (OPERATOR_CLOSING) is no decision: nothing was signed,
      // and the issued handoff stays read-back-only exactly as after a crash.
      const undecided = ['outcome_unknown', OPERATOR_CLOSING].includes(answer?.error?.code);
      return result(undecided ? 'indeterminate' : 'rejected', { plan: handoff, code: answer?.error?.code ?? 'wallet-response-missing' });
    }
    try { return await finish(input, handoff, address); } catch (error) { return observationError(error, handoff); }
  }

  async function resume(raw) {
    const input = snapshot(raw, fail);
    const address = owner(input);
    const { plan, refused } = await planned(input);
    if (refused) return refused;
    if (plan.stage === 'prepared') fail('handoff-not-issued', 'no wallet handoff was issued for this plan, and resume cannot issue one');
    try { return await finish(input, plan, address); } catch (error) { return observationError(error, plan); }
  }

  // Close the key under the lane lock before checking the lane and history for writes that still hold this address or number.
  async function retireHandoff(input, holder, refusedInCall, requireRow) {
    const buyer = input.artifactKind === BUYER_RECORD;
    const refusal = buyer && uncalledBuyerRequests.get(holder);
    if (buyer && !(refusal && refusedInCall && requireRow)) fail('authorization-required', 'A live wallet refusal is required for a buyer check.');
    // The paid view only advertises this kind during the original claim.
    // Retry its exact row without opening the wallet or issuing another claim.
    const address = buyer ? addressForClaim(input.writer) : owner(input);
    const proof = buyer ? { ...keyCallRow, read: plan => keyCallRow.read(plan, false, undefined, refusal) } : keyCallRow;
    return adapter.retireDeniedHandoff({ logicalAddress: input.logicalAddress, writer: input.writer, walletAddress: address, refusedInCall, requireRow,
      ...(buyer || input.artifactKind === 'Agreement' ? { keyCallRow: proof } : {}),
      provesUnsigned: async (plan) => {
        if (holder !== undefined && !closeKeyCall(holder, plan.nativeAddress)) return false;
        return !await signedInRecords(plan);
      } });
  }

  // Whether the wallet's lane record or its dispatch history holds a signature for this plan or its nonce.
  async function signedInRecords(plan) {
    const record = await journal.get(laneKey(plan.owner));
    if (record && !await endedWrite(sourceCapability, record.signedTransaction) && (!record.signedTransaction || record.approved?.logicalAddress === plan.logicalAddress || record.nonce === plan.nonce
      || record.signedTransaction?.content?.nonce === plan.nonce)) return true;
    return signedInHistory(plan);
  }

  // Reads a claimed CREATE back from its retained plan alone: it never plans, asks the wallet or sends. A plan that is missing,
  // changed or not issued is indeterminate. `neverSigned` is the wallet's own proof: its row for this request is closed and no signed copy exists.
  // A prepared host request can be visible before the journal records its handoff.
  async function observe(planId, raw, claim, check, saveClosed) {
    const input = snapshot(raw, fail);
    await retryUnproven();
    const plan = await adapter.retainedPlan(planId, input);
    if (claim?.hostDelivery && (plan?.stage === 'prepared' || (plan?.stage === 'handoff-issued' && claim.hostDeliveryId)
      || (plan?.stage === 'denied-unsigned' && closedByHost(await adapterJournal.get(planId))))) {
      const config = { rpcUrl, network, journal, sourceCapability }, found = await readClaimedAgreementCreate(config, input, claim, { now });
      if (!found) return result('indeterminate', { code: 'agreement_delivery_unproven' });
      const receipt = await settleClaimedAgreementCreate(config, input, claim, { found, now, check, saveClosed });
      return result(visible, { plan: { ...plan, stage: 'verified', transactionHash: found.txHash }, artifact: input.artifact,
        receipt, signedProjection: claimedCreates.get(found).signedProjection });
    }
    if (!plan || plan.stage === 'prepared') return result('indeterminate', { code: 'handoff-not-issued' });
    try { return await finish(input, plan, addressForClaim(input.writer)); } catch (error) {
      if (claim?.planId === planId && (plan.stage === 'failed' || demosSr2LookupCause(error)?.kind === 'not-found')) {
        const failed = await finishFailedAgreement({ input, claim, journal, source: sourceCapability, key: laneKey(addressForClaim(input.writer)),
          adapterJournal, exactPut, result, requestHash: plan => planRequestHash(network, plan),
          retained: hash => retainedCreate({ rpcUrl, network, journal, sourceCapability }, input, claim, hash) }).catch(() => null);
        if (failed) return failed;
      }
      const saved = await adapterJournal.get(planId), neverSigned = await keyCallRow.isClosed(saved) && !await signedInHistory(saved);
      return { ...observationError(error, plan), ...(neverSigned ? { neverSigned } : {}) };
    }
  }

  // Only for an explicit wallet denial already recorded by the caller.
  const retireDenied = async (raw) => retireHandoff(snapshot(raw, fail), wallet.authorizePaidWrite, false);

  // Frees the wallet in the call that saw the refusal. Without the whole proof the handoff stays issued, and the refusal is the answer.
  async function retireRefused(input, handoff, permit, requireRow) {
    const prove = () => retireHandoff(input, permit ?? wallet.authorizePaidWrite, true, requireRow);
    try { return { ...handoff, ...await prove() }; } catch { unproven.set(handoff.planId, prove); return handoff; }
  }

  async function retryUnproven() {
    for (const [planId, prove] of unproven) try { await prove(); unproven.delete(planId); } catch { /* the handoff stays issued */ }
  }

  return registerCreatePath({ wallet, evidenceMode: mode, keepsFeeLimit, anchor: (raw, feeCeilingOs) => anchor(raw, feeCeilingOs), resume, retireDenied,
    read: (logicalAddress, options) => adapter.read(logicalAddress, options),
    verifyReceipt: (input) => adapter.verifyReceipt(input) }, { anchor: (raw, claim, feeCeilingOs, hostClaim) => anchor(raw, feeCeilingOs, claim, hostClaim), observe });
}
