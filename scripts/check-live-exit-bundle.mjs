import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { admitRawJson, canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { canonicalNodeEndpoint, TP1_APPROVED_CHAIN_IDENTITY as chain } from '@kynesyslabs/dacs/wire/node-endpoint';
import { isPurchaseOperationId } from '@kynesyslabs/dacs-client';
import { credentialWords, NOT_GIVEN } from '../dist/credentials/words.js';
import { BASE_REQUIREMENT, requirementHash } from '../dist/credentials/requirement.js';
import { isCanonicalDomainHostname } from '../dist/identity/domainHost.js';
import { APPROVED_POLICY_DIGESTS } from '../dist/ingress/v1/contract/compatibility.js';
import { PHASE1_PROFILE_REVISION } from '../dist/ingress/v1/profile/policy.js';
import { QUALIFIED_NODE_BUILDS } from '../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs';
import { parseNodeQualificationRecord } from './node-qualification-record.mjs';
import { assertFeeCeiling } from './testnet-buy/limits.mjs';
import { TOKEN_WINDOW_MS } from './testnet-buy/steps.mjs';

const MAX_BYTES = 1_048_576;
const controls = ['seller-not-listed', 'buyer-not-listed', 'stopped-check', 'policy-gate'];
const after = 'purchase-b-after-removal-readback';
const look = 'purchase-b-after-removal-delivery-look';
const offList = 'off-list-buy-result';
const beforePurchase = new Set(['seller-start', 'seller-ready', 'listing-verify', 'price-check', 'discovery-verify', 'seller-stop']);
const purchases = ['purchase-a', 'purchase-b'];
const runs = [...purchases.flatMap(p => [p + '-result', p + '-readback']), after, offList];
const required = [
  'authorization', 'node-1-record', 'node-2-record', 'blocks-read', ...runs,
  ...purchases.map(p => p + '-checks'), look, ...controls.map(c => 'control-' + c),
];
const secret = /mnemonic|private[_-]?key|\bseed\b|passphrase|handoff[_-]?secret|-----BEGIN [^-]*PRIVATE KEY-----|authorization["\s]*:["\s]*(?:bearer|basic)\b/i;
const text = v => typeof v === 'string' && v.trim().length > 0;
const count = v => Number.isSafeInteger(v) && v >= 0;
const time = v => count(v) && Number.isFinite(new Date(v).getTime());
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

function utc(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(v)) return NaN;
  const ms = Date.parse(v);
  return time(ms) && new Date(ms).toISOString() === v.replace(/(\d\d:\d\d:\d\d)Z$/, '$1.000Z') ? ms : NaN;
}

function read(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error();
    const buf = Buffer.alloc(stat.size + 1);
    let n = 0, read;
    while (n < buf.length && (read = readSync(fd, buf, n, buf.length - n, null))) n += read;
    if (n !== stat.size) throw new Error();
    const bytes = buf.subarray(0, n);
    return { data: admitRawJson(bytes, { maxBytes: MAX_BYTES }), bytes: n, sha256: sha256Hex(bytes) };
  } finally { closeSync(fd); }
}

function inventory(dir) {
  if (!lstatSync(dir).isDirectory()) throw new Error();
  const manifest = read(join(dir, 'manifest.json'));
  const { schemaVersion, files, runId } = manifest.data;
  if (schemaVersion !== '1' || !Array.isArray(files)
    || files.some(row => typeof row?.file !== 'string' || !/^[a-z0-9-]+\.json$/.test(row.file))) throw new Error();
  const names = readdirSync(dir).filter(name => name !== 'manifest.json');
  const data = Object.create(null);
  const rows = new Map(files.map(row => [row.file, row]));
  let complete = names.length === required.length && files.length === required.length && rows.size === files.length;
  for (const name of names) {
    if (!/^[a-z0-9-]+\.json$/.test(name)) throw new Error();
    const file = read(join(dir, name));
    const row = rows.get(name);
    complete &&= row?.bytes === file.bytes && row.sha256 === file.sha256;
    data[name.slice(0, -5)] = file.data;
  }
  complete &&= text(runId) && runId.trim() === runId && required.every(key => data[key]?.runId === runId);
  return { manifest, data, complete };
}

function authorized(m, d) {
  const a = d.authorization, entries = a.authorizations;
  const actions = [entries.purchaseA, entries.purchaseB, entries.afterRemoval, entries.controls];
  const at = utc(a.approvedAt);
  return text(a.approvedBy) && typeof a.dirtyNodeWaived === 'boolean' && a.candidateCommit === m.candidateCommit
    && typeof m.candidateCommit === 'string' && /^[a-f0-9]{40}$/.test(m.candidateCommit)
    && hash(a.policyDigest) && APPROVED_POLICY_DIGESTS.includes(a.policyDigest)
    && time(at) && at <= d['blocks-read'].startedAt
    && Object.keys(entries).length === 4 && new Set(actions.map(x => x.runId)).size === 4
    && actions.every(x => text(x.runId) && x.runId.trim() === x.runId && assertFeeCeiling(x.maxTotalDebitOs))
    && actions.slice(0, 2).every(x => text(x.nodeOrigin));
}

function isSupportedNodeVersion(version) {
  if (typeof version !== 'string') return false;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!match) return false;
  const [, major, minor, patch, pre] = match;
  if (Number(major) !== 1) return Number(major) > 1;
  if (Number(minor) || Number(patch) || !pre) return true;
  const [label, rc] = pre.split('.');
  if (!rc) return false;
  if (label !== 'rc') return label > 'rc';
  return /^(0|[1-9]\d*)$/.test(rc) && Number.isSafeInteger(Number(rc)) && Number(rc) >= 10;
}

function network(m, d) {
  const { authorizations: a, dirtyNodeWaived, approvedAt } = d.authorization;
  const nodes = [d['node-1-record'], d['node-2-record']];
  const hosts = new Set();
  if (m.chainIdentity !== chain) return false;
  for (const [i, node] of nodes.entries()) {
    const { record, origin, dirty } = node;
    if (!canonicalNodeEndpoint(origin) || origin !== [a.purchaseA, a.purchaseB][i].nodeOrigin
      || node.activeForks?.finalityProofs !== true || record.chainIdentity !== chain
      || !isSupportedNodeVersion(record.version) || !(dirty === false || (dirty === true && dirtyNodeWaived))) return false;
    parseNodeQualificationRecord(Buffer.from(canonicalize(record)));
    if (record.liveProof.observedAt < utc(approvedAt) || record.liveProof.observedAt > d['blocks-read'].startedAt
      || !QUALIFIED_NODE_BUILDS.some(build =>
      build.commit === record.liveProof.commit && build.artifactSha256 === record.reviewedRebuildSha256
      && build.chainIdentity === chain && build.reportedVersion === record.version && build.dirty === dirty)) return false;
    hosts.add(new URL(origin).hostname.replace(/\.$/, ''));
  }
  return hosts.size === 2 && [a.afterRemoval, a.controls].every(x =>
    x.nodeOrigin === undefined || nodes.some(n => n.origin === x.nodeOrigin));
}

function result(run, since) {
  const r = run.result;
  return count(run.walletRequests) && count(run.credentialReads) && r.format === 'dacs-testnet-buy-result/v1'
    && since <= utc(r.startedAt) && utc(r.startedAt) <= utc(r.endedAt)
    && Array.isArray(r.transactions) && r.transactions.every(t => hash(t.hash) && text(t.step))
    && Array.isArray(r.steps) && Array.isArray(r.readback) && Buffer.byteLength(JSON.stringify(r)) < 65_536
    && (r.seller.exitCode === null || Number.isInteger(r.seller.exitCode));
}

function payment(r) {
  const rows = r.readback.filter(row => row.read === 'verify-deal');
  return rows.length === 1 && rows[0].result === 'verified' && rows[0].code === 'payment_only'
    && r.readback.length === 2 && r.readback.some(row => row.read === 'status'
      && row.result === 'unknown' && row.code === 'stored_status_only');
}

function passive(run, buy) {
  const r = run.result;
  // The standalone command reports payment only and reserves exit zero for a completed buy.
  return result(run, utc(buy.endedAt)) && run.exitCode === 1 && run.walletRequests === 0 && run.credentialReads === 0
    && r.purchaseId === buy.purchaseId && r.stop.reason === 'none' && r.transactions.length === 0 && payment(r)
    && r.steps.length === 1 && r.steps[0].step === 'readback' && r.steps[0].outcome === 'incomplete'
    && r.steps[0].code === 'payment_only';
}

function purchasesVerified({ purchaseIds }, d) {
  const blocks = d['blocks-read'], ids = new Set(), refs = new Set(), payments = new Set();
  const agreements = new Set();
  if (!count(blocks.startHeight) || !count(blocks.height) || blocks.height < blocks.startHeight || blocks.reachedTip !== true
    || !time(blocks.startedAt) || !time(blocks.endedAt) || blocks.endedAt < blocks.startedAt) return false;
  let since = blocks.endedAt;
  for (const [i, p] of purchases.entries()) {
    const run = d[p + '-result'], r = run.result, checks = d[p + '-checks'];
    const polls = r.steps.filter(s => s.step === 'verify-deal-poll');
    const { versionMatch, credentialRows, vetRecords, judgedAt } = checks;
    if (!result(run, since) || run.exitCode !== 0 || !isPurchaseOperationId(r.purchaseId) || !run.walletRequests
      || r.purchaseId !== purchaseIds[p] || checks.purchaseId !== r.purchaseId
      || r.steps.some(step => step.outcome !== 'ok') || r.transactions.filter(t => t.step === 'payment-report').length !== 1
      || r.stop.reason !== 'none' || polls.length !== 1 || polls[0].outcome !== 'ok'
      || polls[0].code !== 'authenticated_deliverable' || !payment(r) || !passive(d[p + '-readback'], r)
      || checks.node !== d['node-' + (i + 1) + '-record'].origin
      || credentialRows !== 1 || versionMatch.revision !== PHASE1_PROFILE_REVISION
      || !time(versionMatch.admittedAt) || !time(judgedAt) || versionMatch.admittedAt < utc(r.startedAt)
      || versionMatch.admittedAt > judgedAt || judgedAt > utc(r.endedAt)) return false;
    ids.add(r.purchaseId);
    payments.add(r.transactions.find(t => t.step === 'payment-report').hash);
    for (const t of r.transactions) if (t.step === 'agreement-submit') {
      if (agreements.has(t.hash)) return false;
      agreements.add(t.hash);
    }
    since = utc(d[p + '-readback'].result.endedAt);
    for (const vet of [vetRecords.buyer, vetRecords.seller]) {
      if (vet.result !== 'pass' || !hash(vet.txRef)) return false;
      refs.add(vet.txRef);
    }
  }
  return ids.size === 2 && refs.size === 4 && payments.size === 2 && [...refs].every(ref => !payments.has(ref))
    && [...agreements].every(ref => !refs.has(ref) && !payments.has(ref));
}

function shown(row, at) {
  const c = row.saved;
  if (row.standing === 'not given') return row.kind === 'lei' && c === null && row.words === NOT_GIVEN.lei
    && row.detail === null && row.result === null && row.reason === null;
  const { words, detail } = credentialWords(c, 'seller', at);
  if (row.words !== words || row.detail !== detail || row.standing !== c.standing || !text(c.claim)) return false;
  if (row.standing === 'claimed') return row.kind === 'social' && /^cci-web2:twitter:.+/.test(c.claim)
    && ['listed', 'not-listed', 'not-read'].includes(c.note) && row.result === null && row.reason === null;
  if (row.standing !== 'checked' || row.kind !== 'domain' || !c.claim.startsWith('domain:')
    || !isCanonicalDomainHostname(c.claim.slice(7)) || row.result !== c.decision || row.reason !== c.reason || !text(c.readFor)
    || !['in-code', 'signed'].includes(c.rules.source) || !count(c.rules.version) || !c.rules.version
    || !(hash(c.rules.signedBy) || (c.rules.source === 'in-code' && c.rules.signedBy === null))
    || !time(c.fetchedAt) || c.fetchedAt > at || c.limitSec !== 7_776_000) return false;
  if (c.decision === 'pass') return words.startsWith('Proven. ') && time(c.verifiedAt)
    && c.countsUntil === c.verifiedAt + c.limitSec * 1000;
  return c.controlled === false && c.verifiedAt === null && c.validUntil === null && c.countsUntil === null
    && ((c.decision === 'fail' && c.reason === 'record-differs')
      || (c.decision === 'indeterminate' && c.reason === 'no-longer-recorded'));
}

function credentials(d) {
  const claims = new Set();
  for (const [i, p] of purchases.entries()) {
    const { credentials: rows, judgedAt, requirementHash: digest } = d[p + '-checks'];
    if (digest !== requirementHash(BASE_REQUIREMENT) || !Array.isArray(rows)
      || Buffer.byteLength(JSON.stringify(rows.map(r => r.saved))) > 65_536) return false;
    const expected = new Set(i ? ['fail', 'indeterminate'] : ['pass', 'claimed', 'not given']);
    for (const row of rows) {
      if (!expected.delete(row.result ?? row.standing) || !shown(row, judgedAt)) return false;
      if (row.kind === 'domain') claims.add(row.saved.claim);
    }
    if (expected.size) return false;
  }
  return claims.size === 3;
}

function removal(d) {
  const read = d[after], buy = d['purchase-b-result'].result, saved = d[look], run = d[offList], r = run.result;
  const { preparedAt, checkedAt } = read;
  const expired = read.notRun === 'token-window-over' && Object.keys(read).length === 5 && read.purchaseId === buy.purchaseId
    && time(preparedAt) && time(checkedAt) && checkedAt - preparedAt >= TOKEN_WINDOW_MS
    && utc(buy.startedAt) <= preparedAt && preparedAt <= utc(buy.endedAt);
  const prior = utc(d['purchase-b-readback'].result.endedAt);
  return (read.notRun === undefined ? passive(read, buy) && utc(read.result.startedAt) >= prior : expired && checkedAt >= prior)
    && saved.schema === 'dacs-delivery-look/v1' && saved.operationId === buy.purchaseId && text(saved.accountId)
    && saved.status === 'settled_verified' && ['delivery-ready', 'delivered', 'awaiting-countersignature', 'completed'].includes(saved.stage)
    && saved.paid === true && saved.delivery.present === true && saved.delivery.evidenceVerified === true
    && saved.delivery.holdStatus === null && result(run, expired ? checkedAt : utc(read.result.endedAt)) && run.exitCode === 1
    && r.stop.reason === 'refused' && r.stop.code === 'ADMISSION-NOT-LISTED'
    && r.steps.every(s => (beforePurchase.has(s.step) && s.outcome !== 'unknown')
      || (s.step === 'prepare' && s.outcome === 'refused' && s.code === r.stop.code))
    && r.readback.length === 0 && r.transactions.length === 0 && run.walletRequests === 0 && run.credentialReads === 0 && r.purchaseId === null;
}

function unpaid({ purchaseIds }, d) {
  const ids = new Set(purchases.map(p => purchaseIds[p]));
  const answers = [['ADMISSION-NOT-LISTED'], ['buyer_access_closed'], ['expired'],
    ['PROFILE-LOCAL-CONTRADICTORY', 'PROFILE-CHAIN-MISMATCH']];
  return controls.every((name, i) => {
    const c = d['control-' + name];
    if (name === 'buyer-not-listed' || name === 'stopped-check') {
      if (!isPurchaseOperationId(c.purchaseId) || c.purchaseId !== purchaseIds[name] || ids.has(c.purchaseId)) return false;
      ids.add(c.purchaseId);
    } else if (c.purchaseId !== null) return false;
    if (c.control !== name || !answers[i].includes(c.refusalCode) || c.transactions !== 0) return false;
    if (name === 'buyer-not-listed') {
      return c.walletRequests === undefined && c.paymentRequests === 0 && [0, 1].includes(c.signatureRequests);
    }
    if (c.walletRequests !== 0) return false;
    if (name === 'stopped-check') {
      return c.readsAfterRestart === 0 && c.sameVetBytes === true
        && c.payment.open === 'none' && c.payment.signed === 'none' && c.payment.claimed === 'none';
    }
    return name !== 'policy-gate' || c.nullPolicyRefused === 'POLICY-NOT-APPROVED';
  });
}

const checks = [
  ['secret-material-present', 'Use only public test evidence.', (m, d) =>
    m.testKeysOnly === true && !secret.test(JSON.stringify([m, d]))],
  ['bundle-incomplete', 'The evidence inventory does not match.', (m, d, complete) => complete && text(m.hostId) && text(m.executorId)],
  ['authorization-invalid', 'Separate authorizations are required.', authorized],
  ['network-or-node-invalid', 'Check the test network and both node records.', network],
  ['unresolved-unknown-outcome', 'Outcome not known yet. Keep the wallet held and do not send again.',
    (m, d) => runs.every(key => d[key]?.result?.stop?.reason !== 'unknown-outcome')],
  ['purchase-not-verified', 'Both purchases need verified evidence.', purchasesVerified],
  ['credentials-not-shown', 'Check the saved credential answers and their wording.', (m, d) => credentials(d)],
  ['removal-not-proven', 'Check the paid delivery and the new refusal.', (m, d) => removal(d)],
  ['control-failed', 'Each control must end unpaid as expected.', unpaid],
];

/** Read one sealed directory. A successful result identifies its bytes for private review only. */
export function checkLiveExitBundle(evidenceDir) {
  let code = 'bundle-unreadable', message = 'Cannot read the evidence bundle.';
  try {
    const { manifest, data, complete } = inventory(evidenceDir);
    for (const [refusal, words, check] of checks) {
      code = refusal;
      message = words;
      if (!check(manifest.data, data, complete)) return { ok: false, error: { code, message } };
    }
    return { ok: true, value: { manifestSha256: manifest.sha256, hostId: manifest.data.hostId } };
  } catch {
    return { ok: false, error: { code, message } };
  }
}
