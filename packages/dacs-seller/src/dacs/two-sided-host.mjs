import { buyerDecisionPorts, timedRequirement } from './buyer-credential-read.mjs';
import { directedPairReader } from '../devnet-demo/agreement-context.mjs';
import { SellerAgentError } from './seller-agent.mjs';
import { withClosedVetWrite } from './closed-vet-write.mjs';
export { endedVetWrite } from './closed-vet-write.mjs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { authenticateInCodeRecipeSnapshot, createFsFencedSessionStore, ed25519Verify, publicKeyFromRaw, sha256Hex, vetKey, pinSessionRecipeRegistrySnapshot, recoverSessionRecipeRegistrySnapshot, SESSION_RECIPE_REGISTRY_SNAPSHOT_CHECKPOINT_KEY, CONTROL_PROVED, decidePair, evaluationDigest, ownSide, BASE_REQUIREMENT, compositeVerificationAddress, decodeDemosAnchorReceiptProof, expectedEvaluations, otherSide, possibleRequirements, signedRecord, DACS_STANDARD_PIN, DEMOS_CCI_RESPONSE_LIMITS, canonicalDemosAgentPublicKey, canonicalize, contentHash, ageLimits, inCodeDomainRecipe, readAgeSetting, readListedSocialLinks } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION, admitParticipant, expectParticipant, stillAdmitted } from '@kynesyslabs/dacs/ingress/v1';
import { EVIDENCE_HARD_LIMITS, catchUp, paymentProgressStatus, isRecordGone, startFor } from '@kynesyslabs/dacs/evidence';
import { signRetainedInPass } from '../devnet-demo/wallet-signature-pass.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { writeDiagnosticLine } from '../seller-diagnostics.mjs';
import { fetchBoundedJson } from '../util/http.mjs';
import { prepareSellerAnswer, checkAnswer } from './seller-presentation.mjs';
import { twoSidedParts } from './two-sided-parts.mjs';
import { isProvenUnsignedAbsence } from './native-dem-delivery-consumer.mjs';
import { READ_PEER_CREATE } from './demos-sr2-adapter.mjs';
import { verifyComponent } from './listing.mjs';
import { OWN_LIST_TABLE, createOwnListStore } from './own-list-store.mjs';
import { readSavedRequestFromDb } from './seller-saved-request.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';
import { settledWithoutContext } from './unpaid-reservation.mjs';
import { ownLinks, walkReader, count, credentialPorts, decisionRows } from './two-sided-vet-ports.mjs';

const HOUR = 3_600_000;
export const own = Object.freeze({ base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS });
const providers = new WeakMap();

export function bindSellerProvider(context, inputs) {
  if (providers.has(context)) throw new TypeError('seller provider already bound');
  providers.set(context, inputs);
}

export function sellerPairReader(context) {
  return directedPairReader(providers.get(context)?.provider);
}

export function sellerPolicyDigest(context) {
  return providers.get(context)?.policyDigest ?? null;
}

function buyerChecks({ db, store, admission, log }) {
  db.exec(OWN_LIST_TABLE);
  const ownList = createOwnListStore({ db });
  function checked(answer, directed = false) {
    if (answer.ok) return answer.value;
    const { code } = answer.error;
    log(code);
    if (directed) throw new SellerTransportError(code, 403);
    if (code === 'ADMISSION-LIST-UNREADABLE' || code === 'ADMISSION-LISTED-TWICE') throw new SellerTransportError('PROFILE-JOB-HELD', 503);
    throw new SellerTransportError('buyer_access_closed', 403);
  }
  const ask = (jobId, party) => ({ jobId, party, role: 'buyer' });
  const expected = (jobId, buyer) => checked(expectParticipant(ownList.read(), own, ask(jobId, buyer)));
  const admitted = (jobId, buyer, time) => checked(admitParticipant(expected(jobId, buyer), ask(jobId, buyer), time));
  function buyerListed(jobId) {
    const buyer = admission().admissionRecord(jobId)?.buyer;
    const saved = db.inTransaction ? readSavedRequestFromDb(db, work => work(), jobId) : store.readSavedRequest(jobId);
    if (!buyer || saved?.admission === undefined || !saved.saved) throw new SellerTransportError('PROFILE-JOB-HELD', 503);
    checked(stillAdmitted(saved.admission, ownList.read(), own, ask(jobId, buyer)), true);
    return true;
  }
  return { buyerAdmission: { expected, admitted }, buyerListed, ownList };
}

// The release owns the signing authority. A request can only select its own job.
function sellerRegistry(recipes, dataDirectory, now) {
  const creating = new Map(), recovering = new Map();
  async function pin(jobId, recoverOnly) {
    const { list, signerKey } = recipes;
    const inCode = await authenticateInCodeRecipeSnapshot({ list, signerKey,
      verify: (bytes, signature, key) => ed25519Verify(bytes, signature, publicKeyFromRaw(key)) });
    const store = await createFsFencedSessionStore({ dir: join(dataDirectory, 'seller-recipes') });
    const loaded = await store.load(jobId);
    if (!recoverOnly && loaded.status === 'missing') await store.create({ jobId, now: now() });
    else if (loaded.status !== 'ok' || loaded.record.jobId !== jobId) missingProof('registry');
    const lease = await store.acquireLease({ jobId, owner: randomUUID(), now: now(), ttlMs: 60_000 });
    if (!lease.ok) missingProof('registry');
    const leaseToken = lease.lease;
    try {
      const current = await store.load(jobId);
      if (current.status !== 'ok' || current.record.jobId !== jobId) missingProof('registry');
      const scope = { store, jobId, sessionStartHash: sha256Hex(jobId), leaseToken, now: now() };
      const exists = current.record.checkpoints.some(c => c.key === SESSION_RECIPE_REGISTRY_SNAPSHOT_CHECKPOINT_KEY);
      if (recoverOnly && !exists) missingProof('registry');
      return exists ? await recoverSessionRecipeRegistrySnapshot({ ...scope, currentSnapshot: inCode })
        : await pinSessionRecipeRegistrySnapshot({ ...scope, inCode });
    } finally {
      const { record } = await store.load(jobId);
      const released = await store.transition({ jobId, leaseToken, expectedRevision: record.revision, lease: null, now: now() });
      if (!released.ok) missingProof('registry');
    }
  }
  return (jobId, recoverOnly = false) => {
    if (!recipes || !jobId) missingProof('registry');
    // A recovery must prove the pin already exists, even while creation is running.
    const running = recoverOnly ? recovering : creating;
    if (!running.has(jobId)) {
      running.set(jobId, pin(jobId, recoverOnly)
        .catch(() => missingProof('registry'))
        .finally(() => running.delete(jobId)));
    }
    return running.get(jobId);
  };
}

function identityReader({ node, fetchImpl }) {
  return async (account, signal) => {
    const answer = await fetchBoundedJson(node, { method: 'POST', timeoutMs: 10_000, expectedOrigin: new URL(node).origin,
      maxBytes: DEMOS_CCI_RESPONSE_LIMITS.maxEncodedBytes, headers: { identity: 'ed25519:', signature: '', timestamp: '' },
      body: { method: 'gcr_routine', params: [{ method: 'getIdentities', params: ['0x' + account] }] },
      fetchImpl: (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.any([signal, init.signal]) }) });
    if (answer?.result !== 200 || readListedSocialLinks(account, answer) === null) throw new Error('identity record unavailable');
    return answer;
  };
}

// A state proof reaches back fewer blocks than this. An older record cannot be proven, from any start.
const RECORD_REACH = EVIDENCE_HARD_LIMITS.maxHistoryBlocks - 1;

function blockChecks({ db, chain, signing, nodeSource, signal, track, log, now, orderEnded, finalResultFrom, talk }, { trustFrom, provePayment, catchUp: walk = catchUp }) {
  db.exec(`CREATE TABLE IF NOT EXISTS checked_blocks (genesis_hash TEXT PRIMARY KEY, height INTEGER NOT NULL,
    hash TEXT NOT NULL, checked_at INTEGER NOT NULL, refresh_blocks TEXT)`);
  const { genesisHash } = chain;
  const read = walkReader(nodeSource, signal);
  const saved = db.prepare('SELECT height, hash, refresh_blocks FROM checked_blocks WHERE genesis_hash = ?');
  // The newest start can pass a record that is still to be proven. Keep each earlier start that such a record can need,
  // as a row of its own under genesis/height.
  const upTo = db.prepare(`SELECT height, hash, refresh_blocks FROM checked_blocks
    WHERE genesis_hash IN (@genesisHash, @genesisHash || '/' || height) AND height <= @height ORDER BY height DESC`);
  const older = db.prepare(`SELECT genesis_hash, height FROM checked_blocks
    WHERE genesis_hash = @genesisHash || '/' || height AND height < @height ORDER BY height`);
  const remove = db.prepare('DELETE FROM checked_blocks WHERE genesis_hash = ?');
  db.exec(`CREATE TABLE IF NOT EXISTS checked_record_starts (genesis_hash TEXT NOT NULL, address TEXT NOT NULL, job TEXT,
    first INTEGER NOT NULL, PRIMARY KEY (genesis_hash,address));
    CREATE TABLE IF NOT EXISTS checked_record_proofs (genesis TEXT, job TEXT, mask INTEGER, PRIMARY KEY (genesis,job))`);
  if (db.prepare("PRAGMA table_info(checked_record_starts)").all().some(col => col.name === "latest")) db.exec('ALTER TABLE checked_record_starts DROP COLUMN latest');
  const orders = db.prepare('SELECT * FROM checked_record_proofs WHERE genesis=?');
  const hold = db.prepare('INSERT OR IGNORE INTO checked_record_starts (genesis_hash,address,job,first) VALUES (?,?,?,?)');
  const proof = db.prepare('INSERT INTO checked_record_proofs VALUES (?,?,?) ON CONFLICT DO UPDATE SET mask=mask|excluded.mask RETURNING mask');
  const free = db.prepare('DELETE FROM checked_record_starts WHERE genesis_hash = ? AND address = ?');
  const put = db.prepare(`INSERT INTO checked_blocks VALUES (?, ?, ?, ?, ?) ON CONFLICT(genesis_hash) DO UPDATE SET
    height = excluded.height, hash = excluded.hash, checked_at = excluded.checked_at, refresh_blocks = excluded.refresh_blocks`);
  // Keep the entire saved start in one JSON value. The indexed row must name that same block.
  function readStart(row = saved.get(genesisHash)) {
    if (!row) return null;
    let block;
    try { block = JSON.parse(row.refresh_blocks); }
    catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
    if (!block?.digest || block.height !== row.height || block.hash !== row.hash || paymentProgressStatus(chain, block) !== 'whole') {
      return null;
    }
    return block;
  }
  // Rows that a busy database refused. Each later write saves them first, so nothing is deleted without them.
  const waiting = new Map();
  const write = db.transaction(save => {
    for (const [address, row] of waiting) {
      // An open price talk keeps its orders for renewal. A failed decision has its own row and ends with its proof.
      if (proof.get(genesisHash, address, row.mask).mask === 3 && !(talk && row.job)) free.run(genesisHash, address);
      else hold.run(genesisHash, address, row.job, row.first);
    }
    save?.();
  });
  function commit(save) {
    write.immediate(save);
    waiting.clear();
  }
  // Another walker may have saved a whole start since this walk began.
  const saveChecked = block => commit(() => {
    const current = readStart();
    if (!current || block.height > current.height) {
      if (current) put.run(genesisHash + '/' + current.height, current.height, current.hash, now(), JSON.stringify(current));
      put.run(genesisHash, block.height, block.hash, now(), JSON.stringify(block));
    } else if (block.height < current.height) {
      // An older state reply (or an upgrade with only the bare start) can require several passes.
      put.run(genesisHash + '/' + block.height, block.height, block.hash, now(), JSON.stringify(block));
    }
    // A height alone is not evidence. Keep the last intact predecessor of this walk's window.
    const anchor = recordBlock(block.height - RECORD_REACH);
    if (anchor) prune(anchor.height);
  });
  function prune(limit) {
    for (const { job, mask } of orders.all(genesisHash)) {
      if (job.startsWith('/') ? mask !== 3 : !orderEnded(job)) continue;
      free.run(genesisHash, job);
      db.prepare('DELETE FROM checked_record_proofs WHERE genesis=? AND job=?').run(genesisHash, job);
    }
    const { floor } = db.prepare('SELECT min(first) AS floor FROM checked_record_starts WHERE genesis_hash=?').get(genesisHash);
    let keep = floor === null ? Infinity : recordBlock(floor)?.height ?? 0;
    const rows = older.all({ genesisHash, height: limit });
    for (const row of rows) {
      if (row.height < keep) remove.run(row.genesis_hash);
      else if (rows.length > 128) keep = recordBlock(Math.min(Number.MAX_SAFE_INTEGER, row.height + RECORD_REACH))?.height ?? row.height;
    }
  }
  // Only a write that can be repeated may lose a race with another writer.
  function unlessBusy(work) {
    try { work(); }
    catch (error) { if (!/^SQLITE_BUSY(?:_|$)/.test(error.code)) throw error; }
  }
  function holdRecord(job, mask = 0, current = false, required = false) {
    const prev = waiting.get(job), first = (current && readStart() || startFor(chain, signing, null).checkpoint)?.height;
    waiting.set(job, { job: job.startsWith('/') ? null : job, first: prev?.first ?? first, mask: (prev?.mask ?? 0) | mask });
    if (required) commit(); else unlessBusy(commit);
  }
  // The claimed height only chooses among blocks proven here. It never adds one.
  function recordBlock(height) {
    for (const row of upTo.iterate({ genesisHash, height })) {
      const block = readStart(row);
      if (block) return block;
    }
    return null;
  }
  function recordStart(height) {
    return startFor(chain, signing, recordBlock(height));
  }
  function recordReached(block) {
    signal.throwIfAborted();
    unlessBusy(() => saveChecked(block));
  }
  function proofStart() {
    try { return readStart(); } catch { return null; }
  }
  async function refresh() {
    const from = startFor(chain, signing, readStart());
    let refreshBlocks = from.refreshBlocks;
    const backgroundRead = walkReader(nodeSource, signal, () => log('Seller background reading waits for the node to start.'));
    const result = await walk({ start: from, signal, read: (height, count) => backgroundRead(height, count, refreshBlocks),
      async save(block) {
        signal.throwIfAborted();
        saveChecked(block);
        refreshBlocks = block.refreshBlocks;
      } });
    if (result?.stopped && !signal.aborted) log('Seller background reading stopped: ' + result.stopped.reason);
  }
  const running = new Map();
  async function listed({ jobId, txHash, blockNumber, proofStart: savedStart, reached, onReached }) {
    if (signal.aborted || paymentProgressStatus(chain, savedStart) !== 'whole' || !count(blockNumber)) return false;
    const key = JSON.stringify([jobId, txHash, blockNumber, savedStart]);
    if (!running.has(key)) {
      const pending = track(async () => {
        const trust = trustFrom(chain, signing, savedStart, reached ?? null, blockNumber);
        if (!trust.checkpoint) return false;
        let refreshBlocks = trust.refreshBlocks;
        const result = await provePayment({ txHash, blockNumber, start: trust, signal,
          ...(blockNumber >= finalResultFrom && { result: { source: nodeSource, signal } }),
          read: (height, count) => read(height, count, refreshBlocks),
          onReached(block) {
            signal.throwIfAborted();
            onReached(block);
            refreshBlocks = block.refreshBlocks;
          } });
        return !signal.aborted && result?.state === 'listed' && result.txHash === txHash && result.block?.height === blockNumber;
      }).catch(() => false).finally(() => running.delete(key));
      running.set(key, pending);
    }
    let timer;
    try {
      return await Promise.race([running.get(key), new Promise(resolve => { timer = setTimeout(() => resolve(false), 15_000); })]);
    } finally { clearTimeout(timer); }
  }
  return { refresh, proofStart, listed, recordStart, recordReached, recordProven: holdRecord };
}
function missingProof(part) {
  throw Object.assign(new TypeError('seller record proof missing ' + part), { code: 'two_sided_' + part + '_missing' });
}

// What the operator reads about the checks of a price talk. A fixed price prints none of it.
export const TALK_CHECK_AGAIN = 'A check of this price talk could not be read from the network yet. Until it can, no answer and no Agreement is signed for it. The program tries again by itself.';
export const TALK_CHECK_GONE = 'A check of this price talk was withdrawn or replaced on the network. The talk cannot go on, and no answer and no Agreement is signed for it.';
// Prints when the state of a record changes, not at every try. A record that is gone stays gone.
function talkSentences(log) {
  const told = new Map();
  return (job, direction, sentence) => {
    const key = job + '/' + direction, last = told.get(key);
    if (last === sentence || last === TALK_CHECK_GONE) return;
    if (!sentence) { told.delete(key); return; }
    told.set(key, sentence);
    log(sentence + ' Order: ' + job);
  };
}

// Snapshot release policy once. Re-read the clock and the exact durable entry on each check.
// The release checkpoint must exist. Each read then walks from the newest block proven here at or below the CREATE.
function recordReaders(inputs, { stored, signing }, { seller, admission, signal, log, talk, tell }) {
  const { chain, recordProof: proof } = inputs;
  if (stored !== twoSidedParts.stored) {
    const finalResultFrom = proof?.finalResultFrom;
    if (finalResultFrom !== 'not-active' && !count(finalResultFrom)) missingProof('final_result');
    return { limits: EVIDENCE_HARD_LIMITS, finalResultFrom, forSource: () => ({ own: stored, peer: stored }) };
  }
  const start = startFor(chain, signing, null);
  if (!start.checkpoint || !count(start.checkpoint.height) || !/^[0-9a-f]{64}$/.test(start.checkpoint.hash)) missingProof('start_block');
  if (!proof) missingProof('record_proof');
  const { maxFutureSkewMs, finalResultFrom } = proof;
  function clock() {
    let time;
    try { time = proof.clock(); } catch { /* unreadable clock */ }
    if (!count(time?.clockUncertaintyMs) || !count(time?.evaluatedAtMs)) {
      log('two_sided_clock_bound_missing');
      missingProof('clock_bound');
    }
    return { evaluatedAtMs: time.evaluatedAtMs, clockUncertaintyMs: time.clockUncertaintyMs };
  }
  clock();
  if (!count(maxFutureSkewMs)) missingProof('future_skew');
  if (finalResultFrom !== 'not-active' && !count(finalResultFrom)) missingProof('final_result');
  if (typeof proof.readTransaction !== 'function') missingProof('transaction_reader');
  if (typeof proof.journalFor !== 'function') missingProof('journal');
  const readTransaction = (hash, stop) => proof.readTransaction(hash, stop);
  const renewed = new Map();
  function forSource(source, { recordStart, recordReached }) {
    const bind = direction => async ({ record, receipt, logicalAddress }) => {
      if (signal.aborted) return false;
      try {
        const job = record.jobId, own = direction === 'own';
        const expectedWriter = own ? seller : admission().admissionRecord(job)?.buyer;
        if (!expectedWriter || record.signature?.signer !== expectedWriter) return false;
        const hash = receipt.transactionRef.value;
        const journal = own ? await proof.journalFor(job, logicalAddress, hash) : undefined;
        if (own && (!journal || journal.logicalName !== logicalAddress || journal.txRef !== hash)) {
          log('two_sided_journal_entry_missing');
          return false;
        }
        if (signal.aborted) return false;
        let why = 'record-mismatch';
        const request = { record, receipt, logicalAddress, direction, expectedWriter, journal,
          signal, start, startAt: recordStart, onReached: recordReached, onUnknown: reason => { why = reason; },
          source, clock, maxFutureSkewMs, finalResultFrom, readTransaction, ...(talk && { renewed }) };
        const proven = await stored(request);
        if (!proven && !signal.aborted) log('two_sided_record_unproven: ' + why);
        if (talk) {
          const gone = !proven && await isRecordGone(request);
          if (!signal.aborted) tell(job, direction, proven ? null : gone ? TALK_CHECK_GONE : TALK_CHECK_AGAIN);
        }
        return proven;
      } catch { return false; }
    };
    return { own: bind('own'), peer: bind('peer') };
  }
  return { limits: twoSidedParts.storageLimits(maxFutureSkewMs), finalResultFrom, forSource };
}

// A receipt is usable in either direction only for this exact record, writer and address.
// The adapter authenticates the CREATE. The independent storage check must also succeed.
async function provenRead(read, { logicalAddress, record, signal, stored }) {
  const receipt = read?.receipt;
  if (signal.aborted || read?.status !== 'present') return false;
  try { decodeDemosAnchorReceiptProof(receipt); } catch { return false; }
  return receipt.logicalAddress === logicalAddress && receipt.writer === record.signature.signer
    && receipt.contentHash === contentHash(record) && contentHash(read.artifact) === receipt.contentHash
    && await stored({ record, receipt, logicalAddress, signal }) === true && !signal.aborted;
}

// Only the active reader's exact owner/name match supplies a pointer. The
// signed CREATE and the executed transaction still have to authenticate.
async function peerCreate(recordProof, hash, storageAddress, signal) {
  signal.throwIfAborted();
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new Error('missing peer CREATE');
  const { row } = await recordProof.readTransaction(hash, signal);
  if (signal.aborted || row.hash !== hash || row.status !== 'confirmed' || row.content.to !== storageAddress) {
    throw new Error('unverified peer CREATE');
  }
  return { hash: row.hash, content: row.content, signature: row.signature };
}

function counterpartyPorts({ inputs, admission, seller, signal, stored, recordProven, now, log }) {
  const { reader } = inputs;
  async function receiptOf(record, callSignal) {
    const readSignal = callSignal ? AbortSignal.any([signal, callSignal]) : signal;
    if (readSignal.aborted || !record?.signature?.signer) return null;
    const { jobId, evaluatedParty } = record;
    const row = admission().admissionRecord(jobId);
    if (row?.seller !== seller || evaluatedParty !== seller || row.buyer !== record.signature.signer) return null;
    const logicalAddress = compositeVerificationAddress(jobId, seller);
    const artifactKind = 'CompositeVerificationRecord', expectedWriter = row.buyer;
    try {
      recordProven(jobId);
      // Active SR-2 reads do not echo the signed input. Keep the original
      // projection for this invocation only, including reauthentication.
      let signedProjection;
      const read = await reader.read(logicalAddress, { expectedWriter, expectedArtifactKind: artifactKind, signal: readSignal,
        async [READ_PEER_CREATE](hash, address, stop) {
          signedProjection = await peerCreate(inputs.recordProof, hash, address, stop);
          return signedProjection;
        } });
      if (!signedProjection) return null;
      if (!await provenRead(read, { logicalAddress, record, signal: readSignal, stored })) return null;
      const { receipt } = read;
      const verdict = await reader.verifyReceipt({ receipt, logicalAddress, artifact: record, expectedWriter, artifactKind, signedProjection, signal: readSignal });
      if (readSignal.aborted || verdict !== 'valid') return null;
      recordProven(jobId, 2);
      return { from: 'chain', receipt };
    } catch (error) {
      // The code alone. Anything else an error carries can hold the record, an address or a signature.
      const code = error?.code;
      log('two_sided_peer_record_unread: ' + (typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(code) ? code : 'unknown'));
      return null;
    }
  }
  // No operator recipe authority is available. The provider scopes the presence checks to one verified presentation.
  const deps = { nowMs: now, resolve: async () => null, resolveRecipe: async () => null,
    isRecipeSignerAuthorized: () => false, isVerifyResultSignerAuthorized: () => false,
    verifyAuthorityAttestation: () => 'unresolved', verify: verifyComponent,
    resolvePublicKey: ({ signer }) => canonicalDemosAgentPublicKey(signer) ? signer : null };
  return { prepareSellerAnswer, checkAnswer, otherSide, possibleRequirements, expectedEvaluations,
    BASE_REQUIREMENT, signedRecord, receiptOf, deps };
}

function sellerRecordPorts({ vetStore, seller, anchor, runCreate, signBytes, signal, ended, stored, recordProven }) {
  const signatures = { resolvePublicKey: signature => signature.signer === seller ? seller : null, verify: verifyComponent };
  async function sign({ operationId, bytes, lastCheck }) {
    const matches = (await vetStore.entries()).filter(([, row]) => row?.evaluator === seller && row.operationId === operationId);
    if (matches.length !== 1 || !matches[0][1].body?.jobId) throw new Error('seller record unavailable');
    const lane = 'job-' + matches[0][1].body.jobId;
    const currentAuthorization = () => { signal.throwIfAborted(); lastCheck(); return true; };
    return signRetainedInPass({ runCreate, operationId, lane, operationClass: 'job-create', currentAuthorization, twoSided: true }, async () => {
      currentAuthorization();
      return Buffer.from(await signBytes(bytes)).toString('base64url');
    });
  }
  async function write({ logicalAddress, record, lastCheck, signal: callSignal }, recoverOnly = false) {
    const readSignal = callSignal ? AbortSignal.any([signal, callSignal]) : signal;
    const artifactKind = 'CompositeVerificationRecord';
    const input = { logicalAddress, artifactKind, fresh: true };
    const failed = record.overallDecision !== 'pass', job = failed ? '/' + record.jobId : record.jobId;
    recordProven(job, 0, failed, !recoverOnly);
    let read = await anchor.readRetained({ ...input, proofOfNoIntent: true }, { resend: false, signal: readSignal });
    if (read?.status !== 'present') {
      if (recoverOnly || !isProvenUnsignedAbsence(read)) return null;
      const scope = { hash: contentHash(record), active: true, ended: () => ended(record) };
      const authorize = () => {
        signal.throwIfAborted();
        lastCheck();
        if (record.overallDecision !== 'pass' && !scope.ended()) throw new Error('unpaid closing not established');
        return true;
      };
      authorize();
      try {
        read = await withClosedVetWrite(scope, () => anchor.publish({ logicalAddress, artifactKind, artifact: record,
          awaitInclusion: true, authorize, authorizeSigning: authorize, currentAuthorization: authorize, operationClass: 'job-create' }));
      } finally { scope.active = false; }
    }
    if (record.signature?.signer !== seller || !await provenRead(read, { logicalAddress, record, stored, signal: readSignal })) return null;
    const { receipt } = read;
    const verdict = await anchor.verifyReceipt({ ...input, receipt, artifact: record, verifier: seller });
    if (readSignal.aborted || verdict !== 'valid') return null;
    recordProven(job, failed ? 3 : 1);
    return receipt;
  }
  return { sign, write, recover: request => write(request, true), signatures };
}

function schedule(work, period, { signal, track, log }) {
  let running = false;
  function tick() {
    if (running || signal.aborted) return;
    running = true;
    return track(work).catch(() => { if (!signal.aborted) log('Seller background reading unavailable.'); }).finally(() => { running = false; });
  }
  const timer = setInterval(tick, period);
  timer.unref();
  signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  return tick();
}

const REQUIRED_FUNCTION_PARTS = Object.freeze([
  'createSellerDirectedVet', 'createSellerReplies', 'createUnpaidReservation', 'createSellerVetRowState',
  'createCheckEnd', 'recoverSellerVetAtStartup', 'requiredStanding', 'stored', 'provePayment', 'trustFrom',
]);

function missingPart(part) {
  throw Object.assign(new TypeError(`two-sided seller part missing: ${part}`), { code: 'two_sided_part_missing', part });
}

function isValidSigningRules(signing) {
  return Boolean(signing) && typeof signing === 'object'
    && Number.isSafeInteger(signing.shardSize) && signing.shardSize >= 1
    && typeof signing.commitLock === 'boolean'
    && (signing.widePoolFrom === null || (Number.isSafeInteger(signing.widePoolFrom) && signing.widePoolFrom >= 0));
}

function assertTwoSidedParts(parts, { chain, needsNodeSource }) {
  for (const name of REQUIRED_FUNCTION_PARTS) {
    if (typeof parts[name] !== 'function') missingPart(name);
  }
  if ((parts.createSellerDirectedVet === twoSidedParts.createSellerDirectedVet || Object.hasOwn(parts, 'createOwnRecord'))
    && typeof parts.createOwnRecord !== 'function') missingPart('createOwnRecord');
  if (needsNodeSource && typeof parts.createDemosSource !== 'function') missingPart('createDemosSource');
  if (Object.hasOwn(parts, 'provenLink') && parts.provenLink !== undefined && typeof parts.provenLink !== 'function') missingPart('provenLink');
  if (!isValidSigningRules(parts.signing)) missingPart('signing');
  if (!chain?.genesisHash) missingPart('chain.genesisHash');
}

/** One provider, one transport store and one stop signal for the lifetime of the seller. */
export function wireTwoSidedHost({ context, db, store, dataDirectory, seller, listing, profile, admission, agent,
  inspectWireOperation, track, stopped, signal, now, log = writeDiagnosticLine }, parts = twoSidedParts) {
  const inputs = providers.get(context);
  if (!inputs || !parts) throw new TypeError('two-sided seller capabilities required');
  if (parts === twoSidedParts && inputs.release) parts = { ...parts, signing: inputs.release.signing };
  assertTwoSidedParts(parts, { chain: inputs.chain, needsNodeSource: !inputs.nodeSource });
  const ages = readAgeSetting(inputs.credentialAges);
  if (!ages.ok) throw Object.assign(new TypeError(ages.error.reason), { code: ages.error.code });
  const talk = listing.pricing?.kind === 'negotiable';
  const tell = talkSentences(log);
  const records = recordReaders(inputs, parts, { seller, admission, signal, log, talk, tell });
  providers.set(context, { policyDigest: inputs.policyDigest });
  const { createSellerDirectedVet, createOwnRecord, createSellerReplies, createUnpaidReservation, createSellerVetRowState,
    createCheckEnd, recoverSellerVetAtStartup, requiredStanding, signing } = parts;
  const { provider, vetStore, chosen, chain, node, fetchImpl } = inputs;
  const host = { db, now, signal, seller, track, log };
  const { buyerAdmission, buyerListed, ownList } = buyerChecks({ ...host, admission, store });
  const readIdentity = inputs.readIdentity ?? identityReader(inputs);
  const credentials = {
    ...credentialPorts({ ...host, readIdentity, domainRecipe: inCodeDomainRecipe(null), provenLink: parts.provenLink }),
    limits: ageLimits(ages.value),
  };
  const decision = buyerDecisionPorts(createOwnRecord, credentials, listing);
  const buyerCredentials = { seller, listing, policyDigest: inputs.policyDigest, save: credentials.save,
    read: credentials.read, limits: credentials.limits, saved: jobId => directedVet.saved(seller, jobId) };
  const links = ownLinks({ ...host, dataDirectory, chosen, readIdentity });
  const nodeSource = inputs.nodeSource ?? parts.createDemosSource({ node, limits: records.limits, fetchImpl });
  // An aborted order never opens again. A released place belongs to an order that was delivered or closed unpaid.
  // An unreadable order has not ended.
  function orderEnded(jobId) {
    try { return admission().admissionRecord(jobId)?.state === 'aborted' || store.jobSlotReleased(jobId) === true; }
    catch { return false; }
  }
  const blocks = blockChecks({ ...host, chain, signing, nodeSource, orderEnded, finalResultFrom: records.finalResultFrom, talk }, parts);
  const storage = records.forSource(nodeSource, blocks);
  const { recordProven } = blocks;
  const unpaid = jobId => {
    const { commitment, payment, attempt } = reservation.facts(jobId);
    return commitment === 'none' && payment === 'none' && attempt === 'none';
  };
  function ended(record) {
    const row = admission().admissionRecord(record.jobId);
    return ['fail', 'indeterminate', 'error'].includes(record.overallDecision) && record.signature.signer === seller
      && row?.seller === seller && row.buyer === record.evaluatedParty
      && (row.state === 'aborted' || settledWithoutContext(row)) && unpaid(record.jobId);
  }
  function purchaseOpen(jobId) {
    const row = admission().admissionRecord(jobId);
    if (signal.aborted || stopped() || row?.seller !== seller || !['admitted', 'running'].includes(row.state)
      || canonicalize(store.purchaseProfile(jobId)) !== canonicalize(profile) || !unpaid(jobId)) {
      throw new SellerTransportError('PROFILE-JOB-HELD', 503);
    }
    recordProven(jobId, 0, true, true);
  }
  async function checkUnsigned(jobId, buyer) {
    const logicalAddress = compositeVerificationAddress(jobId, buyer);
    const read = await inputs.anchor.readRetained({ logicalAddress, artifactKind: 'CompositeVerificationRecord',
      fresh: true, proofOfNoIntent: true }, { resend: false });
    if (!isProvenUnsignedAbsence(read)) return false;
    purchaseOpen(jobId);
    return true;
  }
  const replies = createSellerReplies();
  const peer = counterpartyPorts({ inputs, admission, seller, signal, stored: storage.peer, recordProven, now, log });
  let directedVet, reservation, endCheck, vetRowState, decisions, ownPorts, registry;
  function bind() {
    if (directedVet) throw new TypeError('seller checks already bound');
    const transaction = admission();
    // With no recipe release, existing party-store records can still be inspected.
    // The production guard below refuses new decisions without that release.
    if (inputs.release?.recipes) decisions = decisionRows({ db, store, seller, listing, transaction, credentials, buyerCredentials });
    const rows = decisions?.rows ?? vetStore;
    ownPorts = sellerRecordPorts({ ...inputs, vetStore: rows, seller, signal, ended, stored: storage.own, recordProven });
    const vet = createSellerDirectedVet({ createOwnRecord: decision.own, store: rows, admission: decisions?.admission ?? transaction, purchaseOpen, buyerListed, now,
      ...ownPorts });
    registry = sellerRegistry(inputs.release?.recipes, dataDirectory, now);
    directedVet = inputs.release?.recipes || parts.stored === twoSidedParts.stored ? Object.freeze({ ...vet, async decide(question, saveCredentials) {
      const pin = await registry(question?.session?.job);
      return vet.decide({ ...question, registry: pin }, binding => {
        if (transaction.admissionRecord(binding.jobId)?.presentationHash !== sha256Hex(canonicalize(question.presented.bundle))) {
          throw new SellerTransportError('operation_uncertain', 503);
        }
        return saveCredentials(binding);
      });
    } }) : vet;
    reservation = createUnpaidReservation({ admission: transaction, seller, inspectWireOperation,
      retainsCommitmentWork: agent.retainsCommitmentWork, retainsPaymentWork: agent.retainsPaymentWork, holdsRecordedPayment: agent.holdsRecordedPayment });
    vetRowState = createSellerVetRowState({ directedVet, admission: transaction, seller });
    endCheck = createCheckEnd({ reservation, directedVet, seller, track, onError: () => log('Seller check held.') });
    provider.bindCounterparty({ ...peer,
      counterparty: replies.counterparty, directedVet, endCheck, readRegistry: jobId => registry(jobId, true), ownCredentialClaims: links.claims });
    // The answer is staged during the first decision. Its mark then saves it with the date and the operation id.
    return { directedVet, endCheck, credentials: decision.credentials, registry, BASE_REQUIREMENT, checkUnsigned };
  }
  async function recover() {
    const recovery = await recoverSellerVetAtStartup({ admission: admission(), directedVet, track, stopped: () => signal.aborted || stopped(),
      onEntryError: () => log('Seller check held.') });
    if (!signal.aborted) {
      schedule(blocks.refresh, HOUR, host);
      await schedule(links.refresh, 24 * HOUR, host);
    }
    return recovery;
  }
  function checkStanding(jobId, bundleHash) {
    let read, ended = false;
    try {
      const requirement = listing.buyerRequirement;
      const demand = requirement?.required ? timedRequirement(requirement) : requirement;
      if (requiredStanding(demand, null, now()) !== 'current') {
        read = admission().credentialRead(jobId, { forSigning: true });
        const at = now();
        if (read?.jobId !== jobId || typeof bundleHash !== 'string' || read.bundleHash !== bundleHash ||
            !Number.isSafeInteger(at) || at < read.judgedAt) throw new TypeError();
        if (!read.ended && !Number.isSafeInteger(read.countsUntil)) throw new TypeError();
        ended = Boolean(read.ended) || at > read.countsUntil;
      }
      if (!ended && !decisions) return;
      if (!ended) {
        // The read saved with the decision must hold as well. The stricter answer wins.
        const decided = decisions.credentialRead(jobId);
        if (decided?.jobId !== jobId || typeof bundleHash !== 'string' || decided.bundleHash !== bundleHash) throw new TypeError();
        const standing = requiredStanding(requirement, decided, now());
        if (standing === 'current') return;
        if (standing !== 'ended') throw new TypeError();
      }
    } catch {
      if (read === null) {
        endCheck(jobId, { sign: false });
        track(() => admission().recheckBuyer(jobId, bundleHash)).catch(() => log("The seller could not recheck the buyer's credentials."));
      }
      throw new SellerTransportError('PROFILE-JOB-HELD', 503);
    }
    if (read?.ended === 'unavailable') {
      throw new SellerAgentError('PROFILE-JOB-MISSING', 'Your earlier check could not be verified. Start a new purchase so the seller can read your credentials again.', 409);
    }
    log("The time limit of the buyer's check ran out.");
    if (!read?.ended) endCheck(jobId, { sign: false });
    throw new SellerAgentError('PROFILE-JOB-MISSING', 'Your check expired. Start a new purchase so the seller can read your credentials again.', 409);
  }
  function beforeSigning(jobId, bundleHash) {
    try { buyerListed(jobId); }
    catch (error) {
      if (['ADMISSION-NOT-LISTED', 'ADMISSION-OTHER-VERSION', 'ADMISSION-OTHER-SESSION', 'ADMISSION-OTHER-PARTY', 'ADMISSION-MISSING'].includes(error.code)) {
        throw new SellerTransportError('buyer_access_closed', 403);
      }
      throw new SellerTransportError('PROFILE-JOB-HELD', 503);
    }
    checkStanding(jobId, bundleHash);
  }
  function commitmentStart(jobId, bundleHash) {
    const start = blocks.proofStart();
    if (!start) throw new SellerTransportError('PROFILE-JOB-HELD', 503);
    beforeSigning(jobId, bundleHash);
    return start;
  }
  // Same key and descriptor as agreement-context's partyVetState. Never search another job for an answer.
  async function readVetPair({ jobId, evaluations, context, buyerBundle, sellerBundle, buyerChallenge }, limits) {
    assertKitOperationAdmitted('twoSidedHost.readVetPair');
    const fail = () => { throw new SellerTransportError('PROFILE-JOB-HELD', 503); };
    const same = (left, right) => canonicalize(left) === canonicalize(right);
    const key = 'party-vet/' + sha256Hex(canonicalize([seller, jobId]));
    const kept = await vetStore.read(key);
    const { generatedAt = null, ...input } = context.input; // A range context has no Agreement time and keeps null.
    const life = kept?.lifecycle;
    if (kept?.version !== 'dacs-devnet-demo-party-vet-state/v2' || kept.writer !== seller || kept.jobId !== jobId ||
        !life?.times.includes(generatedAt) || !(life.state === 'open' || (life.state === 'selected' && life.selected === generatedAt)) ||
        !same(kept.binding.buyerIdentityBundle, buyerBundle) || !same(kept.presentation.bundle, sellerBundle) ||
        !same(kept.seller, { input, vetRequirements: context.vetRequirements }) ||
        contentHash(kept.counterpartyRecord) !== input.seller.vetRecordRef.contentHash) fail();

    const row = await directedVet.saved(seller, jobId);
    if (!row) fail();
    const hash = row.registryHash, record = signedRecord(row);
    // The record answers the question saved with the buyer's challenge (savedEvaluationFor). It also names this job's profile, chain and orchestrator.
    const about = evaluations.sellerAboutBuyer, bound = store.purchaseProfile(jobId);
    const asked = { ...about, session: { ...about.session, profile: sha256Hex(canonicalize(bound)), chain: bound.chainIdentity,
      parties: { ...about.session.parties, orchestrator: seller } } };
    if (!row.receipt || row.evaluator !== seller || row.evaluation !== evaluationDigest(asked) ||
        !/^[0-9a-f]{64}$/.test(hash) || hash !== row.presence?.sessionRecipeRegistrySnapshotHash ||
        !same(record, kept.directedRecord) || contentHash(record) !== input.buyer.vetRecordRef.contentHash) fail();
    // The saved hash must still be this job's own pin. This read never creates one.
    if (inputs.release?.recipes) {
      const pinned = await registry(jobId, true);
      if (pinned?.jobId !== jobId || pinned.snapshotHash !== hash) fail();
    }
    const answers = {
      sellerAboutBuyer: checkAnswer(buyerBundle, { ...buyerChallenge, for: evaluations.sellerAboutBuyer }),
      buyerAboutSeller: checkAnswer(sellerBundle, kept.presentation.challenge),
    };
    if (!same(answers.buyerAboutSeller.presented.for, evaluations.buyerAboutSeller)) fail();
    const answer = bundle => Object.values(answers).find(item => same(item.presented.bundle, bundle));
    const deps = { ...peer.deps, isSessionRecipeRegistrySnapshotAuthenticated: asked => asked === hash,
      verifyIdentityPresentation: ({ bundle }) => Boolean(answer(bundle)),
      isPresentedClaimControlled: ({ bundle, claim }) => answer(bundle)?.claims.some(c => c.ref === claim.ref && c.standing === CONTROL_PROVED) };

    // Authenticate the seller's retained CREATE without publishing. Only observation times may differ.
    const identity = receipt => {
      const fields = { ...receipt };
      for (const name of ['observedAt', 'evidence']) delete fields[name];
      const { nativeRead: read, ...proof } = decodeDemosAnchorReceiptProof(receipt), nativeRead = { ...read };
      delete nativeRead.observedAt;
      return { fields, proof, nativeRead };
    };
    limits.signal.throwIfAborted();
    const peerAbort = new AbortController();
    const onAbort = () => peerAbort.abort(limits.signal.reason);
    limits.signal.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => limits.signal.removeEventListener('abort', onAbort);
    const peerRead = Promise.resolve().then(() => peer.receiptOf(kept.counterpartyRecord, peerAbort.signal));
    peerRead.catch(() => {});
    const ownRead = Promise.resolve().then(() => ownPorts.recover({ logicalAddress: input.buyer.vetRecordRef.anchor.locator, record, signal: limits.signal }));
    const [ownResult] = await Promise.allSettled([ownRead]);
    if (limits.signal.aborted || ownResult.status === 'rejected') {
      peerAbort.abort();
      cleanup();
      limits.signal.throwIfAborted();
      throw ownResult.reason;
    }
    const fresh = ownResult.value;
    if (!fresh || !same(identity(row.receipt), identity(fresh))) {
      peerAbort.abort();
      cleanup();
      fail();
    }
    peerRead.then(cleanup, cleanup);
    const receiptOf = async copy => {
      limits.signal.throwIfAborted();
      if (!same(copy, kept.counterpartyRecord)) {
        peerAbort.abort();
        fail();
      }
      const found = await peerRead;
      if (!found && talk && !limits.signal.aborted) {
        // No reading found the record. The saved receipt still names its write, so the operator is told what became of it.
        const receipt = (await vetStore.read(copies))?.proven?.[0]?.receipt;
        if (receipt) await storage.peer({ record: copy, receipt, logicalAddress: receipt.logicalAddress });
        else tell(jobId, 'peer', TALK_CHECK_AGAIN);
      }
      return found;
    };
    // Read every saved peer copy. Do not repair a missing copy or cache a receipt during admission.
    const copies = vetKey(buyerBundle.presentedBy, jobId) + '/copies';
    const vetRows = {
      async read(key) {
        const value = await vetStore.read(key);
        if (key === copies) {
          const entry = value?.proven?.[0];
          if (!entry || entry.pending || entry.content !== input.seller.vetRecordRef.contentHash ||
              entry.id !== sha256Hex(canonicalize(kept.counterpartyRecord))) fail();
        }
        return value;
      },
      update: () => undefined,
    };
    const presented = { sellerAboutBuyer: answers.sellerAboutBuyer.presented, buyerAboutSeller: answers.buyerAboutSeller.presented };
    return { row, presented, deps, sessionRecipeRegistrySnapshotHash: hash, vetRows, arrived: [], receiptOf };
  }
  return { bind, recover, buyerAdmission, replies: replies.handler,
    admission: { buyerCredentials, vetRowState: jobId => vetRowState(jobId), paymentExposed: jobId => !unpaid(jobId) },
    agent: { local: { profile, policyDigest: inputs.policyDigest }, expectedEvaluations, otherSide, ownSide, decidePair, readVetPair,
      readKept: jobId => vetStore.read('party-vet/' + sha256Hex(canonicalize([seller, jobId]))), commitmentStart, finalResultFrom: records.finalResultFrom, listed: blocks.listed, beforeSigning, ownList, readSavedRequest: id => store.readSavedRequest(id) } };
}
