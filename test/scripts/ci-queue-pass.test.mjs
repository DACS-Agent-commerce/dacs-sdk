// scripts/ci-queue-pass.mjs: when a push run of ci.yml may reuse the merge queue's result.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findQueuePass } from "../../scripts/ci-queue-pass.mjs";
import { HTTP_JSON_MAX_BYTES } from "../../scripts/http-json-limits.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/ci-queue-pass.mjs", import.meta.url));
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const OTHER_COMMIT = "89abcdef0123456789abcdef0123456789abcdef";
const PUSH = {
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF: "refs/heads/phase0-completion",
  GITHUB_SHA: COMMIT,
  GITHUB_REPOSITORY: "org/repo",
  GITHUB_API_URL: "https://api.example",
  GH_TOKEN: "test-token",
};

const queueRun = (over = {}) => ({
  id: 101,
  event: "merge_group",
  status: "completed",
  conclusion: "success",
  head_sha: COMMIT,
  path: ".github/workflows/ci.yml",
  repository: { full_name: "org/repo" },
  ...over,
});
const listing = (...runs) => ({ total_count: runs.length, workflow_runs: runs });

/** Answers every fetch of test t with answer(url, init) and returns the requests made. */
function answerFetch(t, answer) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url: String(url), init });
    return answer(url, init);
  });
  return requests;
}
const answerJson = (t, body) => answerFetch(t, () => new Response(JSON.stringify(body)));

async function assertRunsEverything(env, reason) {
  const decision = await findQueuePass(env);
  assert.equal(decision.runId, null);
  assert.match(decision.reason, reason);
}

test("names the merge queue's run when it passed exactly the pushed commit", async (t) => {
  const requests = answerJson(t, listing(queueRun()));
  assert.deepEqual(await findQueuePass(PUSH), { runId: 101, reason: `merge queue run 101 already passed ${COMMIT}` });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url,
    `https://api.example/repos/org/repo/actions/workflows/ci.yml/runs?event=merge_group&head_sha=${COMMIT}`);
  assert.equal(requests[0].init.headers.authorization, "Bearer test-token");
  assert.equal(requests[0].init.redirect, "error");
});

test("accepts a workflow path that carries its ref, and names the first of several passing runs", async (t) => {
  answerJson(t, listing(queueRun({ id: 102, path: ".github/workflows/ci.yml@refs/heads/queue" }), queueRun()));
  assert.equal((await findQueuePass(PUSH)).runId, 102);
});

test("asks GitHub nothing and skips nothing unless the run is a push to phase0-completion", async (t) => {
  const requests = answerJson(t, listing(queueRun()));
  for (const over of [
    { GITHUB_REF: "refs/heads/main" },
    { GITHUB_REF: "refs/tags/phase0-completion" },
    { GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/9/merge" },
    { GITHUB_EVENT_NAME: "merge_group", GITHUB_REF: "refs/heads/gh-readonly-queue/phase0-completion/pr-9" },
    { GITHUB_EVENT_NAME: "workflow_dispatch" },
  ]) await assertRunsEverything({ ...PUSH, ...over }, /not a push to phase0-completion/);
  assert.equal(requests.length, 0);
});

test("runs every test when the merge queue has no run of this commit", async (t) => {
  answerJson(t, listing());
  await assertRunsEverything(PUSH, /the merge queue has no run of 0123456789abcdef/);
});

test("runs every test when the pushed commit is not a full commit id", async (t) => {
  const requests = answerJson(t, listing(queueRun({ head_sha: COMMIT.slice(0, 7) })));
  await assertRunsEverything({ ...PUSH, GITHUB_SHA: COMMIT.slice(0, 7) }, /not a full commit id/);
  assert.equal(requests.length, 0);
});

for (const [what, over] of [
  ["of another commit", { head_sha: OTHER_COMMIT }],
  ["of a shortened commit id", { head_sha: COMMIT.slice(0, 12) }],
  ["of another event", { event: "push" }],
  ["of another workflow file", { path: ".github/workflows/lint.yml" }],
  ["of a workflow file whose name only starts the same", { path: ".github/workflows/ci.yml.bak" }],
  ["in another repository", { repository: { full_name: "someone/repo" } }],
  ["with no repository", { repository: undefined }],
  ["with no usable id", { id: "101" }],
]) {
  test(`runs every test when GitHub lists a run ${what}`, async (t) => {
    answerJson(t, listing(queueRun(over)));
    await assertRunsEverything(PUSH, /not a merge queue run of ci\.yml at this commit/);
  });
}

for (const [status, conclusion] of [
  ["in_progress", null], ["queued", null], ["completed", "failure"], ["completed", "cancelled"], ["completed", "timed_out"],
  ["completed", "skipped"], ["completed", null], ["in_progress", "success"],
]) {
  test(`runs every test when the merge queue's run is ${status}/${conclusion}`, async (t) => {
    answerJson(t, listing(queueRun({ status, conclusion })));
    await assertRunsEverything(PUSH, new RegExp(`merge queue run 101 is ${status}/${conclusion}`));
  });
}

test("runs every test when the merge queue's runs of this commit disagree", async (t) => {
  answerJson(t, listing(queueRun({ id: 102 }), queueRun({ conclusion: "failure" })));
  await assertRunsEverything(PUSH, /merge queue run 101 is completed\/failure/);
});

test("runs every test when GitHub lists only part of the runs", async (t) => {
  answerJson(t, { total_count: 2, workflow_runs: [queueRun()] });
  await assertRunsEverything(PUSH, /GitHub listed 1 of 2 runs/);
});

for (const [what, response, reason] of [
  ["an error status", () => new Response(JSON.stringify(listing(queueRun())), { status: 503 }), /HTTP 503/],
  ["text that is not JSON", () => new Response("<html>"), /JSON/],
  ["an empty body", () => new Response(null), /JSON/],
  ["JSON null", () => new Response("null"), /no list of runs/],
  ["JSON with no list of runs", () => new Response(JSON.stringify({ total_count: 1 })), /no list of runs/],
  ["a list of something else", () => new Response(JSON.stringify({ total_count: 1, workflow_runs: [null] })), /not a merge queue run/],
]) {
  test(`runs every test when GitHub answers with ${what}`, async (t) => {
    answerFetch(t, response);
    await assertRunsEverything(PUSH, reason);
  });
}

test("runs every test when GitHub's answer is larger than the limit", async (t) => {
  answerJson(t, { ...listing(queueRun()), padding: "x".repeat(HTTP_JSON_MAX_BYTES) });
  await assertRunsEverything(PUSH, new RegExp(`exceeded ${HTTP_JSON_MAX_BYTES} bytes`));
});

test("runs every test when GitHub cannot be reached, and gives the cause", async (t) => {
  answerFetch(t, () => { throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") }); });
  await assertRunsEverything(PUSH, /fetch failed: connect ECONNREFUSED/);
});

/** Replaces AbortSignal.timeout for test t, so the deadline passes when the test says so. */
function controlDeadline(t) {
  const deadline = new AbortController();
  const expire = () => deadline.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  return { signal: deadline.signal, expire };
}

test("runs every test when GitHub does not answer in time", async (t) => {
  const { signal, expire } = controlDeadline(t);
  answerFetch(t, (_url, init) => {
    assert.equal(init.signal, signal);
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
      expire();
    });
  });
  await assertRunsEverything(PUSH, /aborted due to timeout/);
});

// Garbage collection can detach fetch's signal from a body that is still being read, so the body here ignores it.
test("runs every test when GitHub's answer stops partway, even if fetch no longer sees the deadline", async (t) => {
  const { expire } = controlDeadline(t);
  answerFetch(t, () => {
    setImmediate(expire);
    return new Response(new ReadableStream({ start: (body) => body.enqueue(new TextEncoder().encode('{"total_count":1,')) }));
  });
  await assertRunsEverything(PUSH, /aborted due to timeout/);
});

async function serve(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function runScript(env, nodeOptions = []) {
  const child = spawn(process.execPath, [...nodeOptions, SCRIPT], { env: { PATH: process.env.PATH, ...env }, timeout: 20_000 });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [status] = await once(child, "close");
  return { status, stdout, stderr };
}

test("the command prints only the run id, and says why on stderr", async (t) => {
  const api = await serve(t, (_request, reply) => reply.end(JSON.stringify(listing(queueRun()))));
  const { status, stdout, stderr } = await runScript({ ...PUSH, GITHUB_API_URL: api });
  assert.equal(status, 0, stderr);
  assert.equal(stdout, "101\n");
  assert.match(stderr, /skipping the test jobs: merge queue run 101 already passed/);
});

test("the command prints nothing and still succeeds when the test jobs must run", async (t) => {
  const api = await serve(t, (_request, reply) => { reply.writeHead(500); reply.end(); });
  const { status, stdout, stderr } = await runScript({ ...PUSH, GITHUB_API_URL: api });
  assert.equal(status, 0, stderr);
  assert.equal(stdout, "");
  assert.match(stderr, /running every test job: .*HTTP 500/);
});

test("the command ends at its deadline when GitHub stalls partway and keeps the connection open", async (t) => {
  const api = await serve(t, (_request, reply) => { reply.writeHead(200); reply.write('{"total_count":1,'); });
  // Shortens the script's deadline to a second and collects garbage while the script waits.
  const preload = "setInterval(gc, 50).unref(); const { timeout } = AbortSignal; AbortSignal.timeout = () => timeout.call(AbortSignal, 1000);";
  const { status, stdout, stderr } = await runScript({ ...PUSH, GITHUB_API_URL: api },
    ["--expose-gc", "--import", `data:text/javascript,${encodeURIComponent(preload)}`]);
  assert.equal(status, 0, stderr);
  assert.equal(stdout, "");
  assert.match(stderr, /running every test job: .*aborted due to timeout/);
});
