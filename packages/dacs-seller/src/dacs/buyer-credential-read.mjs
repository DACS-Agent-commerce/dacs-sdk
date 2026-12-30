// The seller's demand on the buyer. A purchase's settings for checking a seller never enter here.
import { addressForClaim } from './demos-claims.mjs';
import { canonicalize, contentHash, identityBundleHash, requiredStanding, sha256Hex } from '@kynesyslabs/dacs';
import { SellerTransportError } from './seller-transport-auth.mjs';

const hash = value => sha256Hex(canonicalize(value));
const signatureId = body => 'vet-signature-' + sha256Hex('dacs-composite:v1:' + contentHash(body));
const unavailable = () => { throw new SellerTransportError('PROFILE-JOB-HELD', 503); };
const verified = member => member.verificationRequired;

export function timedRequirement(requirement) {
  const required = requirement.required.filter(verified);
  const groups = requirement.oneOf?.filter(group => group.every(verified));
  // A Listing without any time limit keeps its no-date contract. On a
  // timed Listing the recipe can bound a verified member even without maxAge.
  const timed = [...required, ...(groups ?? []).flat()].some(member => member.maxAge !== undefined);
  return { ...requirement, required: timed ? required : [], ...(groups && { oneOf: timed ? groups : [] }) };
}

// Ask for the same methods and per-scheme limits on the first read and a repeat read.
export function buyerReadOptions(requirement, defaults) {
  const groups = (requirement.oneOf ?? []).filter(group => group.every(verified));
  const members = [...requirement.required.filter(verified), ...groups.flat()];
  // The reader caps each proof once. Keep it usable for the widest alternative.
  // Standing and deadline still enforce each member's own age and pins.
  function limit(scheme) {
    const fallback = defaults?.[scheme] ?? 7_776_000;
    const ages = members.filter(m => m.scheme === scheme).map(m => m.maxAge ?? fallback);
    return ages.length ? Math.max(...ages) : fallback;
  }
  const methods = members.filter(m => m.scheme === 'domain').map(m => m.parameters?.verificationMethod ?? null);
  const requiredDomainMethod = methods.includes('demos-gcr-domain') ? 'demos-gcr-domain'
    : methods.includes(null) ? null : methods[0] ?? null;
  return { requiredDomainMethod, limits: { domain: limit('domain'), lei: limit('lei') } };
}

// The SDK authenticates verifiedAt (the source block's recordedAt). judgedAt is only
// the time of evaluation. Never renew a reused proof from the current wall clock.
function deadline(requirement, read) {
  const demand = timedRequirement(requirement);
  if (requiredStanding(demand, null, 0) === 'current') return null;
  if (requiredStanding(demand, read, read.judgedAt) !== 'current') unavailable();
  // Follow requiredStanding's first current member and credential, retaining
  // the recipe and method pins that a scheme alone does not establish.
  function selected(member) {
    const single = { requirementVersion: '1', required: [member] };
    const method = member.parameters?.verificationMethod;
    const pass = read.credentials.find(c =>
      (member.recipeVersion === undefined || member.recipeVersion === c?.rules?.version) &&
      (method === undefined || method === c?.method) &&
      requiredStanding(single, { ...read, credentials: [c] }, read.judgedAt) === 'current');
    if (!pass) return undefined;
    const limit = member.maxAge === undefined ? Infinity : pass.verifiedAt + member.maxAge * 1000;
    return Math.min(pass.countsUntil, pass.validUntil, limit);
  }
  let end = Infinity;
  for (const group of [...demand.required.map(member => [member]), ...(demand.oneOf ?? [])]) {
    let until;
    for (const member of group) {
      until = selected(member);
      if (until !== undefined) break;
    }
    if (!Number.isSafeInteger(until) || until < read.judgedAt) unavailable();
    end = Math.min(end, until);
  }
  return end;
}

function binding({ seller, listing, policyDigest }, row, job, operationId, body) {
  const { jobId, buyer, listingPin } = row;
  const { buyerRequirement, listingId, listingVersion: version } = listing;
  if (seller !== row.seller || buyer !== body.evaluatedParty || jobId !== body.jobId ||
      job?.jobId !== jobId || job.buyer !== buyer || job.buyerBundleHash !== body.bundleHash ||
      job.nonce !== row.nonce || job.presentationHash !== row.presentationHash ||
      hash(listingPin) !== hash({ listingId, version, contentHash: contentHash(listing) }) ||
      body.requirementHash !== hash(buyerRequirement) || !/^[a-f0-9]{64}$/.test(policyDigest) ||
      operationId !== signatureId(body) || body.overallDecision !== 'pass') unavailable();
  return { seller, buyer, listingPin, policyDigest, operationId, body };
}

// Called inside the same transport transaction and CAS that records the Vet id.
export function saveBuyerCheck(policy, row, job, operationId, decision) {
  const { body, checkedBy, requirementHash, answer } = decision;
  const { read, keep, drop } = answer;
  if (policy.seller !== checkedBy || requirementHash !== body.requirementHash ||
      read.jobId !== row.jobId || read.bundleHash !== body.bundleHash) unavailable();
  const pass = body.overallDecision === 'pass';
  const bound = pass && binding(policy, row, job, operationId, body);
  const countsUntil = pass ? deadline(policy.listing.buyerRequirement, read) : null;
  for (const entry of keep) {
    if (entry.checkedBy !== checkedBy || entry.readFor !== row.jobId || !read.credentials.some(c =>
      c.standing === 'checked' && c.decision === 'pass' && c.controlled === true && c.claim === entry.claim &&
      c.method === entry.method && c.verifiedAt === entry.verifiedAt && c.validUntil === entry.validUntil)) unavailable();
  }
  policy.save({ keep, drop });
  if (countsUntil === null) return {};
  const buyerCheck = { ...bound, countsUntil, judgedAt: read.judgedAt };
  return { buyerCheck: { ...buyerCheck, digest: hash(buyerCheck) } };
}

export function readBuyerCheck(policy, row, job, at, forSigning) {
  if (row?.buyerCheckEnd && row.state === 'settled' && row.contextOutcome === 'success' && job?.jobId === row.jobId) {
    return Object.freeze({ jobId: row.jobId, bundleHash: job.buyerBundleHash, ended: row.buyerCheckEnd });
  }
  if (!row?.buyerCheck || !(row.state === 'admitted' || row.state === 'running' ||
      (row.state === 'settled' && row.contextOutcome === 'success'))) return null;
  const { body, countsUntil, judgedAt, digest, ...stored } = row.buyerCheck;
  if (!body || !Number.isSafeInteger(countsUntil) || !Number.isSafeInteger(judgedAt) || countsUntil < judgedAt) return null;
  if (judgedAt > at) return undefined;
  const bound = binding(policy, row, job, row.vetOperationId, body);
  if (hash({ ...stored, body }) !== hash(bound) || hash({ ...bound, countsUntil, judgedAt }) !== digest) return null;
  return Object.freeze({ jobId: row.jobId, bundleHash: body.bundleHash, countsUntil, ...(forSigning && { judgedAt }) });
}

// OwnRecord calls save and mark.keep synchronously inside its first rows.update.
// Stage only for that callback, then commit the exact returned pass body and the
// credential changes with its mark. A replay never replaces that first decision.
export function buyerDecisionPorts(createOwnRecord, credentials, listing) {
  let deciding;
  function save(input) {
    if (!input.answer) return credentials.save(input);
    if (!deciding || deciding.input) unavailable();
    deciding.input = input;
  }
  function own(direction, ports) {
    const { rows, mark } = ports;
    function keep(jobId, operationId) {
      if (!deciding || deciding.mark) unavailable();
      deciding.mark = { jobId, operationId };
    }
    function update(key, change) {
      return rows.update(key, (saved, ...args) => {
        if (saved !== null) return change(saved, ...args);
        if (deciding) unavailable();
        deciding = {};
        try {
          const made = change(null, ...args);
          const { input, mark: id } = deciding;
          if (!made && !input && !id) return made;
          if (!id || made?.operationId !== id.operationId || made.body?.jobId !== id.jobId) unavailable();
          if (input) mark.keep(id.jobId, id.operationId, { ...input, body: made.body });
          else {
            // The SDK callback is optional for presence-only checks.
            if (requiredStanding(timedRequirement(listing.buyerRequirement), null, 0) !== 'current') unavailable();
            mark.keep(id.jobId, id.operationId);
          }
          return made;
        } finally { deciding = null; }
      });
    }
    return createOwnRecord(direction, { ...ports, rows: { ...rows, update }, mark: { ...mark, keep } });
  }
  return { own, credentials: { ...credentials, save } };
}

// A successful context already owns its agreement capacity. A missing date can be
// restored from a new seller read of its authenticated presentation, never from
// the earlier mark or an incoming request. The caller still refuses this attempt.
export async function freshBuyerDecision(policy, row, job, accepted, now) {
  const { seller, listing } = policy;
  const { jobId } = row;
  const saved = await policy.saved(jobId);
  if (!saved?.body) unavailable();
  const { body, operationId } = saved;
  if (operationId !== row.vetOperationId || accepted?.buyerBundleHash !== job?.buyerBundleHash) unavailable();
  binding(policy, row, job, operationId, body);
  const bundle = JSON.parse(accepted.buyerBundleText);
  if (bundle.sessionNonce !== row.nonce || hash(bundle) !== row.presentationHash ||
      identityBundleHash(bundle) !== body.bundleHash) unavailable();
  const evaluatedAt = now();
  const answer = await policy.read({ jobId, bundle, checkedBy: seller, signedBy: addressForClaim(bundle.presentedBy).slice(2),
    ...buyerReadOptions(listing.buyerRequirement, policy.limits), earlier: null, evaluatedAt, acceptInCode: false });
  if (answer.read.judgedAt !== evaluatedAt) unavailable();
  return { body, checkedBy: seller, requirementHash: body.requirementHash, answer };
}
