// Bridge to the Node wallet session's explicit storage-anchor kind. The
// session owns approval, SDK signing, confirmation and dispatch, each through
// its effect boundary, and its native transport runs recovery through the same
// boundary. This module owns the retained logical plan and independent native/block
// readback. Only an injected operator signer permits identical recovery of a
// seller evidence CREATE; the user's wallet path remains readback-only.
import {
  ARTIFACT_SEPARATORS,
  canonicalize,
  contentHash,
  sha256Hex,
  isPayeeBoundAgreementDocument,
  isSettlementEvidence,
  createFixedPriceAgreementSigningPlan,
  fixedPriceAgreementSignedBytes,
  paymentEvidenceAddress,
  signedBytes,
} from '@kynesyslabs/dacs';
import { bindRequestFeeCeiling, requestFeeCeilingOf, SDK_GAS_OS, signedFeeOs, signedGasAndFeesOs, storageFeeOs } from '../wallet/signed-write-fees.mjs';
import { addressForClaim, verifyDemosSignature } from '../signatures.mjs';
import { storageWriteRpcSigner } from '../devnet-demo/storage-write-recovery.mjs';
import { OPERATOR_CLOSING } from '../devnet-demo/operator-approval.mjs';
import { createEffectHistory, nativeWalletLaneKey } from '../wallet/effect-history.mjs';
import { closeKeyCall } from '../wallet/key-calls.mjs';
import { createWalletLaneView, keyCallLane, walletLane, walletLaneKey } from '../wallet/wallet-lane.mjs';
import { deepFreeze } from '../util/deep-freeze.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal, demosSr2Contradiction, demosSr2LookupCause, isDemosSr2Contradiction, signedCreateMatchesPlan, verifyReceiptWithCause } from './demos-sr2-adapter.mjs';
import { OS_DENOMINATION_REQUIRED, requireOsDenominationActive } from './os-denomination.mjs';
import { BARE_HASH_DOMAIN, signatureDomainFromNetworkInfo, signatureDomainFromSavedRecord } from './transaction-signature-domain.mjs';
import { isDevnetAgreementTransport, isDevnetSettlementTransport, isDevnetDeliveryTransport, DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, DEVNET_SETTLEMENT_KIND, DEVNET_DELIVERY_KIND, DEVNET_DELIVERY_POLICY } from '../wallet/devnet-native-transport.mjs';

export const SR2_WALLET_KIND = 'dacs-storage-anchor-create';
const clone = (v) => structuredClone(v);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const settlementRail = 'demos-native:DEM';
const settlementPhaseIndex = 2;
const exactKeys = (value, keys) => object(value) && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());

function keptSignatureDomain(record) {
  if (!object(record) || !Object.hasOwn(record, 'signatureDomain')) return BARE_HASH_DOMAIN;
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
export const PAID_WRITE_NOT_ISSUED_CODES = Object.freeze(['paid-write-callback-required', 'paid-write-limit-unsupported', 'paid-write-permit-required', 'handoff-not-issued', OS_DENOMINATION_REQUIRED]);

// The wallet answers that mean it refused this write before its key was called. Only they start the proof that frees the wallet; every
// other code, a missing answer and a thrown error leave the handoff issued.
const REFUSED_BEFORE_KEY_CODES = Object.freeze(['write-fee-cap', 'paid_approval_mismatch', 'user_rejected', OS_DENOMINATION_REQUIRED, 'paid_approval_expired', 'paid_approval_height',
  'node_window_unknown', 'paid_approval_stale']);

// The members of a key-call row at each of its stages, as the paid-write approval and a retirement save them.
const KEY_CALL_ROWS = { 'request-taken': ['stage', 'requestHash', 'nonce', 'requestId'], 'key-called': ['stage', 'requestHash', 'requestId', 'hash', 'nonce', 'referenceBlock'], 'key-closed': ['stage', 'requestHash'] };

// The locked CREATE path of each bridge built here, by the bridge object itself. The purchase service takes a first CREATE only
// through this path, so a bridge that would ignore the purchase's claim is never asked. Not reachable from the package's exports.
const createPaths = new WeakMap();
/**
 * Registers `path` as the CREATE path of `bridge` and returns `bridge`. `anchor(input, claim, feeCeilingOs)` calls `claim(create)` under
 * the wallet lock right before it issues, and issues nothing when that throws; without `feeCeilingOs` the limit bound to `input` counts.
 * `observe(planId, input)` only reads that plan's CREATE back.
 */
export const registerCreatePath = (bridge, path) => { createPaths.set(bridge, path); return bridge; };
/** The CREATE path registered for `bridge`, or undefined. */
export const createPathOf = (bridge) => createPaths.get(bridge);

// The seller-side SDK producer for this profile emits one exact pay-dem
// success variant. SettlementEvidence has no artifactType, so its kind is
// carried separately in CREATE metadata. Keep the accepted surface narrower
// than the SDK's forward-readable validator: this bridge binds the seller
// writer, phase, rail, phase index, job, address and original component
// signature, but never rewrites the signed artifact.
function settlementEvidenceMatches(input, value, hash) {
  if (input.artifactKind !== 'SettlementEvidence' || Object.hasOwn(value, 'artifactType') || !isSettlementEvidence(value)
    || !exactKeys(value, ['evidenceVersion', 'jobId', 'phase', 'outcome', 'paymentTxRefs', 'paymentAmount', 'settlementFinality', 'observedAt', 'signature'])
    || value.phase !== 'pay-dem' || value.outcome !== 'success'
    || input.logicalAddress !== paymentEvidenceAddress(value.jobId, settlementRail, settlementPhaseIndex)
    || !Array.isArray(value.paymentTxRefs) || value.paymentTxRefs.length !== 1
    || !exactKeys(value.paymentTxRefs[0], ['kind', 'txHash', 'blockNumber']) || value.paymentTxRefs[0].kind !== 'demos'
    || !/^[0-9a-f]{64}$/.test(value.paymentTxRefs[0].txHash) || !Number.isSafeInteger(value.paymentTxRefs[0].blockNumber) || value.paymentTxRefs[0].blockNumber < 0
    || !exactKeys(value.paymentAmount, ['amount', 'currency']) || value.paymentAmount.currency !== 'DEM'
    || !exactKeys(value.settlementFinality, ['model', 'finalityObservedAt']) || value.settlementFinality.model !== 'bft-final'
    || !Number.isSafeInteger(value.observedAt) || value.observedAt < 0 || value.settlementFinality.finalityObservedAt !== value.observedAt
    || !exactKeys(value.signature, ['algorithm', 'signer', 'value']) || value.signature.algorithm !== 'ed25519' || value.signature.signer !== input.writer) return false;
  const message = Buffer.from(signedBytes(ARTIFACT_SEPARATORS.SettlementEvidence, hash)).toString('utf8');
  return verifyDemosSignature({ address: addressForClaim(input.writer), message, signature: value.signature.value });
}

function deliverableMatches(input, value, hash) {
  const binding=input.deliveryBinding;
  return input.artifactKind==='Deliverable' && !Object.hasOwn(value,'artifactType')
    && exactKeys(value,['reportVersion','kind','jobId','agreementHash','listing','title','settlementId','body'])
    && value.reportVersion==='1' && value.kind==='dacs-chatgpt-plugin/fixture-test-report' && value.jobId===input.jobId
    && /^[0-9a-f]{64}$/.test(value.agreementHash ?? '') && Array.isArray(value.body) && value.body.every((line)=>typeof line==='string')
    && exactKeys(binding,['version','profile','jobId','phase','phaseIndex','listing','agreementHash','fulfilmentId','purchaseAmount','payloadHash'])
    && binding.version==='1' && binding.profile===DEVNET_DELIVERY_POLICY && binding.jobId===value.jobId
    && binding.phase==='deliver-storage-program' && Number.isSafeInteger(binding.phaseIndex) && binding.phaseIndex>=0
    && canonicalize(binding.listing)===canonicalize(value.listing) && binding.agreementHash===value.agreementHash
    && typeof binding.fulfilmentId==='string' && binding.fulfilmentId.length>0 && binding.fulfilmentId.length<=128
    && exactKeys(binding.purchaseAmount,['amount','currency']) && binding.purchaseAmount.currency==='DEM' && typeof binding.purchaseAmount.amount==='string'
    && binding.payloadHash===hash && input.logicalAddress===`dacs4:deliverable:${value.jobId}`;
}

function snapshot(input) {
  const value = JSON.parse(canonicalize(input.artifact));
  const bytes = canonicalize(value);
  if (!object(value) || typeof value.jobId !== 'string' || !value.jobId || (input.jobId !== undefined && input.jobId !== value.jobId)) fail('invalid', 'artifact kind and matching job are required');
  if (Buffer.byteLength(bytes) > 24 * 1024) fail('artifact-bound', 'the unchanged wallet relay supports at most 24 KiB of anchor data');
  if (/[^\x00-\x7f]/.test(bytes)) fail('non-ascii-held', 'the pinned SDK non-ASCII signing-hash mismatch remains held');
  const hash = contentHash(value);
  if (input.receiptContentHash !== undefined && input.receiptContentHash !== hash) fail('hash-profile-held', 'this frozen wallet supports only SDK contentHash signed scope');
  if (Object.hasOwn(value, 'artifactType')) {
    if (input.artifactKind === 'SettlementEvidence') fail('invalid', 'SettlementEvidence kind is out-of-band and must not be injected into its signed artifact');
    if (typeof value.artifactType !== 'string' || !value.artifactType || (input.artifactKind !== undefined && input.artifactKind !== value.artifactType)) fail('invalid', 'artifact kind differs from its declared type');
  } else {
    // No inference/default: these normative documents have no artifactType.
    // The separate discriminator is bound in CREATE metadata, never injected.
    if (input.artifactKind === 'Agreement') {
      if (!isPayeeBoundAgreementDocument(value) || value.derivedFromPattern !== 'fixed-price'
        || input.logicalAddress !== `dacs3:agreement:${value.jobId}`) fail('invalid', 'explicit Agreement kind and exact normative job address are required');
      const buyer = value.parties.find((p) => p.role === 'buyer');
      const seller = value.parties.find((p) => p.role === 'seller');
      if (buyer.primaryClaim !== input.writer || canonicalize(value.terms.rail) !== canonicalize({ railId: settlementRail, railVersion: 1 })
        || value.terms.price.currency !== 'DEM' || canonicalize(value.terms.payoutBindings) !== canonicalize([{ railId: settlementRail, phaseIndex: settlementPhaseIndex, payeeAddress: addressForClaim(seller.primaryClaim) }])) fail('invalid', 'Agreement buyer, DEM rail or payee binding differs from the supported profile');
      const { signatures, ...draft } = value;
      const message = Buffer.from(fixedPriceAgreementSignedBytes(createFixedPriceAgreementSigningPlan(draft))).toString('utf8');
      if (signatures.some((s) => s.algorithm !== 'ed25519' || !verifyDemosSignature({ address: addressForClaim(s.party), message, signature: s.value }))) fail('invalid', 'Agreement signatures do not authorize these exact signed bytes');
    } else if (!settlementEvidenceMatches(input, value, hash) && !deliverableMatches(input,value,hash)) {
      fail('invalid', 'explicit SettlementEvidence/Deliverable kind or bound bytes differ');
    }
  }
  return { logicalAddress: input.logicalAddress, artifact: value, writer: input.writer, receiptContentHash: hash,
    ...(input.artifactKind !== undefined ? { artifactKind: input.artifactKind } : {}),
    ...(input.deliveryBinding !== undefined ? { deliveryBinding:clone(input.deliveryBinding) } : {}) };
}

// Planning, handoff and retirement must all see the same records under the same wallet lock.
function planLane({ network, journal, sourceCapability, retryUnfetched = false }) {
  const adapterPrefix = 'sr2/adapter/';
  const lane = (address) => walletLane({ network, chainIdentity: sourceCapability.pins.chainIdentity, address });
  const laneKey = (address) => walletLaneKey(lane(address));
  async function exactPut(key, record) {
    await journal.put(key, clone(record));
    const retained = await journal.get(key);
    if (!retained || canonicalize(retained) !== canonicalize(record)) fail('journal-error', 'the exact issued stage was not retained');
  }
  const adapterJournal = {
    get: async (id) => clone(await journal.get(adapterPrefix + id)),
    put: async (record) => exactPut(adapterPrefix + record.planId, record),
    records: async () => (await journal.entries()).filter(([key]) => key.startsWith(adapterPrefix)).map(([, value]) => clone(value)),
    withWalletLock: (key, work) => {
      const [, writer] = JSON.parse(key);
      return journal.withWalletLock(laneKey(addressForClaim(writer)), work);
    },
  };
  const requestHash = plan => planRequestHash(network, plan);
  const rowKey = plan => walletLaneKey(keyCallLane({ network, chainIdentity: sourceCapability.pins.chainIdentity, address: plan.owner, nativeAddress: plan.nativeAddress }));
  const closedRow = plan => ({ stage: 'key-closed', requestHash: requestHash(plan) });
  const keyCallRow = {
    // `called` holds for any request. A row that was never called proves something only for the plan whose request hash it carries.
    async read(plan) {
      const row = await journal.get(rowKey(plan)) ?? null;
      if (row === null) return 'none';
      if (!Object.hasOwn(KEY_CALL_ROWS, row.stage) || !exactKeys(row, KEY_CALL_ROWS[row.stage]) || !/^[0-9a-f]{64}$/.test(row.requestHash)) return 'unknown';
      if (row.stage === 'key-called') return 'called';
      if (row.requestHash !== requestHash(plan)) return 'none';
      // A retirement closes this row after recording its proof and before saving the plan, so a stop in between leaves it closed. For the wallet's own session the row
      // stays its proof. For a keyless source the row proves nothing by itself: it counts as none, so the host's record is asked again. With a
      // signed copy in the journal it does not, and the retry is refused.
      if (retryUnfetched && row.stage === 'key-closed') {
        if (typeof sourceCapability.rpc === 'function') return 'closed';
        if (!await signedInJournal(plan)) return 'none';
      }
      return 'never-called';
    },
    // The row of a request the key was not called for, and never will be.
    async isClosed(plan) { return canonicalize(await journal.get(rowKey(plan)) ?? null) === canonicalize(closedRow(plan)); },
    async close(plan) { if (!await keyCallRow.isClosed(plan)) await exactPut(rowKey(plan), closedRow(plan)); },
  };
  const signedInJournal = plan => hasSignedCopy({ journal, sourceCapability }, plan);
  // Only a sending source can use the absence of signed bytes as part of the wallet's own proof.
  const signedInHistory = plan => typeof sourceCapability.rpc !== 'function' || signedInJournal(plan);
  return { lane, laneKey, adapterJournal, exactPut, requestHash, keyCallRow, signedInJournal, signedInHistory };
}

// The one place that builds the call a wallet is given, so a release compares the host's record with exactly what was sent.
const sendRequest = (network, input, kind, handoff) => ({ method: 'sendTransaction', params: [{ kind, profile: DEVNET_AGREEMENT_PROFILE, network, owner: input.writer,
  artifactKind: input.artifactKind ?? input.artifact.artifactType, jobId: input.artifact.jobId, logicalAddress: input.logicalAddress,
  contentHash: handoff.contentHash, envelopeHash: handoff.envelopeHash, transaction: handoff.unsignedTransaction }] });

/** Returns the hash a host saves with a create request: `params[0]` of the `sendTransaction` call, not the whole call, which throws TypeError. */
export function agreementRequestHash(createRequest) {
  if (!object(createRequest) || Object.hasOwn(createRequest, 'method') || Object.hasOwn(createRequest, 'params')) {
    throw new TypeError('agreementRequestHash needs the create request, params[0] of the sendTransaction call');
  }
  return sha256Hex(canonicalize(createRequest));
}
// That hash for the CREATE an issued Agreement `plan` was handed over with.
const planRequestHash = (network, plan) => agreementRequestHash(sendRequest(network, plan, DEVNET_AGREEMENT_KIND,
  { contentHash: plan.hash, envelopeHash: plan.envelopeHash, unsignedTransaction: plan.payload }).params[0]);

/**
 * Returns the retirement result without opening a wallet; throws the adapter or journal error on refusal. `recordNotIssued` gets the request hash
 * for the host's proof, whether the refused call already retired the handoff or the wallet's own records prove it unsigned, and whether the
 * journal and the chain confirmed a fetched one.
 */
export function retireUnsentAgreementCreate({ rpcUrl, network, journal, sourceCapability, readAgreementDelivery }, proof, recordNotIssued) {
  const { laneKey, adapterJournal, requestHash, keyCallRow, signedInJournal, signedInHistory } = planLane({ network, journal, sourceCapability, retryUnfetched: proof.unfetched });
  const adapter = createDemosSr2Adapter({ rpcUrl, journal: adapterJournal, sourceCapability });
  return adapter.retireUnsentPlan({ ...proof, keyCallRow, signedInJournal, signedInHistory, walletRecord: address => journal.get(laneKey(address)), hostRecord: readAgreementDelivery !== undefined,
    recordNotIssued: (plan, refused, confirmed) => recordNotIssued(plan && requestHash(plan), refused, confirmed) });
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

// Each `signed` record of this wallet's lane that is not a transfer, from the wallet journal and then the source's own. The bytes are
// recorded before the node sees them. An unreadable history throws.
async function* signedCreateRecords({ journal, sourceCapability }, address) {
  const lane = nativeWalletLaneKey(sourceCapability.pins, address);
  for (const source of new Set([journal, sourceCapability.journal])) {
    yield* (await createEffectHistory({ journal: source }).readLane({ lane })).filter((record) => record.state === 'signed' && record.kind !== 'native');
  }
}
const signedTransactionOf = (record) => JSON.parse(Buffer.from(record.bytes, 'base64').toString('utf8'));
const namesPlan = ({ content }, plan) => content.to === plan.nativeAddress || content.nonce === plan.nonce || content.data?.[1]?.metadata?.logicalAddress === plan.logicalAddress;
// Whether the dispatch history shows this plan's CREATE, or another one at its nonce, as signed. Unreadable bytes count as signed; an
// unreadable history throws.
async function hasSignedCopy(config, plan) {
  for await (const record of signedCreateRecords(config, plan.owner)) {
    try { if (namesPlan(signedTransactionOf(record), plan)) return true; } catch { return true; }
  }
  return false;
}

// Whether signed content makes exactly the edits of its plan (the storage fee, the program, gas and one nonce) and its gas and fees stay
// within the limit it was claimed under. The wallet checks the same before it signs.
function signedCreateChargeMatches({ gcr_edits: edits, transaction_fee: fee }, { owner: account, nativeAddress: target, payload }, feeCeilingOs) {
  const create = payload.content.data[1], fees = signedGasAndFeesOs(fee), edit = (type, members) => ({ type, isRollback: false, txhash: '', ...members });
  const expected = [edit('balance', { operation: 'remove', account, amount: String(storageFeeOs(create.data)) }),
    edit('storageProgram', { target, context: { operation: 'CREATE_STORAGE_PROGRAM', sender: account, data: { variables: create, metadata: create.metadata } } }),
    edit('balance', { operation: 'remove', account, amount: String(SDK_GAS_OS) }), edit('nonce', { operation: 'add', account, amount: 1 })];
  return canonicalize(edits.map((item) => (item?.type === 'balance' ? { ...item, amount: signedFeeOs(item.amount) } : item))) === canonicalize(expected)
    && typeof feeCeilingOs === 'string' && fees !== null && fees <= BigInt(feeCeilingOs);
}

// Keep the evidence private to this read. The passive protocol answer contains only the hash and nonce.
const claimedCreates = new WeakMap();

async function retainedCreate({ rpcUrl, network, journal, sourceCapability }, intent, claim) {
  const expected = snapshot(intent), { adapterJournal } = planLane({ network, journal, sourceCapability });
  const plan = await createDemosSr2Adapter({ rpcUrl, journal: adapterJournal, sourceCapability }).retainedPlan(claim.planId, expected) && await adapterJournal.get(claim.planId);
  if (!plan || !['handoff-issued', 'authorization-issued', 'verified'].includes(plan.stage) || plan.nonce !== claim.nonce || plan.nativeAddress !== claim.nativeAddress
    || planRequestHash(network, plan) !== claim.requestHash) return null;
  // Several passes over the same bytes are one artifact. Another one for this plan, or a record that cannot be decoded, settles nothing.
  const artifacts = new Map();
  for await (const record of signedCreateRecords({ journal, sourceCapability }, plan.owner)) {
    const signed = signedTransactionOf(record);
    if (!namesPlan(signed, plan)) continue;
    if (sha256Hex(Buffer.from(record.bytes, 'base64')) !== record.artifactHash || record.pinVersion !== sourceCapability.pins.pinVersion
      || !signedCreateMatchesPlan(signed.content, plan) || !signedCreateChargeMatches(signed.content, plan, claim.feeCeilingOs)) return null;
    artifacts.set(record.artifactHash, signed);
  }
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
  const retained = await retainedCreate({ rpcUrl, network, journal, sourceCapability }, intent, claim);
  if (!retained) return null;
  const { plan, signedProjection } = retained;
  const reader = createDemosSr2Adapter({ rpcUrl, sourceCapability, signal, now,
    journal: { ...createInMemoryDemosSr2Journal([plan]), put: async () => { throw new Error('the claimed CREATE reader is read-only'); } } });
  const { status, receipt } = await reader.read(plan.logicalAddress, { expectedWriter: plan.writer, expectedArtifactKind: 'Agreement', signedProjection });
  if (status !== 'present') return null;
  const found = { txHash: receipt.transactionRef.value, nonce: plan.nonce };
  claimedCreates.set(found, { ...retained, receipt });
  return found;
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

/** Finish a proven Agreement under its wallet lock using only the signed bytes in dispatch history. */
export async function settleClaimedAgreementCreate(config, intent, claim, { found, signal, now, check }) {
  const { network, journal, rpcUrl, sourceCapability } = config;
  const { plan, signedProjection, receipt } = claimedCreates.get(found);
  const { lane: laneFor, adapterJournal, exactPut } = planLane(config);
  const expectedLane = laneFor(plan.owner), key = walletLaneKey(expectedLane), hash = signedProjection.hash;
  return journal.withWalletLock(key, async () => {
    const retained = await retainedCreate(config, intent, claim);
    if (!retained || plan.planId !== claim.planId || canonicalize(retained.plan) !== canonicalize(plan)
      || JSON.stringify(retained.signedProjection) !== JSON.stringify(signedProjection)
      || (plan.stage === 'verified' && (plan.transactionHash !== hash || JSON.stringify(plan.authorizedTransaction) !== JSON.stringify(signedProjection)))) fail('journal-error', 'the claimed CREATE changed during readback');
    const lane = await journal.get(key);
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
    const staged = createInMemoryDemosSr2Journal([plan]);
    const adapter = createDemosSr2Adapter({ rpcUrl, sourceCapability, signal, now, journal: staged });
    await adapter.adoptWalletAuthorization({ planId: plan.planId, walletRecord: record, domain: keptSignatureDomain(record) });
    const adopted = staged.get(plan.planId);
    const anchorReceipt = await adapter.write({ ...intent, transactionHash: hash });
    const accepted = record.stage === 'broadcast-accepted' && !Object.hasOwn(record, 'lane')
      ? { ...record, lane: expectedLane }
      : { ...record, lane: expectedLane, stage: 'broadcast-accepted', anchorReceipt, observation: 'native-read-visible' };
    check();
    await readBackSource(sourceCapability, plan.owner, hash, 'Agreement');
    check();
    if (restore) await exactPut(key, record);
    for (const saved of [adopted, staged.get(plan.planId)]) {
      check();
      await adapterJournal.put(saved);
    }
    check();
    await exactPut(key, accepted);
    return anchorReceipt;
  });
}

/** The Agreement plans of `writer` that are still prepared in the wallet journal. */
export function preparedAgreementPlans({ rpcUrl, network, journal, sourceCapability }, writer) {
  const { adapterJournal } = planLane({ network, journal, sourceCapability });
  return createDemosSr2Adapter({ rpcUrl, journal: adapterJournal, sourceCapability }).preparedPlans(writer);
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
export function createDemosSr2WalletBridge({ rpcUrl, network, journal, walletFactory, obtainPaidWritePermit, sourceCapability = null, signer, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
  if (!isDevnetAgreementTransport(sourceCapability)) fail('profile-held','an opaque source Agreement capability is required');
  const profile = DEVNET_AGREEMENT_PROFILE;
  const mode = 'explicit-pinned-transport-single-node';
  const kindFor = (input) => input.artifactKind === 'SettlementEvidence' ? DEVNET_SETTLEMENT_KIND : input.artifactKind === 'Deliverable' ? DEVNET_DELIVERY_KIND : DEVNET_AGREEMENT_KIND;
  const visible = 'native-read-visible';
  if (!journal || ['get', 'put', 'entries', 'withWalletLock'].some((k) => typeof journal[k] !== 'function')) fail('journal-required', 'an explicit shared atomic journal is required');
  if (typeof walletFactory !== 'function') fail('wallet-required', 'an explicit packaged-wallet factory is required');
  if (typeof network !== 'string' || !/^[a-z0-9._-]{1,64}$/.test(network)) fail('invalid', 'an explicit fixture network label is required');
  if (obtainPaidWritePermit !== undefined && typeof obtainPaidWritePermit !== 'function') fail('invalid', 'obtainPaidWritePermit must be a function when it is given');
  const { laneKey, adapterJournal, exactPut, keyCallRow, signedInHistory } = planLane({ network, journal, sourceCapability });
  // The limited CREATEs the wallet is asked for now, by logical address. A wallet saves its signed CREATE in this journal
  // before it sends it, so one above its limit is refused here, whatever the wallet says about keeping the limit.
  const limitedCreates = new Map();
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
    return result(status, { code: error?.code ?? 'observation-error', ...(plan ? { plan, projectionAttribution: 'retained-wallet-plan' } : {}), ...(cause === undefined ? {} : { cause }) });
  }

  // the source change: with no plan retained (the first anchor, or recovery after the
  // adapter's plan is lost), planWrite reads the logical address. Its `invalid`
  // and a failed source read follow the readback rule above: rejected only for
  // a marked contradiction, otherwise indeterminate. Its other refusals still
  // throw to the caller.
  async function planned(input) {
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

  // The host approves a read-only preview while the plan is still prepared, so a refusal burns nothing. The handoff is
  // issued only after that, and the previewed object is sent only when the issued handoff yields the same request.
  async function sendWithPermit(input, kind, target, feeCeilingOs, claim) {
    const request = deepFreeze(limitedRequest(input, kind, await adapter.previewStorageAnchorHandoff(target), feeCeilingOs));
    const permit = await permitFor(request, feeCeilingOs);
    const assertApproved = (handoff) => { if (canonicalize(sendRequest(network, input, kind, handoff)) !== canonicalize(request)) fail('paid-write-request-changed', 'the issued handoff differs from the request the host approved'); };
    const handoff = await adapter.takeStorageAnchorHandoff(target, claim && ((candidate) => { assertApproved(candidate); claim(createIdentity(request, candidate)); }));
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
    return { planId, nonce, nativeAddress, requestHash: agreementRequestHash(create), ...(feeCeilingOs === undefined ? {} : { feeCeilingOs }),
      scope: { jobId: create.jobId, writer: create.owner, logicalAddress: create.logicalAddress, agreementHash: create.contentHash, envelopeHash: create.envelopeHash, network, chainIdentity } };
  }

  // `claim`, given only through the registered CREATE path, is the caller's one-use decision under the wallet lock.
  async function anchor(raw, givenCeilingOs, claim) {
    // A host bridge that passes on only the input still carries the limit bound to it.
    const feeCeilingOs = givenCeilingOs ?? requestFeeCeilingOf(raw);
    const input = snapshot(raw);
    const kind=kindFor(input);
    const address = owner(input);
    const { plan, refused } = await planned(input);
    if (refused) return refused;
    if (plan.stage !== 'prepared') {
      // A retry only reconciles the retained record. It does not call request.
      try { return await finish(input, plan, address); } catch (error) { return observationError(error, plan); }
    }
    const target = { planId: plan.planId, walletAddress: address, network };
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
      if (obtainPaidWritePermit) ({ handoff, permit, answer } = await sendWithPermit(input, kind, target, feeCeilingOs, claim));
      else {
        const requestOf = (issued) => limitedRequest(input, kind, issued, feeCeilingOs);
        handoff = await adapter.takeStorageAnchorHandoff(target, claim && ((candidate) => claim(createIdentity(requestOf(candidate), candidate))));
        const request = requestOf(handoff);
        answer = feeCeilingOs === undefined ? await wallet.request(request) : await wallet.request(request, { feeCeilingOs });
      }
    } catch (error) { if (!limited.refused) throw error; } finally { limitedCreates.delete(input.logicalAddress); }
    // Refused at the save: the CREATE is signed and the node has seen it, so the handoff stays issued.
    if (limited.refused) return result('rejected', { plan: handoff ?? plan, code: 'write-fee-cap' });
    if (!answer?.success) {
      if (input.artifactKind === 'Agreement' && REFUSED_BEFORE_KEY_CODES.includes(answer?.error?.code)) handoff = await retireRefused(input, handoff, permit);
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
    const input = snapshot(raw);
    const address = owner(input);
    const { plan, refused } = await planned(input);
    if (refused) return refused;
    if (plan.stage === 'prepared') fail('handoff-not-issued', 'no wallet handoff was issued for this plan, and resume cannot issue one');
    try { return await finish(input, plan, address); } catch (error) { return observationError(error, plan); }
  }

  // The adapter holds this wallet's lane lock (the same key the wallet journal
  // uses), so the lane is read here without re-entering it: any signed record
  // naming this plan's address or nonce keeps the handoff fenced. The key is
  // closed first, so no permit of `holder`'s session signs behind these reads.
  async function retireHandoff(input, holder, refusedInCall) {
    const address = owner(input);
    return adapter.retireDeniedHandoff({ logicalAddress: input.logicalAddress, writer: input.writer, walletAddress: address, refusedInCall, ...(input.artifactKind === 'Agreement' ? { keyCallRow } : {}),
      provesUnsigned: async (plan) => {
        if (holder !== undefined && !closeKeyCall(holder, plan.nativeAddress)) return false;
        const record = await journal.get(laneKey(address));
        if (record && (record.approved?.logicalAddress === plan.logicalAddress || record.nonce === plan.nonce
          || record.signedTransaction?.content?.nonce === plan.nonce)) return false;
        return !await signedInHistory(plan);
      } });
  }

  // Reads a claimed CREATE back from its retained plan alone: it never plans, asks the wallet or sends. A plan that is missing,
  // changed or not issued is indeterminate. `neverSigned` is the wallet's own proof: its row for this request is closed and no signed copy exists.
  async function observe(planId, raw) {
    const input = snapshot(raw), plan = await adapter.retainedPlan(planId, input);
    if (!plan || plan.stage === 'prepared') return result('indeterminate', { code: 'handoff-not-issued' });
    try { return await finish(input, plan, addressForClaim(input.writer)); } catch (error) {
      const saved = await adapterJournal.get(planId), neverSigned = await keyCallRow.isClosed(saved) && !await signedInHistory(saved);
      return { ...observationError(error, plan), ...(neverSigned ? { neverSigned } : {}) };
    }
  }

  // Only for an explicit wallet denial already recorded by the caller.
  const retireDenied = async (raw) => retireHandoff(snapshot(raw), wallet.authorizePaidWrite, false);

  // Frees the wallet in the call that saw the refusal. Without the whole proof the handoff stays issued, and the refusal is the answer.
  async function retireRefused(input, handoff, permit) {
    try { return { ...handoff, ...await retireHandoff(input, permit ?? wallet.authorizePaidWrite, true) }; } catch { return handoff; }
  }

  return registerCreatePath({ wallet, evidenceMode: mode, keepsFeeLimit, anchor: (raw, feeCeilingOs) => anchor(raw, feeCeilingOs), resume, retireDenied,
    read: (logicalAddress, options) => adapter.read(logicalAddress, options),
    verifyReceipt: (input) => adapter.verifyReceipt(input) }, { anchor: (raw, claim, feeCeilingOs) => anchor(raw, feeCeilingOs, claim), observe });
}
