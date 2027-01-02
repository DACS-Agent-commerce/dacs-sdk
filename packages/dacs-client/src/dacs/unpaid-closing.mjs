import { signedBuyerCreate } from '../wallet/buyer-record-create.mjs';
import { provenEnd, validClosing } from '../wallet/native-dispatch-history.mjs';
import { endedCall, savedForks } from '../wallet/create-end.mjs';
import { isDacs5SessionTransitionAllowed } from '@kynesyslabs/dacs';
import { isTp1WireProfile, TP1_BASE_REVISION, TP1_PROFILE_ID } from '@kynesyslabs/dacs/wire';
import { STORAGE_WRITE_SUBMISSION_PROFILE, storageWriteAccountNonce } from '../devnet-demo/storage-write-recovery.mjs';
import { OperationError } from '../client-errors.mjs';
import { verifyDemosSignature } from '../signatures.mjs';
import { sha256Hex } from '../util/ids.mjs';
import { activeRig, networkIdentityRecord, selectedNodeEndpoint } from '../util/network-selection.mjs';
import { isNativeWalletLaneKey, nativeWalletLaneKey } from '../wallet/effect-history.mjs';
import { hasKeys } from '../wallet/payload-helpers.mjs';
import { FEE_MEMBERS, signedFeeOs, signedFeesOs } from '../wallet/signed-write-fees.mjs';
import { isRecord } from './chain.mjs';
import { bindingId, DEMOS_NETWORK_BINDING_VERSION } from './network-binding.mjs';
import { PURCHASE_TERMINAL_STATUSES as ENDED_STATUSES } from './purchase-completion.mjs';
import { domainReaders, journalDomains, noteDomain } from '../wallet/journal-identity.mjs';
import { signatureDomainPrefix } from './transaction-signature-domain.mjs';

export { ENDED_STATUSES };
export const NO_PAYMENT_REQUEST = 'no payment request yet';
export const HANDED_TO_WALLET = 'handed to the wallet';
const CLOSABLE_STATUSES = new Set(['agreement_pending', 'awaiting_approval', 'approved']);

export const CLOSING_REASONS = Object.freeze({
  'check-failed': Object.freeze({
    session: 'vet-failed',
    reason: 'closed by us, reason: the check failed',
    text: 'The seller did not pass your check, so this purchase was closed. Nothing was paid.',
  }),
  'check-interrupted': Object.freeze({
    session: 'aborted-by-self',
    reason: 'withdrawn by us, reason: the check was interrupted',
    text: 'The check stopped before it was finished, so this purchase was closed. Nothing was paid.',
  }),
  'admission-ended': Object.freeze({
    session: 'aborted-by-self',
    reason: 'withdrawn by us, reason: the seller is no longer on our own list',
    text: 'This seller is no longer on your own list, so this purchase was closed. Nothing was paid.',
  }),
  'credential-ended': Object.freeze({
    session: 'aborted-by-self',
    reason: 'withdrawn by us, reason: the time limit of a required check ran out',
    text: 'The time limit of a check that you require ran out, so this purchase was closed. Nothing was paid. A new purchase checks again.',
  }),
  'check-unclear': Object.freeze({
    session: 'vet-failed',
    reason: 'closed by us, reason: something we require could not be checked',
    text: 'Something you require could not be checked, so this purchase was closed. This says nothing against the seller. Nothing was paid.',
  }),
  'seller-check-unclear': Object.freeze({
    session: 'vet-failed',
    reason: 'closed by us, reason: the seller could not check something it requires',
    text: 'The seller could not check something it requires of you, so this purchase was closed. This says nothing against you. Nothing was paid.',
  }),
  'record-missing': Object.freeze({
    session: 'aborted-by-self',
    reason: 'withdrawn by us, reason: our record of the check is missing or was changed',
    text: 'Our record of the check is missing or was changed, so this purchase was closed. Nothing was paid.',
  }),
  'records-undecided': Object.freeze({
    session: 'aborted-by-self',
    reason: 'withdrawn by us, reason: undecided records',
    text: 'The evaluator signed two different results, so this purchase was closed. Nothing was paid.',
  }),
  'answer-refused': Object.freeze({
    session: 'vet-failed',
    reason: 'closed by us, reason: the identity answer was refused',
    text: "The seller's identity answer was refused, so this purchase was closed. Nothing was paid.",
  }),
  'seller-check-failed': Object.freeze({
    session: 'vet-failed',
    reason: "closed by us, reason: the seller's check failed",
    text: "You did not pass the seller's check, so this purchase was closed. Nothing was paid.",
  }),
  'program-updated': Object.freeze({
    session: 'aborted-by-self',
    reason: 'withdrawn by us, reason: the program was updated before the purchase was paid',
    text: 'This program was updated before the purchase was paid, so this purchase was closed. Nothing was paid.',
  }),
});

const text = value => typeof value === 'string' && value.length > 0;
const unknownWallet = () => ({ signed: 'unknown', claim: 'unknown' });
const fact = value => value === 'none' || value === 'present' ? value : 'unknown';

const activeStages = new Set(['pending', 'broadcast-started', 'broadcast-answered', 'broadcast-accepted']);
const issued = ['stage', 'signedTransaction', 'hash', 'nonce', 'networkBinding'];
const stages = new Map([
  ...Array.from(activeStages, stage => [stage, { fields: issued, signed: () => 'present' }]),
  ['observed', { fields: [...issued, 'receipt'], signed: () => 'none' }],
  ['failed', { fields: [...issued, 'failure'], signed: failure => failure.withheld ? 'present' : 'none' }],
]);
const storageFields = new Set(['storageWriteGas', 'storageWriteReferenceBlock', 'storageWriteTries',
  'storageWriteResends', 'storageWriteSubmission', 'storageWriteSubmissionProfile']);
const whole = value => Number.isSafeInteger(value) && value >= 0;
const hashText = value => text(value) && /^[0-9a-f]{64}$/.test(value);

const nativeClosingFields = new Set(['block', 'build', 'stage', 'failure', 'head', 'forks']);
function consistentNativeReleaseFailure(failure, nonce) {
  return hasKeys(failure, ['blockNumber', 'blockHash', 'nonceFence', 'usedByFailure'])
    && whole(failure.blockNumber) && hashText(failure.blockHash)
    && whole(failure.nonceFence) && failure.nonceFence + 1 === nonce
    && typeof failure.usedByFailure === 'boolean';
}

// `head` is the first confirmed head of a payment whose confirmation was never answered. Its window closes at or above that head. The block
// of the payment's own failure can be lower.
function consistentNativeClosing(closing, nonce, ownFailure = false) {
  if (!isRecord(closing) || !validClosing(closing) || Object.keys(closing).some(key => !nativeClosingFields.has(key))) return false;
  if (Object.hasOwn(closing, 'forks') && !savedForks(closing)) return false;
  if (Object.hasOwn(closing, 'stage') && !activeStages.has(closing.stage)) return false;
  if (Object.hasOwn(closing, 'failure') && !consistentNativeReleaseFailure(closing.failure, nonce)) return false;
  if (Object.hasOwn(closing, 'head') && (!whole(closing.head) || Object.hasOwn(closing, 'stage')
    || !(ownFailure || closing.block === null || closing.block.number >= closing.head))) return false;
  return true;
}

// The form the transport saves once a payment's own exact transaction is proven failed in a final block: the failure and the closing name
// that one block, read on a known node build. The end of a window, a used number or any other closing is not this proof.
function failedInFinalBlock(record) {
  const { closing, failure, networkBinding, nonce, signedTransaction } = record;
  return signedTransaction.content.type === 'native' && isRecord(networkBinding) && isRecord(closing)
    && (hasKeys(closing, ['block', 'build', 'forks']) || hasKeys(closing, ['block', 'build', 'forks', 'stage']) || hasKeys(closing, ['block', 'build', 'forks', 'head']))
    && consistentNativeReleaseFailure(failure, nonce) && provenEnd(record, signedTransaction, networkBinding, nonce);
}

function consistentFailure({ stage, failure, hash }, type, lateInclusion = false) {
  if (stage !== 'failed' || !isRecord(failure)) return false;
  const size = Object.keys(failure).length;
  if (Object.hasOwn(failure, 'withheld')) return size === 1 && failure.withheld === true;
  if (lateInclusion && type === 'native') {
    if (Object.hasOwn(failure, 'unsent')) return size === 1 && failure.unsent === true;
    if (Object.hasOwn(failure, 'blockHash')) {
      return hasKeys(failure, ['blockNumber', 'blockHash', 'nonceFence', 'usedByFailure'])
        && whole(failure.blockNumber) && hashText(failure.blockHash)
        && whole(failure.nonceFence) && typeof failure.usedByFailure === 'boolean';
    }
  }
  if (size !== 2 || !whole(failure.blockNumber)) return false;
  if (Object.hasOwn(failure, 'nonceFence')) return type === 'native' && whole(failure.nonceFence);
  return hashText(failure.supersededByHash) && failure.supersededByHash !== hash;
}

function consistentStorage(record) {
  const { storageWriteReferenceBlock: block, storageWriteTries: tries, storageWriteSubmission: submission } = record;
  if ((record.storageWriteGas !== null && !isRecord(record.storageWriteGas)) || (block !== null && !whole(block))) return false;
  const { storageWriteGas: gas, storageWriteResends: resends, signedTransaction: { content } } = record, op = content.data[1];
  const payment = op.metadata?.artifactKind === 'SettlementEvidence' && op.data?.phase === 'pay-dem';
  const own = !!op.metadata?.artifactBinding?.authority && !payment;
  if (own !== Object.hasOwn(record, 'storageWriteTries') || (record.failure?.supersededByHash && !own) || (record.stage === 'pending' && submission)) return false;
  if (resends !== undefined && !(resends > 0 && (own ? resends <= tries?.count : payment && resends === 1 && record.stage !== 'broadcast-answered' && submission))) return false;
  if (gas !== null && !(hasKeys(gas, ['fees']) && hasKeys(gas.fees, FEE_MEMBERS)
    && FEE_MEMBERS.every(k => gas.fees[k] === signedFeeOs(content.transaction_fee[k])))) return false;
  if (content.reference_block !== undefined && content.reference_block !== block) return false;
  if (Object.hasOwn(record, 'storageWriteTries')
    && (!isRecord(tries) || Object.keys(tries).length !== 2 || !whole(tries.count) || !whole(tries.lastAt))) return false;
  if (Object.hasOwn(record, 'storageWriteResends') && !whole(record.storageWriteResends)) return false;
  if (!Object.hasOwn(record, 'storageWriteSubmission')) return !Object.hasOwn(record, 'storageWriteSubmissionProfile')
    && record.stage !== 'broadcast-accepted' && record.stage !== 'broadcast-answered';
  return record.storageWriteSubmissionProfile === STORAGE_WRITE_SUBMISSION_PROFILE
    && ['accepted', 'refused-not-validator', 'unknown'].includes(submission)
    && (record.stage !== 'broadcast-accepted' || submission === 'accepted')
    && (record.stage !== 'broadcast-answered' || submission !== 'accepted')
    && record.stage !== 'broadcast-started' && !record.failure?.withheld;
}

function validRecordedEndpoint(endpoint) {
  if (!text(endpoint)) return false;
  try {
    const url = new URL(endpoint);
    return (url.protocol === 'https:' || url.protocol === 'http:') && endpoint === `${url.origin}/`;
  } catch { return false; }
}

function consistentBinding(b, allowRotatedEndpoint = false) {
  const s = b?.source;
  return hasKeys(b, ['bindingVersion', 'bindingId', 'network', 'chainIdentity', 'pinVersion', 'endpoint', 'transportAuthority',
    'connectionId', 'source', 'observedAt', 'expiresAt']) && b.bindingVersion === DEMOS_NETWORK_BINDING_VERSION && b.bindingId === bindingId(b)
    && [b.network, b.pinVersion, b.transportAuthority, b.connectionId].every(v => text(v) && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(v))
    && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(b.network) && b.observedAt > 0
    && (allowRotatedEndpoint ? validRecordedEndpoint(b.endpoint) : selectedNodeEndpoint(b.endpoint, b) !== null)
    && hashText(b.chainIdentity) && whole(b.observedAt) && whole(b.expiresAt) && b.expiresAt > b.observedAt && b.expiresAt - b.observedAt <= 60000
    && hasKeys(s, ['kind', 'blockNumber', 'blockHash', 'fallbackDocumentation']) && hashText(s.blockHash)
    && (s.fallbackDocumentation === null || (text(s.fallbackDocumentation) && s.fallbackDocumentation.trim() && s.fallbackDocumentation.length <= 512))
    && (s.kind === 'confirmed-block-one-predecessor' ? s.blockNumber === 1 && text(s.fallbackDocumentation)
      : s.blockNumber === 0 && s.blockHash === b.chainIdentity && (s.kind === 'block-zero-hash' ? s.fallbackDocumentation === null
        : s.kind === 'stabilised-genesis' && text(s.fallbackDocumentation)));
}

export function signedBySender(record, address, signature, rig = activeRig(), domains = new Map()) {
  const tagged = Object.hasOwn(record, 'signatureChainId');
  if (tagged && !whole(record.signatureChainId)) return false;
  const chainId = tagged ? record.signatureChainId : rig?.signatureChainId;
  if (rig && (!whole(chainId) || chainId !== rig.signatureChainId || record.networkBinding.chainIdentity !== rig.record.chainIdentity)) return false;
  if (Object.is(chainId, -0) || (rig && domains.has(rig.record.chainIdentity) && domains.get(rig.record.chainIdentity) !== chainId)) return false;
  const message = chainId === undefined ? record.hash : signatureDomainPrefix(chainId) + record.hash;
  if (!tagged && verifyDemosSignature({ address, message: record.hash, signature }) === true) return !rig;
  if (tagged || rig) return verifyDemosSignature({ address, message, signature }) === true;
  const id = domains.get(record.networkBinding.chainIdentity);
  return whole(id) && !Object.is(id, -0) && verifyDemosSignature({ address, message: signatureDomainPrefix(id) + record.hash, signature }) === true;
}

// A closing mark can survive a restart in the middle of the proof. Recognize
// only this storage operation. It says nothing about a native payment or about
// whether the CREATE may still run.
function buyerClosing(record, content) {
  const { closing, failure, stage } = record;
  if (!signedBuyerCreate(content)
    || !isRecord(closing) || !validClosing(closing)
    || !(closing.block === null ? hasKeys(closing, ['block'])
      : (hasKeys(closing, ['block', 'build']) || (hasKeys(closing, ['block', 'build', 'forks']) && savedForks(closing))) && hasKeys(closing.block, ['number', 'hash']))) return false;
  if (stage !== 'failed') return activeStages.has(stage);
  if (failure?.unsent === true) return hasKeys(failure, ['unsent']);
  return hasKeys(failure, ['blockNumber', 'nonceFence']) && failure.nonceFence === record.nonce - 1
    && endedCall({ hash: record.hash, nonce: record.nonce }, record, record.networkBinding);
}

function consistentTransfer(key, record, content, lateInclusion = false, allowRotatedEndpoint = false) {
  const { stage, signedTransaction, hash, nonce, networkBinding, receipt } = record;
  const storage = content.type === 'storageProgram';
  const transferFields = new Set(stages.get(stage).fields);
  transferFields.add('signatureChainId');
  const closing = storage && Object.hasOwn(record, 'closing') && buyerClosing(record, content);
  if (closing) transferFields.add('closing');
  const allowNativeClosing = !storage && (lateInclusion || stage === 'observed');
  if (allowNativeClosing) {
    transferFields.add('closing');
    transferFields.add('storageWriteReferenceBlock');
  }
  if (Object.keys(record).some(field => !transferFields.has(field) && !(storage && storageFields.has(field)))) return false;
  if (allowNativeClosing) {
    if (Object.hasOwn(record, 'closing') && !consistentNativeClosing(record.closing, nonce, failedInFinalBlock(record))) return false;
    if (Object.hasOwn(record, 'storageWriteReferenceBlock')
      && record.storageWriteReferenceBlock !== null && !whole(record.storageWriteReferenceBlock)) return false;
  }
  if (!closing && Object.hasOwn(record, 'failure') && !consistentFailure(record, content.type, lateInclusion)) return false;
  const { signature } = signedTransaction;
  const { data, from, to, amount, transaction_fee: fee } = content;
  const names = ['type', 'from', 'to', 'amount', 'data', 'nonce', 'timestamp', 'transaction_fee', 'from_ed25519_address', 'gcr_edits'];
  if (storage) names.push('network', 'chainIdentity');
  if (whole(content.reference_block)) names.push('reference_block');
  if (!hasKeys(signedTransaction, ['hash', 'content', 'signature', 'status', 'blockNumber']) || signedTransaction.status !== '' || signedTransaction.blockNumber !== null
    || !hasKeys(signature, ['type', 'data']) || signature.type !== 'ed25519' || !text(signature.data) || !/^(?:0x)?[0-9a-f]{128}$/i.test(signature.data)
    || !hasKeys(content, names) || sha256Hex(JSON.stringify(content)) !== hash || !consistentBinding(networkBinding, allowRotatedEndpoint)
    || !/^0x[0-9a-f]{64}$/.test(from) || content.from_ed25519_address !== from || !whole(content.timestamp)
    || !hasKeys(fee, ['network_fee', 'rpc_fee', 'additional_fee', 'rpc_address']) || fee.rpc_address !== null || signedFeesOs(fee) === null
    || !Array.isArray(content.gcr_edits) || content.gcr_edits.length !== 4 || !content.gcr_edits.every(edit => isRecord(edit) && Object.keys(edit).length)
    || !Array.isArray(data) || data.length !== 2 || data[0] !== content.type || !isRecord(data[1]) || !text(to)) return false;
  const op = data[1];
  if (storage ? op.operation !== 'CREATE_STORAGE_PROGRAM' || op.storageAddress !== to || signedFeeOs(amount) !== '0'
    || !hasKeys(op, ['operation', 'storageAddress', 'programName', 'encoding', 'data', 'metadata', 'acl', 'salt', 'storageLocation'])
    || op.salt !== '' || op.encoding !== 'json' || !hasKeys(op.acl, ['mode']) || op.acl.mode !== 'public' || op.storageLocation !== 'onchain'
    || content.network !== networkBinding.network || content.chainIdentity !== networkBinding.chainIdentity
    || op.metadata?.networkBinding?.bindingId !== networkBinding.bindingId || bindingId(op.metadata.networkBinding) !== networkBinding.bindingId
    : !/^0x[0-9a-f]{64}$/.test(to) || !hasKeys(op, ['nativeOperation', 'args']) || op.nativeOperation !== 'send'
      || !Array.isArray(op.args) || op.args.length !== 2 || op.args[0] !== to || op.args[1] !== amount || !(BigInt(signedFeeOs(amount) ?? 0) > 0n)) return false;
  if (!hashText(hash) || signedTransaction.hash !== hash || content.nonce !== nonce
    || (storage ? storageWriteAccountNonce(nonce) === null || !consistentStorage(record) : !whole(nonce))
    || !text(networkBinding?.network) || !text(networkBinding.chainIdentity)
    || key !== (isNativeWalletLaneKey(key) ? nativeWalletLaneKey(networkBinding, content.from) : `devnet/native-transfer/${hash}`)) return false;
  if (stage === 'failed') return record.failure.nonceFence === undefined || record.failure.nonceFence + 1 === nonce;
  if (stage !== 'observed') return true;
  return hasKeys(receipt, ['hash', 'nonce', 'blockNumber', 'blockHash', 'attribution', 'finality', 'commitmentOnChain', 'payer', 'payee', 'amount', 'network', 'chainIdentity'])
    && receipt.hash === hash && receipt.nonce === nonce && whole(receipt.blockNumber)
    && (receipt.blockHash === null || hashText(receipt.blockHash))
    && receipt.attribution === 'tuple-only' && receipt.finality === 'not-established' && receipt.commitmentOnChain === false
    && receipt.payer === content.from && receipt.payee === content.to && receipt.amount === content.amount
    && receipt.network === networkBinding.network && receipt.chainIdentity === networkBinding.chainIdentity;
}

export function matchesNativePayment(record, { hash, payer, nonce, network, chainIdentity }, journal, options = {}) {
  const content = record?.signedTransaction?.content;
  return content?.type === 'native' && content.from === payer && record.hash === hash && record.nonce === nonce
    && record.networkBinding?.network === network && record.networkBinding?.chainIdentity === chainIdentity
    && signedFact(`devnet/native-transfer/${hash}`, record, payer, activeRig(), new Map(journalDomains.get(journal)), true, options.allowRotatedEndpoint === true) !== 'unknown';
}

function signedFact(key, record, wallet, rig, domains, lateInclusion = false, allowRotatedEndpoint = false) {
  const content = record?.signedTransaction?.content;
  const rule = stages.get(record?.stage);
  if (!isRecord(record) || !isRecord(record.signedTransaction) || !isRecord(content)
    || !text(content.from) || content.from.trim() !== content.from || !['native', 'storageProgram'].includes(content.type)
    || !rule || !rule.fields.every(field => Object.hasOwn(record, field))
    || !consistentTransfer(key, record, content, lateInclusion || failedInFinalBlock(record), allowRotatedEndpoint)) return 'unknown';
  if (!signedBySender(record, content.from, record.signedTransaction.signature.data, rig, domains)) return 'unknown';
  if (Object.hasOwn(record, 'signatureChainId')) noteDomain(domains, record.networkBinding.chainIdentity, record.signatureChainId);
  return content.type === 'storageProgram' || content.from !== wallet ? 'none' : rule.signed(record.failure);
}

function factsFromJournalEntries(entries, { wallet, claimsKey, now, isResolved }, journal) {
  if (!Array.isArray(entries) || !text(wallet) || !text(claimsKey)) return unknownWallet();
  let signed = 'none', claim = Number.isSafeInteger(now) ? 'none' : 'unknown';
  const rig = activeRig(), domains = new Map(journalDomains.get(journal));
  const tagged = pair => Object.hasOwn(pair?.[1] ?? {}, 'signatureChainId');
  for (const pair of entries.toSorted((a, b) => tagged(b) - tagged(a))) {
    if (!Array.isArray(pair) || pair.length !== 2 || !text(pair[0])) return unknownWallet();
    const [key, record] = pair;
    if (key.startsWith('devnet/native-transfer/') || key.startsWith('devnet/native-wallet/')) {
      const reading = signedFact(key, record, wallet, rig, domains);
      if (reading === 'present' && isResolved?.(record)) continue;
      // Phase 0 keeps a prior failure on an observed native payment. A later
      // purchase needs both a valid observation and that order's settlement.
      if (reading === 'unknown' && isResolved && record?.stage === 'observed'
        && record.signedTransaction?.content?.type === 'native' && record.signedTransaction.content.from === wallet
        && Object.hasOwn(record, 'failure')) {
        const { failure, ...observed } = record;
        if (consistentFailure({ ...record, stage: 'failed' }, 'native', true) && !failure.unsent
          && (failure.nonceFence === undefined || failure.nonceFence + 1 === record.nonce)
          && signedFact(key, observed, wallet, rig, domains) === 'none' && isResolved(record)) continue;
      }
      if (reading === 'present' || signed === 'none') signed = reading;
    } else if (key === claimsKey && claim !== 'present') {
      if (!Array.isArray(record?.claims)) { claim = 'unknown'; continue; }
      for (const item of record.claims) {
        const expires = text(item?.expiresAt) ? Date.parse(item.expiresAt) : NaN;
        if (!Number.isFinite(expires) || !Number.isSafeInteger(now)) claim = 'unknown';
        else if (expires > now) { claim = 'present'; break; }
      }
    }
  }
  return { signed, claim };
}

export function walletFactsSync(journal, options) {
  try { return factsFromJournalEntries(journal.entriesSync(), options, journal); }
  catch { return unknownWallet(); }
}

export async function walletFacts(journal, options) {
  try { return factsFromJournalEntries(await journal.entries(), options, journal); }
  catch { return unknownWallet(); }
}

const SETTLED_OR_USED_STAGES = new Set(['pending', 'broadcast-started', 'broadcast-answered', 'broadcast-accepted']);
function isSettledOrUsed(db, record, exceptId) {
  const observed = record?.stage === 'observed';
  if (!observed && !SETTLED_OR_USED_STAGES.has(record?.stage)) return false;
  const content = record.signedTransaction?.content, binding = record.networkBinding;
  if (content?.type !== 'native' || !binding) return false;
  const { from, to, amount } = content, { network, chainIdentity } = binding, { hash, nonce } = record;
  const open = db.prepare(`SELECT 1 FROM write_coordinates w JOIN operations o ON o.id = w.operation_id
    WHERE o.kind = 'purchase' AND o.id != ? AND o.status IN ('payment_handoff', 'broadcast_reported', 'payment_uncertain')
      AND (w.reported_tx_hash = ? OR (w.from_address = ? AND w.network = ? AND w.expected_nonce = ?
        AND json_extract(o.terms, '$.domain.chainIdentity') = ?)) LIMIT 1`).get(exceptId, hash, from, network, nonce, chainIdentity);
  if (open) return false;
  const settled = db.prepare(`SELECT json_extract(o.terms, '$.protocol.partyCheck') AS party_check
    FROM write_coordinates w JOIN operations o ON o.id = w.operation_id
    WHERE o.kind = 'purchase' AND o.id != ? AND o.status = 'settled_verified' AND w.verified_at IS NOT NULL
      AND w.reported_tx_hash = ? AND w.from_address = ? AND w.network = ? AND w.expected_nonce = ?
      AND w.target = ? AND w.amount_os = ? AND json_extract(o.terms, '$.domain.chainIdentity') = ? LIMIT 1`)
    .get(exceptId, hash, from, network, nonce, to, String(amount), chainIdentity);
  if (observed) return Boolean(settled) && settled.party_check !== 'two-sided';
  if (settled) return true;
  return Boolean(db.prepare(`SELECT 1 FROM wallet_nonce_consumptions c JOIN operations o ON o.id = c.operation_id
    WHERE o.kind = 'purchase' AND o.id != ? AND c.tx_hash = ? AND c.from_address = ? AND c.network = ? AND c.nonce = ?
      AND json_extract(o.terms, '$.network') = c.network AND json_extract(o.terms, '$.domain.chainIdentity') = ? LIMIT 1`)
    .get(exceptId, hash, from, network, nonce, chainIdentity));
}

function readWallet({ journal, claimsKey, now }, wallet, isResolved) {
  try { return walletFactsSync(journal, { wallet, claimsKey: claimsKey(wallet), now: now(), isResolved }); }
  catch { return unknownWallet(); }
}

export const PAYMENT_EVENTS = Object.freeze(['payment_handoff', 'protocol_native_wallet_guard_issued', 'broadcast_reported', 'payment_uncertain']);

function readPurchase(db, id) {
  return db.prepare(`SELECT status, state, terms,
    EXISTS (SELECT 1 FROM write_coordinates WHERE operation_id = operations.id) AS coordinates,
    EXISTS (SELECT 1 FROM operation_events WHERE operation_id = operations.id AND type IN (?, ?, ?, ?)) AS paymentEvent
    FROM operations WHERE id = ? AND kind = 'purchase'`).get(...PAYMENT_EVENTS, id);
}

export function releasedProfile(profile) {
  const identity = networkIdentityRecord();
  return profile?.revision === 'TP-1' && !Object.hasOwn(profile, 'modules') && isTp1WireProfile(profile) &&
    profile.id === TP1_PROFILE_ID && profile.base === TP1_BASE_REVISION &&
    profile.chainIdentity === identity.chainIdentity && profile.pinVersion === identity.pinVersion;
}

const LATER_TERMS = ['partyCheck', 'requirementHash', 'credentialLimits', 'approvalFormat'];
const LATER_ROWS = ['peer', 'sellerProfile', 'versionAdmission', 'vet'];
const hasAny = (row, keys) => keys.some(key => Object.hasOwn(row ?? {}, key));
/** Whether an order has the form phase 0 saved: its released profile, no two-sided or separate-start mark and no row about the other side. */
export function ordinaryOrder(terms, protocol) {
  return releasedProfile(terms?.protocol?.wireProfile) && isRecord(protocol) &&
    !hasAny(terms.protocol, LATER_TERMS) && !hasAny(protocol, LATER_ROWS);
}
/** The same rule over a stored row, on the network selected now: true for a TP-1 order that does not have the form phase 0 saved. */
export const heldTp1Row = (identity = networkIdentityRecord()) => `CASE WHEN json_valid(terms) THEN json_extract(terms, '$.protocol.wireProfile.revision') IS 'TP-1' AND (NOT json_valid(state)
  OR json_type(CASE WHEN json_valid(state) THEN state END, '$.protocol') IS NOT 'object' OR json_type(terms, '$.protocol.wireProfile.modules') IS NOT NULL
  ${Object.entries({ id: TP1_PROFILE_ID, base: TP1_BASE_REVISION, chainIdentity: identity.chainIdentity, pinVersion: identity.pinVersion })
    .map(([key, value]) => `OR json_extract(terms, '$.protocol.wireProfile.${key}') IS NOT '${value}'`).join(' ')}
  ${LATER_TERMS.map(key => `OR json_type(terms, '$.protocol.${key}') IS NOT NULL`).join(' ')}
  ${LATER_ROWS.map(key => `OR json_type(CASE WHEN json_valid(state) THEN state END, '$.protocol.${key}') IS NOT NULL`).join(' ')}) ELSE 0 END`;

// Phase 0 saved the coordinates and the handoff event together. It never wrote a request mark.
export function releasedUnmarked(terms, protocol) {
  return terms?.protocol?.partyCheck !== 'two-sided' && releasedProfile(terms?.protocol?.wireProfile) &&
    terms.domain?.chainIdentity === terms.protocol.wireProfile.chainIdentity && unmarkedUnpaid(protocol);
}
const unmarkedUnpaid = protocol => isRecord(protocol) &&
  !Object.hasOwn(protocol, 'paymentRequest') && !protocol.transfer && !protocol.claim &&
  !protocol.paymentEvidence && !protocol.nativeEvidence && (!Object.hasOwn(protocol, 'nativePaymentLaneIssued') || protocol.nativePaymentLaneIssued === false);

/**
 * Whether an unpaid order was prepared without the two-sided check while the wire profile already names its modules. It has the
 * form of an ordinary order, so it carries no request mark either. Only the start check asks: the order may go on, nothing is freed.
 */
export function unmarkedWithModules(terms, protocol) {
  const profile = terms?.protocol?.wireProfile;
  return isTp1WireProfile(profile) && profile.revision !== 'TP-1' && Object.hasOwn(profile, 'modules') &&
    terms.domain?.chainIdentity === profile.chainIdentity && unmarkedUnpaid(protocol) &&
    !hasAny(terms.protocol, LATER_TERMS) && !hasAny(protocol, [...LATER_ROWS, 'session']);
}

export function unmarkedApprovalHeld(operation, provenUnpaid, actionDb) {
  const protocol = operation?.state?.protocol;
  if (operation?.terms?.protocol?.wireProfile?.revision !== 'TP-1' ||
      !['awaiting_approval', 'approved'].includes(operation.status) || Object.hasOwn(protocol ?? {}, 'paymentRequest')) return false;
  try {
    const { terms } = operation, chain = terms.domain?.chainIdentity;
    // Let the action reach the Phase 0 network or approval refusal. A
    // different saved chain is never proof for expiry or wallet release.
    if (actionDb && typeof chain === 'string' && /^[0-9a-f]{64}$/.test(chain)
      && chain !== terms.protocol.wireProfile.chainIdentity && ordinaryOrder(terms, protocol) && unmarkedUnpaid(protocol)) {
      const row = readPurchase(actionDb, operation.id);
      return !row || row.status !== operation.status || Boolean(row.coordinates || row.paymentEvent);
    }
    return !releasedUnmarked(terms, protocol) || (!ordinaryOrder(terms, protocol) && provenUnpaid?.(operation) !== true);
  } catch { return true; }
}

function handoffOf(row, retiring = false) {
  if (!row || (!retiring && ENDED_STATUSES.has(row.status))) return 'unknown';
  const protocol = JSON.parse(row.state)?.protocol;
  if (!isRecord(protocol)) return 'unknown';
  const issued = protocol.nativePaymentLaneIssued;
  const evidence = row.coordinates || row.paymentEvent || (issued !== undefined && issued !== false && issued !== null);
  if (retiring || CLOSABLE_STATUSES.has(row.status)) {
    const unmarked = !Object.hasOwn(protocol, 'paymentRequest') && releasedUnmarked(JSON.parse(row.terms), protocol);
    return !evidence && (protocol.paymentRequest === NO_PAYMENT_REQUEST || unmarked) ? 'none' : 'unknown';
  }
  return evidence || protocol.paymentRequest === HANDED_TO_WALLET ? 'present' : 'unknown';
}

function factsFor(row, reading) {
  return { handoff: handoffOf(row), signed: fact(reading?.signed), claim: fact(reading?.claim) };
}

const unpaid = facts => facts.handoff === 'none' && facts.signed === 'none' && facts.claim === 'none';

export function paymentFacts(db, id, walletReading) {
  try { return factsFor(readPurchase(db, id), walletReading); }
  catch { return { handoff: 'unknown', ...unknownWallet() }; }
}

/** Whether the saved order alone proves that nothing was handed out. It leaves out the wallet's journal, which a later purchase also fills. */
export function savedUnpaid(db, id) {
  try { return handoffOf(readPurchase(db, id), true) === 'none'; } catch { return false; }
}
/** Whether the saved order also proves that its talk bought nothing: no deal and no Agreement. `unpaid` is the answer of savedUnpaid. */
export const savedNoDeal = ({ terms, state: { protocol: p } }, unpaid, lifecycle) => unpaid === true && !terms.price && !p.commitmentRequest
  && !p.transfer && !lifecycle?.agreement?.finalized;

export function requireUnpaid(provenUnpaid, operation) {
  if (provenUnpaid?.(operation) !== true) throw new OperationError('unresolved_payment', 'Payment status is unknown. Keep this purchase open and check again.');
}

export const createProvenUnpaid = inputs => proofFor(inputs, CLOSABLE_STATUSES, false);
const RETIRED_STATUSES = new Set(['cancelled', 'expired', 'agreement_rejected']);
const PLAN_RETIREMENT_STATUSES = new Set([...RETIRED_STATUSES, 'terms_changed']);
export const createRetirementProof = inputs => proofFor(inputs, PLAN_RETIREMENT_STATUSES, true);

export function unpaidAtStart(inputs, operation) {
  const proven = createProvenUnpaid(inputs)(operation) ||
    proofFor(inputs, RETIRED_STATUSES, true)(operation);
  return { proven, canRefresh: !proven && handoffOf(readPurchase(inputs.db, operation.id)) === 'none' };
}

// Whether the failure kept on an observed payment names the block of the closing beside it, or the transaction that took its place after the
// closing had its own failure. Any other failure contradicts the closing, so that payment does not count as settled.
const failureFitsClosing = ({ closing, failure }) => isRecord(failure) && (closing.failure ? Object.hasOwn(failure, 'supersededByHash')
  : failure.nonceFence !== undefined && failure.blockNumber === closing.block?.number
    && (failure.blockHash === undefined || failure.blockHash === closing.block.hash));

function proofFor({ db, journal, claimsKey, now }, statuses, retiring) {
  if (!db || typeof claimsKey !== 'function' || typeof now !== 'function') throw new TypeError('database, claimsKey and now are required');
  return function provenUnpaid(operation) {
    try {
      if (!text(operation?.id) || !statuses.has(operation.status)) return false;
      const row = readPurchase(db, operation.id);
      const terms = JSON.parse(row.terms), wallet = terms?.buyer?.wallet;
      if (row.status !== operation.status || !text(wallet) || wallet !== operation.terms?.buyer?.wallet) return false;
      const resolved = record => (!retiring || (terms.protocol?.partyCheck === 'two-sided' && record.stage === 'observed' && record.closing && failureFitsClosing(record)))
        && isSettledOrUsed(db, record, operation.id);
      return unpaid({ handoff: handoffOf(row, retiring), ...readWallet({ journal, claimsKey, now }, wallet, resolved) });
    } catch { return false; }
  };
}

export function standingOf(db, id, walletReading) {
  try {
    const row = readPurchase(db, id);
    if (ENDED_STATUSES.has(row?.status)) return 'ended';
    if (unpaid(factsFor(row, walletReading))) return 'unpaid';
  } catch { /* An unreadable purchase stays held. */ }
  return 'may-be-paid';
}

export async function refreshUnpaidDomain(transport, journal, options) {
  const rig = activeRig();
  try {
    const needs = rig ? journal.entriesSync().some(([k, r]) => /^devnet\/native-(?:transfer|wallet)\//.test(k) && isRecord(r) && !Object.hasOwn(r, 'signatureChainId')) : walletFactsSync(journal, options).signed === 'unknown';
    if (!needs) return true;
    const read = transport && domainReaders.get(transport);
    if (!read) return !rig;
    const pending = read(journal);
    return pending ? ((options.seen ?? (() => {}))(await pending), true) : !rig;
  } catch { return false; }
}

export function closeUnpaid(
  { db, ops, transaction, isSessionTransitionAllowed = isDacs5SessionTransitionAllowed, transport },
  { accountId, id, why, holds, wallet, journal, claimsKey, now, failRow = false },
) {
  if (!Object.hasOwn(CLOSING_REASONS, why)) throw new TypeError('unknown closing reason');
  const spec = CLOSING_REASONS[why], closeNow = () => transaction(db, () => {
    let current;
    try { current = ops.get(accountId, id); }
    catch { return { closed: false, facts: { handoff: 'unknown', ...unknownWallet() } }; }
    if (!current || ENDED_STATUSES.has(current.status)) return { closed: false, facts: null };
    const address = current.terms?.buyer?.wallet;
    const reading = text(address) ? readWallet({ journal, claimsKey, now }, address) : unknownWallet();
    const facts = paymentFacts(db, id, reading);
    if (!unpaid(facts) || (wallet !== undefined && (wallet?.signed !== 'none' || wallet?.claim !== 'none')) || holds() !== true) return { closed: false, facts };
    const protocol = current.state.protocol;
    const session = protocol.session;
    const end = why === 'program-updated' && failRow === true && session === 'vet-pending' ? 'vet-failed' : spec.session;
    if (!text(session) || isSessionTransitionAllowed(session, end, { settlementIrreversible: false }) !== true) {
      return { closed: false, facts };
    }
    ops.transition(id, current.status, 'cancelled', {
      event: 'closed_unpaid',
      data: { session: end, reason: spec.reason, facts },
      state: { protocol: { ...protocol, session: end, endReason: spec.reason } },
    });
    return { closed: true, facts };
  });
  const read = transport && domainReaders.get(transport);
  if (!read) return closeNow();
  return (async () => {
    try {
      const addr = ops.get(accountId, id)?.terms?.buyer?.wallet;
      if (wallet === undefined && handoffOf(readPurchase(db, id)) === 'none' && text(addr) && !await refreshUnpaidDomain(transport, journal, { wallet: addr, claimsKey: claimsKey(addr), now: now() })) return { closed: false, facts: paymentFacts(db, id, unknownWallet()) };
    } catch { if (activeRig()) return { closed: false, facts: paymentFacts(db, id, unknownWallet()) }; }
    return closeNow();
  })();
}

export function closingText(protocol) {
  return Object.values(CLOSING_REASONS).find(spec => spec.reason === protocol?.endReason)?.text ?? null;
}
