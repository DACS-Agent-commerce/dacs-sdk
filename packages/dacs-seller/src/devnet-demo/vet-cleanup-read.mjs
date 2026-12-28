// The read of a context row's own two Vet record addresses for that row's cleanup, and for nothing else. A row in cleanup names no
// buyer, so the artifact anchor's buyer check refuses every read of its job; here the row itself is asked instead. An anchor keeps its
// cleanup reads in this module under its own object, so no anchor, port, session or package export carries them: host.mjs opens the
// reader and hands it only to the evidence of its admission transaction.
import { canonicalize, sameCanonicalClaimIdentity, sha256Hex } from '@kynesyslabs/dacs';
import { createEffectHistoryReader, nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { maySignAddress } from '../dacs/vet-signed-history.mjs';
import { isDeadRefusedCreate } from '../dacs/native-dem-delivery-consumer.mjs';
import { isReleasedRow } from './wallet-lane-hold.mjs';
import { assertApprovedCreate } from './retained-resume.mjs';
import { closeWithheldVet, NEVER_DISPATCHED } from './withheld-vet.mjs';
import { OperationError } from '../operations.mjs';

const VET_KIND = 'CompositeVerificationRecord';
const kept = new WeakMap();

// A nonce proof covers just the authenticated CREATE. Check its original intent and every signed
// copy for this address, including signatures that have reached only dispatch history.
async function soleRefusedCreate(reads, address, tx) {
  const { sourceRows, walletRows } = await reads.snapshot();
  const key = reads.keyFor(address), intent = walletRows.find(([name]) => name === key)?.[1];
  const names = value => value?.content?.data?.[1]?.metadata?.logicalAddress === address;
  const { data, metadata } = tx.content.data[1];
  if (!names(tx) || metadata.artifactKind !== VET_KIND || metadata.artifactBinding?.writer !== reads.writer
    || intent?.input?.logicalAddress !== address || intent.input.writer !== reads.writer || intent.input.artifactKind !== VET_KIND
    || intent.inputHash !== sha256Hex(canonicalize(intent.input)) || intent.supersedes !== undefined
    || (intent.hash !== undefined && intent.hash !== tx.hash)
    || canonicalize(intent.transaction.content.data) !== canonicalize(tx.content.data)
    || canonicalize(intent.input.artifact) !== canonicalize(data) || intent.input.receiptContentHash !== metadata.contentHash) return false;

  const text = JSON.stringify(tx), artifactHash = sha256Hex(text), bytes = Buffer.from(text).toString('base64');
  const source = sourceRows.find(([name]) => name === 'devnet/native-transfer/' + tx.hash)?.[1];
  if (source?.hash !== tx.hash || JSON.stringify(source.signedTransaction) !== text) return false;
  const lane = nativeWalletLaneKey(reads.pins, reads.owner);
  const scope = { address, bytes, artifactHash, lane, pins: reads.pins, seller: reads.writer, owner: reads.owner, intents: walletRows };
  for (const [name, row] of [...sourceRows, ...walletRows]) {
    if (name !== key && (row?.input?.logicalAddress === address || names(row?.supersedes?.transaction))) return false;
    for (const copy of [row?.signedTransaction, row?.signedProjection]) {
      if (copy && (name === key || names(copy)) && JSON.stringify(copy) !== text) return false;
    }
    if (maySignAddress(name, row, scope)) return false;
  }
  const history = await createEffectHistoryReader({ entries: async () => sourceRows }).readOperation({ lane, operationId: key });
  if (!history.some(row => row.state === 'signed') || history.some(row => row.artifactHash !== artifactHash
    || (row.state === 'signed' && row.bytes !== bytes))) return false;

  // A lost confirmation can precede both transport rows. The publisher then saved 'unsigned'
  // even though the same operation's signed bytes and later transport proof are now present.
  if (!['intent', 'issued', 'rejected'].includes(intent.stage)
    && !(intent.stage === 'unsigned' && isReleasedRow(source) && history.some(row => row.state === 'confirm-unknown'))) return false;

  // The seller-scoped view verifies the exact approved request and fees. The address view also
  // includes decisions outside that scope, including approvals whose request bytes are unavailable.
  const approval = await assertApprovedCreate(reads, intent, tx);
  const decisions = await reads.approvedCreateRequests({ writesTo: address, asked: true });
  if (!Array.isArray(decisions) || !/^[0-9a-f]{64}$/.test(approval.approvalHash)) return false;
  let found = false;
  for (const { approved, request, approvalHash } of decisions) {
    if (approved === false) continue;
    const named = request?.content?.logicalAddress;
    if (approved !== true || typeof named !== 'string' || !named) return false;
    if (named !== address) continue;
    if (approvalHash !== approval.approvalHash || canonicalize(request) !== canonicalize(approval.request)) return false;
    found = true;
  }
  return found;
}

/**
 * Keeps the anchor's proof sources for exactly the object `anchor`. A publication can close a withheld Vet before
 * readback. Only the cleanup read receives the authenticated projection of a refused CREATE.
 * `authorize(artifactKind, jobId)` is asked wherever the retained and receipt reads
 * ask the job's retained buyer, and by `unsignedProof`, which asks no buyer, before the address's lock and under it.
 */
export function keepVetCleanupReads(anchor, reads, publication) {
  if (!publication) { kept.set(anchor, reads); return; }
  const authenticate = async (row, tx) => {
    const hash = await publication.signedIn(await publication.snapshot(), row.input.logicalAddress, row.supersedes);
    const domain = publication.checker.domainFromRow(row, hash);
    if (hash !== tx.hash || !publication.projectionAuthentic(tx, { transactionRef: { value: hash } }, { domain })) {
      throw new OperationError('indeterminate', 'the retained Vet does not authenticate');
    }
    return assertApprovedCreate(publication, row, tx);
  };
  const binding = { authenticate, ...publication };
  kept.set(anchor, () => {
    const reader = reads();
    return { ...reader, async readRetained(authorize, input, onRefusal) {
      if (await closeWithheldVet(binding, authorize, input)) return NEVER_DISPATCHED;
      return reader.readRetained(authorize, input, onRefusal);
    } };
  });
}

/** The reads kept for `anchor`, as its function answers them now. Throws `vet_cleanup_reads_missing` for an object that keeps none. */
export function keptVetCleanupReads(anchor) {
  if (!kept.has(anchor)) throw new OperationError('vet_cleanup_reads_missing', 'the bound artifact anchor keeps no reads for the cleanup of a closed order; nothing was read, signed or sent, and the order stays held');
  return kept.get(anchor)();
}

/**
 * The cleanup's reader over `anchor`, or null for an object that keeps no reads. `rowOf(jobId)` answers the job's admission row as it is
 * now. A check of the row throws `context_admission_closed` unless the row of the address's own job is in cleanup, belongs to the
 * anchor's writer and names that address as one of its two, and it reads the row again each time. `unsignedProof` checks before the
 * address's lock and under it. `readRetained` checks before the lock, and under it only when a record is kept for the address.
 * `verifyReceipt` checks before it asks for the receipt. Another writer than the anchor's is answered `rejected` or `invalid` unchecked.
 * `unsignedProof({ logicalAddress })` is the anchor's own proof from its journals and its approval ledger that nothing was signed for the
 * address. `readRetained({ logicalAddress, writer })` returns the saved end of a withheld Vet or a fresh passive read.
 * Only the sole approved CREATE at the address can carry a marked refusal under the lock. `verifyReceipt({
 * logicalAddress, artifact, receipt, writer })` the fresh check of a receipt; any other member or option given is not used.
 */
export function vetCleanupReader(anchor, rowOf) {
  if (!kept.has(anchor)) return null;
  const authorizeFor = (logicalAddress, seller) => (artifactKind, jobId) => {
    const row = rowOf(jobId);
    if (artifactKind !== VET_KIND || row?.state !== 'compensating' || row.jobId !== jobId || !sameCanonicalClaimIdentity(row.seller, seller)
      || ![row.vetAddresses.buyer, row.vetAddresses.seller].includes(logicalAddress)) {
      throw new OperationError('context_admission_closed', 'no context row in cleanup names this Vet address; nothing was read, signed or sent');
    }
    return row.failedStart;
  };
  return Object.freeze({
    async unsignedProof({ logicalAddress }) {
      const reads = keptVetCleanupReads(anchor);
      return reads.unsignedProof(authorizeFor(logicalAddress, reads.writer), { logicalAddress, artifactKind: VET_KIND });
    },
    async readRetained({ logicalAddress, writer }) {
      const reads = keptVetCleanupReads(anchor);
      const authorize = authorizeFor(logicalAddress, reads.writer);
      const query = { logicalAddress, writer, artifactKind: VET_KIND, fresh: true, proofOfNoIntent: true };
      let retired = false;
      const reply = await reads.readRetained(authorize, query, async tx => {
        try {
          retired = await soleRefusedCreate(reads, logicalAddress, tx);
          authorize(VET_KIND, logicalAddress.split(':')[2]);
        } catch { retired = false; }
      });
      if (isDeadRefusedCreate(reply) && !retired) return { status: 'rejected', reason: reply.reason, noResend: true };
      return reply;
    },
    async verifyReceipt({ logicalAddress, artifact, receipt, writer }) {
      const reads = keptVetCleanupReads(anchor);
      return reads.verifyReceipt(authorizeFor(logicalAddress, reads.writer), { logicalAddress, artifact, receipt, writer, artifactKind: VET_KIND, fresh: true });
    },
  });
}
