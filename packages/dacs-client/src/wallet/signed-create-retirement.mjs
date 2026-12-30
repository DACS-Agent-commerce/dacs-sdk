// An ended purchase can ask the transport to read its own signed Agreement even
// when the signer stopped before the transport wrote an intent.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { rpcEnvelope } from '@kynesyslabs/dacs/substrate';
import { DemosSr2Error } from '../dacs/sr2-program-lookup.mjs';
import { signatureDomainFromNetworkInfo } from '../dacs/transaction-signature-domain.mjs';
import { retainedWriteSignature } from './used-number-proof.mjs';
import { fullWindow } from './create-end.mjs';
import { nativeWalletLaneKey } from './effect-history.mjs';
import { nonceLock } from './key-calls.mjs';
import { closedEnd } from './native-dispatch-history.mjs';
import { heldReason } from './storage-write-fate.mjs';

const pending = (cause, why = '') => new DemosSr2Error('agreement_handoff_issued',
  `The signed Agreement CREATE is still held. ${why}Repeat retirement when its transaction can be verified, or call protocolRecheck if it failed in a block.`, { cause });
function requireProof(condition) {
  if (!condition) throw pending();
}
function included() {
  throw new DemosSr2Error('agreement_handoff_issued', 'The Agreement CREATE was included. Use settleRetainedAgreement to record it.');
}
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const bound = (binding, pins) => binding?.network === pins.network && binding.chainIdentity === pins.chainIdentity && binding.pinVersion === pins.pinVersion;
const intentKey = hash => 'devnet/native-transfer/' + hash;

// Only this in-process readback can supply the signed copy. Public readback
// arguments cannot create a record or extend a different transaction's proof.
const retained = new WeakMap();
export async function retiringAgreement(writeProof, { journal, address, hash, kept, latest, consumedByHash, unissuedWrite }) {
  const request = retained.get(writeProof);
  if (!request) return null;
  const { record, source } = request;
  requireProof(source.journal === journal && record.hash === hash && record.signedTransaction.content.from === address);
  for (const row of [kept, latest?.hash === hash ? latest : null]) {
    if (!row) continue;
    requireProof(row.hash === hash && row.nonce === record.nonce && bound(row.networkBinding, source.pins)
      && same(row.signedTransaction, record.signedTransaction));
    if (row.stage === 'observed') included();
  }
  requireProof(consumedByHash === undefined);
  const unissued = !kept && latest?.hash !== hash ? await unissuedWrite(address, hash) : null;
  if (unissued) {
    return { ...request, record: { ...record, stage: 'failed', failure: { unsent: true },
      ...(Number.isSafeInteger(unissued.storageWriteReferenceBlock) ? { storageWriteReferenceBlock: unissued.storageWriteReferenceBlock } : {}) } };
  }
  return request;
}

async function signedCopy({ source, journal, plan, walletKey, row, request, records, namesAddress }) {
  const { pins } = source;
  const buyerRecord = plan.artifactKind === 'CompositeVerificationRecord';
  let signed;
  const accept = tx => {
    const { content, hash, signature } = tx;
    requireProof(content.type === 'storageProgram' && content.network === pins.network && content.chainIdentity === pins.chainIdentity
      && content.data[1].metadata.artifactKind === (buyerRecord ? plan.artifactKind : 'Agreement') && bound(content.data[1].metadata.networkBinding, pins)
      && content.data[1].metadata.logicalAddress === plan.logicalAddress && content.data[1].storageAddress === plan.nativeAddress
      && canonicalize(content.data[1].data) === canonicalize(plan.artifact) && request.matches(content)
      && sha256Hex(JSON.stringify(content)) === hash && signature?.type === 'ed25519'
      && (!signed || same(signed, tx)));
    signed = tx;
  };
  for await (const entry of records) {
    const bytes = Buffer.from(entry.bytes, 'base64');
    const tx = JSON.parse(bytes.toString('utf8'));
    if (!namesAddress(tx, plan)) continue;
    requireProof(entry.pinVersion === pins.pinVersion && entry.artifactHash === sha256Hex(bytes)
      && Buffer.from(JSON.stringify(tx)).toString('base64') === entry.bytes);
    accept(tx);
  }
  const wallet = await journal.get(walletKey);
  const ownWallet = wallet && (wallet.approved?.logicalAddress === plan.logicalAddress || namesAddress(wallet.signedTransaction, plan));
  if (ownWallet) {
    if (wallet.networkBinding) requireProof(bound(wallet.networkBinding, pins));
    const { approved } = wallet;
    if (approved) requireProof(approved.owner === plan.writer && approved.logicalAddress === plan.logicalAddress
      && approved.contentHash === plan.hash && approved.envelopeHash === plan.envelopeHash
      && canonicalize(approved.transaction.content) === canonicalize(plan.payload.content));
    requireProof(wallet.hash === wallet.signedTransaction.hash && wallet.nonce === plan.nonce);
    if (wallet.anchorReceipt) included();
    if (!buyerRecord && wallet.stage === 'broadcast-accepted') {
      throw new DemosSr2Error('agreement_handoff_issued',
        'The Agreement CREATE broadcast was accepted, but inclusion is not yet proven. Use settleRetainedAgreement to read it back.');
    }
    requireProof(['broadcast-started', 'sr2-readback-pending'].includes(wallet.stage) || (buyerRecord && wallet.stage === 'broadcast-accepted'));
    accept(wallet.signedTransaction);
  }
  const lane = nativeWalletLaneKey(pins, plan.owner);
  const latest = await source.journal.get(lane);
  if (latest && namesAddress(latest.signedTransaction, plan)) {
    requireProof(bound(latest.networkBinding, pins) && latest.hash === latest.signedTransaction.hash && latest.nonce === plan.nonce);
    accept(latest.signedTransaction);
  }
  const hash = signed?.hash ?? row?.hash ?? plan.authorizedTransaction?.hash;
  const intent = hash && await source.journal.get(intentKey(hash));
  if (intent) {
    requireProof(intent.hash === hash && intent.signedTransaction.hash === hash && intent.nonce === plan.nonce && bound(intent.networkBinding, pins));
    accept(intent.signedTransaction);
  }
  if (!signed) return null;
  if (row) requireProof(row.stage === 'key-called' && row.requestId && row.requestHash === request.requestHash && row.hash === signed.hash
    && (!Object.hasOwn(row, 'nonce') || row.nonce === plan.nonce) && (!Object.hasOwn(row, 'contentJson') || row.contentJson === JSON.stringify(signed.content))
    && (!Object.hasOwn(row, 'referenceBlock') || row.referenceBlock === signed.content.reference_block));
  if (plan.authorizedTransaction) requireProof(same(plan.authorizedTransaction, signed) && plan.authorizationMessage === signed.hash);
  return { signed, wallet, ownWallet, lane };
}

// A direct call owns the raw lane. Recheck the scoped lane and the original call under both number locks
// at each delivery check and throughout the final release under the plan lock.
function withDirectCall({ direct, source, plan, journal, key, row, namesAddress }, signed, work) {
  if (!direct) return work();
  return direct.calls.withWalletLock(nonceLock(source.pins, signed.content), async () => {
    requireProof(same(await journal.get(key), row));
    const scoped = await direct.scoped();
    if (scoped && (scoped.hash === signed.hash || scoped.approved?.logicalAddress === plan.logicalAddress
      || !scoped.signedTransaction || namesAddress(scoped.signedTransaction, plan))) {
      if (scoped.anchorReceipt) included();
      requireProof(['broadcast-started', 'sr2-readback-pending'].includes(scoped.stage)
        && scoped.hash === signed.hash && scoped.nonce === plan.nonce && same(scoped.signedTransaction, signed));
    }
    return work();
  });
}

export async function retireSignedCreate(config) {
  const { source, journal, plan, walletKey } = config;
  // A read-only purchase source can run the same bound readback for an exclusively delivered request.
  if (typeof source.rpc !== 'function' && (!config.request.checkDelivery || !source.journal || typeof source.binding !== 'function')) return null;
  try {
    const copy = await signedCopy(config);
    if (!copy) return null;
    // The transport can save the intent and lane separately, including on a retry.
    const delivery = async confirmed => {
      if (!config.request.checkDelivery) return;
      let allowed;
      try {
        const current = await journal.get(config.key);
        allowed = same(current, config.row) && config.request.checkDelivery(current, confirmed);
      } catch (cause) { throw pending(cause); }
      requireProof(allowed === true);
    };
    const { signed, wallet, lane } = copy, { owner: address, nonce } = plan, { hash, content } = signed;
    const checkDelivery = (config.direct || config.request.checkDelivery)
      ? () => withDirectCall(config, signed, () => delivery(false)) : undefined;
    if (checkDelivery) await checkDelivery();
    const binding = await source.observeBinding();
    requireProof(bound(binding, source.pins) && binding.connectionId);
    const info = await source.readRpc('/', { method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] });
    requireProof(rpcEnvelope(info, 200, extra => extra === null || extra === ''));
    const domain = signatureDomainFromNetworkInfo(info.response);
    const signatureCheck = {};
    if (!retainedWriteSignature({ address, held: signed, pins: source.pins, domain, historical: true, why: signatureCheck })) {
      throw pending(undefined, signatureCheck.reason ? `${hash}: ${signatureCheck.reason}. ` : '');
    }
    requireProof((await source.observeBinding()).connectionId === binding.connectionId);
    const writeProof = {};
    const record = { hash, nonce, signedTransaction: signed, networkBinding: binding, stage: 'broadcast-started',
      ...(plan.artifactKind === 'CompositeVerificationRecord' && { storageWriteGas: null, storageWriteReferenceBlock: content.reference_block }) };
    retained.set(writeProof, { source, checkDelivery, record });
    let result;
    try {
      result = await source.binding({ phase: 'readback', address, hash, writeProof });
    } finally { retained.delete(writeProof); }
    if (result.disposition === 'included') included();
    if (!(Number.isSafeInteger(content.reference_block) && content.reference_block >= 0)) {
      throw new DemosSr2Error('agreement_handoff_issued',
        `The signed Agreement CREATE ${hash} has no reference block. Only proof that it is included or that it failed in a confirmed block ends the hold.`);
    }
    const why = heldReason(result);
    if (why !== undefined) throw pending(undefined, `${hash}: ${why}. `);
    requireProof(result.disposition === 'failed' && result.resolved === true && result.hash === hash && result.nonce === nonce && result.neverExecuted === true);
    const intent = await source.journal.get(intentKey(hash)), end = closedEnd(intent);
    requireProof(end && intent.hash === hash && intent.nonce === nonce && bound(intent.networkBinding, source.pins)
      && same(intent.signedTransaction, signed) && end.neverExecuted === true && fullWindow(intent, signed));
    const latest = await source.journal.get(lane);
    if (latest?.hash === hash) requireProof(canonicalize(latest) === canonicalize(intent));
    return {
      retirement: { reason: 'signed-create-ended', proof: { hash, nonce, ...end } },
      // Under the plan lock, vacate only the exact pending anchor. Its signed
      // bytes and the full closing proof remain in the transport intent.
      release: () => withDirectCall(config, signed, async () => {
        requireProof(same(await source.journal.get(intentKey(hash)), intent) && same(await journal.get(walletKey), wallet));
        await delivery(true);
        if (!copy.ownWallet) return;
        await journal.put(walletKey, null);
        requireProof(await journal.get(walletKey) === null);
      }),
    };
  } catch (cause) {
    if (cause instanceof DemosSr2Error && cause.code === 'agreement_handoff_issued') throw cause;
    throw pending(cause);
  }
}
