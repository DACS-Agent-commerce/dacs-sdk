import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  BASE_REQUIREMENT, DACS_STANDARD_PIN, IN_CODE_RECIPES, identityBundleHash, readAgeSetting, requirementHash, sha256Hex,
} from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION, capture } from '@kynesyslabs/dacs/ingress/v1';
import { OWN_LIST_TABLE } from '../src/host/own-list-store.mjs';
import { createSqlitePurchaseStore } from '../src/seams/purchase-store-not-wired.mjs';

// Keep the payment and Vet boundaries observable without opening a journal or signing.
const ports = {
  '../dacs/unpaid-closing.mjs': `
    export const createProvenUnpaid = options => op => options.journal.read(options, op);
    export const walletFactsSync = (journal, facts) => journal.facts(facts);
    export const closingText = protocol => protocol.endReason;
    export const closeUnpaid = (options, input) => options.ops.close(options, input);`,
  '../dacs/two-sided-vet.mjs': `
    export function classifyAdmission(ask) {
      const result = ask();
      if (result.ok) return { status: 'ok', code: null };
      const { code } = result.error;
      return { status: ['ADMISSION-NOT-LISTED', 'ADMISSION-OTHER-VERSION', 'ADMISSION-MISSING',
        'ADMISSION-OTHER-SESSION', 'ADMISSION-OTHER-PARTY'].includes(code) ? 'ended' : 'unknown', code };
    }`,
};
const worker = process.argv[2];
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/host/purchase-checks.mjs') && Object.hasOwn(ports, specifier)) {
      return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    }
    if (worker === 'walk' && specifier === './state.js' && context.parentURL?.endsWith('/evidence/start.js')) {
      const verifier = 'export async function checkedBlocks(batch) { return batch.blocks; }';
      return { url: 'data:text/javascript,' + encodeURIComponent(verifier), shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    for (const [path, source] of Object.entries(ports)) {
      if (url.endsWith(path.slice(2))) return { source, format: 'module', shortCircuit: true };
    }
    return next(url, context);
  },
});
const { composePurchaseChecks, startBlockCatchUp } = await import('../src/host/purchase-checks.mjs');
const time = 1_800_000_000_000;
const address = '0x' + 'a'.repeat(64), accountId = 'local:' + address;
const buyer = 'did:demos:agent:' + address.slice(2);
const signedBy = 'b'.repeat(64), seller = 'did:demos:agent:' + signedBy;
const chain = { genesisHash: 'f'.repeat(64) };
const profile = {
  id: 'dacs-testnet-tp1', revision: PHASE1_PROFILE_REVISION, base: DACS_STANDARD_PIN,
  chainIdentity: chain.genesisHash, pinVersion: 'pin-v1', modules: PHASE1_MODULE_VERSIONS, recordWrites: 'before-agreement/v1',
};
const jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const hash = height => height.toString(16).padStart(64, '0');
const header = number => ({ number, hash: hash(number), contentBytes: JSON.stringify({ validator_set_hash: hash(1) }) });
const complete = (response, reachedTip) => ({
  complete: true, reachedTip, replies: [{ bytes: Buffer.from(JSON.stringify({ result: 200, response })) }],
});

function database(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec(`${OWN_LIST_TABLE};
    CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, account_id TEXT, job_id TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS identity_challenges (operation_id TEXT PRIMARY KEY, state TEXT, answer TEXT, answer_hash TEXT);
    CREATE TABLE IF NOT EXISTS credential_reads (job_id TEXT PRIMARY KEY, bundle_hash TEXT, requirement_hash TEXT, read_at INTEGER, answer TEXT);
    CREATE TABLE IF NOT EXISTS credential_passes (checked_by TEXT, claim TEXT, method TEXT, valid_until INTEGER, pass TEXT);
    CREATE TABLE IF NOT EXISTS checked_blocks (genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, checked_at INTEGER);
    CREATE TABLE IF NOT EXISTS purchases (id TEXT PRIMARY KEY, terms TEXT);`);
  return db;
}

// Resume tests need an intact saved start. A bare index is not evidence.
const { advanceStart } = await import('../../../dist/substrate/evidence/start.js');
function seedCheckedBlock(db) {
  const block = advanceStart({ chain, checkpoint: { height: 0, hash: hash(0) } }, [header(0), header(1)]);
  db.exec('CREATE TABLE IF NOT EXISTS checked_block_refresh (genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, pairs TEXT)');
  db.prepare('INSERT INTO checked_blocks VALUES (?, 1, ?, ?)').run(chain.genesisHash, hash(1), time);
  db.prepare('INSERT INTO checked_block_refresh VALUES (?, 1, ?, ?)').run(chain.genesisHash, hash(1), JSON.stringify(block));
}

function compose(db, options = {}) {
  return composePurchaseChecks({
    db, store: createSqlitePurchaseStore(), accountId, currentProfile: profile, networkName: 'testnet',
    finalResultFrom: 'not-active', credentialAges: () => undefined, claimsKey: wallet => 'scope-' + wallet, now: () => time, ...options,
  });
}

function operation(requirement = BASE_REQUIREMENT) {
  return {
    id: 'one', accountId, terms: { buyer: { wallet: address }, seller: { claim: seller },
      protocol: { jobId, requirement, requirementHash: requirementHash(requirement), policyDigest: hash(2) } },
    state: { protocol: {} },
  };
}

function prepare(db, ports) {
  const result = ports.requirementFor();
  if (result.ok) {
    const { terms } = operation(result.value);
    terms.protocol.credentialLimits = result.credentialLimits;
    db.prepare('INSERT INTO purchases VALUES (?, ?)').run(jobId, JSON.stringify(terms));
  }
  return result;
}

function saveRead(db, op, read) {
  db.prepare('INSERT INTO credential_reads VALUES (?, ?, ?, ?, ?)').run(jobId, read.bundleHash,
    op.terms.protocol.requirementHash, read.judgedAt, JSON.stringify(read));
}

function accept(db, bundle) {
  const answer = JSON.stringify(bundle);
  db.prepare('INSERT INTO operations VALUES (?, ?, ?)').run(operation().id, accountId, jobId);
  db.prepare("INSERT INTO identity_challenges VALUES (?, 'accepted', ?, ?)").run(operation().id, answer, sha256Hex(answer));
}

function domainRequirement() {
  const requirement = structuredClone(BASE_REQUIREMENT);
  requirement.required.push({ scheme: 'domain', verificationRequired: true, recipeVersion: 1, maxAge: 7776000,
    parameters: { verificationMethod: 'demos-gcr-domain' } });
  return requirement;
}

function passingRead(bundle) {
  const until = time + 7776000000;
  const pass = { standing: 'checked', claim: 'domain:example.com', decision: 'pass', reason: 'authenticated',
    controlled: true, verifiedAt: time, validUntil: until, limitSec: 7776000, countsUntil: until, fetchedAt: time,
    readFor: jobId, rules: { source: 'in-code', version: 1, signedBy: null } };
  return { jobId, bundleHash: identityBundleHash(bundle), credentials: [pass], notGiven: [], judgedAt: time };
}

function credentialInput(limits) {
  const demosGcrDomain = {
    context: 'web2.domain', hostname: 'example.com', account: signedBy, proofUrl: 'https://example.com/.well-known/demos-cci.txt',
    sourceTransaction: { txHash: hash(1), blockNumber: 120 }, recordedAt: time,
  };
  return {
    jobId, signedBy, requiredDomainMethod: null, limits, earlier: null, evaluatedAt: time + 100, acceptInCode: false,
    bundle: { bundleVersion: '1', presentedBy: seller, presentedAt: time, sessionNonce: 'nonce-1',
      claims: [{ ref: 'domain:example.com', metadata: { demosGcrDomain } }, { ref: 'cci-web2:github:example' }, { ref: seller }],
      presentation: { kind: 'per-claim', signatures: [{ ref: seller, signature: 'fixture' }] } },
  };
}

async function child(path, mode) {
  const db = database(path);
  if (mode === 'accept' || mode === 'answer') {
    const { bundle } = credentialInput();
    const op = operation(domainRequirement());
    if (mode === 'accept') accept(db, bundle);
    else saveRead(db, op, passingRead(bundle));
    process.send(compose(db).purchaseChecks.requiredCredentials(op, time));
    process.on('message', () => {});
    return;
  }
  if (mode === 'domain') {
    const op = operation(domainRequirement());
    const nodeSource = { getIdentities: () => ({ result: 200, response: { web2: { domain: [{ username: 'example.com' }] } } }) };
    const { twoSidedPorts, purchaseChecks } = compose(db, { nodeSource });
    const input = credentialInput(twoSidedPorts.requirementFor().credentialLimits);
    const { read, keep } = await twoSidedPorts.credentials.read(input);
    saveRead(db, op, read);
    process.send({ keep, standing: purchaseChecks.requiredCredentials(op, input.evaluatedAt) });
    process.on('message', () => {});
    return;
  }
  if (mode === 'read') {
    const terms = JSON.parse(db.prepare('SELECT terms FROM purchases').get().terms);
    const { twoSidedPorts } = compose(db, { credentialAges() { throw new Error('unexpected setting read'); } });
    const { read } = await twoSidedPorts.credentials.read(credentialInput(terms.protocol.credentialLimits));
    saveRead(db, { terms }, read);
    process.send(read);
    process.on('message', () => {});
    return;
  }
  if (mode === 'prepare') {
    const { twoSidedPorts } = compose(db, { credentialAges: () => ({ all: 7 }) });
    prepare(db, twoSidedPorts);
    process.send('prepared');
    process.on('message', () => {});
    return;
  }
  const starts = [];
  let resume;
  const nodeSource = {
    async fetch(question, { signal }) {
      if (question.ask === 'validators') return complete({ validators: [] });
      const { from, count } = question;
      if (count > 128) return { complete: false, decision: { reason: 'input-too-large' } };
      starts.push(from);
      if (from === +process.argv[4]) {
        process.send({ from, starts });
        await new Promise((resolve, reject) => {
          resume = resolve;
          signal.addEventListener('abort', () => reject(signal.reason));
        });
      }
      const to = Math.min(700, from + count - 1);
      const tip = to === 700 && process.argv[4] !== '700';
      return complete({ headers: Array.from({ length: to - from + 1 }, (_, i) => header(from + i)) }, tip);
    },
  };
  const reader = startBlockCatchUp({ db, chain, nodeSource, signing: {}, log: error => process.send({ error }) });
  process.on('message', action => {
    if (action === 'resume') return resume();
    reader.stop();
    process.send({ state: reader.state() });
  });
  const poll = setInterval(() => {
    if (reader.state().reachedTip) {
      clearInterval(poll);
      process.send({ starts, state: reader.state() });
    }
  }, 10);
  await setImmediate();
  if (!starts.length && !reader.state().stopped) process.send({ busy: true });
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'purchase-checks-'));
  const path = join(directory, 'store.sqlite');
  const db = database(path);
  const children = new Set();
  t.after(async () => {
    for (const proc of children) await kill(proc);
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  async function kill(proc) {
    children.delete(proc);
    if (proc.exitCode !== null || proc.signalCode) return;
    const exited = once(proc, 'exit');
    proc.kill('SIGKILL');
    await exited;
  }
  function launch(mode, pause = -1) {
    const proc = fork(new URL(import.meta.url), [mode, path, String(pause)]);
    children.add(proc);
    return proc;
  }
  return { db, directory, launch, kill };
}

function message(proc) {
  return new Promise((resolve, reject) => {
    const exit = code => reject(new Error('worker exited ' + code));
    proc.once('exit', exit);
    proc.once('message', value => {
      proc.off('exit', exit);
      resolve(value);
    });
  });
}

if (['walk', 'prepare', 'read', 'accept', 'answer', 'domain'].includes(worker)) {
  await child(process.argv[3], worker);
} else {
  test('preparation reads ages once, returns both limits and saves nothing on refusal', t => {
    const { db } = fixture(t);
    assert.throws(() => compose(db, { credentialAges: undefined }), new TypeError('credential_ages_required'));
    for (const [value, expected] of [
      [undefined, [7776000, 7776000]], [{ all: 7 }, [604800, 604800]],
      [{ all: 90, domain: 30, lei: 180 }, [2592000, 15552000]], [2], [366], [{ all: 2 }], [{ all: 366 }],
    ]) {
      let calls = 0;
      const { twoSidedPorts } = compose(db, { credentialAges: () => { calls++; return value; } });
      assert.equal(calls, 0);
      const result = prepare(db, twoSidedPorts);
      assert.equal(calls, 1);
      if (expected) {
        assert.deepEqual(result.value, BASE_REQUIREMENT);
        assert.deepEqual(result.credentialLimits, { domain: expected[0], lei: expected[1] });
      } else {
        assert.equal(result.error.code, 'REQUIREMENT-AGE-NOT-OFFERED');
        assert.equal(result.error.reason, readAgeSetting(value).error.reason);
        assert.equal(db.prepare('SELECT count(*) AS n FROM purchases').get().n, 0);
      }
      db.exec('DELETE FROM purchases');
    }
    const choice = { domain: true, lei: false, namesAccount: false };
    assert.equal(compose(db, { choice }).twoSidedPorts.requirementFor().error.code, 'REQUIREMENT-NOT-OFFERED');
  });

  test('display and credential reads use frozen saved facts across process restarts', async t => {
    const { db, launch, kill } = fixture(t);
    const proc = launch('prepare');
    assert.equal(await message(proc), 'prepared');
    await kill(proc);
    const saved = () => JSON.parse(db.prepare('SELECT terms FROM purchases').get().terms);
    const op = { ...operation(), terms: saved() };
    let calls = 0;
    const currentProfile = structuredClone(profile);
    const { twoSidedPorts, purchaseChecks } = compose(db, { currentProfile, credentialAges: () => { calls++; return { all: 1 }; } });
    currentProfile.modules.CORE = 'changed';
    const { credentialLimits } = op.terms.protocol;
    assert.deepEqual(credentialLimits, { domain: 604800, lei: 604800 });
    const { read } = await twoSidedPorts.credentials.read(credentialInput(credentialLimits));
    assert.equal(read.credentials[0].limitSec, 604800);
    assert.equal(calls, 0);
    const accepted = launch('accept');
    assert.equal(await message(accepted), 'unknown');
    await kill(accepted);
    const checking = launch('read');
    assert.deepEqual(await message(checking), read);
    await kill(checking);
    const requirement = purchaseChecks.requirementOf(op);
    assert.deepEqual(requirement, BASE_REQUIREMENT);
    assert.deepEqual(purchaseChecks.currentProfile, profile);
    assert.deepEqual(purchaseChecks.credentialsOf(op), read);
    assert.ok(Object.isFrozen(requirement.required[0]));
    assert.ok(Object.isFrozen(purchaseChecks.currentProfile.modules));
    assert.ok(Object.isFrozen(purchaseChecks.credentialsOf(op).credentials[0]));
    assert.equal(purchaseChecks.requiredCredentials(op, time), 'current');
    assert.equal(calls, 0);
    assert.deepEqual(saved(), op.terms);
  });

  test('a saved credential answer belongs to its job, requirement and bundle through the last valid millisecond', t => {
    const { db } = fixture(t);
    const { purchaseChecks } = compose(db);
    const op = operation(domainRequirement()), until = time + 7776000000;
    const { bundle } = credentialInput();
    accept(db, bundle);
    const read = passingRead(bundle);
    const standing = at => purchaseChecks.requiredCredentials(op, at);
    assert.equal(standing(time), 'unknown');
    saveRead(db, op, read);
    assert.equal(standing(time - 1), 'unknown');
    assert.equal(standing(until - 1), 'current');
    assert.equal(standing(until), 'current');
    assert.equal(standing(until + 1), 'ended');
    for (const column of ['bundle_hash', 'requirement_hash', 'answer', 'read_at']) {
      db.exec('BEGIN');
      db.prepare('UPDATE credential_reads SET ' + column + ' = ?').run(hash(7));
      assert.equal(standing(until + 1), 'unknown', column);
      db.exec('ROLLBACK');
    }
    op.terms.protocol.requirement = BASE_REQUIREMENT;
    assert.equal(standing(until), 'unknown');
    db.exec('DROP TABLE credential_reads');
    assert.equal(purchaseChecks.credentialsOf(operation()), null);
  });

  test('a required check stays with the accepted bundle of this purchase across restarts', async t => {
    const { db, launch, kill } = fixture(t);
    const accepted = launch('accept');
    assert.equal(await message(accepted), 'unknown');
    await kill(accepted);
    const answered = launch('answer');
    assert.equal(await message(answered), 'current');
    await kill(answered);
    const { purchaseChecks } = compose(db);
    const op = operation(domainRequirement());
    const standing = () => purchaseChecks.requiredCredentials(op, time);
    assert.equal(standing(), 'current');
    const other = passingRead({ ...credentialInput().bundle, sessionNonce: 'nonce-2' });
    db.exec('BEGIN');
    db.prepare('UPDATE credential_reads SET bundle_hash = ?, answer = ?').run(other.bundleHash, JSON.stringify(other));
    assert.equal(standing(), 'unknown');
    assert.equal(purchaseChecks.credentialsOf(op), null);
    db.exec('ROLLBACK');
    for (const change of ["SET operation_id = 'two'", "SET state = 'attempted'", "SET answer_hash = ''", "SET answer = 'bad'"]) {
      db.exec('BEGIN');
      db.exec('UPDATE identity_challenges ' + change);
      assert.equal(standing(), 'unknown', change);
      db.exec('ROLLBACK');
    }
    db.exec('DELETE FROM identity_challenges');
    assert.equal(standing(), 'unknown');
    assert.equal(db.prepare('SELECT count(*) AS n FROM credential_reads').get().n, 1);
  });

  test('a required domain stays on hold across restart when the node can only list the link', async t => {
    const { db, launch, kill } = fixture(t);
    const accepted = launch('accept');
    assert.equal(await message(accepted), 'unknown');
    await kill(accepted);
    const checking = launch('domain');
    assert.deepEqual(await message(checking), { keep: [], standing: 'unknown' });
    await kill(checking);
    const op = operation(domainRequirement());
    const { purchaseChecks, twoSidedPorts } = compose(db);
    const read = purchaseChecks.credentialsOf(op);
    const domain = read.credentials.find(c => c.claim === 'domain:example.com');
    assert.equal(domain.decision, 'indeterminate');
    assert.equal(domain.reason, 'record-not-provable');
    assert.equal(domain.controlled, false);
    assert.equal(purchaseChecks.requiredCredentials(op, read.judgedAt), 'unknown');
    assert.equal(db.prepare('SELECT count(*) AS n FROM credential_passes').get().n, 0);

    // A direct demand also needs a usable recipe before the proof can be requested.
    const input = credentialInput(twoSidedPorts.requirementFor().credentialLimits);
    const demanded = await twoSidedPorts.credentials.read({
      ...input, jobId: 'another-job', requiredDomainMethod: 'demos-gcr-domain', acceptInCode: true,
    });
    assert.equal(demanded.read.credentials.find(c => c.claim === domain.claim).reason, 'recipe-not-usable');
    assert.deepEqual(demanded.keep, []);
  });

  test('the checker owns the kept pass and a node identity listing proves no domain', async t => {
    const { db } = fixture(t);
    const calls = [];
    const nodeSource = { getIdentities(account) { calls.push(account); return {}; } };
    const { twoSidedPorts } = compose(db, { nodeSource });
    const input = credentialInput(twoSidedPorts.requirementFor().credentialLimits);
    const pass = { checkedBy: buyer, claim: 'domain:example.com', method: 'demos-gcr-domain',
      recipeVersion: IN_CODE_RECIPES.domain.recipeVersion, recipeSource: 'in-code', account: signedBy,
      data: input.bundle.claims[0].metadata.demosGcrDomain, verifiedAt: time, validUntil: time + 86400000,
      fetchedAt: time, readFor: 'previous', result: null };
    db.prepare('INSERT INTO credential_passes VALUES (?, ?, ?, ?, ?)').run(buyer, pass.claim, pass.method, pass.validUntil, JSON.stringify(pass));
    const reused = await twoSidedPorts.credentials.read({ ...input, checkedBy: seller });
    assert.deepEqual(reused.reused, [pass]);
    const other = compose(db, { nodeSource, accountId: seller });
    const fresh = await other.twoSidedPorts.credentials.read({ ...input, checkedBy: buyer });
    assert.deepEqual(fresh.reused, []);
    assert.equal(fresh.read.credentials.find(c => c.claim === pass.claim).decision, 'indeterminate');
    assert.deepEqual(calls, [signedBy, signedBy]);
  });

  test('admission checks this seller and the live list, and a gate refusal holds the purchase', t => {
    const { db } = fixture(t);
    const { purchaseChecks, twoSidedPorts: { ownList } } = compose(db);
    const op = operation();
    const admission = () => purchaseChecks.admission(op);
    assert.equal(admission().code, 'ADMISSION-MISSING');
    ownList.add(seller, time);
    op.state.protocol.versionAdmission = { ...ownList.read(accountId)[0], jobId, role: 'seller', admittedAt: time };
    delete op.state.protocol.versionAdmission.addedAt;
    op.state.protocol.peer = capture(Buffer.from(JSON.stringify({ payload: { profile, jobId, buyer, seller } }))).value;
    assert.deepEqual(admission(), { status: 'unknown', code: 'PROFILE-CANDIDATE-NOT-ENABLED' });
    op.terms.protocol.jobId = 'another';
    assert.equal(admission().code, 'ADMISSION-OTHER-SESSION');
    op.terms.protocol.jobId = jobId;
    ownList.remove(seller);
    assert.deepEqual(admission(), { status: 'ended', code: 'ADMISSION-NOT-LISTED' });
    db.exec('DROP TABLE own_list');
    assert.equal(admission().status, 'unknown');
  });

  test('payment proof and closure use the host transaction, journal and account', t => {
    const { db } = fixture(t);
    const op = operation();
    let result = true, closes = 0;
    const journal = {
      read(options, current) {
        assert.equal(current, op);
        assert.equal(options.db, db);
        return result;
      },
      facts: facts => facts,
    };
    const ops = { close(options, input) {
      assert.equal(options.db, db);
      assert.equal(options.transaction, createSqlitePurchaseStore().transaction);
      assert.equal(input.id, op.id);
      assert.equal(input.journal, journal);
      closes++;
      return { closed: true };
    } };
    const { purchaseChecks } = compose(db, { ops, journal });
    assert.ok(Object.isFrozen(purchaseChecks));
    assert.equal(purchaseChecks.provenUnpaid(op), true);
    result = 'unknown';
    assert.equal(purchaseChecks.provenUnpaid(op), false);
    assert.deepEqual(purchaseChecks.walletFactsSync(op), { wallet: address, claimsKey: 'scope-' + address, now: time });
    assert.equal(purchaseChecks.closeUnpaid({ accountId, id: op.id }).closed, true);
    assert.equal(purchaseChecks.closingText({ endReason: 'done' }), 'done');
    op.accountId = seller;
    assert.equal(purchaseChecks.closeUnpaid(op).closed, false);
    assert.equal(closes, 1);
    assert.equal(purchaseChecks.walletFactsSync(op).signed, 'unknown');
  });

  test('one process walks 700 blocks, stops and resumes from each saved checkpoint while purchases stay writable', async t => {
    const { db, launch, kill } = fixture(t);
    seedCheckedBlock(db);
    const saved = () => db.prepare('SELECT height FROM checked_blocks').get().height;
    const first = launch('walk', 255);
    assert.deepEqual(await message(first), { starts: [1, 128, 255], from: 255 });
    assert.equal(saved(), 255);
    let calls = 0;
    const second = startBlockCatchUp({ db, chain, signing: {}, nodeSource: { fetch() { calls++; } } });
    await setImmediate();
    second.stop();
    assert.equal(calls, 0);
    db.exec("INSERT INTO purchases VALUES ('paid', 'open')");
    first.send('stop');
    assert.equal((await message(first)).state.height, 255);
    await kill(first);
    const next = launch('walk', 382);
    assert.deepEqual(await message(next), { starts: [255, 382], from: 382 });
    await kill(next);
    assert.equal(saved(), 382);
    const last = launch('walk');
    const done = await message(last);
    assert.deepEqual(done.starts, [382, 509, 636]);
    assert.deepEqual(done.state, { height: 700, reachedTip: true, stopped: null });
    await kill(last);
    assert.equal(saved(), 700);
    assert.equal(db.prepare('SELECT terms FROM purchases').get().terms, 'open');
  });

  test('a lease keeps one reader across PID namespaces and each restart resumes the saved walk', async t => {
    const { db, launch, kill } = fixture(t);
    seedCheckedBlock(db);
    db.exec("INSERT INTO purchases VALUES ('paid', 'open')");
    const lock = () => db.prepare('SELECT owner, pid FROM block_catch_up').get();
    let from = 1;
    for (const height of [1, 128, 255, 382, 509, 636, 700]) {
      const holder = launch('walk', height);
      assert.deepEqual(await message(holder), { starts: height === from ? [from] : [from, height], from: height });
      assert.equal(lock().pid, holder.pid);
      const fields = lock().owner.split(':');
      fields[2] = fields[2] === '1' ? '2' : '1';
      db.prepare('UPDATE block_catch_up SET owner = ?').run(fields.join(':'));
      const saved = lock();
      if (height === 1) {
        const second = launch('walk', 1);
        assert.deepEqual(await message(second), { busy: true });
        await kill(second);
        assert.deepEqual(lock(), saved);
      }
      await kill(holder);
      assert.deepEqual(lock(), saved);
      assert.equal(db.prepare('SELECT height FROM checked_blocks').get().height, height);
      assert.equal(db.prepare('SELECT terms FROM purchases').get().terms, 'open');
      from = height;
    }
    const last = launch('walk');
    assert.deepEqual(await message(last), { starts: [700], state: { height: 700, reachedTip: true, stopped: null } });
    await kill(last);
    assert.equal(lock(), undefined);
  });

  test('a clock rollback waits one interval and rechecks the abandoned reader lease', async t => {
    const { db, launch, kill } = fixture(t);
    seedCheckedBlock(db);
    const first = launch('walk', 1);
    assert.equal((await message(first)).from, 1);
    await kill(first);
    const lock = () => db.prepare('SELECT * FROM block_catch_up').get();
    const saved = lock(), errors = [], starts = [];
    let tick;
    t.mock.method(Date, 'now', () => saved.started_at - 86400000);
    t.mock.method(globalThis, 'setInterval', (run, ms) => {
      tick = run;
      assert.equal(ms, 3600000);
      return { unref() {} };
    });
    const nodeSource = { async fetch({ ask, from }) {
      if (ask === 'validators') return complete({ validators: [] });
      starts.push(from);
      return complete({ headers: [header(from)] }, true);
    } };
    const reader = startBlockCatchUp({ db, chain, nodeSource, signing: {}, log: error => errors.push(error) });
    await setImmediate();
    assert.deepEqual(errors, [{ verdict: 'unknown', reason: 'evidence-unavailable' }]);
    assert.deepEqual(lock(), saved);
    assert.deepEqual(starts, []);
    await tick();
    reader.stop();
    assert.deepEqual(starts, [1]);
    assert.equal(lock(), undefined);
  });

  test('an unverifiable lease keeps the saved owner and reports an unknown result', async t => {
    const { db, directory, launch, kill } = fixture(t);
    seedCheckedBlock(db);
    const first = launch('walk', 1);
    assert.equal((await message(first)).from, 1);
    await kill(first);
    const lock = () => db.prepare('SELECT * FROM block_catch_up').get();
    const savedLock = lock();
    const fields = savedLock.owner.split(':');
    db.prepare('UPDATE block_catch_up SET started_at = ?').run(Date.now() + 86400000);
    const future = launch('walk', 1);
    assert.deepEqual(await message(future), { error: { verdict: 'unknown', reason: 'evidence-unavailable' } });
    await kill(future);
    db.prepare('UPDATE block_catch_up SET started_at = ?').run(savedLock.started_at);
    rmSync(join(directory, 'holders', fields[4] + '.sqlite'));
    const fetch = t.mock.fn(), log = t.mock.fn();
    const reader = startBlockCatchUp({ db, chain, signing: {}, nodeSource: { fetch }, log });
    await setImmediate();
    reader.stop();
    assert.deepEqual(reader.state().stopped, { verdict: 'unknown', reason: 'evidence-unavailable' });
    assert.deepEqual(log.mock.calls[0].arguments, [reader.state().stopped]);
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(lock(), savedLock);
    fields[2] = fields[2] === '1' ? '2' : '1';
    for (const owner of [fields.join(':'), fields.slice(0, 4).join(':')]) {
      db.prepare('UPDATE block_catch_up SET owner = ?').run(owner);
      const saved = lock();
      const next = launch('walk', 1);
      assert.deepEqual(await message(next), { error: reader.state().stopped });
      await kill(next);
      assert.deepEqual(lock(), saved);
    }
  });

  test('a walk resumes when the saved PID belongs to a different process start', async t => {
    const { db, launch, kill } = fixture(t);
    seedCheckedBlock(db);
    const first = launch('walk', 1);
    assert.equal((await message(first)).from, 1);
    const owner = () => db.prepare('SELECT pid FROM block_catch_up').get()?.pid;
    assert.equal(owner(), first.pid);
    await kill(first);
    const other = launch('prepare');
    assert.equal(await message(other), 'prepared');
    // Simulate PID reuse while keeping the saved start of the process that died.
    db.prepare('UPDATE block_catch_up SET pid = ?').run(other.pid);
    const starts = [];
    const reader = startBlockCatchUp({ db, chain, signing: {}, nodeSource: {
      async fetch({ from }, { signal }) {
        starts.push(from);
        await once(signal, 'abort');
      },
    } });
    try {
      await setImmediate();
      assert.deepEqual(starts, [1]);
      assert.equal(owner(), process.pid);
      assert.equal(other.exitCode, null);
    } finally { reader.stop(); }
    assert.equal(owner(), undefined);
    await kill(other);
  });

  test('a stale walk leaves a higher checkpoint and its refresh pairs untouched', async t => {
    const { db, launch, kill } = fixture(t);
    seedCheckedBlock(db);
    const proc = launch('walk', 128);
    assert.equal((await message(proc)).from, 128);
    db.prepare('UPDATE checked_blocks SET height = 800, hash = ?').run(hash(800));
    proc.send('resume');
    const result = await message(proc);
    await kill(proc);
    assert.equal(db.prepare('SELECT height FROM checked_blocks').get().height, 800);
    assert.equal(result.error?.reason, 'evidence-unavailable');
    assert.equal(db.prepare('SELECT height FROM checked_block_refresh').get().height, 128);
  });

  test('a missing start and unverified node history stop without advancing', async t => {
    const { db } = fixture(t);
    let reads = 0;
    const errors = [];
    const nodeSource = { async fetch(question) {
      reads++;
      if (question.ask === 'validators') return complete({ validators: [] });
      return complete({ headers: [header(1), header(2)] }, true);
    } };
    for (const height of [null, 1]) {
      if (height) seedCheckedBlock(db);
      const reader = startBlockCatchUp({ db, chain, signing: {}, nodeSource, log: error => errors.push(error) });
      await setImmediate();
      reader.stop();
      assert.equal(reader.state().height, height);
      assert.equal(reader.state().reachedTip, false);
      assert.ok(reader.state().stopped);
      assert.equal(db.prepare('SELECT height FROM checked_blocks').get()?.height ?? null, height);
      assert.equal(reads, height ? 2 : 0);
    }
    assert.equal(errors.length, 2);
  });
}
