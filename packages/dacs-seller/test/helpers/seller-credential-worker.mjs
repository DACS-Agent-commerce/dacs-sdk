import { inCodeSessionRegistry } from './session-registry-fixture.mjs';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { canonicalize, identityBundleHash, inCodeDomainRecipe, readCredentials, sha256Hex } from '@kynesyslabs/dacs';
import { createOwnRecord } from '../../../../dist/agent/directedVet/ownRecord.js';
import { privateModule } from './private-module.mjs';

const { decideBuyerAnswer } = await privateModule(new URL('../../src/dacs/seller-context-route.mjs', import.meta.url), ['decideBuyerAnswer']);
const [, , file, cut, mode] = process.argv;
function checkpoint(name) {
  if (mode === 'start' && cut === name) process.kill(process.pid, 'SIGKILL');
}

const db = new Database(file), admission = new Database(file + '.admission');
db.exec(`
  CREATE TABLE IF NOT EXISTS credential_reads(job_id TEXT PRIMARY KEY, bundle_hash TEXT, requirement_hash TEXT, read_at INTEGER, answer TEXT);
  CREATE TABLE IF NOT EXISTS credential_passes(checked_by TEXT, claim TEXT, method TEXT, valid_until INTEGER, pass TEXT,
    PRIMARY KEY (checked_by, claim, method));
  CREATE TABLE IF NOT EXISTS decisions(id TEXT PRIMARY KEY, row TEXT);
`);
admission.exec('CREATE TABLE IF NOT EXISTS marks(job TEXT PRIMARY KEY, operation TEXT)');
const rows = {
  read: key => JSON.parse(db.prepare('SELECT row FROM decisions WHERE id = ?').pluck().get(key) ?? 'null'),
  update(key, change) {
    const row = db.transaction(() => {
      const current = rows.read(key), next = change(current);
      if (next === undefined) return current;
      db.prepare('INSERT INTO decisions VALUES (?, ?)').run(key, JSON.stringify(next));
      checkpoint('decision');
      return next;
    }).immediate();
    if (row !== null) checkpoint('commit');
    return row;
  },
};
let open = true;
const directedVet = createOwnRecord('sellerAboutBuyer', {
  rows, now: () => at, jobOpen() { if (!open) throw new Error('closed'); }, allowed() {},
  mark: {
    read: job => admission.prepare('SELECT operation FROM marks WHERE job = ?').pluck().get(job) ?? null,
    keep(job, id) {
      admission.prepare('INSERT INTO marks VALUES (?, ?)').run(job, id);
      checkpoint('marker');
    },
  },
  sign: assert.fail, write: assert.fail,
});

const account = 'b'.repeat(64), seller = 'did:demos:agent:' + '5'.repeat(64), buyer = 'did:demos:agent:' + account;
const requirement = { requirementVersion: '1', required: [] }, requirementHash = sha256Hex(canonicalize(requirement));
const first = '01K0000000000000000000000A', verifiedAt = 1_800_000_000_000, limit = 86_400;
const claim = 'domain:example.com', method = 'demos-gcr-domain';
const data = { context: 'web2.domain', hostname: 'example.com', account, recordedAt: verifiedAt,
  sourceTransaction: { txHash: '1'.repeat(64), blockNumber: 120 }, proofUrl: 'https://example.com/.well-known/demos-cci.txt' };
const claims = [{ ref: buyer }, { ref: claim, metadata: { demosGcrDomain: data } }];
const bundle = { bundleVersion: '1', presentedBy: buyer, presentedAt: verifiedAt, sessionNonce: 'c2'.repeat(32), claims,
  presentation: { kind: 'per-claim', signatures: claims.map(({ ref }) => ({ ref, signature: 'A'.repeat(86) })) } };
const bundleHash = identityBundleHash(bundle), validUntil = verifiedAt + 365 * limit * 1000;
const pass = { checkedBy: seller, claim, method, recipeVersion: 1, recipeSource: 'in-code', account, data,
  verifiedAt, validUntil, fetchedAt: verifiedAt, readFor: first, result: null };
const checked = { standing: 'checked', claim, method, decision: 'pass', reason: 'authenticated', controlled: true,
  verifiedAt, validUntil, limitSec: limit, countsUntil: verifiedAt + limit * 1000, fetchedAt: verifiedAt, readFor: first,
  rules: { source: 'in-code', version: 1, signedBy: null } };
const initial = { read: { jobId: first, bundleHash, credentials: [checked], notGiven: ['social', 'lei'], judgedAt: verifiedAt },
  keep: [pass], drop: [], reused: [] };
let at = verifiedAt, reads = 0, sources = 0;
const credentials = {
  limits: { domain: limit },
  read(input) {
    assert.equal(db.inTransaction, false);
    reads++;
    if (input.jobId === first) return initial;
    return readCredentials(input, {
      domainRecipe: inCodeDomainRecipe(null), listedLinks: assert.fail,
      savedPass: key => JSON.parse(db.prepare('SELECT pass FROM credential_passes WHERE checked_by = ? AND claim = ? AND method = ?')
        .pluck().get(key.checkedBy, key.claim, key.method) ?? 'null'),
      provenLink() { sources++; return { status: 'indeterminate', reason: 'record-not-provable' }; },
    });
  },
  save({ checkedBy, requirementHash: hash, answer }) {
    assert.equal(db.inTransaction, true);
    assert.equal(checkedBy, seller);
    assert.equal(hash, requirementHash);
    const { read, keep, drop } = answer;
    db.prepare('INSERT INTO credential_reads VALUES (?, ?, ?, ?, ?)').run(read.jobId, read.bundleHash, hash, read.judgedAt, JSON.stringify(read));
    checkpoint('answer');
    for (const item of drop) db.prepare('DELETE FROM credential_passes WHERE checked_by = ? AND claim = ? AND method = ?')
      .run(checkedBy, item.claim, item.method);
    for (const item of keep) {
      db.prepare('INSERT INTO credential_passes VALUES (?, ?, ?, ?, ?)').run(checkedBy, item.claim, item.method, item.validUntil, JSON.stringify(item));
      checkpoint('pass');
    }
  },
};
async function decide(jobId, ports = credentials) {
  const session = { job: jobId, parties: { seller, buyer }, profile: '1'.repeat(64), chain: '2'.repeat(64) };
  const presented = { bundle, challenge: 'd'.repeat(64), for: { session, subject: buyer, evaluator: seller, requirement: requirementHash } };
  return decideBuyerAnswer({ directedVet, seller, jobId, registry: await inCodeSessionRegistry(jobId), answered: { presented }, requirement, base: requirement,
    credentials: ports, running: new Map(), now: () => at, monotonicNow: () => 0 });
}
const saved = job => JSON.parse(db.prepare('SELECT answer FROM credential_reads WHERE job_id = ?').pluck().get(job) ?? 'null');

if (mode === 'start') {
  await decide(first);
  assert.fail('checkpoint not reached');
}
const committed = cut === 'commit';
for (const table of ['credential_reads', 'credential_passes', 'decisions']) {
  assert.equal(db.prepare('SELECT COUNT(*) FROM ' + table).pluck().get(), Number(committed), table);
}
if (committed) {
  const row = await directedVet.saved(seller, first);
  assert.equal(row.signature, null);
  assert.equal(row.body.bundleHash, bundleHash);
  assert.equal(row.body.requirementHash, requirementHash);
  assert.deepEqual(saved(first), initial.read);
  assert.deepEqual(JSON.parse(db.prepare('SELECT pass FROM credential_passes').pluck().get()), pass);
  await assert.rejects(decide(first), { code: 'operation_uncertain' });
  assert.equal(reads, 0);
  const next = first.slice(0, -1) + 'B', expired = first.slice(0, -1) + 'C';
  at = checked.countsUntil;
  await decide(next);
  assert.deepEqual(saved(next).credentials, [checked]);
  assert.equal(sources, 0);
  at++;
  await decide(expired);
  assert.equal(sources, 1);
  assert.equal(saved(expired).credentials[0].decision, 'indeterminate');
  assert.deepEqual(saved(first), initial.read);
} else if (cut === 'marker' || cut === 'decision') {
  await assert.rejects(decide(first), { code: 'vet.record_changed' });
  assert.equal(reads, 0);
} else {
  assert.equal(await directedVet.saved(seller, first), null);
  assert.equal(reads, 0);
  await assert.rejects(decide(first, { ...credentials, save: async () => {} }), /synchronously/);
  await assert.rejects(decide(first, { ...credentials, read() { open = false; return initial; } }), /closed/);
  assert.equal(saved(first), null);
  assert.equal(await directedVet.saved(seller, first), null);
}
db.close();
admission.close();
