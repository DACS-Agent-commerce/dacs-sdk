// The admission's private reader may end only the named seller publication, under the
// same wallet and address locks as publish and resume. The answer is recognized by identity.
import { isDeepStrictEqual as same } from 'node:util';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { createEffectHistoryReader, nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { operationOf, recoveryKeyOf } from './retained-create-recovery.mjs';
import { expiredCommitment, isReleasedRow } from './wallet-lane-hold.mjs';

export const NEVER_DISPATCHED = Object.freeze({ status: 'never-dispatched' });

// Only this exact request, during the fenced cleanup below, can release an asked sign line.
const proven = new WeakSet();
export const provenWithheldVet = request => proven.has(request);

const KIND = 'CompositeVerificationRecord';
const invalid = () => { throw new Error('the withheld Vet and its saved dispatch history must agree'); };

// Confirmation presents the signed transaction to the node. Only a pass
// stopped before that request can end here, even when broadcast was withheld.
function withheld(records, pins) {
  const first = records[0];
  if (first?.state !== 'signed' || first.pinVersion !== pins.pinVersion || first.kind !== 'create' || first.paidWrite !== true) return false;
  const fields = ['artifactHash', 'pinVersion', 'kind', 'paidWrite', 'debitOs', 'approvalRef', 'needsApproval', 'k1Rev'];
  let pass = 0, last;
  for (const record of records) {
    if (!fields.every(key => same(record[key], first[key]))) return false;
    const { state, passId } = record;
    if (state === 'signed') {
      if (last && last !== 'confirm-withheld' && last !== 'signed-held') return false;
      if (record.bytes !== first.bytes || passId !== `p${++pass}`) return false;
    } else {
      if (passId !== `p${pass}`) return false;
      if (state === 'confirm-withheld') {
        if (last !== 'confirm-started') return false;
      } else if (last !== 'signed' || !(state === 'confirm-started' || (state === 'signed-held' && pass === 1))) return false;
    }
    last = state;
  }
  return last !== 'confirm-started';
}

async function proofOf(publication, row, address, key) {
  const { pins, owner, claim, source } = publication;
  const lane = nativeWalletLaneKey(pins, owner);
  const history = createEffectHistoryReader(source);
  const { operationId } = operationOf(key, row.supersedes);
  const records = await history.readOperation({ lane, operationId });
  if (!withheld(records, pins)) return null;
  const { artifactHash, bytes } = records[0];
  if (!same(records, await history.read({ lane, artifactHash }))) return null;
  const raw = Buffer.from(bytes, 'base64');
  if (raw.toString('base64') !== bytes || sha256Hex(raw) !== artifactHash) invalid();
  const tx = JSON.parse(raw.toString('utf8')), { hash, content } = tx;
  const create = content.data[1], { metadata } = create, binding = metadata.artifactBinding;
  if (content.type !== 'storageProgram' || content.from !== owner || content.network !== pins.network || content.chainIdentity !== pins.chainIdentity
    || !Number.isSafeInteger(content.nonce) || content.nonce < 1 || content.nonce !== row.transaction.content.nonce
    || metadata.artifactKind !== KIND || metadata.logicalAddress !== address || binding.artifactKind !== KIND
    || binding.writer !== claim || binding.logicalAddress !== address || binding.jobId !== address.split(':')[2]
    || row.inputHash !== sha256Hex(canonicalize(row.input)) || !same(content.data, row.transaction.content.data) || !same(create.data, row.input.artifact)
    || (row.vetClose && row.hash !== hash)) invalid();
  // A replacement has its own signing operation. The earlier hashes must
  // each still have their saved release at this address.
  if (row.supersedes) {
    for (const prior of [...(row.supersedes.earlier ?? []), row.supersedes.hash]) {
      const ended = await source.get(`devnet/native-transfer/${prior}`);
      if (prior === hash || ended?.hash !== prior || !isReleasedRow(ended) || ended.signedTransaction?.hash !== prior
        || ended.signedTransaction.content.data[1].metadata.logicalAddress !== address) return null;
    }
  }
  const vetClose = { operationId, hash, artifactHash, nonce: content.nonce };
  if (row.vetClose && !same(row.vetClose, vetClose)) invalid();
  return { key, tx, lane, vetClose };
}

// The wallet saves its projection only after confirmation. A recovery attempt
// also needs an issued projection. Check both journals under the recovery lock.
function namesVet(value, hash, address) {
  const signed = value?.signedTransaction, metadata = signed?.content?.data?.[1]?.metadata;
  return value?.hash === hash || signed?.hash === hash || metadata?.logicalAddress === address
    || metadata?.artifactBinding?.logicalAddress === address || value?.approved?.logicalAddress === address
    || value?.input?.logicalAddress === address || value?.logicalAddress === address;
}

async function consistentRows({ journal, source }, row, { key, tx, vetClose, lane }, transfer, priorTransfer) {
  const { hash } = tx, address = row.input.logicalAddress;
  const recovery = recoveryKeyOf(hash);
  if (await journal.get(recovery) != null) return false;
  for (const [name, value] of await journal.entries()) {
    if (name === key) continue;
    if (name === recovery || value?.supersedes?.hash === hash || value?.supersedes?.earlier?.includes(hash)) return false;
    if (namesVet(value, hash, address) || namesVet(value?.withheldVet, hash, address) || value?.vetClose?.hash === hash) return false;
  }
  const rows = await source.entries();
  const saved = name => rows.find(([id]) => id === name)?.[1] ?? null;
  if (!same(saved(transfer), priorTransfer ?? null) || !same(saved(lane), await source.get(lane) ?? null)) return false;
  const replaced = new Set(row.supersedes ? [...(row.supersedes.earlier ?? []), row.supersedes.hash] : []);
  for (const [name, value] of rows) {
    if (name === transfer) continue;
    if (name === lane && value !== null && !expiredCommitment(value)) {
      const id = value?.hash ?? value?.signedTransaction?.hash;
      if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) return false;
    }
    if (name.startsWith('eb/')) {
      if (value?.operationId === recovery) return false;
      if (value?.artifactHash === vetClose.artifactHash || value?.operationId === vetClose.operationId) {
        if (value.lane !== lane || value.artifactHash !== vetClose.artifactHash || value.operationId !== vetClose.operationId) return false;
      } else if (value?.lane === lane && value.state === 'signed') {
        const signedTransaction = JSON.parse(Buffer.from(value.bytes, 'base64').toString('utf8'));
        if (namesVet({ signedTransaction }, hash, address) && !replaced.has(signedTransaction.hash)) return false;
      }
      continue;
    }
    if (value?.failure?.supersededByHash === hash || value?.active?.signed?.txHash === hash
      || value?.vetClose?.hash === hash || namesVet(value?.withheldVet, hash, address)) return false;
    if (!namesVet(value, hash, address)) continue;
    if (!replaced.has(value.hash) || !isReleasedRow(value)
      || value.signedTransaction?.hash !== value.hash || !same(value, await source.get(`devnet/native-transfer/${value.hash}`))) return false;
  }
  return true;
}

async function soleApproval(publication, address, approval) {
  let decisions;
  try { decisions = await publication.approvedCreateRequests({ writesTo: address, asked: true }); }
  catch { return false; }
  if (!Array.isArray(decisions) || !/^[0-9a-f]{64}$/.test(approval.approvalHash)) return false;
  let found = false;
  for (const decision of decisions) {
    const named = decision?.request?.content?.logicalAddress;
    if (typeof named !== 'string' || !named) return false;
    if (named !== address) continue;
    if (decision.pending) return false;
    if (decision.approved === false) continue;
    if (decision.approved !== true || decision.approvalHash !== approval.approvalHash || !same(decision.request, approval.request)) return false;
    found = true;
  }
  return found;
}

// The native intent is permanent, even for a pass that ended before it wrote a
// broadcast row. A transport opening the journals sees a finished intent with no
// sendable projection. A later cleanup verifies the proof again before continuing.
async function close(publication, authorize, row, proof) {
  const { journal, source } = publication, { key, tx, vetClose } = proof;
  const { hash } = tx;
  const transfer = `devnet/native-transfer/${hash}`;
  const prior = await source.get(transfer);
  const closed = { stage: 'failed', closing: { block: null }, vetClose, withheldVet: { hash, signedTransaction: tx } };
  if (prior != null && (!row.vetClose || !same(prior, closed))) return false;
  if (!await consistentRows(publication, row, proof, transfer, prior)) return false;
  const approval = await publication.authenticate(row, tx);
  // Recheck the approval even on replay of an older retirement. The key may still own the number.
  if (approval.confirmed || !await soleApproval(publication, row.input.logicalAddress, approval)) return false;
  if (row.stage === 'retired') {
    if (!row.vetClose || !prior) invalid();
    return true;
  }
  const check = () => authorize(KIND, row.input.logicalAddress.split(':')[2]);
  if (!same(row, await journal.get(key))) invalid();
  check();
  const marked = { ...row, hash, vetClose };
  if (!row.vetClose) await journal.put(key, marked);
  if (!same(marked, await journal.get(key))) invalid();
  if (!prior) {
    check();
    // The transport reads closing under this lane at its last check, including for confirmation.
    await source.put(transfer, closed);
  }
  // Keep the publication on the nonce floor until the transport and approval have recorded the end.
  if (!same(closed, await source.get(transfer))) invalid();
  if (!await soleApproval(publication, row.input.logicalAddress, approval)) return false;
  check();
  const request = structuredClone(approval.request);
  proven.add(request);
  try { await publication.releaseRecordedUnsent(request); }
  finally { proven.delete(request); }
  if (!same(marked, await journal.get(key)) || !same(closed, await source.get(transfer))) invalid();
  check();
  const retired = { ...marked, stage: 'retired' };
  await journal.put(key, retired);
  if (!same(retired, await journal.get(key))) invalid();
  return true;
}

export async function closeWithheldVet(publication, authorize, { logicalAddress, writer }) {
  if (writer !== undefined && writer !== publication.claim) return false;
  const jobId = logicalAddress.split(':')[2], key = publication.keyFor(logicalAddress);
  authorize(KIND, jobId);
  return publication.approvalQueue(() => publication.underPublicationLocks(logicalAddress, async () => {
    const row = await publication.journal.get(key);
    authorize(KIND, jobId);
    if (!row || !['intent', 'issued', 'unsigned', 'retired'].includes(row.stage) || row.input?.artifactKind !== KIND
      || Object.hasOwn(row, 'issuedAt') || row.receipt || row.signedProjection || row.included === true
      || row.signedTransaction || (row.hash !== undefined && !row.vetClose)
      || ['broadcast_rejected', 'confirm_rejected', 'outcome_unknown', 'wallet-answer-unbound'].includes(row.error)
      || row.input.logicalAddress !== logicalAddress || row.input.writer !== publication.claim || !publication.retainedValidInVetMode(row)) return false;
    const proof = await proofOf(publication, row, logicalAddress, key);
    if (!proof) return false;
    return publication.journal.withWalletLock(recoveryKeyOf(proof.tx.hash), () => close(publication, authorize, row, proof));
  }));
}
