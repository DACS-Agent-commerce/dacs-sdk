import timers from 'node:timers/promises';
import { createRequire } from 'node:module';
import {
  BASE_REQUIREMENT, DACS_STANDARD_PIN, NO_CHOICE, ageLimits, canonicalize, contentHash, inCodeDomainRecipe, readAgeSetting, readCredentials,
  identityBundleHash, isIdentityBundle, requiredStanding, requirementFor, requirementHash, sha256Hex,
  unprovenDomainLink as nodeCannotProveDomainLink,
} from '@kynesyslabs/dacs';
import { EVIDENCE_HARD_LIMITS, provePayment, readRecordReceipt, startFor, trustFrom } from "@kynesyslabs/dacs/evidence";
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
  const checkedRecords = { begin: records.begin, agreementStored: records.agreementStored, async fetch(job, pending) {
    const found = await records.fetch(job, pending);
    let historyLimit;
    return { ...found, get historyLimit() { return historyLimit; }, async receiptOf(record) {
      const candidate = await found.receiptOf(record);
      if (candidate?.from !== 'chain' || !candidate.receipt || record.jobId !== job) return null;
      const proof = await proofFor(job, record, candidate.receipt);
      return proof ? readRecordReceipt({ ...proof, record, receipt: candidate.receipt,
        onHistoryLimit(progress) { historyLimit = progress; } }) : null;
    } };
  } };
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

// Only the bare genesis key can start a payment. A record can also use earlier checked segments.
const blockRows = `SELECT CAST(height AS TEXT) AS height, hash, pairs FROM checked_blocks
  LEFT JOIN checked_block_refresh USING (genesis_hash, height, hash)`;

function blockRow(db, genesis) {
  return db.prepare(blockRows + ' WHERE genesis_hash = ?').get(genesis);
}

function checkedBlock(row, genesisHash) {
  if (!row) return null;
  try {
    const block = JSON.parse(row.pairs);
    if (validStart(block, { genesisHash }) && String(block.height) === row.height && block.hash === row.hash) return block;
  } catch { /* Ignore damaged cache entries. */ }
  return null;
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
