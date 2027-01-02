import { buyerRecordClaim } from '../wallet/buyer-record-create.mjs';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import {
  BASE_REQUIREMENT, authenticateInCodeRecipeSnapshot, canonicalize, contentHash, createFsFencedSessionStore,
  decodeDemosAnchorReceiptProof, demosSignedTransactionProofHash, ed25519Verify, fixedPriceAgreementLogicalAddress, isCompositeVerificationRecord,
  partyVetCompositeAddress, publicKeyFromRaw, rebuildDemosSignedTransaction, sha256Hex,
} from '@kynesyslabs/dacs';
import { createDemosSource, expectedOwnWrite, nodeCanonicalJson, readStoredWrite, storageLimits } from '@kynesyslabs/dacs/evidence';
import { addressForClaim, claimForAddress } from '../signatures.mjs';
import { createAuthenticatedReceiptReader } from '../dacs/sr2-receipts.mjs';
import { hasRfqPaymentTerms } from '../dacs/rfq-payment-record.mjs';
import { keepPolicyRecord } from '../dacs/two-sided-vet.mjs';
import { createDemosSr2WalletBridge, createPathOf, recoverBuyerRecord } from '../dacs/demos-sr2-wallet-bridge.mjs';
import { buyerCheckState, heldCheck, movedCheck } from '../dacs/buyer-check-plans.mjs';
import { DemosSr2Error } from '../dacs/demos-sr2-adapter.mjs';
import { walletLane, walletLaneKey } from '../wallet/wallet-lane.mjs';
import { buyerRelease, composePurchaseChecks, composeTwoSidedVet, recordHolds, recordProgress, startBlockCatchUp } from './purchase-checks.mjs';
import { PURCHASE_TERMINAL_STATUSES } from '../dacs/purchase-completion.mjs';
import { bindBuyerPayments } from '../dacs/wallet-release-reader.mjs';
import { OperationError } from '../client-errors.mjs';

function requireLocal(ok, name) {
  if (!ok) throw new OperationError('two_sided_' + name + '_required', 'Missing buyer input ' + name);
}
const natural = value => Number.isSafeInteger(value) && value >= 0;

// The release supplies the signing authority separately from the signed document.
// The opaque authenticated value itself must survive until pin or recovery.
export async function buyerRegistry({ recipes, directory, leaseMs, now }) {
  let inCode;
  try {
    inCode = await authenticateInCodeRecipeSnapshot({
      list: recipes.list, signerKey: recipes.signerKey,
      verify: (bytes, signature, key) => ed25519Verify(bytes, signature, publicKeyFromRaw(key)),
    });
  } catch { requireLocal(false, 'registry'); }
  requireLocal(typeof directory === 'string' && isAbsolute(directory), 'registry_directory');
  requireLocal(natural(leaseMs) && leaseMs > 0, 'registry_lease');
  requireLocal(typeof now === 'function', 'clock');
  const owner = randomUUID();
  const store = await createFsFencedSessionStore({ dir: join(directory, 'buyer-recipes') });
  const held = new Map();
  let closed = false;
  // The token names this buyer's own lease, so another buyer's is never freed. One not given back ends by itself.
  async function giveBack() {
    for (const [jobId, leaseToken] of held) {
      const { status, record } = await store.load(jobId);
      if (status === 'ok') await store.transition({ jobId, leaseToken, expectedRevision: record.revision, lease: null, now: now() });
      held.delete(jobId);
    }
  }
  async function open({ jobId, snapshotHash }) {
    const unknown = () => { throw new OperationError('registry_unknown', 'Cannot hold the saved recipe snapshot.'); };
    if (closed) unknown();
    const loaded = await store.load(jobId);
    const at = now();
    if (!natural(at)) unknown();
    if (loaded.status === 'missing' && snapshotHash === null) await store.create({ jobId, now: at });
    else if (loaded.status !== 'ok' || loaded.record.jobId !== jobId) unknown();
    const lease = loaded.record?.lease;
    const scope = { jobId, now: at, ttlMs: leaseMs };
    const result = lease?.owner === owner && lease.expiresAt > at
      ? await store.renewLease({ ...scope, leaseToken: { owner, generation: lease.generation } })
      : await store.acquireLease({ ...scope, owner });
    if (!result.ok) unknown();
    held.set(jobId, result.lease);
    if (closed) { await giveBack(); unknown(); }
    return { store, leaseToken: result.lease, inCode };
  }
  return Object.assign(open, { close() { closed = true; return giveBack(); } });
}

const artifactKind = 'CompositeVerificationRecord';

function directions(operation) {
  const { buyer, seller, protocol: { jobId } } = operation.terms;
  const admission = operation.state.protocol.versionAdmission;
  requireLocal(admission?.jobId === jobId && admission.role === 'seller' && admission.party === seller.claim
    && natural(admission.admittedAt), 'parties');
  const claim = claimForAddress(buyer.wallet);
  requireLocal(claim !== seller.claim && claimForAddress(addressForClaim(seller.claim)) === seller.claim, 'parties');
  const side = (direction, expectedWriter, subject) => ({
    direction, expectedWriter, subject, logicalAddress: partyVetCompositeAddress(jobId, subject),
  });
  return [side('own', claim, seller.claim), side('peer', seller.claim, claim)];
}

function mismatch(side, job, record) {
  if (!isCompositeVerificationRecord(record)) return 'unreadable';
  if (record.jobId !== job) return 'job';
  if (record.evaluatedParty !== side.subject) return 'party';
  if (record.signature.signer !== side.expectedWriter) return 'signer';
  return null;
}

function matches(side, job, record) {
  return mismatch(side, job, record) === null;
}

const walletKey = (pins, writer) => walletLaneKey(walletLane({ ...pins, address: addressForClaim(writer) }));
const ownWalletRow = (row, logicalAddress) => row?.approved?.logicalAddress === logicalAddress;

function entryFor(tx, pins, side, record, txHash) {
  const address = addressForClaim(side.expectedWriter);
  try {
    const c = tx.content, op = c.data[1];
    if (tx.hash === txHash && tx.signature?.type === 'ed25519'
      && sha256Hex(JSON.stringify(c)) === txHash && c.from === address && c.chainIdentity === pins.chainIdentity
      && c.network === pins.network && c.type === 'storageProgram' && c.data[0] === 'storageProgram'
      && op.operation === 'CREATE_STORAGE_PROGRAM' && c.to === op.storageAddress
      && natural(c.nonce) && op.metadata.logicalAddress === side.logicalAddress
      && op.metadata.artifactKind === artifactKind && op.metadata.contentHash === contentHash(record)
      && canonicalize(op.data) === canonicalize(record)) {
      return { signedProjection: tx, journal: {
        operation: 'create', owner: c.from, txRef: tx.hash, nonce: c.nonce, programName: op.programName,
        logicalName: op.metadata.logicalAddress, nativeAddress: op.storageAddress,
        valueHash: sha256Hex(nodeCanonicalJson(op.data)), metadataHash: sha256Hex(nodeCanonicalJson(op.metadata)),
        signedTransactionHash: demosSignedTransactionProofHash(tx),
      } };
    }
  } catch { /* Missing, unreadable and unrelated entries all hold the write. */ }
  return null;
}

// Project only the locally retained signed CREATE, or an authenticated CREATE recovered from history
// after another write replaced the wallet row. A missing original is not permission to repeat it.
async function signedEntry(journal, pins, side, record, txHash, recovered) {
  let row;
  try { row = await journal.get(walletKey(pins, side.expectedWriter)); }
  catch { requireLocal(false, 'journal_entry'); }
  const candidate = row?.hash === txHash && row.nonce === row.signedTransaction?.content?.nonce
    ? row.signedTransaction : !ownWalletRow(row, side.logicalAddress) ? recovered : null;
  const entry = candidate && entryFor(candidate, pins, side, record, txHash);
  if (entry) return entry;
  requireLocal(false, 'journal_entry');
}

function nodeReader(sourceCapability) {
  return async function read(message, data, stop) {
    stop?.throwIfAborted();
    const reply = await sourceCapability.readRpc('/', { method: 'nodeCall', params: [{ message, data }] }, { signal: stop });
    stop?.throwIfAborted();
    if (reply?.result !== 200 || !Object.hasOwn(reply, 'response')) throw new OperationError('two_sided_transaction_unavailable', 'Missing transaction evidence.');
    return reply.response;
  };
}

const KEPT_CREATE_MS = 5_000;
export function recordPorts({ db, operationFor, walletAgreement, walletFactoryForVet, vetFeeCeilingOs, now, clock,
  source, start, maxFutureSkewMs, finalResultFrom, signal }) {
  const { rpcUrl, sourceCapability, journal } = walletAgreement;
  const hold = recordHolds(db, start.chain.genesisHash, start.checkpoint.height, job => {
    try { return PURCHASE_TERMINAL_STATUSES.has(operationFor(job).status); } catch { return false; }
  });
  const reader = createAuthenticatedReceiptReader({ rpcUrl, sourceCapability, now });
  const renewed = new Map(); // Keep progress across walks in this process. Only a price talk uses it.
  const vetWrites = new WeakMap(); // Only the exact receipt returned by this read can reuse its authenticated CREATE.
  const read = nodeReader(sourceCapability);
  function projection(hash, row) {
    // As in the seller's transactionFacts, restore signed content only. Execution belongs to the node.
    const { network, chainIdentity } = sourceCapability.pins;
    const signed = rebuildDemosSignedTransaction({ hash, transaction: row, network, chainIdentity });
    if (row?.hash !== hash || !signed || signed.content.network !== network || signed.content.chainIdentity !== chainIdentity
      || (row.attrs?.reference_block ?? signed.content.reference_block) !== signed.content.reference_block) {
      throw new OperationError('two_sided_transaction_unavailable', 'Unverified transaction content.');
    }
    return signed;
  }
  async function readTransaction(hash, stop) {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new TypeError('invalid transaction hash');
    const status = await read('getTransactionStatus', { hash }, stop), row = await read('getTxByHash', { hash }, stop);
    return { status, row: { ...row, content: projection(hash, row).content } };
  }
  // The program that the SR-2 reader found under the name and writer supplies only a pointer. The reader then authenticates
  // the signed CREATE, execution, program, writer and name uniqueness. Only its lookup can prove absence.
  // It hands over the row it asked for, so that row and no second answer is authenticated.
  async function vetProjection({ expectedWriter, logicalAddress }, hash, deadline, found) {
    requireLocal(typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash), 'vet_create');
    const row = found ?? await read('getTxByHash', { hash }, signal ? AbortSignal.any([signal, deadline]) : deadline);
    const signed = projection(hash, row), c = signed.content, op = c.data?.[1];
    requireLocal(row.status === 'confirmed', 'vet_create');
    if (c.from !== addressForClaim(expectedWriter) || c.type !== 'storageProgram' || c.data?.[0] !== 'storageProgram'
      || op?.operation !== 'CREATE_STORAGE_PROGRAM' || op.storageAddress !== c.to
      || op.metadata?.logicalAddress !== logicalAddress || op.metadata.artifactKind !== artifactKind) {
      throw new DemosSr2Error('invalid', 'The signed CREATE is not this check record.');
    }
    return signed;
  }
  // The native receipt check has already succeeded. Prove that same CREATE in
  // signed history before advancing. The wallet lane may now belong to another job.
  async function agreementStored({ jobId, artifact, receipt }) {
    try {
      const order = operationFor(jobId);
      const { protocol, buyer } = order.terms;
      if (protocol.partyCheck !== 'two-sided' || protocol.jobId !== jobId || artifact.jobId !== jobId) return false;
      const writer = claimForAddress(buyer.wallet), logicalAddress = fixedPriceAgreementLogicalAddress(jobId);
      const hash = contentHash(artifact), transactionHash = receipt.transactionRef.value;
      if (order.state.protocol.planned.plan.agreementHash !== hash || receipt.contentHash !== hash ||
          receipt.writer !== writer || receipt.logicalAddress !== logicalAddress) return false;
      const proof = decodeDemosAnchorReceiptProof(receipt);
      if (proof.operation !== 'create' || proof.chainIdentity !== start.chain.genesisHash) return false;
      const plans = (await journal.entries()).filter(([key, plan]) => key.startsWith('sr2/adapter/')
        && plan.stage === 'verified' && plan.authorizationProfile === 'embedded-storage-anchor-create'
        && plan.logicalAddress === logicalAddress && plan.writer === writer
        && plan.transactionHash === transactionHash && plan.hash === hash);
      if (plans.length !== 1) return false;
      const tx = plans[0][1].authorizedTransaction, c = tx.content, op = c.data[1];
      const signedTransactionHash = demosSignedTransactionProofHash(tx);
      if (tx.hash !== transactionHash || sha256Hex(JSON.stringify(c)) !== transactionHash ||
          signedTransactionHash !== proof.signedTransactionHash || c.from !== buyer.wallet ||
          c.network !== sourceCapability.pins.network || c.chainIdentity !== proof.chainIdentity ||
          c.type !== 'storageProgram' || c.data[0] !== 'storageProgram' || op.operation !== 'CREATE_STORAGE_PROGRAM' ||
          c.to !== receipt.nativeAddress || op.storageAddress !== c.to || op.programName !== proof.nativeRead.programName ||
          !natural(c.nonce) || c.nonce !== Number(receipt.nonce) || op.metadata.logicalAddress !== logicalAddress ||
          op.metadata.artifactKind !== 'Agreement' || op.metadata.contentHash !== hash ||
          canonicalize(op.data) !== canonicalize(artifact)) return false;
      const valueHash = sha256Hex(nodeCanonicalJson(op.data)), metadataHash = sha256Hex(nodeCanonicalJson(op.metadata));
      if (valueHash !== proof.nativeRead.valueHash || metadataHash !== proof.nativeRead.metadataHash) return false;
      const expected = expectedOwnWrite({ operation: 'create', owner: c.from, txRef: tx.hash, nonce: c.nonce,
        programName: op.programName, logicalName: logicalAddress, nativeAddress: c.to, valueHash, metadataHash,
        signedTransactionHash }, { chain: start.chain, kind: 'storage-write' });
      if (!expected) return false;
      const answer = await readStoredWrite({ expected, start, source, readTransaction, maxFutureSkewMs, finalResultFrom,
        signal, ...recordProgress(db, start, signal), clock() {
          const { now: evaluatedAtMs, uncertainty: clockUncertaintyMs } = clock();
          return { evaluatedAtMs, clockUncertaintyMs };
        } });
      const block = receipt.blockRef;
      return !signal?.aborted && answer.state === 'stored' && answer.metadataHash === metadataHash &&
        block.id === answer.block.hash && block.height === String(answer.block.height) && block.timestamp === answer.block.timestampMs;
    } catch { return false; }
  }
  // With `kept` the receipt comes from the saved records. Its signed CREATE is then read again, because no reading found the record.
  async function proofFor(job, record, receipt, kept = false) {
    const operation = operationFor(job);
    const side = directions(operation).find(s => matches(s, job, record));
    if (!side || receipt.writer !== side.expectedWriter || receipt.logicalAddress !== side.logicalAddress
      || receipt.contentHash !== contentHash(record)) return null;
    const { direction, expectedWriter, logicalAddress } = side;
    const recovered = vetWrites.get(receipt)
      ?? (kept ? await vetProjection(side, receipt.transactionRef?.value, AbortSignal.timeout(KEPT_CREATE_MS)) : undefined);
    const local = direction === 'own'
      ? await signedEntry(journal, sourceCapability.pins, side, record, receipt.transactionRef?.value, recovered) : null;
    const signedProjection = local?.signedProjection ?? recovered;
    if (!signedProjection || signedProjection.hash !== receipt.transactionRef?.value) return null;
    return {
      start, source, readTransaction, maxFutureSkewMs, finalResultFrom, signal, expectedWriter, logicalAddress, direction,
      ...recordProgress(db, start, signal), ...(hasRfqPaymentTerms(operation) && { renewed }),
      ...(local && { journal: local.journal }),
      clock() {
        const { now: evaluatedAtMs, uncertainty: clockUncertaintyMs } = clock();
        return { evaluatedAtMs, clockUncertaintyMs };
      },
      async verifyReceipt(candidate) {
        const verdict = await reader.verifyReceipt({ receipt: candidate, logicalAddress, expectedWriter,
          artifact: record, artifactKind, signedProjection });
        // readRecordReceipt reaches this point only after the independent storage proof.
        // Either record of a price talk may need another proof while the order is open, so its start stays until the order ends.
        if (verdict === 'valid' && !signal?.aborted) hold(job, hasRfqPaymentTerms(operation) ? 0 : direction === 'own' ? 1 : 2);
        return verdict;
      },
    };
  }
  // readBack first recovers the own receipt, then iterates copies to check the seller.
  // Refuse a bad peer at that second step. It must not look like an empty slot.
  function refusedPeer(reason) {
    return { [Symbol.iterator]() {
      throw new OperationError('two_sided_peer_' + reason, 'Cannot check the seller record: ' + reason);
    } };
  }
  async function readSide(side, job) {
    signal?.throwIfAborted();
    let signedProjection, signedCreateOf;
    const wallet = side.direction === 'own' ? await journal.get(walletKey(sourceCapability.pins, side.expectedWriter)) : null;
    // A later write may have replaced the own wallet row. Then the record is found like the other side's.
    if (ownWalletRow(wallet, side.logicalAddress)) signedProjection = wallet.signedTransaction;
    else signedCreateOf = async (hash, deadline, row) => (signedProjection = await vetProjection(side, hash, deadline, row));
    const found = await reader.read(side.logicalAddress, { expectedWriter: side.expectedWriter, expectedArtifactKind: artifactKind, signedProjection, signedCreateOf });
    if (found.status === 'absent') return null;
    const reason = found.status === 'present' ? mismatch(side, job, found.artifact) : 'unreadable';
    if (reason) {
      requireLocal(side.direction === 'peer', 'record');
      return { refused: reason };
    }
    if (signedCreateOf) {
      requireLocal(signedProjection && found.receipt?.transactionRef?.value === signedProjection.hash, 'vet_create');
      vetWrites.set(found.receipt, signedProjection);
    }
    return { artifact: found.artifact, receipt: found.receipt };
  }
  async function fetch(job, pending) {
    const receipts = new Map();
    let copies = [];
    const sides = directions(operationFor(job));
    hold(job);
    signal?.throwIfAborted();
    let remaining = sides;
    if (pending) {
      const own = sides.find(side => side.direction === 'own');
      requireLocal(matches(own, job, pending), 'own_record');
      const result = await recoverBuyerRecord({ ...walletAgreement, now }, { logicalAddress: own.logicalAddress,
        writer: own.expectedWriter, artifactKind, artifact: pending });
      if (!result?.receipt) return { ...result, copies, receiptOf: () => null };
      receipts.set(contentHash(pending), result.receipt);
      remaining = sides.filter(side => side.direction !== 'own');
    }
    const settled = await Promise.allSettled(remaining.map(side => readSide(side, job)));
    for (let i = 0; i < remaining.length; i++) {
      const side = remaining[i];
      const outcome = settled[i];
      if (outcome.status === 'rejected') {
        signal?.throwIfAborted();
        if (side.direction === 'own') throw outcome.reason;
        copies = refusedPeer('unreadable');
        continue;
      }
      if (!outcome.value) continue;
      if (outcome.value.refused) {
        copies = refusedPeer(outcome.value.refused);
        continue;
      }
      if (side.direction === 'peer') copies.push({ from: 'chain', record: outcome.value.artifact });
      receipts.set(contentHash(outcome.value.artifact), outcome.value.receipt);
    }
    return { copies, receiptOf(record) {
      let receipt;
      try { receipt = receipts.get(contentHash(record)); }
      catch { return null; }
      return receipt ? { from: 'chain', receipt } : null;
    } };
  }
  const write = request => send(request, 'anchor');
  // The write has begun but may have stopped before the wallet. The same record goes on only while the journal proves that nothing was handed out.
  async function resume(request) {
    const { id, terms } = operationFor(request.record.jobId);
    const state = await buyerCheckState(walletAgreement, { writer: claimForAddress(terms.buyer.wallet), logicalAddress: request.logicalAddress });
    if (state === 'held') throw new OperationError('vet_not_passed', heldCheck(id));
    if (state !== 'unused') return null;
    try { return await send(request, 'resumeCheck'); }
    catch (error) {
      // Another tab handed it out first. Its write is only read back here.
      if (error?.code === 'handoff-already-issued') return null;
      if (error?.code === 'stale-plan') throw new OperationError('vet_not_passed', movedCheck(id), undefined, { cause: error });
      throw error;
    }
  }
  async function send({ record, logicalAddress, lastCheck }, path) {
    const job = record.jobId;
    const operation = operationFor(job);
    const [own] = directions(operation);
    hold(job, 0, undefined, true);
    requireLocal(matches(own, job, record) && logicalAddress === own.logicalAddress, 'own_record');
    const guard = () => { signal?.throwIfAborted(); lastCheck(); };
    guard();
    const bridge = createDemosSr2WalletBridge({ ...walletAgreement, now,
      walletFactory: options => walletFactoryForVet(options, guard) });
    // The durable writing claim is made by ownRecord before this call.
    const result = await createPathOf(bridge)[path]({ logicalAddress, artifact: record, artifactKind,
      writer: own.expectedWriter }, buyerRecordClaim(operation, record, guard, vetFeeCeilingOs), vetFeeCeilingOs);
    return result?.status === 'native-read-visible' ? result.receipt : null;
  }
  return { write, resume, records: { fetch, agreementStored, begin: job => hold(job, 0, recordProgress(db, start).startAt(Number.MAX_SAFE_INTEGER).checkpoint.height, true) }, proofFor };
}

// Invoked only by a host that has selected the two-sided program. Protocol construction
// consumes the capability, so resolve its private delegated client only when the order runs.
export async function composeBuyerTwoSided(input) {
  const { db, ops, accountId, now, clockUncertaintyMs, maxFutureSkewMs, finalResultFrom, evidenceChain,
    signing, walletAgreement, walletFactoryForVet, vetFeeCeilingOs, protocolFor, delegatedCommandsFor } = input;
  const snapshot = await buyerRegistry(input);
  requireLocal(natural(clockUncertaintyMs), 'clock_bound');
  requireLocal(natural(maxFutureSkewMs), 'future_skew');
  requireLocal(natural(finalResultFrom) || finalResultFrom === 'not-active', 'final_result');
  function clock() {
    const time = now();
    requireLocal(natural(time) && Number.isSafeInteger(time + clockUncertaintyMs), 'clock');
    return { now: time, uncertainty: clockUncertaintyMs };
  }
  clock();
  if (typeof input.chain?.getIdentities !== 'function') {
    throw new OperationError('two_sided_get_identities_required', 'Missing buyer input chain.getIdentities');
  }
  const start = buyerRelease(evidenceChain, signing);
  const { sourceCapability, rpcUrl, journal, network } = walletAgreement ?? {};
  const pins = sourceCapability?.pins;
  requireLocal(pins?.chainIdentity === start.chain.genesisHash && pins.chainIdentity === input.currentProfile?.chainIdentity
    && pins.network === network && rpcUrl === pins.endpoint && typeof sourceCapability.readRpc === 'function', 'source');
  requireLocal(journal && journal === input.journal && ['get', 'put', 'entries', 'withWalletLock']
    .every(name => typeof journal[name] === 'function'), 'journal');
  requireLocal(typeof walletFactoryForVet === 'function' && typeof walletAgreement.obtainPaidWritePermit === 'function', 'write');
  requireLocal(typeof vetFeeCeilingOs === 'string' && /^[1-9][0-9]*$/.test(vetFeeCeilingOs), 'fee_limit');
  requireLocal(typeof protocolFor === 'function' && typeof delegatedCommandsFor === 'function', 'replies');
  const source = createDemosSource({ node: rpcUrl, limits: storageLimits(maxFutureSkewMs) });
  const { purchaseChecks, twoSidedPorts } = composePurchaseChecks({ ...input, nodeSource: source,
    evidenceChain: start.chain, signing: start.signing });
  function operationFor(job) {
    const row = db.prepare("SELECT id FROM operations WHERE account_id = ? AND job_id = ? AND kind = 'purchase'").get(accountId, job);
    const op = row && ops.get(accountId, row.id);
    requireLocal(op && op.id === row.id && op.accountId === accountId && op.terms.protocol.jobId === job
      && op.terms.protocol.partyCheck === 'two-sided' && accountId === 'local:' + op.terms.buyer.wallet
      && canonicalize(op.terms.protocol.transportBinding) === canonicalize(sourceCapability.transportBinding), 'order');
    return op;
  }
  function registry(request) {
    const op = operationFor(request.jobId);
    requireLocal(op.state.protocol.recipeSnapshotHash === request.snapshotHash, 'registry');
    return snapshot(request);
  }
  async function clientFor(operation) {
    const current = operationFor(operation.terms.protocol.jobId);
    requireLocal(current.id === operation.id && operation.accountId === accountId
      && current.status === 'agreement_pending' && canonicalize(current.terms) === canonicalize(operation.terms), 'order');
    const selection = delegatedCommandsFor(current);
    const approval = selection?.approval?.read(current.id);
    requireLocal(approval?.current === true && approval.purchaseId === current.id
      && approval.buyer === claimForAddress(current.terms.buyer.wallet)
      && selection.endpoint === current.state.protocol.listing.seller.publicEndpoint, 'approval');
    const client = await protocolFor()?.vetClientFor?.(current);
    requireLocal(typeof client?.replies === 'function', 'replies');
    return client;
  }
  const ports = recordPorts({ ...input, operationFor, source, start, clock });
  const twoSidedVet = composeTwoSidedVet({ db, ops, twoSidedPorts, registry, clientFor, clock, ...ports });
  // The values this buyer runs with, as one record. A value that nobody supplied stays null, and such a record is never approved.
  const versions = { ...input.currentProfile };
  delete versions.chainIdentity;
  delete versions.pinVersion;
  const { shardSize, commitLock, widePoolFrom } = start.signing;
  keepPolicyRecord(twoSidedVet, { versions, jobIds: 'JID-1', sellerRequirement: input.baseRequirement ?? BASE_REQUIREMENT,
    maxClockError: clockUncertaintyMs, maxFutureSkewMs, signing: { shardSize, commitLock, widePoolFrom },
    maxEncodedWriteBytes: input.maxEncodedWriteBytes ?? null, finalResultFrom });
  const payments = bindBuyerPayments(input.paymentChain ?? input.chain, purchaseChecks, nodeReader(sourceCapability), accountId, pins);
  // Local settings only. The purchase service's own switch still decides whether a talk can start.
  const priceTalk = input.priceTalk && (await import('./buyer-talk.mjs')).composeBuyerTalk(input);
  return Object.freeze({ ...(priceTalk && { priceTalk }), purchaseChecks: payments, twoSidedVet, close: snapshot.close, startCatchUp: () =>
    startBlockCatchUp({ db, chain: start.chain, signing: start.signing, nodeSource: source }) });
}
