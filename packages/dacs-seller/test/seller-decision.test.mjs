import { withChanges } from './helpers/seller-decision-stop.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { identityBundleHash, createFsFencedSessionStore, SESSION_RECIPE_REGISTRY_SNAPSHOT_CHECKPOINT_KEY } from '@kynesyslabs/dacs';
import { simulatedBuyerRecipes } from '../../dacs-client/test/helpers/simulated-buyer-recipes.mjs';
import { JOB, seller } from './helpers/protocol-fixture.mjs';
import { openJoin } from './helpers/seller-directed-join.mjs';

const nextJob = JOB.slice(0, -1) + 'B';
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'seller-decision-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function decideWithRead(w, question, onSave) {
  const { session, presented } = question;
  const read = { jobId: session.job, bundleHash: identityBundleHash(presented.bundle),
    judgedAt: presented.bundle.presentedAt, credentials: [], notGiven: ['domain', 'social', 'lei'] };
  return w.route.directedVet.decide({ ...question, registry: w.route.registry }, binding => {
    const input = { checkedBy: seller.claim, requirementHash: binding.requirementHash, answer: { read, keep: [], drop: [], reused: [] } };
    if (onSave) return onSave(input);
    w.route.credentials.save(input);
  });
}

test('the bound host authenticates the release and pins each admitted job across restarts', async t => {
  const dir = directory(t);
  const release = { recipes: await simulatedBuyerRecipes() };
  const first = await openJoin(dir, 'create', { release });
  let question, decided;
  try {
    question = await first.prepare();
    decided = await decideWithRead(first, question);
    assert.equal(decided.row.body.overallDecision, 'pass');
    assert.equal(decided.row.body.requirementHash, question.presented.for.requirement);
  } finally { first.close(); }
  const second = await openJoin(dir, 'open', { release });
  try {
    const { directedVet, registry } = second.route;
    assert.deepEqual(await directedVet.decide({ ...question, registry }), decided);
    const next = await second.prepare(nextJob);
    const other = await decideWithRead(second, next);
    assert.equal(other.row.body.jobId, nextJob);
    assert.notEqual(other.row.operationId, decided.row.operationId);
    const store = await createFsFencedSessionStore({ dir: join(dir, 'seller-recipes') });
    for (const id of [JOB, nextJob]) {
      const { record } = await store.load(id);
      assert.equal(record.jobId, id);
      assert.equal(record.checkpoints.filter(c => c.key === SESSION_RECIPE_REGISTRY_SNAPSHOT_CHECKPOINT_KEY).length, 1);
    }
  } finally { second.close(); }
  const changed = await openJoin(dir, 'open', { release: { recipes: await simulatedBuyerRecipes() } });
  try {
    await assert.rejects(changed.route.directedVet.decide(question));
    assert.deepEqual(await changed.route.directedVet.saved(seller.claim, JOB), decided.row);
  } finally { changed.close(); }
});

test('the seller refuses an unauthenticated recipe list before saving a decision', async t => {
  const recipes = await simulatedBuyerRecipes();
  recipes.list.entries[0].defaultMaxAgeSec++;
  const w = await openJoin(directory(t), 'create', { release: { recipes } });
  try {
    const question = await w.prepare();
    await assert.rejects(w.route.directedVet.decide(question), { code: 'two_sided_registry_missing' });
    assert.equal(await w.saved(), null);
  } finally { w.close(); }
});

test('the route saves its bound read with the decision, survives restart and refuses another answer', async t => {
  const { privateModule } = await import('./helpers/private-module.mjs');
  const { decideBuyerAnswer } = await privateModule(new URL('../src/dacs/seller-context-route.mjs', import.meta.url), ['decideBuyerAnswer']);
  const { inCodeSessionRegistry } = await import('./helpers/session-registry-fixture.mjs');
  const release = { recipes: await simulatedBuyerRecipes() };
  const dir = directory(t);
  const first = await openJoin(dir, 'create', { release });
  let question, decided;
  async function decide(w, question) {
    const { session, presented, requirements } = question;
    return decideBuyerAnswer({ ...w.route, seller: seller.claim, jobId: session.job, answered: { presented },
      registry: w.route.registry ?? await inCodeSessionRegistry(session.job),
      requirement: requirements.sellerAboutBuyer, base: requirements.buyerAboutSeller,
      running: new Map(), now: () => presented.bundle.presentedAt, monotonicNow: () => 0 });
  }
  try {
    question = await first.prepare();
    await decide(first, question);
    decided = await first.saved();
    assert.equal(decided.body.overallDecision, 'pass');
    assert.equal(first.admission.vetOperation(JOB), decided.operationId);
  } finally { first.close(); }
  const second = await openJoin(dir, 'open', { release });
  try {
    assert.deepEqual(await second.saved(), decided);
    assert.throws(() => second.host.agent.beforeSigning(JOB, 'other'), { code: 'PROFILE-JOB-HELD' });
    second.host.agent.beforeSigning(JOB, decided.body.bundleHash);
    await assert.rejects(decide(second, question), { code: 'operation_uncertain' });
    await decide(second, await second.prepare(nextJob));
    assert.notEqual(second.admission.vetOperation(nextJob), decided.operationId);
    assert.deepEqual(await second.saved(), decided);
  } finally { second.close(); }
});

test('a process stop rolls back the answer, pass replacement and decision together', async t => {
  const { fork } = await import('node:child_process');
  const { once } = await import('node:events');
  const dir = directory(t);
  const release = { recipes: await simulatedBuyerRecipes() };
  const first = await openJoin(dir, 'create', { release });
  let question;
  try {
    question = await first.prepare();
    first.db.prepare('INSERT INTO credential_passes VALUES (?,?,?,?,?)').run(seller.claim, 'old', 'method', Number.MAX_SAFE_INTEGER, '{}');
  } finally { first.close(); }
  const worker = fork(new URL('./helpers/seller-decision-stop.mjs', import.meta.url), [dir],
    { serialization: 'advanced', execArgv: [], timeout: 90000 });
  const exit = once(worker, 'exit');
  worker.send({ release, question });
  assert.deepEqual(await exit, [null, 'SIGKILL']);
  const w = await openJoin(dir, 'open', { release });
  try {
    const passes = () => w.db.prepare('SELECT claim FROM credential_passes').pluck().all();
    const record = () => JSON.parse(w.db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').pluck().get(JOB));
    assert.deepEqual(passes(), ['old']);
    assert.equal(record().sellerDecision, undefined);
    assert.equal(w.admission.vetOperation(JOB), null);
    assert.equal(await w.saved(), null);
    let saves = 0;
    const write = input => {
      saves++;
      w.route.credentials.save(withChanges(input));
    };
    const [one, two] = await Promise.all([decideWithRead(w, question, write), decideWithRead(w, question, write)]);
    assert.equal(saves, 1);
    assert.deepEqual(one, two);
    assert.deepEqual(passes(), ['domain:one.example']);
    const kept = record();
    assert.equal(kept.sellerDecision.read.jobId, JOB);
    assert.equal(kept.sellerDecision.read.bundleHash, one.row.body.bundleHash);
    assert.equal(kept.sellerDecision.read.credentials[0].claim, 'domain:one.example');
    const replace = value => w.db.prepare('UPDATE kit_context_admissions SET record = ? WHERE jobId = ?').run(JSON.stringify(value), JOB);
    for (const change of [slot => { delete slot.read; }, slot => { slot.read.jobId = nextJob; },
      slot => { slot.read.judgedAt++; }, slot => { slot.row.body.requirementHash = '0'.repeat(64); }]) {
      const bad = structuredClone(kept);
      change(bad.sellerDecision);
      replace(bad);
      await assert.rejects(w.saved());
      assert.throws(() => w.host.agent.beforeSigning(JOB, one.row.body.bundleHash), { code: 'PROFILE-JOB-HELD' });
      replace(kept);
      assert.deepEqual(await w.saved(), one.row);
    }
    const next = await w.prepare(nextJob);
    await assert.rejects(decideWithRead(w, next, input => {
      input.answer.read.jobId = JOB;
      w.route.credentials.save(input);
    }));
    assert.equal(w.admission.vetOperation(nextJob), null);
    await decideWithRead(w, next);
  } finally { w.close(); }
});
