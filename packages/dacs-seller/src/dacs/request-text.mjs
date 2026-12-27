import { isDeepStrictEqual } from 'node:util';
import { admitRawJson, canonicalize, isCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, inspectWireOperation, DACS_SELLER_HTTP_PATHS as paths, DACS_SELLER_SESSION_PATHS as sessions } from '@kynesyslabs/dacs/wire';
import { assertNewText } from '../util/combining.mjs';
import { isSavedText, savedAgreementOf } from '../util/saved-text.mjs';
import { sellerStoreInternals } from './seller-transport-auth.mjs';
import { signedProjectionOfText } from './commit-on-signature.mjs';
import { isPaymentOrLaterRoute } from './kit-answer-text.mjs';

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const JOB_PATHS = new Set([paths.proposals, paths.context, paths.commitments, paths.commitmentSignature]);

// Serializes a JSON value in JCS key order ("10" before "2") without calling
// String.prototype.normalize, for comparing unauthenticated requests against
// saved canonical bytes only after a cheap row lookup succeeds.
function canonicalJsonNoNfc(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJsonNoNfc).join(',')}]`;
  return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJsonNoNfc(value[key])}`).join(',')}}`;
}

// The session table binds the raw bytes. A command binds the canonical
// envelope with bodyHash omitted. Look up the primary key first so an unknown
// request returns false without hashing rawBody or serializing canonical bytes.
// Neither lookup grants authority or replaces the route's own checks.
export function savedSessionBytes(db, seller, path, body, rawBody) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (typeof body.requestId !== 'string' || !REQUEST_ID_RE.test(body.requestId)) return false;
  if (path === sessions.commands) {
    const { bodyHash, ...unsigned } = body;
    if (typeof body.capability !== 'string' || !isCanonicalJobId(body.body?.jobId) || typeof body.body.route !== 'string'
      || typeof bodyHash !== 'string' || !HASH_RE.test(bodyHash)) return false;
    const row = db.prepare(`SELECT jobId, route, bodyHash FROM delegated_command_requests
      WHERE capabilityDigest = ? AND requestId = ?`).get(sha256Hex(body.capability), body.requestId);
    if (!row || row.jobId !== body.body.jobId || row.route !== body.body.route || row.bodyHash !== bodyHash) return false;
    if (bodyHash !== sha256Hex(canonicalJsonNoNfc(unsigned))) return false;
    return rawBody.equals(Buffer.from(canonicalJsonNoNfc(body)));
  }
  const row = db.prepare('SELECT route, bodyHash FROM seller_delegated_answers WHERE seller = ? AND requestId = ?')
    .get(seller, body.requestId);
  if (!row || row.route !== path) return false;
  return row.bodyHash === sha256Hex(rawBody);
}

// An open attempt retains the request hash. Decode the header, hash rawBody,
// and read the journal only when a cheap lookup names a saved row for jobId.
function savedAttempt(wire, agent, path, header, body, rawBody, known) {
  if (!wire?.journal || !wire?.signer?.claim) return false;
  const jobId = body?.transportIdentity?.jobId ?? body?.jobId ?? body?.scope?.jobId;
  if (!isCanonicalJobId(jobId)) return false;
  const maxBytes = DACS_SELLER_HTTP_LIMITS.maxHeaderLength;
  if (typeof header !== 'string' || header.length > maxBytes || !BASE64URL_RE.test(header)) return false;
  const hasSavedRow = known || Boolean(wire.store?.purchaseProfile
    ? wire.store.purchaseProfile(jobId)
    : (agent?.durableSessionOf?.(jobId) || agent?.transportAgreementOf?.(jobId)));
  if (!hasSavedRow) return false;
  const { payload } = admitRawJson(Buffer.from(header, 'base64url'), { maxBytes });
  if (payload?.seller !== wire.signer.claim || payload.path !== path || payload.jobId !== jobId
    || typeof payload.bodyHash !== 'string' || !HASH_RE.test(payload.bodyHash)) return false;
  if (payload.bodyHash !== sha256Hex(rawBody)) return false;
  const view = inspectWireOperation(wire.journal, { path, seller: payload.seller, jobId });
  return view.requestHash === sha256Hex(canonicalJsonNoNfc(payload));
}

// Compare received JSON with a canonical saved copy. Only differing string
// values need bounded NFC. Object keys and array positions must match exactly.
function matchesCanonical(value, saved) {
  if (value === saved) return true;
  if (typeof value === 'string' && typeof saved === 'string') return canonicalize(value) === JSON.stringify(saved);
  if (!value || !saved || typeof value !== 'object' || typeof saved !== 'object' || Array.isArray(value) !== Array.isArray(saved)) return false;
  const keys = Object.keys(value);
  return keys.length === Object.keys(saved).length && keys.every(key => Object.hasOwn(saved, key) && matchesCanonical(value[key], saved[key]));
}

// Keep at most one comparison copy per agent. A fresh row, including a
// restored row with a different value, must supply the complete saved text.
const lastAgreement = new WeakMap();
function matchesAgreement(agent, saved, value) {
  if (isDeepStrictEqual(value, saved)) return true;
  const text = JSON.stringify(saved);
  let copy = lastAgreement.get(agent);
  if (!copy || copy.text !== text) {
    copy = { text, canonical: JSON.parse(canonicalize(saved)) };
    lastAgreement.set(agent, copy);
  }
  return matchesCanonical(value, copy.canonical);
}

function stripSavedAgreement(projection, savedAgreement, jobId, agent) {
  const data = projection?.content?.data?.[1]?.data;
  if (data?.jobId !== jobId || !matchesAgreement(agent, savedAgreement, data)) return null;
  // The SDK also carries the operation in each storage program edit.
  // Work on a copy so the signed projection keeps its original bytes.
  const copy = structuredClone(projection);
  delete copy.content.data[1].data;
  if (Array.isArray(copy.content.gcr_edits)) {
    for (const edit of copy.content.gcr_edits) {
      const variables = edit?.context?.data?.variables;
      if (variables?.data?.jobId === jobId && matchesAgreement(agent, savedAgreement, variables.data)) delete variables.data;
    }
  }
  return copy;
}

// Compare only the fields of the job the seller actually holds, including the
// saved agreement embedded in signedProjection or signedProjectionText.
function stripSavedJobFields(wire, agent, path, jobId, payload) {
  if (!JOB_PATHS.has(path) || !isCanonicalJobId(jobId) || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { changed: false, known: false, rest: payload, projections: [] };
  }
  const rest = { ...payload };
  const projections = [];
  let changed = false;
  if ((path === paths.context || path === paths.proposals) && payload.buyerIdentityBundle && wire?.store) {
    const { challenges } = sellerStoreInternals(wire.store);
    const row = challenges.retainedForSession(payload.buyerIdentityBundle.sessionNonce);
    const saved = row?.accepted?.buyerBundleText;
    if (row?.jobId === jobId && typeof saved === 'string' && saved === canonicalize(payload.buyerIdentityBundle)) {
      delete rest.buyerIdentityBundle;
      changed = true;
    }
  }
  const session = agent?.durableSessionOf?.(jobId) ?? null;
  let known = session?.jobId === jobId;
  if (session?.jobId === jobId) {
    if (path === paths.proposals && isSavedText(payload.proposal, session.proposal)) {
      delete rest.proposal;
      changed = true;
    }
    if ((path === paths.proposals || path === paths.context) && isSavedText(payload.buyerIdentityBundle, session.buyerBundle)) {
      delete rest.buyerIdentityBundle;
      changed = true;
    }
  }
  if (path === paths.commitments || path === paths.commitmentSignature) {
    // Before the first commit the job holds its Agreement as the co-signed proposal.
    const savedAgreement = (session?.jobId === jobId ? savedAgreementOf(session) : undefined) ?? agent?.transportAgreementOf?.(jobId) ?? null;
    if (savedAgreement) known = true;
    if (savedAgreement && path === paths.commitmentSignature && payload.agreement?.jobId === jobId && matchesAgreement(agent, savedAgreement, payload.agreement)) {
      delete rest.agreement;
      changed = true;
    }
    if (savedAgreement && payload.signedProjection && typeof payload.signedProjection === 'object') {
      const stripped = stripSavedAgreement(payload.signedProjection, savedAgreement, jobId, agent);
      if (stripped) {
        rest.signedProjection = stripped;
        changed = true;
      }
    }
    if (savedAgreement && typeof payload.signedProjectionText === 'string') {
      const parsed = signedProjectionOfText(payload.signedProjectionText);
      const stripped = parsed ? stripSavedAgreement(parsed, savedAgreement, jobId, agent) : null;
      if (stripped) {
        delete rest.signedProjectionText;
        projections.push(stripped);
        changed = true;
      }
    }
  }
  return { changed, known, rest, projections };
}

function checkJob(wire, agent, path, body) {
  const jobId = body?.transportIdentity?.jobId ?? body?.jobId ?? body?.scope?.jobId;
  const result = stripSavedJobFields(wire, agent, path, jobId, body);
  if (!result.changed) return { matched: false, known: result.known };
  try {
    checkBody(result.rest);
    for (const stripped of result.projections) assertNewText(stripped);
    return { matched: true, known: result.known };
  } catch (error) {
    if (error.code !== 'canonical.combining_mark_limit') throw error;
    // The complete request can still match the journaled attempt.
    return { matched: false, known: result.known };
  }
}

function checkCommandJob(wire, agent, body) {
  const innerRoute = body?.body?.route, innerJobId = body?.body?.jobId, innerPayload = body?.body?.payload;
  if (!JOB_PATHS.has(innerRoute) || !isCanonicalJobId(innerJobId) || !innerPayload || typeof innerPayload !== 'object' || Array.isArray(innerPayload)) return false;
  const payloadJobId = innerPayload.transportIdentity?.jobId ?? innerPayload.jobId ?? innerPayload.scope?.jobId;
  if (payloadJobId !== undefined && payloadJobId !== innerJobId) return false;
  const result = stripSavedJobFields(wire, agent, innerRoute, innerJobId, innerPayload);
  if (!result.changed) return false;
  checkBody({ ...body, body: { ...body.body, payload: result.rest } });
  for (const stripped of result.projections) assertNewText(stripped);
  return true;
}

function checkBody(body) {
  assertNewText(body);
  for (const text of [body.signedProjectionText, body.body?.payload?.signedProjectionText]) {
    if (typeof text === 'string') assertNewText(signedProjectionOfText(text));
  }
}

export function checkRequestText({ wire, agent, path, header, body, rawBody }) {
  try {
    // Apply the inner route's text policy only to its payload.
    if (path === sessions.commands && isPaymentOrLaterRoute(body?.body?.route)) {
      checkBody({ ...body, body: { ...body.body, payload: undefined } });
    } else {
      checkBody(body);
    }
  }
  catch (error) {
    if (error.code !== 'canonical.combining_mark_limit') throw error;
    try {
      if (Object.values(sessions).includes(path)) {
        const { db } = sellerStoreInternals(wire.store);
        if (savedSessionBytes(db, wire.signer.claim, path, body, rawBody)) return;
        if (path === sessions.commands && checkCommandJob(wire, agent, body)) return;
      } else {
        const job = checkJob(wire, agent, path, body);
        if (job.matched || savedAttempt(wire, agent, path, header, body, rawBody, job.known)) return;
      }
    } catch { /* No matching retained text was established. */ }
    throw error;
  }
}
