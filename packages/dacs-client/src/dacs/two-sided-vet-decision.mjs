import * as dacs from '@kynesyslabs/dacs';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { OperationError } from '../client-errors.mjs';
import { expireElapsed } from '../host/purchase-ops.mjs';
import { addressForClaim, claimForAddress } from '../signatures.mjs';
import { createBuyerDirectedVet } from './buyer-directed-vet.mjs';

const refuse = (code) => { throw new OperationError(code, code === 'registry_unknown' ? 'not known yet' : 'The purchase cannot continue with this check.'); };

function fixed(operation) {
  const { buyer, seller, protocol: p } = operation.terms;
  const { domain, lei } = p.credentialLimits ?? {};
  if (!p.requirement || ![domain, lei].every(n => Number.isSafeInteger(n) && n > 0) || dacs.requirementHash(p.requirement) !== p.requirementHash) return null;
  return {
    session: { job: p.jobId, parties: { buyer: claimForAddress(buyer.wallet), seller: seller.claim } },
    requirements: { buyerAboutSeller: p.requirement, sellerAboutBuyer: operation.state.protocol.listing.buyerRequirement },
    credentialLimits: p.credentialLimits, deadline: Date.parse(operation.expiresAt),
  };
}

function savedPass(db, owner, { checkedBy, claim, method }) {
  if (checkedBy !== owner) return null;
  const row = db.prepare('SELECT pass, valid_until FROM credential_passes WHERE checked_by = ? AND claim = ? AND method = ?')
    .get(owner, claim, method);
  if (!row) return null;
  let pass;
  try { pass = JSON.parse(row.pass); }
  catch { refuse('credential_state_unknown'); }
  if (pass?.checkedBy !== owner || pass.claim !== claim || pass.method !== method || pass.validUntil !== row.valid_until) refuse('credential_state_unknown');
  return pass;
}

function saveCredentials(db, { read, keep, drop }, checkedBy, hash) {
  db.prepare('INSERT INTO credential_reads VALUES (?, ?, ?, ?, ?)').run(read.jobId, read.bundleHash, hash, read.judgedAt, JSON.stringify(read));
  db.prepare('DELETE FROM credential_passes WHERE checked_by = ? AND valid_until < ?').run(checkedBy, read.judgedAt);
  for (const { claim, method } of drop) {
    db.prepare('DELETE FROM credential_passes WHERE checked_by = ? AND claim = ? AND method = ?').run(checkedBy, claim, method);
  }
  for (const pass of keep) {
    if (pass?.checkedBy !== checkedBy || pass.readFor !== read.jobId || !Number.isSafeInteger(pass.validUntil) ||
      typeof pass.method !== 'string' || !pass.method ||
      !read.credentials.some(c => c?.controlled === true && c.claim === pass.claim && c.method === pass.method && c.standing === 'checked' &&
        c.decision === 'pass' && c.validUntil === pass.validUntil)) refuse('credential_state_unknown');
    db.prepare('INSERT OR REPLACE INTO credential_passes VALUES (?, ?, ?, ?, ?)').run(checkedBy, pass.claim, pass.method, pass.validUntil, JSON.stringify(pass));
  }
}

export function createVetDecision({
  db, store, ops, transaction, rows, registry, credentials, signatures, fetchRecords, currentProfile, payClock, time,
  payment, presentation, buyerPresented, provenUnpaid, byJob, close, purchaseOpen, admitted,
  admission, checkSeller,
}) {
  const inFlight = new Map();
  function own({ answer, question, sign, writer, resume, receipt = null } = {}) {
    return createBuyerDirectedVet({
      createOwnRecord(direction, ports) {
        // keep runs only for a new decision, inside the transaction that writes its body and id.
        const recover = resume ?? (async () => receipt);
        if (!answer) return dacs.createOwnRecord(direction, { ...ports, recover });
        const keep = (job, id) => {
          const { operation: op } = byJob(job);
          if (op.state.protocol.recipeSnapshotHash !== question.registry.snapshotHash) refuse('registry_unknown');
          const hash = op.terms.protocol.requirementHash;
          if (hash !== question.presented.for.requirement || answer.read.jobId !== job ||
            answer.read.bundleHash !== dacs.identityBundleHash(question.presented.bundle)) refuse('credential_state_unknown');
          ports.mark.keep(job, id);
          saveCredentials(db, answer, question.session.parties.buyer, hash);
        };
        return dacs.createOwnRecord(direction, { ...ports, recover, mark: { read: ports.mark.read, keep } });
      },
      db, store, purchaseOpen, admitted, signatures, now: payClock,
      sign: sign ?? (() => refuse('vet_not_passed')), write: writer ?? (() => refuse('vet_not_passed')),
    });
  }
  const saved = op => own().saved(claimForAddress(op.terms.buyer.wallet), op.terms.protocol.jobId);
  const failureOf = row => ({ fail: 'check-failed', indeterminate: 'check-unclear', error: 'check-unclear' })[row?.body.overallDecision];
  function check(op, row) {
    const { jobId, wireProfile, requirementHash, requirement } = op.terms.protocol;
    const terms = fixed(op);
    const writing = row?.writing && !row.receipt;
    if (!terms) return 'record-missing';
    const answer = db.prepare('SELECT * FROM credential_reads WHERE job_id = ?').get(jobId);
    let read;
    if (row) {
      if (!answer || answer.requirement_hash !== requirementHash || row.body.requirementHash !== requirementHash ||
        row.body.bundleHash !== answer.bundle_hash) return 'record-missing';
      try { read = JSON.parse(answer.answer); }
      catch { return 'record-missing'; }
      if (read?.jobId !== jobId || read.bundleHash !== answer.bundle_hash || read.judgedAt !== answer.read_at) return 'record-missing';
    }
    if (canonicalize(wireProfile) !== canonicalize(currentProfile)) return 'program-updated';
    if (!row) {
      if (answer) return 'record-missing';
      const status = checkSeller(op).status;
      if (status === 'unknown') refuse('admission_unknown');
      return status === 'ended' ? 'admission-ended' : null;
    }
    const fail = failureOf(row);
    if (fail) return fail;
    if (writing) return null;
    const status = admission(op).status;
    if (status === 'ended') return 'admission-ended';
    if (status !== 'ok') refuse('admission_unknown');
    const standing = dacs.requiredStanding(requirement, read, payClock());
    if (standing === 'ended') return 'credential-ended';
    if (standing !== 'current') refuse('credential_state_unknown');
    return null;
  }

  function review(operation, row, damaged = false) {
    return transaction(db, () => {
      const job = operation.terms.protocol.jobId;
      const { operation: op, withdrawn } = byJob(job);
      if (payment.ENDED_STATUSES.has(op.status) || withdrawn || !provenUnpaid(op)) return op;
      const key = dacs.vetKey(claimForAddress(op.terms.buyer.wallet), job);
      if (!damaged && canonicalize(rows.read(key)) !== canonicalize(row)) refuse('purchase_store_busy');
      const why = damaged ? 'record-missing' : check(op, row);
      if (why) close(op, why, () => true, Boolean(failureOf(row)));
      else if (!op.state.protocol.walletAnchor && !op.state.protocol.sellerSuspension && !row?.writing &&
        dacs.hasPassed(time(), Date.parse(op.expiresAt))) expireElapsed(ops, op, payClock, provenUnpaid);
      return ops.get(op.accountId, op.id);
    });
  }

  async function inspect(op) {
    try { return review(op, await saved(op)); }
    catch (error) {
      if (error.code !== 'vet.record_changed') throw error;
      return review(op, null, true);
    }
  }

  async function snapshot(jobId, row) {
    const { operation: op } = byJob(jobId);
    const hash = op.state.protocol.recipeSnapshotHash;
    if (row && (!hash || hash !== row.registryHash)) refuse('registry_unknown');
    let pin;
    try {
      const { store, leaseToken, inCode } = await registry({ jobId, snapshotHash: hash });
      const scope = { jobId, sessionStartHash: dacs.sha256Hex(jobId), store, leaseToken, now: payClock() };
      const loaded = await store.load(jobId);
      if (loaded.status !== 'ok' || loaded.record.jobId !== jobId) refuse('registry_unknown');
      const exists = loaded.record.checkpoints.some(c => c.key === dacs.SESSION_RECIPE_REGISTRY_SNAPSHOT_CHECKPOINT_KEY);
      pin = hash === null && !exists
        ? await dacs.pinSessionRecipeRegistrySnapshot({ ...scope, inCode })
        : await dacs.recoverSessionRecipeRegistrySnapshot({ ...scope, currentSnapshot: inCode });
      if (pin.snapshotVersion !== '2' || pin.jobId !== jobId || (hash !== null && pin.snapshotHash !== hash)) refuse('registry_unknown');
    } catch { refuse('registry_unknown'); }
    if (hash === null) transaction(db, () => {
      purchaseOpen(db, jobId);
      admitted(db, jobId);
      const { operation: current } = byJob(jobId), { protocol } = current.state;
      if (protocol.recipeSnapshotHash === pin.snapshotHash) return;
      if (protocol.recipeSnapshotHash !== null) refuse('registry_unknown');
      ops.transition(current.id, current.status, current.status, { event: 'recipes_pinned',
        state: { protocol: { ...protocol, recipeSnapshotHash: pin.snapshotHash } } });
    });
    return pin;
  }

  async function decide(job) {
    const { operation: op } = byJob(job);
    const prior = await saved(op);
    if (prior) { await snapshot(job, prior); return prior; }
    const accepted = await presentation.accepted(job);
    if (!accepted) return null;
    transaction(db, () => { purchaseOpen(db, job); admitted(db, job); });
    const question = { ...fixed(op), ...accepted, registry: await snapshot(job) };
    const checkedBy = question.session.parties.buyer;
    const { bundle } = accepted.presented;
    const domain = question.requirements.buyerAboutSeller.required.find(m => m.scheme === 'domain' && m.verificationRequired);
    const answer = await credentials.read({
      jobId: job, checkedBy, bundle, signedBy: addressForClaim(bundle.presentedBy).slice(2),
      requiredDomainMethod: domain?.parameters?.verificationMethod ?? null, limits: question.credentialLimits,
      earlier: null, evaluatedAt: payClock(), acceptInCode: false,
    }, { savedPass: key => savedPass(db, checkedBy, key) });
    const result = await own({ answer, question }).decide({ ...question, credentials: answer });
    if (!result.ok) refuse('vet_not_passed');
    review(op, result.row);
    return result.row;
  }
  function decision(job) {
    if (!inFlight.has(job)) inFlight.set(job, decide(job).finally(() => inFlight.delete(job)));
    return inFlight.get(job);
  }

  // Readback and the agreement check must ask about the same two saved presentations.
  function verificationInputs(op, terms, theirs, { presented, claims }, snapshotHash) {
    const same = (a, b) => canonicalize(a) === canonicalize(b);
    const buyer = buyerPresented(op.state.protocol, theirs);
    if (!buyer) refuse('vet_not_passed');
    const control = dacs.checkPresentation(buyer.bundle, { nonce: op.state.protocol.challenge?.sessionNonce, for: theirs });
    if (!control.ok || !Array.isArray(claims)) refuse('vet_not_passed');
    // These records have no VerifyResult references. An external lookup cannot prove one.
    const deps = {
      resolve: () => null, resolveRecipe: () => null, isRecipeSignerAuthorized: () => false,
      isVerifyResultSignerAuthorized: () => false, verifyAuthorityAttestation: () => 'unresolved',
      resolvePublicKey: signatures.resolvePublicKey, verify: signatures.verify, nowMs: payClock,
      isSessionRecipeRegistrySnapshotAuthenticated: hash => hash === snapshotHash,
      verifyIdentityPresentation: ({ bundle }) => same(bundle, presented.bundle) || same(bundle, buyer.bundle),
      isPresentedClaimControlled: ({ bundle, claim }) => (same(bundle, buyer.bundle) ? control.claims : claims)
        .some(c => c.ref === claim.ref && c.standing === dacs.CONTROL_PROVED),
    };
    const question = { evaluation: theirs, requirement: terms.requirements.sellerAboutBuyer, presented: buyer, sessionRecipeRegistrySnapshotHash: snapshotHash };
    const checkOwn = (row, evaluation) => dacs.ownSide(row, {
      evaluation, requirement: terms.requirements.buyerAboutSeller, presented, sessionRecipeRegistrySnapshotHash: snapshotHash,
    }, deps);
    return { question, checkOwn, deps };
  }

  async function readBack(op) {
    const terms = fixed(op), job = terms.session.job;
    let row = await saved(op);
    if (!row) refuse('vet_not_passed');
    const { snapshotHash } = await snapshot(job, row);
    if ((row?.endedCreateHash || row?.endedRequestHash) && payment.ENDED_STATUSES.has(op.status)) return;
    const { copies, receiptOf, ended } = row?.signature || (dacs.keepCopy && dacs.otherSide)
      ? await fetchRecords(op, row) : {};
    if (ended) return;
    if (row?.writing && !row.receipt && row.signature) {
      const found = await receiptOf(dacs.signedRecord(row));
      if (found?.from === 'chain') {
        row = await own({ receipt: found.receipt }).finish(terms.session.parties.buyer, job);
      }
    }
    const accepted = await presentation.accepted(job);
    if (!accepted) return;
    const expected = dacs.expectedEvaluations(terms.session, terms.requirements);
    if (!expected.ok) refuse('vet_not_passed');
    const { buyerAboutSeller: ours, sellerAboutBuyer: theirs } = expected.evaluations;
    const { question, checkOwn, deps } = verificationInputs(op, terms, theirs, accepted, snapshotHash);
    if (!dacs.keepCopy || !dacs.otherSide) return transaction(db, () => {
      const { operation: current } = byJob(job);
      if (!provenUnpaid(current) || current.state.protocol.vet) return;
      const vet = { buyerAboutSeller: { result: 'not known yet' }, sellerAboutBuyer: { result: 'not known yet' } };
      ops.transition(op.id, current.status, current.status, { event: 'vet_records_pending', state: { protocol: { ...current.state.protocol, vet } } });
    });
    for (const copy of copies) await dacs.keepCopy(rows, copy?.record, question, deps);
    const sellerAboutBuyer = await dacs.otherSide(rows, copies, question, deps, receiptOf);
    const buyerAboutSeller = await checkOwn(row, ours);
    const { pair, job: effect } = dacs.decidePair({ ...terms, time: time(), sides: { buyerAboutSeller, sellerAboutBuyer } });
    if (!pair) return;
    transaction(db, () => {
      const { operation: current } = byJob(job);
      if (!provenUnpaid(current)) return;
      if (current.id !== op.id || current.termsHash !== op.termsHash || current.state.protocol.recipeSnapshotHash !== snapshotHash
        || canonicalize(rows.read(dacs.vetKey(terms.session.parties.buyer, job))) !== canonicalize(row)
        || canonicalize(fixed(current)) !== canonicalize(terms)
        || canonicalize(buyerPresented(current.state.protocol, theirs)) !== canonicalize(question.presented)
        || canonicalize(presentation.accepted(job)) !== canonicalize(accepted)) refuse('vet_not_passed');
      const vet = { buyerAboutSeller: line(pair.buyerAboutSeller), sellerAboutBuyer: line(pair.sellerAboutBuyer) };
      ops.transition(op.id, current.status, current.status, { event: 'vet_records_read', state: { protocol: { ...current.state.protocol, vet } } });
      if (effect !== 'ends-if-unpaid') return;
      const other = pair.sellerAboutBuyer, sides = Object.values(pair);
      if (other.state === 'recorded' && other.record.overallDecision !== 'pass') {
        close(current, other.record.overallDecision === 'fail' ? 'seller-check-failed' : 'seller-check-unclear', () => true);
      } else if (sides.some(side => side.state === 'refused')) close(current, 'answer-refused', () => true);
      else if (sides.some(side => side.state === 'undecided')) close(current, 'records-undecided', () => true);
    });
  }

  function line(side) {
    if (side.state === 'recorded') return { result: side.record.overallDecision, checked: dacs.CHECKED_WORDS[side.checked], control: dacs.CONTROL_PROVED };
    if (side.state === 'undecided') return { result: 'The evaluator signed two different results.' };
    if (side.state === 'unavailable') return { result: 'a wrong copy of the record' };
    return { result: side.why === 'unsupported-kind' ? 'unsupported' : side.why ?? side.state };
  }

  return { own, saved, failureOf, check, inspect, decision, readBack, snapshot, verificationInputs };
}

export { fixed, refuse };
