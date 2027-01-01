import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  authenticateInCodeRecipeSnapshot, createFsFencedSessionStore, ed25519Verify, publicKeyFromRaw, sha256Hex,
  pinSessionRecipeRegistrySnapshot, recoverSessionRecipeRegistrySnapshot,
  SESSION_RECIPE_REGISTRY_SNAPSHOT_CHECKPOINT_KEY, decodeDemosAnchorReceiptProof, DACS_STANDARD_PIN,
  DEMOS_CCI_RESPONSE_LIMITS, contentHash, readListedSocialLinks,
} from "@kynesyslabs/dacs";
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION, admitParticipant, expectParticipant, stillAdmitted } from '@kynesyslabs/dacs/ingress/v1';
import { EVIDENCE_HARD_LIMITS, catchUp, paymentProgressStatus, startFor } from '@kynesyslabs/dacs/evidence';
import { fetchBoundedJson } from '../util/http.mjs';
import { twoSidedParts } from './two-sided-parts.mjs';
import { OWN_LIST_TABLE, createOwnListStore } from './own-list-store.mjs';
import { readSavedRequestFromDb } from './seller-saved-request.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';
import { walkReader, count } from "./two-sided-vet-ports.mjs";

const HOUR = 3_600_000;
const own = Object.freeze({ base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS });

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

function blockChecks({ db, chain, signing, nodeSource, signal, track, log, now, orderEnded, finalResultFrom }, { trustFrom, provePayment, catchUp: walk = catchUp }) {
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
      if (proof.get(genesisHash, address, row.mask).mask === 3) free.run(genesisHash, address);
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

// Snapshot release policy once. Re-read the clock and the exact durable entry on each check.
// The release checkpoint must exist. Each read then walks from the newest block proven here at or below the CREATE.
function recordReaders(inputs, { stored, signing }, { seller, admission, signal, log }) {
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
        const proven = await stored({ record, receipt, logicalAddress, direction, expectedWriter, journal,
          signal, start, startAt: recordStart, onReached: recordReached, onUnknown: reason => { why = reason; },
          source, clock, maxFutureSkewMs, finalResultFrom, readTransaction });
        if (!proven && !signal.aborted) log('two_sided_record_unproven: ' + why);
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
