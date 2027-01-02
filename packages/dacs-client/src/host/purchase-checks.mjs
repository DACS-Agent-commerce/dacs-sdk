import timers from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  BASE_REQUIREMENT, DACS_STANDARD_PIN, NO_CHOICE, ageLimits, canonicalize, contentHash, inCodeDomainRecipe, readAgeSetting, readCredentials,
  identityBundleHash, isIdentityBundle, requiredStanding, requirementFor, requirementHash, sha256Hex,
  unprovenDomainLink as nodeCannotProveDomainLink,
} from '@kynesyslabs/dacs';
import { catchUp, EVIDENCE_HARD_LIMITS, provePayment, readRecordReceipt, isRecordGone, startFor, trustFrom } from '@kynesyslabs/dacs/evidence';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION, expectParticipant, profileGate, stillAdmitted } from '@kynesyslabs/dacs/ingress/v1';
import { OperationError } from '../client-errors.mjs';
import { purchaseStore } from '../seams/purchase-store-not-wired.mjs';
import { verifyComponent } from '../dacs/listing-read-only.mjs';
import { validStart } from '../dacs/payment-inclusion.mjs';
import { addressForClaim, canonicalSignature, claimForAddress } from '../signatures.mjs';
import { deepFreeze } from '../util/deep-freeze.mjs';
import { paymentProofChecks } from './payment-proof-checks.mjs';
import { createOwnListStore } from './own-list-store.mjs';

const require = createRequire(import.meta.url);
const unknownWallet = Object.freeze({ signed: 'unknown', claim: 'unknown' });
const unknownAdmission = code => ({ status: 'unknown', code: code ?? 'ADMISSION-LIST-UNREADABLE' });

function credentialReader(db, accountId, identities) {
  const domainRecipe = inCodeDomainRecipe(null);
  return Object.freeze({
    read(input) {
      const checkedBy = accountId.startsWith('local:') ? claimForAddress(accountId.slice(6)) : accountId;
      return readCredentials({ ...input, checkedBy }, {
        listedLinks: account => identities.getIdentities(account, { timeoutMs: 15_000 }),
        // Nodes list linked domains but cannot yet prove the account record behind a link.
        provenLink: nodeCannotProveDomainLink,
        domainRecipe,
        savedPass({ claim, method }) {
          const row = db.prepare(`SELECT pass, valid_until FROM credential_passes
            WHERE checked_by = ? AND claim = ? AND method = ?`).get(checkedBy, claim, method);
          if (!row || row.valid_until < input.evaluatedAt) return null;
          const pass = JSON.parse(row.pass);
          return pass.validUntil === row.valid_until ? pass : null;
        },
      });
    },
  });
}

function savedChecks(db, accountId) {
  function requirementOf(operation) {
    try {
      if (operation.accountId !== accountId) return null;
      const { requirement, requirementHash: hash } = operation.terms.protocol;
      return hash === requirementHash(requirement) ? deepFreeze(structuredClone(requirement)) : null;
    } catch { return null; }
  }

  function credentialsOf(operation) {
    try {
      if (!requirementOf(operation)) return null;
      const { jobId, requirementHash: hash } = operation.terms.protocol;
      const row = db.prepare(`SELECT r.bundle_hash, r.requirement_hash, r.read_at, r.answer,
          c.answer AS accepted, c.answer_hash
        FROM operations o JOIN identity_challenges c ON c.operation_id = o.id
        JOIN credential_reads r ON r.job_id = o.job_id
        WHERE o.id = ? AND o.account_id = ? AND o.job_id = ? AND c.state = 'accepted'`).get(operation.id, accountId, jobId);
      if (!row || row.requirement_hash !== hash || sha256Hex(row.accepted) !== row.answer_hash) return null;
      const bundle = JSON.parse(row.accepted);
      if (!isIdentityBundle(bundle) || identityBundleHash(bundle) !== row.bundle_hash) return null;
      const read = JSON.parse(row.answer);
      if (read.jobId !== jobId || read.bundleHash !== row.bundle_hash || read.judgedAt !== row.read_at
          || !/^[0-9a-f]{64}$/.test(row.bundle_hash) || !Array.isArray(read.credentials)) return null;
      return deepFreeze(read);
    } catch { return null; }
  }

  function requiredCredentials(operation, at) {
    const requirement = requirementOf(operation);
    return requirement ? requiredStanding(requirement, credentialsOf(operation), at) : 'unknown';
  }
  return { requirementOf, credentialsOf, requiredCredentials };
}

// Records count only with a fresh proof of their own CREATE.
export const provenRecords = (records, proofFor) => ({ begin: records.begin, agreementStored: records.agreementStored,
  // Whether a record of a price talk that was proven before is withdrawn or replaced for good. A fixed price never asks.
  async gone(job, record, receipt) {
    const proof = await proofFor(job, record, receipt, true);
    return Boolean(proof?.renewed) && await isRecordGone({ ...proof, record, receipt });
  },
  async fetch(job, pending) {
  const found = await records.fetch(job, pending);
  let newest = 0, historyLimit;
  return { ...found, get historyLimit() { return historyLimit; },
    // Counted from the network's own block numbers, as the last proof of this reading saw them.
    outOfReach: receipt => newest - Number(receipt.blockRef.height) >= EVIDENCE_HARD_LIMITS.maxHistoryBlocks,
    async receiptOf(record) {
      const candidate = await found.receiptOf(record);
      if (candidate?.from !== 'chain' || !candidate.receipt || record.jobId !== job) return null;
      const proof = await proofFor(job, record, candidate.receipt);
      return proof ? readRecordReceipt({ ...proof, record, receipt: candidate.receipt,
        onHistoryLimit(progress) { historyLimit = progress; },
        onAnchor: anchor => { newest = Math.max(newest, anchor); } }) : null;
    } };
} });

// Host-only assembly. The registry, writer, receipt reader, clock and approved session client
// must come from the host. Never infer them from an order, a seller reply or a node response.
export function composeTwoSidedVet({ twoSidedPorts, registry, write, resume, records, clock, db, ops, clientFor, proofFor }) {
  const { accountId, ownList, credentials, requirementFor, currentProfile, releaseProfiles } = twoSidedPorts ?? {};
  const required = { own_list: ownList?.read, credentials: credentials?.read, requirement: requirementFor,
    registry, write, records: records?.fetch, clock, replies: clientFor, database: db?.prepare, operations: ops?.get };
  for (const [name, port] of Object.entries(required)) {
    if (typeof port !== 'function') throw new OperationError('two_sided_' + name + '_required', 'Missing buyer check port ' + name);
  }
  if (currentProfile?.base !== DACS_STANDARD_PIN || currentProfile.revision !== PHASE1_PROFILE_REVISION
    || canonicalize(currentProfile.modules ?? null) !== canonicalize(PHASE1_MODULE_VERSIONS)
    || currentProfile.recordWrites !== 'before-agreement/v1') {
    throw new OperationError('two_sided_profile_required', 'The buyer needs its pinned profile and module versions.');
  }
  if (typeof proofFor !== 'function') {
    throw new OperationError('two_sided_record_proof_required', 'Missing buyer record proof.');
  }
  const { createBuyerReplies } = require('../dacs/seller-replies.mjs');
  const { createTwoSidedVet } = require('../dacs/two-sided-vet.mjs');
  const signatures = Object.freeze({
    resolvePublicKey({ signer }) {
      try { return claimForAddress(addressForClaim(signer)) === signer ? signer : null; }
      catch { return null; }
    },
    verify(input) {
      const { publicKey, signature } = input;
      if (!publicKey || publicKey !== signature?.signer || signatures.resolvePublicKey(signature) !== publicKey
        || typeof signature.value !== 'string' || signature.value.length !== 86) return false;
      try { return canonicalSignature(signature.value) === signature.value && verifyComponent(input); }
      catch { return false; }
    },
  });
  const checkedRecords = provenRecords(records, proofFor);
  const checked = port => async request => {
    const receipt = await port(request);
    if (!receipt) return null;
    const proof = await proofFor(request.record.jobId, request.record, receipt);
    if (proof?.direction !== 'own' || proof.logicalAddress !== request.logicalAddress) return null;
    return (await readRecordReceipt({ ...proof, record: request.record, receipt }))?.receipt ?? null;
  };
  return createTwoSidedVet({ accountId, ownList, credentials, requirementFor, currentProfile, releaseProfiles, registry, clock,
    write: checked(write), ...(resume && { resume: checked(resume) }), records: checkedRecords,
    signatures, replies: createBuyerReplies({ db, ops, clock, clientFor }) });
}

/** Compose the buyer's synchronous purchase checks and the ports for preparing and checking a new purchase. */
export function composePurchaseChecks({
  db, store, ops, journal, claimsKey, now, accountId, chain, nodeSource, currentProfile, signing, evidenceChain = chain, finalResultFrom,
  baseRequirement = BASE_REQUIREMENT, choice = NO_CHOICE, credentialAges, networkName,
}) {
  if (finalResultFrom !== 'not-active' && (!Number.isSafeInteger(finalResultFrom) || finalResultFrom < 0)) {
    throw new TypeError('final_result_required');
  }
  if (typeof credentialAges !== 'function') throw new TypeError('credential_ages_required');
  const ownList = createOwnListStore({ db, accountId });
  const { transaction } = purchaseStore(store);
  const { createProvenUnpaid, closeUnpaid, closingText, walletFactsSync } = require('../dacs/unpaid-closing.mjs');
  const { buyerPolicyDigest, classifyAdmission } = require('../dacs/two-sided-vet.mjs');
  const provenUnpaid = createProvenUnpaid({ db, journal, claimsKey, now });
  const identities = typeof nodeSource?.getIdentities === 'function' ? nodeSource : chain;
  const profile = deepFreeze(structuredClone(currentProfile));

  function admission(operation) {
    try {
      if (operation.accountId !== accountId) return unknownAdmission();
      const { jobId, policyDigest } = operation.terms.protocol;
      const seller = operation.terms.seller.claim;
      const { versionAdmission: record, peer } = operation.state.protocol;
      if (!profile && operation.terms.protocol.partyCheck === 'two-sided') return unknownAdmission('PROFILE-LOCAL-MISSING');
      const { base, revision, modules } = profile;
      const list = ownList.read(accountId);
      if (list === undefined) return unknownAdmission();
      const standing = classifyAdmission(() => stillAdmitted(record, list,
        { base, revision, modules }, { jobId, role: 'seller', party: seller }));
      if (standing.status !== 'ok') return standing;
      let captured = peer;
      if (operation.terms.protocol.partyCheck === 'two-sided') {
        if (!policyDigest) return unknownAdmission('PROFILE-LOCAL-MISSING');
        if (policyDigest !== buyerPolicyDigest(profile) || operation.termsHash !== contentHash(operation.terms)) {
          return unknownAdmission('PROFILE-JOB-POLICY-CHANGED');
        }
        if (peer == null) return unknownAdmission('PROFILE-PEER-MISSING');
        try {
          const { verifiedChallengePeer } = require('../dacs/seller-session-command-client.mjs');
          captured = verifiedChallengePeer(operation);
        } catch { captured = null; }
        if (!captured) return unknownAdmission('PROFILE-PEER-UNKNOWN');
      }
      const verified = profileGate.verify({
        role: 'buyer', jobId, buyer: claimForAddress(operation.terms.buyer.wallet), seller,
        local: { profile, policyDigest }, jobSaved: false, saved: null, peer: captured, admission: record,
        payment: { started: null, proof: null },
      });
      const enabled = verified.ok === true ? profileGate.enable(verified.value) : verified;
      return enabled.ok === true ? standing : unknownAdmission(enabled.error?.code);
    } catch { return unknownAdmission(); }
  }

  // Until the seller has proven who it is, the saved expectation is compared with the buyer's own list.
  // Only the display before Start asks this. Pay and the handout ask `admission`.
  function expectation(operation) {
    try {
      const { accountId: owner, terms, termsHash, state } = operation, { jobId, policyDigest } = terms.protocol;
      const list = owner === accountId && profile ? ownList.read(accountId) : undefined;
      if (list === undefined) return unknownAdmission();
      if (policyDigest !== buyerPolicyDigest(profile) || termsHash !== contentHash(terms)) return unknownAdmission('PROFILE-JOB-POLICY-CHANGED');
      const { base, revision, modules } = profile;
      return classifyAdmission(() => {
        const expected = expectParticipant(list, { base, revision, modules }, { jobId, role: 'seller', party: terms.seller.claim });
        if (!expected.ok || canonicalize(expected.value) === canonicalize(state.protocol.versionAdmission)) return expected;
        return { ok: false, error: { code: 'ADMISSION-OTHER-PARTY' } };
      });
    } catch { return unknownAdmission(); }
  }

  const twoSidedPorts = Object.freeze({
    accountId, ownList, credentials: credentialReader(db, accountId, identities), currentProfile: profile,
    requirementFor(checkableNow) {
      const ages = readAgeSetting(credentialAges());
      if (!ages.ok) return ages;
      const result = requirementFor(baseRequirement, choice, ages.value, checkableNow);
      return result.ok ? Object.freeze({ ...result, credentialLimits: ageLimits(ages.value) }) : result;
    },
  });
  const purchaseChecks = Object.freeze({
    finalResultFrom, ...paymentPorts(db, evidenceChain, signing, nodeSource, finalResultFrom),
    admission, expectation, currentProfile: profile, networkName, closingText, ...savedChecks(db, accountId),
    provenUnpaid(operation) {
      try { return operation.accountId === accountId && provenUnpaid(operation) === true; }
      catch { return false; }
    },
    walletFactsSync(operation) {
      try {
        if (operation.accountId !== accountId) return unknownWallet;
        const wallet = operation.terms.buyer.wallet;
        return walletFactsSync(journal, { wallet, claimsKey: claimsKey(wallet), now: now() });
      } catch { return unknownWallet; }
    },
    closeUnpaid(input) {
      if (input.accountId !== accountId) return { closed: false, facts: null };
      return closeUnpaid({ db, ops, transaction }, { ...input, journal, claimsKey, now });
    },
  });
  return Object.freeze({ twoSidedPorts, purchaseChecks });
}

export function buyerRelease(chain, signing) {
  const requireFact = (ok, fact) => {
    if (!ok) throw new OperationError('two_sided_' + fact + '_required', 'Missing buyer release fact ' + fact);
  };
  requireFact(typeof chain?.genesisHash === 'string' && /^[a-f0-9]{64}$/.test(chain.genesisHash), 'chain');
  requireFact(Number.isSafeInteger(signing?.shardSize) && signing.shardSize > 0
    && typeof signing.commitLock === 'boolean', 'signing');
  requireFact(signing.widePoolFrom === null || (Number.isSafeInteger(signing.widePoolFrom)
    && signing.widePoolFrom >= 0), 'wide_pool');
  const start = startFor(chain, signing, null);
  requireFact(start.checkpoint, 'checkpoint');
  return start;
}

const refreshTable = `CREATE TABLE IF NOT EXISTS checked_block_refresh (
  genesis_hash TEXT PRIMARY KEY, height INTEGER NOT NULL, hash TEXT NOT NULL, pairs TEXT NOT NULL)`;

// Only the bare genesis key can start a payment. A record can also use earlier checked segments.
const blockRows = `SELECT CAST(height AS TEXT) AS height, hash, pairs FROM checked_blocks
  LEFT JOIN checked_block_refresh USING (genesis_hash, height, hash)`;

function blockRow(db, genesis) {
  return db.prepare(blockRows + ' WHERE genesis_hash = ?').get(genesis);
}

function recordBlock(db, genesis, through) {
  const rows = db.prepare(blockRows + ` WHERE genesis_hash IN (?, ? || '/' || height)
    AND height <= ? ORDER BY checked_blocks.height DESC`);
  for (const row of rows.iterate(genesis, genesis, through)) {
    const saved = checkedBlock(row, genesis);
    if (saved) return saved;
  }
  return null;
}

function checkedBlock(row, genesisHash) {
  if (!row) return null;
  try {
    const block = JSON.parse(row.pairs);
    if (validStart(block, { genesisHash }) && String(block.height) === row.height && block.hash === row.hash) return block;
  } catch { /* Ignore damaged cache entries. */ }
  return null;
}

const pendingRecords = `CREATE TABLE IF NOT EXISTS checked_record_starts (
  genesis_hash TEXT NOT NULL, address TEXT NOT NULL, through_height INTEGER NOT NULL,
  PRIMARY KEY (genesis_hash, address)); CREATE TABLE IF NOT EXISTS checked_record_proofs (genesis TEXT, job TEXT, mask INTEGER, PRIMARY KEY (genesis, job))`;
function recordTable(db) {
  db.exec(pendingRecords);
}

const unsaved = new WeakMap();

export function recordHolds(db, genesis, release, ended) {
  if (!unsaved.has(db)) unsaved.set(db, new Map());
  const waiting = Object.assign(unsaved.get(db), { ended });
  return (address, mask = 0, height = release, required = false) => {
    const prev = waiting.get(address);
    waiting.set(address, { genesis, address, height: prev?.height ?? height, mask: (prev?.mask ?? 0) | mask });
    (required ? saveCache : cacheWrite)(db, () => {});
  };
}

function saveCache(db, save) {
  const waiting = unsaved.get(db);
  immediate(db, () => {
    if (waiting?.size) recordTable(db);
    for (const { genesis, address, height, mask } of waiting?.values() ?? []) {
      const row = db.prepare('INSERT INTO checked_record_proofs VALUES (?,?,?) ON CONFLICT DO UPDATE SET mask=mask|excluded.mask RETURNING mask').get(genesis, address, mask);
      if (row.mask === 3) db.prepare('DELETE FROM checked_record_starts WHERE genesis_hash = ? AND address = ?').run(genesis, address);
      else db.prepare('INSERT OR IGNORE INTO checked_record_starts (genesis_hash,address,through_height) VALUES (?,?,?)').run(genesis, address, height);
    }
    save();
  });
  waiting?.clear();
}

function prune(db, genesis, height) {
  const limit = height - (EVIDENCE_HARD_LIMITS.maxHistoryBlocks - 1);
  const anchor = recordBlock(db, genesis, limit);
  if (!anchor) return;
  recordTable(db);
  for (const { job } of db.prepare('SELECT job FROM checked_record_proofs WHERE genesis=?').all(genesis)) {
    if (!unsaved.get(db)?.ended(job)) continue;
    db.prepare('DELETE FROM checked_record_starts WHERE genesis_hash = ? AND address = ?').run(genesis, job);
    db.prepare('DELETE FROM checked_record_proofs WHERE genesis=? AND job=?').run(genesis, job);
  }
  const { floor } = db.prepare('SELECT min(through_height) AS floor FROM checked_record_starts WHERE genesis_hash=?').get(genesis);
  let keep = floor === null ? Infinity : recordBlock(db, genesis, floor)?.height ?? 0;
  const older = db.prepare(`SELECT genesis_hash, height FROM checked_blocks
    WHERE genesis_hash = ? || '/' || height AND height < ? ORDER BY height`).all(genesis, anchor.height);
  const remove = db.prepare('DELETE FROM checked_blocks WHERE genesis_hash = ?');
  const clear = db.prepare('DELETE FROM checked_block_refresh WHERE genesis_hash = ?');
  for (const row of older) {
    if (row.height >= keep) {
      if (older.length > 128) keep = recordBlock(db, genesis, Math.min(Number.MAX_SAFE_INTEGER, row.height + EVIDENCE_HARD_LIMITS.maxHistoryBlocks - 1))?.height ?? row.height;
      continue;
    }
    clear.run(row.genesis_hash);
    remove.run(row.genesis_hash);
  }
}

// If another writer holds the cache, this walk can still use the blocks it verified.
function cacheWrite(db, save) {
  try { saveCache(db, save); }
  catch (error) {
    if (error.code !== 'ERR_SQLITE_ERROR' || (error.errcode & 255) !== 5) throw error;
  }
}

export function recordProgress(db, release, signal) {
  const { chain, signing } = release;
  return {
    startAt(execution) {
      db.exec(refreshTable);
      const saved = recordBlock(db, chain.genesisHash, execution);
      return saved ? startFor(chain, signing, saved) : release;
    },
    onReached(block) {
      signal?.throwIfAborted();
      cacheWrite(db, () => {
        saveSegment(db, chain.genesisHash, block);
        prune(db, chain.genesisHash, block.height);
      });
    },
  };
}

function paymentPorts(db, chain, signing, nodeSource, finalResultFrom) {
  // Each walk owns its refresh window, including advances made during that call.
  function checks() {
    let refresh;
    return paymentProofChecks({
      chain, signing, nodeSource,
      readCheckedBlock: () => checkedBlock(blockRow(db, chain.genesisHash), chain.genesisHash),
      readWalk: (source, from, count, signal) => historyReader(source, signal, () => refresh)(from, count),
    }, {
      startFor(...args) {
        const start = startFor(...args);
        refresh = start.refreshBlocks ?? [];
        return start;
      },
      trustFrom(...args) {
        const start = trustFrom(...args);
        refresh = start.refreshBlocks ?? [];
        return start;
      },
      provePayment: input => provePayment({ ...input,
        ...(input.blockNumber >= finalResultFrom && { result: { source: nodeSource, signal: input.signal } }), onReached(block) {
        refresh = block.refreshBlocks;
        input.onReached?.(block);
      } }),
    });
  }
  let release;
  try { release = buyerRelease(chain, signing); } catch { /* ordinary hosts have no release */ }
  if (release) ({ chain, signing } = release);
  return {
    proofStart: () => release && typeof nodeSource?.fetch === 'function' ? checks().proofStart() : null,
    provePayment: input => checks().provePayment(release ? input : { ...input, proofStart: null }),
  };
}

const NODE_START_WAIT_MS = 50 * 60_000;

// A complete reply only supplies material for the verifier. Only catchUp can advance the checkpoint.
function historyReader(nodeSource, signal, refresh, onWait = null) {
  async function fetch(question) {
    signal?.throwIfAborted();
    let result = await nodeSource.fetch(question, { signal });
    // Only the hourly reader waits for a node that is still starting. It ends before the next hourly read.
    for (let delay = 1000, waited = 0; onWait && waited < NODE_START_WAIT_MS && !result.complete && result.replies?.[0]?.httpStatus === 503;
      waited += delay, delay = Math.min(delay * 2, 60_000)) {
      if (waited === 0) onWait();
      await timers.setTimeout(delay, undefined, { signal });
      signal?.throwIfAborted();
      result = await nodeSource.fetch(question, { signal });
    }
    signal?.throwIfAborted();
    if (result.complete !== true) throw new Error(result.decision.reason);
    const { response } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.replies[0].bytes));
    return { response, reachedTip: result.reachedTip };
  }
  return async function read(from, count) {
    let segment;
    for (;;) {
      try { segment = await fetch({ ask: 'blocks', from, count }); break; }
      catch (error) {
        if (error.message !== 'input-too-large' || count <= 2) throw error;
        count = Math.max(2, Math.floor(count / 2));
      }
    }
    const blocks = segment.response.headers;
    const lists = new Map();
    // The verifier also needs the list that the last block names.
    for (const block of blocks) {
      const hash = JSON.parse(block.contentBytes).validator_set_hash;
      if (lists.has(hash)) continue;
      if (lists.size > EVIDENCE_HARD_LIMITS.maxRosterTransitions) throw new Error('validator-list-changed');
      const { response } = await fetch({ ask: 'validators', height: block.number + 1 });
      lists.set(hash, response.validators);
    }
    const refreshBlocks = [];
    for (const { height } of refresh()) {
      if (height >= from) continue;
      const { response } = await fetch({ ask: 'blocks', from: height, count: 1 });
      refreshBlocks.push(response.headers[0]);
    }
    return { blocks, validatorLists: [...lists.values()], refreshBlocks, reachedTip: segment.reachedTip };
  };
}

function immediate(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// The lease follows the original owner fields so all readers can compare process starts.
function busy(dir, held, retry) {
  const { OS_IDENTITY, START_UNREADABLE, UUID, leaseState } = require('../wallet/holder-incarnation.mjs');
  const { self, runningStart } = OS_IDENTITY;
  const pattern = new RegExp(`^${UUID}:(${UUID}|bt\\d{1,20}):(\\d{1,20}):(\\d{1,20})(?::(${UUID}))?$`);
  const match = pattern.exec(held.owner);
  if (!match || !Number.isSafeInteger(held.pid) || held.pid < 1) throw new Error('process_identity_unavailable');
  const [, boot, ns, start, lease] = match;
  const state = lease && dir ? leaseState(dir, lease) : null;
  if (state === 'held') return true;
  if (lease && (state !== 'free' || !Number.isSafeInteger(held.started_at))) throw new Error('process_lease_unavailable');
  // After one interval the same free lease and process identity can be checked independently of wall time.
  if (lease && held.started_at > Date.now() && (retry.owner !== held.owner || retry.pid !== held.pid || retry.started_at !== held.started_at)) {
    Object.assign(retry, held);
    throw new Error('process_lease_unavailable');
  }
  if (boot !== self.boot) return false;
  if (ns !== self.ns) {
    // Only the kernel lease crosses PID namespaces on this boot.
    if (!lease) throw new Error('process_lease_unavailable');
    return false;
  }
  const current = runningStart(held.pid);
  if (current === START_UNREADABLE) throw new Error('process_identity_unavailable');
  return current === start;
}

function acquire(db, retry) {
  const { OS_IDENTITY: { self }, PROCESS_LEASE_ID, takeLease } = require('../wallet/holder-incarnation.mjs');
  if (!self?.pids) throw new Error('process_identity_unavailable');
  const { file } = db.prepare('PRAGMA database_list').get();
  const dir = file && dirname(file);
  if (dir) takeLease(dir);
  return immediate(db, () => {
    db.exec(`CREATE TABLE IF NOT EXISTS block_catch_up (
      slot INTEGER PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL, started_at INTEGER NOT NULL);
      ${refreshTable}`);
    const held = db.prepare('SELECT owner, pid, started_at FROM block_catch_up WHERE slot = 1').get();
    if (held && busy(dir, held, retry)) return null;
    const fields = [randomUUID(), self.boot, self.ns, self.start];
    if (dir) fields.push(PROCESS_LEASE_ID);
    const owner = fields.join(':');
    db.prepare('INSERT OR REPLACE INTO block_catch_up VALUES (1, ?, ?, ?)').run(owner, process.pid, Date.now());
    return owner;
  });
}

function putBlock(db, key, block, replace) {
  const { height, hash } = block;
  const saved = db.prepare(`INSERT INTO checked_blocks (genesis_hash, height, hash, checked_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(genesis_hash) DO UPDATE SET height = excluded.height, hash = excluded.hash,
    checked_at = excluded.checked_at WHERE height < ? OR ?`).run(key, height, hash, Date.now(), height, replace ? 1 : 0);
  if (saved.changes !== 1) throw new Error('checkpoint_not_advanced');
  db.prepare('INSERT OR REPLACE INTO checked_block_refresh VALUES (?, ?, ?, ?)').run(key, height, hash, JSON.stringify(block));
}

function saveSegment(db, genesis, block) {
  if (!validStart(block, { genesisHash: genesis })) throw new Error('invalid_checkpoint');
  putBlock(db, genesis + '/' + block.height, block, true);
}

function saveBlock(db, genesis, block, damaged) {
  saveCache(db, () => {
    // The first verified segment from the release may be below a damaged index.
    // Replace only the exact bad row we read, never a concurrent repair.
    const current = blockRow(db, genesis);
    const previous = checkedBlock(current, genesis);
    putBlock(db, genesis, block, damaged && isDeepStrictEqual(current, damaged));
    // The hourly walk may have just passed another order's record.
    if (previous) saveSegment(db, genesis, previous);
    prune(db, genesis, block.height);
  });
}

/** Read verified walks in the background. stop() releases the database before the host closes it. */
export function startBlockCatchUp({ db, chain, nodeSource, signing, log, everyMs = 3_600_000 }) {
  const controller = new AbortController();
  const { signal } = controller;
  const retry = {};
  let active = false, owner = null, height = null, reachedTip = false, stopped = null;

  function release() {
    if (!owner) return;
    db.prepare('DELETE FROM block_catch_up WHERE owner = ?').run(owner);
    owner = null;
  }
  function report(reason) {
    try {
      if (typeof log === 'function') log(reason);
      else log?.error(reason);
    } catch { /* Logging cannot change the purchase or the checkpoint. */ }
  }
  function failed(reason) {
    stopped = reason;
    report(reason);
  }
  async function run() {
    if (active || signal.aborted) return;
    active = true;
    try {
      release();
      owner = acquire(db, retry);
      if (!owner) return;
      const genesis = chain.genesisHash.toLowerCase();
      const row = blockRow(db, genesis);
      const saved = checkedBlock(row, genesis);
      let damaged = saved ? null : row;
      const start = startFor(chain, signing, saved);
      height = start.checkpoint?.height ?? null;
      reachedTip = false;
      stopped = null;
      let refresh = start.refreshBlocks ?? [];
      const result = await catchUp({
        start, signal, read: historyReader(nodeSource, signal, () => refresh,
          () => report({ verdict: 'unknown', reason: 'node-starting' })),
        async save(block) {
          signal.throwIfAborted();
          saveBlock(db, genesis, block, damaged);
          damaged = null;
          height = block.height;
          refresh = block.refreshBlocks;
        },
      });
      if (signal.aborted) return;
      reachedTip = result.reachedTip;
      if (result.stopped) failed(result.stopped);
    } catch {
      if (!signal.aborted) failed({ verdict: 'unknown', reason: 'evidence-unavailable' });
    } finally {
      active = false;
      try { release(); }
      catch { failed({ verdict: 'unknown', reason: 'evidence-unavailable' }); }
    }
  }

  const timer = setInterval(run, everyMs);
  timer.unref();
  queueMicrotask(run);
  return Object.freeze({
    stop() {
      clearInterval(timer);
      controller.abort();
      release();
    },
    state: () => deepFreeze({ height, reachedTip, stopped }),
  });
}
