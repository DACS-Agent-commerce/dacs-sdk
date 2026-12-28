// Decides whether a push run of ci.yml may skip its test jobs because the merge queue already tested the commit.
//
//   node scripts/ci-queue-pass.mjs   prints the id of the merge queue run that passed this commit, or nothing when the
//                                    test jobs must run; says why on stderr
//
// When the merge queue lands a pull request, phase0-completion moves to the very commit the queue's run of ci.yml
// tested, and the push starts ci.yml on that commit again. The test jobs are skipped only when GitHub lists a merge
// queue run of ci.yml at this commit and every such run completed with success. Any other answer, and any failure to
// get one, prints nothing, so the tests run.
import { fileURLToPath } from "node:url";
import { readBoundedBody } from "./check-npm-advisories.mjs";
import { HTTP_JSON_MAX_BYTES } from "./http-json-limits.mjs";

const QUEUE_BRANCH_REF = "refs/heads/phase0-completion";
const WORKFLOW_PATH = ".github/workflows/ci.yml";
const REQUEST_TIMEOUT_MS = 30_000;

/** Settles as work(signal) does, or rejects once REQUEST_TIMEOUT_MS has passed. */
function withinDeadline(work) {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  // The signal alone is not enough: garbage collection can detach it from a response body that is still being read.
  const expired = new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  });
  return Promise.race([work(signal), expired]);
}

async function listQueueRuns({ GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_SHA, GH_TOKEN }, signal) {
  const runsUrl = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/workflows/ci.yml/runs`;
  const response = await fetch(`${runsUrl}?event=merge_group&head_sha=${GITHUB_SHA}`, {
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${GH_TOKEN}` },
    redirect: "error",
    signal,
  });
  if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status}`);
  const answer = JSON.parse(new TextDecoder().decode(await readBoundedBody(response, HTTP_JSON_MAX_BYTES)));
  if (!Array.isArray(answer?.workflow_runs)) throw new Error("GitHub's answer has no list of runs");
  // GitHub answers in pages; a run on a later page could be a failed one.
  if (answer.total_count !== answer.workflow_runs.length) {
    throw new Error(`GitHub listed ${answer.workflow_runs.length} of ${answer.total_count} runs`);
  }
  return answer.workflow_runs;
}

/** The id of the first listed run; throws unless each one is a passing merge queue run of ci.yml at this commit. */
function passingRunId(runs, { GITHUB_REPOSITORY, GITHUB_SHA }) {
  if (runs.length === 0) throw new Error(`the merge queue has no run of ${GITHUB_SHA}`);
  for (const run of runs) {
    // GitHub may add the ref to a run's workflow path: ".github/workflows/ci.yml@refs/heads/...".
    const isQueueRun = Number.isSafeInteger(run?.id) && run.event === "merge_group" && run.head_sha === GITHUB_SHA
      && String(run.path).split("@")[0] === WORKFLOW_PATH && run.repository?.full_name === GITHUB_REPOSITORY;
    if (!isQueueRun) throw new Error("GitHub listed a run that is not a merge queue run of ci.yml at this commit");
    if (run.status !== "completed" || run.conclusion !== "success") {
      throw new Error(`merge queue run ${run.id} is ${run.status}/${run.conclusion}`);
    }
  }
  return runs[0].id;
}

/**
 * Looks for the merge queue run that makes this run's tests a repeat. env holds the runner's GITHUB_* variables and
 * GH_TOKEN. Returns { runId, reason }; runId is null when the tests must run. Never throws.
 */
export async function findQueuePass(env) {
  if (env.GITHUB_EVENT_NAME !== "push" || env.GITHUB_REF !== QUEUE_BRANCH_REF) {
    return { runId: null, reason: "this run is not a push to phase0-completion" };
  }
  if (!/^[0-9a-f]{40}$/.test(env.GITHUB_SHA)) {
    return { runId: null, reason: `"${env.GITHUB_SHA}" is not a full commit id` };
  }
  try {
    const runId = passingRunId(await withinDeadline((signal) => listQueueRuns(env, signal)), env);
    return { runId, reason: `merge queue run ${runId} already passed ${env.GITHUB_SHA}` };
  } catch (error) {
    return { runId: null, reason: [error.message, error.cause?.message].filter(Boolean).join(": ") };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { runId, reason } = await findQueuePass(process.env);
  console.error(`[ci-queue-pass] ${runId === null ? "running every test job" : "skipping the test jobs"}: ${reason}`);
  if (runId !== null) console.log(runId);
  // An answer that stalled can leave its connection open, which would keep this process running.
  process.exit();
}
