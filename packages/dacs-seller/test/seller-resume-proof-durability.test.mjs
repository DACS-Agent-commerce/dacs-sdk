// The explicit resume proof ledger through the real host: what it creates under the data directory, the syncs that make a used
// proof durable before anything is registered, and every create and sync failure at startup and at a claim.
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { T0 } from './helpers/seller-node-wallet-world.mjs';
import { PAST_LEASE_MS, assertWithheld, ownKeyWorld, resumeHostWorld, resumeJob, sharedFiles } from './helpers/seller-resume-host-world.mjs';

const DURABILITY_TEST = { timeout: 600_000 };
// What a reopened world needs when nothing was driven yet.
const NOTHING_DRIVEN = Object.freeze({ at: T0, jobs: [], anchored: [] });

// Records each completed mkdir, link and sync made through node:fs/promises, and fails the next step `fail(predicate)` names once
// with EIO, before it is made. `pending()` is whether that failure is still to come.
function traceFilesystem(t) {
  const promises = createRequire(import.meta.url)('node:fs/promises');
  const real = { open: promises.open, mkdir: promises.mkdir, link: promises.link }, timeline = [];
  let fault = null;
  const step = (type, path) => {
    if (fault?.(type, String(path), timeline)) {
      fault = null;
      throw Object.assign(new Error(`TEST the ${type} of ${path} failed`), { code: 'EIO' });
    }
  };
  promises.mkdir = async (path, ...rest) => {
    step('mkdir', path);
    const made = await real.mkdir(path, ...rest);
    timeline.push({ type: 'mkdir', path: String(path) });
    return made;
  };
  promises.open = async (path, flags, ...rest) => {
    if (flags === 'wx') step('create', path);
    const handle = await real.open(path, flags, ...rest), sync = handle.sync.bind(handle);
    handle.sync = async () => {
      step('sync', path);
      await sync();
      timeline.push({ type: 'sync', path: String(path) });
    };
    return handle;
  };
  promises.link = async (from, to) => {
    step('link', to);
    await real.link(from, to);
    timeline.push({ type: 'link', path: String(to) });
  };
  syncBuiltinESMExports();
  t.after(() => { Object.assign(promises, real); syncBuiltinESMExports(); });
  return { timeline, fail: (predicate) => { fault = predicate; }, pending: () => fault !== null };
}

// The power-loss model: a directory made or a file linked under the proof ledger is lost unless a later completed sync of the
// directory that holds it follows it in `events`.
function lostProofEntries(events, proofs) {
  return events.flatMap((event, at) => (['mkdir', 'link'].includes(event.type) && (event.path === proofs || dirname(event.path) === proofs)
    && !events.slice(at + 1).some((later) => later.type === 'sync' && later.path === dirname(event.path)) ? [event.path] : []));
}
const indexOf = (events, type, path, from = 0) => events.findIndex((event, at) => at >= from && event.type === type && event.path === path);

// The startup faults: the ledger directory's create, its sync, and the sync of its parent right after it.
const startupFaults = (proofs, data) => [
  ['create', (type, path) => type === 'mkdir' && path === proofs],
  ['directory sync', (type, path) => type === 'sync' && path === proofs],
  ['parent sync', (type, path, timeline) => type === 'sync' && path === data && timeline.at(-1)?.type === 'sync' && timeline.at(-1).path === proofs],
];
// The claim faults: the ledger's create and syncs again first, then the proof file's create, its sync, and the directory sync after
// its link (the one fault that leaves the proof's file linked).
const claimFaults = (proofs, data) => [
  ...startupFaults(proofs, data),
  ['file create', (type, path) => type === 'create' && dirname(path) === proofs],
  ['file sync', (type, path) => type === 'sync' && dirname(path) === proofs],
  ['directory sync after the link', (type, path, timeline) => type === 'sync' && path === proofs && timeline.at(-1)?.type === 'link'],
];

test('every directory the resume composition creates for proof consumption is made through the shared helper; on a fresh start the parents are synced before a claim is acknowledged or anything registers; each create, directory-sync and parent-sync failure followed by a retry syncs again first, survives the power-loss model and registers nothing until it succeeds; removing any parent sync fails the test', DURABILITY_TEST, async (t) => {
  const fs = traceFilesystem(t);

  // Startup: each failure refuses the host's start before any handler exists; the next start syncs the directory and its parent
  // again before the host serves anything.
  for (const label of ['create', 'directory sync', 'parent sync']) {
    const shared = sharedFiles(t), data = shared.files.dataDirectory, proofs = join(data, 'resume-proofs');
    fs.fail(startupFaults(proofs, data).find(([name]) => name === label)[1]);
    // The failed world's cleanups run here, so the retried start opens the same files alone.
    const cleanups = [];
    await assert.rejects(resumeHostWorld({ after: (cleanup) => cleanups.push(cleanup), mock: t.mock }, { files: shared.files }),
      (error) => [error.code, error.cause?.code].includes('EIO'), `${label}: the failure refuses the start`);
    for (const cleanup of cleanups.reverse()) await cleanup();
    assert.equal(fs.pending(), false, `${label}: the failure was reached`);
    const from = fs.timeline.length;
    const r = await resumeHostWorld(t, { files: shared.files, kept: NOTHING_DRIVEN });
    const started = fs.timeline.slice(), retry = indexOf(started, 'sync', proofs, from);
    assert.deepEqual(started.slice(retry, retry + 2).map((event) => `${event.type} ${event.path}`), [`sync ${proofs}`, `sync ${data}`],
      `${label}: the retried start syncs the ledger directory, then its parent, as the shared helper does, before it serves`);
    assert.deepEqual(started.filter((event) => event.type === 'mkdir' && event.path.startsWith(proofs)).map((event) => event.path), [proofs],
      `${label}: the ledger directory is the only one made for proofs, once`);
    assert.deepEqual(lostProofEntries(started, proofs), [], `${label}: the ledger directory survives the power-loss model`);
    const withoutParentSyncs = started.filter((event) => !(event.type === 'sync' && event.path === data));
    assert.deepEqual(lostProofEntries(withoutParentSyncs, proofs), [proofs], `${label}: without its parent's syncs the directory is lost`);
    await r.world.close();
  }

  // Claims: each failure answers the refusal answer with cause explicit_resume_ledger_failed and registers nothing; the proof stays
  // unused unless its file was linked, when the same proof then answers explicit_resume_used; a fresh proof then resumes once,
  // after the claim synced the directory and its parent again, and its file is synced before anything registers. Each fault has
  // its own world: the host world's jobs commit only near its start time.
  const deployment = windowDeployment(t);
  for (const label of ['create', 'directory sync', 'parent sync', 'file create', 'file sync', 'directory sync after the link']) {
    const r = await ownKeyWorld(t, { deployment });
    const data = r.files.dataDirectory, proofs = join(data, 'resume-proofs'), fault = claimFaults(proofs, data).find(([name]) => name === label)[1];
    const jobId = resumeJob(41);
    const retained = await assertWithheld(r, jobId, await r.commit(jobId, { withhold: true }));
    r.clock.advance(PAST_LEASE_MS);
    const before = r.effects(), history = (await r.history(jobId)).map((record) => record.state);
    fs.fail(fault);
    const failed = await r.commit(jobId, { resume: true });
    assert.equal(fs.pending(), false, `${label}: the failure was reached`);
    assert.deepEqual([failed.status, failed.body.error, failed.body.cause, failed.buyerClass], [503, 'seller_stopped', 'explicit_resume_ledger_failed', 'suspended'],
      `${label}: ${JSON.stringify(failed.body)}`);
    const linked = label === 'directory sync after the link';
    assert.equal(r.ledgerHas(failed.proof), linked, `${label}: the proof is used only once its file was linked`);
    assert.deepEqual(r.effects(), before, `${label}: nothing was confirmed or broadcast`);
    assert.deepEqual((await r.history(jobId)).map((record) => record.state), history, `${label}: nothing was registered`);
    assert.equal(await r.eligibility(jobId), 'never-transmitted', label);
    if (linked) {
      r.clock.advance(PAST_LEASE_MS);
      const from = fs.timeline.length;
      const nonce = JSON.parse(Buffer.from(failed.header, 'base64url').toString('utf8')).payload.nonce;
      const replayed = await r.commit(jobId, { resume: { nonce } });
      assert.deepEqual([replayed.status, replayed.body.cause], [503, 'explicit_resume_used'], `${label}: the same proof is used`);
      const resynced = indexOf(fs.timeline, 'sync', proofs, from);
      assert.ok(resynced >= 0 && indexOf(fs.timeline, 'sync', data, resynced + 1) >= 0, `${label}: the replay's claim synced the directory and its parent again`);
      assert.deepEqual(r.effects(), before, `${label}: the replay sent nothing`);
    }

    r.clock.advance(PAST_LEASE_MS);
    const from = fs.timeline.length;
    const stopMarking = r.world.addReply((row) => {
      if (row.body?.params?.[0]?.extra === 'broadcastTx') fs.timeline.push({ type: 'broadcast', path: '' });
      return undefined;
    });
    const sent = await r.commit(jobId, { resume: true });
    stopMarking();
    assert.deepEqual([sent.status, sent.body.status], [200, 'committed'], `${label}: a fresh proof resumes: ${JSON.stringify(sent.body)}`);
    assert.deepEqual(r.broadcasts(jobId), [retained], `${label}: once, with the retained CREATE`);
    const events = fs.timeline.slice(from), proofFile = join(proofs, sent.proof);
    // The claim is inside the admission, before the anchor's resume starts; the broadcast marks the reopen's send.
    const parents = indexOf(events, 'sync', proofs), link = indexOf(events, 'link', proofFile), broadcast = events.findIndex((event) => event.type === 'broadcast');
    const parentSync = indexOf(events, 'sync', data, parents + 1), durable = indexOf(events, 'sync', proofs, link + 1);
    const order = JSON.stringify({ parents, parentSync, link, durable, broadcast });
    assert.ok(parents >= 0 && parentSync > parents && parentSync < link, `${label}: the claim syncs the directory and its parent again before it links the proof ${order}`);
    assert.ok(link >= 0 && durable > link && durable < broadcast, `${label}: the proof is synced before the reopen sends ${order}`);
    assert.deepEqual(lostProofEntries(events.slice(0, broadcast), proofs), [], `${label}: the used proof survives the power-loss model when the reopen sends`);
    const withoutSync = events.slice(0, broadcast).filter((event, at) => at !== durable);
    assert.deepEqual(lostProofEntries(withoutSync, proofs), [proofFile], `${label}: without the directory sync after its link the proof is lost`);
    await r.world.close();
  }
});
