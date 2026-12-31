// The ports with which a two-sided seller host reads credentials, decisions and records.
import timers from 'node:timers/promises';
import { saveBuyerCheck } from './buyer-credential-read.mjs';
import { join } from 'node:path';
import { sha256Hex, vetKey, canonicalDemosAgentPublicKey, canonicalize, domainLinkNotices, ownCredentialClaims, parseCciRecord, readCredentials, unprovenDomainLink } from '@kynesyslabs/dacs';
import { replaceFile } from '../devnet-demo/durable-file.mjs';

export function credentialPorts({ db, now, seller, signal, readIdentity, domainRecipe, provenLink = unprovenDomainLink }) {
  db.exec(`CREATE TABLE IF NOT EXISTS credential_passes (checked_by TEXT NOT NULL, claim TEXT NOT NULL,
    method TEXT NOT NULL, valid_until INTEGER NOT NULL, pass TEXT NOT NULL CHECK (length(CAST(pass AS BLOB)) <= 16384),
    PRIMARY KEY (checked_by, claim, method))`);
  const select = db.prepare('SELECT pass, valid_until FROM credential_passes WHERE checked_by = ? AND claim = ? AND method = ?');
  const remove = db.prepare('DELETE FROM credential_passes WHERE checked_by = ? AND claim = ? AND method = ?');
  const put = db.prepare('INSERT OR REPLACE INTO credential_passes VALUES (?, ?, ?, ?, ?)');
  function savedPass({ checkedBy, claim, method }) {
    const row = select.get(checkedBy, claim, method);
    if (!row) return null;
    if (row.valid_until < now()) return null;
    return JSON.parse(row.pass);
  }
  return {
    read: (input) => readCredentials({ ...input, checkedBy: seller }, { listedLinks: account => readIdentity(account, signal),
      provenLink, domainRecipe, savedPass }),
    // The admission transaction owns the read and its pass changes together.
    save({ keep, drop }) {
      if (!db.inTransaction) throw new TypeError('credential passes need the admission transaction');
      for (const { claim, method } of drop) remove.run(seller, claim, method);
      for (const pass of keep) {
        if (pass.checkedBy !== seller) throw new TypeError('credential pass belongs to another checker');
        put.run(seller, pass.claim, pass.method, pass.validUntil, JSON.stringify(pass));
      }
    },
  };
}

// The context admission owns the directed row. Its ordinary patches preserve the
// rest of the JSON record. Compare that exact record, just like admission.update.
// No second database commit can separate the decision from its operation id.
export function decisionRows({ db, store, seller, listing, transaction, credentials, buyerCredentials }) {
  const byJob = db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?');
  const byKey = db.prepare("SELECT jobId, record FROM kit_context_admissions WHERE json_extract(record, '$.sellerDecision.key') = ?");
  const put = db.prepare('UPDATE kit_context_admissions SET record = ? WHERE jobId = ? AND record = ?');
  const requirementHash = sha256Hex(canonicalize(listing.buyerRequirement));
  const changed = () => { throw Object.assign(new Error('Seller decision changed'), { code: 'vet.record_changed' }); };
  // An admission that keeps the buyer's date reads it back before signing. It is saved in the same record.
  const dated = typeof transaction.recheckBuyer === 'function';
  let saving;

  function check(jobId, record) {
    const { sellerDecision: { key, row, read, digest } } = record;
    if (record.jobId !== jobId || record.seller !== seller || key !== vetKey(seller, jobId) ||
        row.evaluator !== seller || row.body.jobId !== jobId || row.operationId !== record.vetOperationId ||
        row.body.evaluatedParty !== record.vetPresenters.buyer || row.body.requirementHash !== requirementHash ||
        read.jobId !== jobId || read.bundleHash !== row.body.bundleHash || !count(read.judgedAt) ||
        !Array.isArray(read.credentials) || digest !== sha256Hex(canonicalize({ row, read }))) changed();
    return record.sellerDecision;
  }

  function save({ checkedBy, requirementHash: hash, answer }) {
    if (!saving || saving.read || checkedBy !== seller || hash !== requirementHash) changed();
    const { read, keep } = answer;
    for (const pass of keep) {
      if (pass.readFor !== read.jobId || !count(pass.validUntil) || !read.credentials.some(c =>
        c.controlled === true && c.claim === pass.claim && c.method === pass.method && c.standing === 'checked' &&
        c.decision === 'pass' && c.validUntil === pass.validUntil)) changed();
    }
    saving.read = structuredClone(read);
    db.prepare('DELETE FROM credential_passes WHERE checked_by = ? AND valid_until < ?').run(seller, read.judgedAt);
    credentials.save(answer);
  }
  function buyerDate(record, { jobId }, decision) {
    const opening = db.prepare('SELECT policy_digest FROM kit_saved_requests WHERE job = ?').get(jobId);
    const job = opening?.policy_digest === buyerCredentials.policyDigest ? store.challenges.jobBinding(jobId) : null;
    return saveBuyerCheck(buyerCredentials, record, job, record.vetOperationId, decision);
  }
  function keepVetOperation(jobId, operationId, decision) {
    if (decision) save(decision);
    if (!saving || saving.operationId || saving.read?.jobId !== jobId || !operationId) changed();
    saving.operationId = operationId;
    saving.decision = decision;
  }
  const update = db.transaction((key, change) => {
    const found = byKey.get(key);
    const prior = found && JSON.parse(found.record);
    const current = prior ? check(found.jobId, prior) : null;
    const pending = {};
    let row;
    saving = current ? null : pending;
    try { row = change(current ? structuredClone(current.row) : null); }
    finally { saving = null; }
    if (row === undefined) {
      if (pending.read || pending.operationId) changed();
      return current?.row ?? null;
    }
    const jobId = row.body.jobId;
    const before = found ?? byJob.get(jobId);
    const record = prior ?? JSON.parse(before.record);
    if (!current) {
      if (!['admitted', 'running'].includes(record.state) || record.vetOperationId !== null ||
          record.sellerDecision !== undefined || pending.operationId !== row.operationId) changed();
      record.vetOperationId = pending.operationId;
      if (dated && pending.decision) Object.assign(record, buyerDate(record, row.body, pending.decision));
    }
    const read = current ? current.read : pending.read;
    record.sellerDecision = { key, row, read, digest: sha256Hex(canonicalize({ row, read })) };
    check(jobId, record);
    if (put.run(JSON.stringify(record), jobId, before.record).changes !== 1) changed();
    return row;
  });
  const rows = {
    update: update.immediate,
    entries() {
      return db.prepare("SELECT jobId, record FROM kit_context_admissions WHERE json_extract(record, '$.vetOperationId') IS NOT NULL")
        .all().map(({ jobId, record }) => {
          try { return [vetKey(seller, jobId), check(jobId, JSON.parse(record)).row]; }
          catch { return [vetKey(seller, jobId), null]; }
        });
    },
  };
  return { rows, save, admission: { vetOperation: transaction.vetOperation, keepVetOperation },
    credentialRead: jobId => check(jobId, JSON.parse(byJob.get(jobId).record)).read };
}

export function ownLinks({ dataDirectory, readIdentity, seller, chosen, signal, now, log }) {
  const account = Buffer.from(canonicalDemosAgentPublicKey(seller)).toString('hex');
  let current = Object.freeze([]);
  async function refresh() {
    const record = await readIdentity(account, signal);
    signal.throwIfAborted();
    const claims = ownCredentialClaims({ account, record, chosen });
    const links = claims.flatMap(({ metadata }) => {
      const domain = metadata?.demosGcrDomain;
      return domain ? [{ host: domain.hostname, recordedAt: domain.recordedAt }] : [];
    });
    // An undated link cannot go in the bundle, but still needs a notice.
    const missing = new Set(chosen.filter(ref => typeof ref === 'string' && ref.startsWith('domain:')));
    for (const { host } of links) missing.delete('domain:' + host);
    if (missing.size && record) {
      for (const { platform, ref } of parseCciRecord(seller, record).web2) {
        if (platform === 'domain' && missing.delete(ref)) links.push({ host: ref.slice('domain:'.length), recordedAt: null });
      }
    }
    const messages = domainLinkNotices(links, now());
    await replaceFile(join(dataDirectory, 'domain-links.json'), JSON.stringify(links));
    current = claims;
    for (const message of messages) log(message);
  }
  return { refresh, claims: () => current };
}

const NODE_START_WAIT_MS = 50 * 60_000;

export function walkReader(source, signal, onWait = null) {
  async function question(ask) {
    signal.throwIfAborted();
    let answer = await source.fetch(ask, { signal });
    // Payment reads keep their original bounds. Only background work waits on 503. It ends before the next hourly read.
    for (let delay = 1000, waited = 0; onWait && waited < NODE_START_WAIT_MS && !answer.complete && answer.replies?.[0]?.httpStatus === 503;
      waited += delay, delay = Math.min(delay * 2, 60_000)) {
      if (waited === 0) onWait();
      await timers.setTimeout(delay, undefined, { signal });
      signal.throwIfAborted();
      answer = await source.fetch(ask, { signal });
    }
    if (!answer.complete) {
      if (ask.ask === 'blocks' && answer.decision?.reason === 'input-too-large' && ask.count > 2) {
        return question({ ...ask, count: Math.max(2, Math.floor(ask.count / 2)) });
      }
      throw new Error('block evidence unavailable');
    }
    const { response } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(answer.replies[0].bytes));
    return { response, reachedTip: answer.reachedTip };
  }
  return async (from, count, refresh = []) => {
    const { response, reachedTip } = await question({ ask: 'blocks', from, count });
    const blocks = response.headers, validatorLists = [], seen = new Set(), refreshBlocks = [];
    // The verifier also needs the list that the last block names.
    for (const block of blocks) {
      const hash = JSON.parse(block.contentBytes).validator_set_hash;
      if (seen.has(hash)) continue;
      seen.add(hash);
      const validators = await question({ ask: 'validators', height: block.number + 1 });
      validatorLists.push(validators.response.validators);
    }
    for (const { height } of refresh) {
      if (height < from) refreshBlocks.push((await question({ ask: 'blocks', from: height, count: 1 })).response.headers[0]);
    }
    return { blocks, validatorLists, refreshBlocks, reachedTip };
  };
}

export const count = value => Number.isSafeInteger(value) && value >= 0;
