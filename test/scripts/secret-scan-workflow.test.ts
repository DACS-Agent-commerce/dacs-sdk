import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { runBash, workflowStepScript } from "./helpers/workflow.js";

const workflowPath = resolve(import.meta.dirname, "../../.github/workflows/secret-scan.yml");
const script = workflowStepScript("Scan scoped history", workflowPath);

// Built at runtime from short pieces. The joined value matches a generic-api-key
// assignment; none of the pieces is long enough to be one on its own.
const markerLine = () => {
  const parts = ["a1b2c3d4", "e5f60718", "293a4b5c", "6d7e8f90"];
  return `${"api"}_${"key"} = ${JSON.stringify(parts.join(""))}`;
};

const scratch: string[] = [];
afterEach(() => { for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function git(cwd: string, args: string[]) {
  const result = spawnSync("git", [
    "-c", "commit.gpgsign=false", "-c", "user.name=Scan Test", "-c", "user.email=scan@example.com", ...args,
  ], { cwd, encoding: "utf8" });
  expect(result.status, `${args.join(" ")}\n${result.stderr}`).toBe(0);
  return result.stdout.trim();
}

// A checkout the way actions/checkout leaves a pull_request with fetch-depth 0:
// HEAD is the synthetic merge commit, origin/<base> is the base tip, and an
// unrelated remote branch holds a commit that is not in either history.
function checkout() {
  const directory = mkdtempSync(join(tmpdir(), "dacs-secret-scan-"));
  scratch.push(directory);
  git(directory, ["init", "-q", "-b", "main"]);
  writeFileSync(join(directory, "readme.txt"), "ok\n");
  git(directory, ["add", "readme.txt"]);
  git(directory, ["commit", "-qm", "base"]);
  const base = git(directory, ["rev-parse", "HEAD"]);
  git(directory, ["update-ref", "refs/remotes/origin/main", base]);
  git(directory, ["switch", "-q", "-c", "unrelated"]);
  writeFileSync(join(directory, "leak.txt"), `${markerLine()}\n`);
  git(directory, ["add", "leak.txt"]);
  git(directory, ["commit", "-qm", "unrelated-secret"]);
  const unrelated = git(directory, ["rev-parse", "HEAD"]);
  git(directory, ["update-ref", "refs/remotes/origin/phase0-completion", unrelated]);
  git(directory, ["switch", "-q", "main"]);
  git(directory, ["switch", "-q", "-c", "pr"]);
  writeFileSync(join(directory, "readme.txt"), "ok\nchange\n");
  git(directory, ["add", "readme.txt"]);
  git(directory, ["commit", "-qm", "pr-change"]);
  const prCommit = git(directory, ["rev-parse", "HEAD"]);
  git(directory, ["switch", "-q", "--detach", "main"]);
  git(directory, ["merge", "-q", "--no-ff", "pr", "-m", "merge pr"]);
  return { directory, base, unrelated, prCommit };
}

function placeGitleaks(directory: string, body: string) {
  const temp = join(directory, "runner");
  mkdirSync(temp);
  const bin = join(temp, "gitleaks");
  writeFileSync(bin, body);
  chmodSync(bin, 0o700);
  return temp;
}

// Records the argv gitleaks received, then applies the same `git log -p -U0`
// that gitleaks 8.30.1 runs for --log-opts (the option replaces `--all`).
function scopeStub() {
  return `#!/bin/sh
set -eu
printf '%s\\n' "$@" > "$GITLEAKS_ARGS"
source=.
log_opts=
prev=
for arg in "$@"; do
  if [ "$prev" = "--log-opts" ]; then
    log_opts=$arg
  fi
  if [ "$arg" = "--all" ]; then
    echo "unscoped --all" >&2
    exit 2
  fi
  prev=$arg
done
if [ -z "$log_opts" ]; then
  echo "missing --log-opts" >&2
  exit 2
fi
# Intentional split: gitleaks splits --log-opts on spaces.
# shellcheck disable=SC2086
commits=$(git -C "$source" log -p -U0 --format='%H' $log_opts)
if printf '%s\\n' "$commits" | grep -F -x -q "$UNRELATED_SHA"; then
  echo "unrelated commit scanned" >&2
  exit 1
fi
if [ -n "\${REQUIRED_SHA:-}" ] && ! printf '%s\\n' "$commits" | grep -F -x -q "$REQUIRED_SHA"; then
  echo "scoped commit missing" >&2
  exit 1
fi
if [ -n "\${LEAK_SHA:-}" ] && printf '%s\\n' "$commits" | grep -F -x -q "$LEAK_SHA"; then
  echo "leak commit scanned" >&2
  exit 1
fi
exit 0
`;
}

function runScan(directory: string, runnerTemp: string, env: Record<string, string>) {
  return runBash(["-e", "-c", script], {
    cwd: directory,
    env: { PATH: process.env.PATH ?? "", RUNNER_TEMP: runnerTemp, ...env },
  });
}

function gitleaksOnPath(): string | undefined {
  const fromEnv = process.env.GITLEAKS_BIN;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const which = spawnSync("which", ["gitleaks"], { encoding: "utf8" });
  const found = which.stdout.trim();
  return which.status === 0 && found !== "" && existsSync(found) ? found : undefined;
}

function summaryLine(stderr: string) {
  return stderr.split("\n").filter((line) => /commits scanned|leaks found|no leaks found/u.test(line) && !line.includes("=")).join(" ");
}

describe("the secret scan workflow", () => {
  const workflow = parse(readFileSync(workflowPath, "utf8")) as {
    on: { push?: { branches?: string[] } };
    jobs: { "secret-scan": { name?: string; steps: { name?: string; uses?: string; with?: { "fetch-depth"?: number }; env?: Record<string, string>; run?: string }[] } };
  };
  const steps = workflow.jobs["secret-scan"].steps;
  const scan = steps.find((step) => step.name === "Scan scoped history");

  it("keeps a full checkout and the secret scan check name, and does not template the scan script", () => {
    expect(workflow.on.push?.branches).toEqual(["main"]);
    expect(workflow.on).toHaveProperty("pull_request");
    expect(workflow.on).toHaveProperty("merge_group");
    expect(workflow.on).toHaveProperty("workflow_dispatch");
    expect(workflow.jobs["secret-scan"].name).toBe("secret scan");
    expect(steps[0]?.with?.["fetch-depth"]).toBe(0);
    expect(scan?.env).toEqual({
      EVENT_NAME: "${{ github.event_name }}",
      BASE_REF: "${{ github.base_ref }}",
    });
    expect(scan?.run ?? "").not.toContain("${{");
    const executable = script.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
    expect(executable).not.toContain("--all");
    expect(script).toContain('log_opts="origin/${base}..HEAD"');
    expect(script).toContain('log_opts="HEAD"');
    const install = steps.find((step) => step.name === "Install pinned Gitleaks");
    expect(install?.env).toMatchObject({ GITLEAKS_VERSION: "8.30.1" });
  });

  it("a pull_request merge checkout scans origin/<base>..HEAD and not the unrelated remote branch", () => {
    const repo = checkout();
    const args = join(repo.directory, "args");
    const temp = placeGitleaks(repo.directory, scopeStub());
    const result = runScan(repo.directory, temp, {
      EVENT_NAME: "pull_request", BASE_REF: "main", GITLEAKS_ARGS: args,
      UNRELATED_SHA: repo.unrelated, REQUIRED_SHA: repo.prCommit,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(args, "utf8").split("\n")).toEqual([
      "git", ".", "--log-opts", "origin/main..HEAD", "--redact=100", "--no-banner", "",
    ]);
  });

  it("accepts a base branch with a slash", () => {
    const repo = checkout();
    git(repo.directory, ["update-ref", "refs/remotes/origin/feature/foo", repo.base]);
    const args = join(repo.directory, "args");
    const temp = placeGitleaks(repo.directory, scopeStub());
    const result = runScan(repo.directory, temp, {
      EVENT_NAME: "pull_request", BASE_REF: "feature/foo", GITLEAKS_ARGS: args,
      UNRELATED_SHA: repo.unrelated, REQUIRED_SHA: repo.prCommit,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(args, "utf8")).toContain("origin/feature/foo..HEAD");
  });

  it("push, merge queue, manual, and schedule scans use HEAD and ignore the unrelated remote branch", () => {
    const repo = checkout();
    git(repo.directory, ["switch", "-q", "main"]);
    const temp = placeGitleaks(repo.directory, scopeStub());
    for (const event of ["push", "merge_group", "workflow_dispatch", "schedule"]) {
      const args = join(repo.directory, `args-${event}`);
      const result = runScan(repo.directory, temp, {
        EVENT_NAME: event, BASE_REF: "main --all", GITLEAKS_ARGS: args,
        UNRELATED_SHA: repo.unrelated, REQUIRED_SHA: repo.base,
      });
      expect(result.status, `${event}\n${result.stderr}`).toBe(0);
      expect(readFileSync(args, "utf8").split("\n")).toEqual([
        "git", ".", "--log-opts", "HEAD", "--redact=100", "--no-banner", "",
      ]);
    }
  });

  it("a secret introduced on the pull request fails the pull_request scan and is outside a main HEAD scan", () => {
    const repo = checkout();
    git(repo.directory, ["switch", "-q", "pr"]);
    writeFileSync(join(repo.directory, "pr-leak.txt"), `${markerLine()}\n`);
    git(repo.directory, ["add", "pr-leak.txt"]);
    git(repo.directory, ["commit", "-qm", "pr-secret"]);
    const leak = git(repo.directory, ["rev-parse", "HEAD"]);
    git(repo.directory, ["switch", "-q", "--detach", "main"]);
    git(repo.directory, ["merge", "-q", "--no-ff", "pr", "-m", "merge pr"]);
    const temp = placeGitleaks(repo.directory, scopeStub());
    const pr = runScan(repo.directory, temp, {
      EVENT_NAME: "pull_request", BASE_REF: "main", GITLEAKS_ARGS: join(repo.directory, "args-pr"),
      UNRELATED_SHA: repo.unrelated, LEAK_SHA: leak,
    });
    expect(pr.status).toBe(1);
    expect(pr.stderr).toContain("leak commit scanned");
    expect(pr.stderr).not.toContain("unrelated commit scanned");

    git(repo.directory, ["switch", "-q", "main"]);
    const push = runScan(repo.directory, temp, {
      EVENT_NAME: "push", GITLEAKS_ARGS: join(repo.directory, "args-push"),
      UNRELATED_SHA: repo.unrelated, LEAK_SHA: leak, REQUIRED_SHA: repo.base,
    });
    expect(push.status, push.stderr).toBe(0);
  });

  it("a secret on HEAD fails the branch scan and is outside the pull_request range", () => {
    const repo = checkout();
    git(repo.directory, ["switch", "-q", "main"]);
    writeFileSync(join(repo.directory, "main-leak.txt"), `${markerLine()}\n`);
    git(repo.directory, ["add", "main-leak.txt"]);
    git(repo.directory, ["commit", "-qm", "main-secret"]);
    const leak = git(repo.directory, ["rev-parse", "HEAD"]);
    git(repo.directory, ["update-ref", "refs/remotes/origin/main", leak]);
    const temp = placeGitleaks(repo.directory, scopeStub());
    const push = runScan(repo.directory, temp, {
      EVENT_NAME: "push", GITLEAKS_ARGS: join(repo.directory, "args-push"),
      UNRELATED_SHA: repo.unrelated, LEAK_SHA: leak,
    });
    expect(push.status).toBe(1);
    expect(push.stderr).toContain("leak commit scanned");
    expect(push.stderr).not.toContain("unrelated commit scanned");

    git(repo.directory, ["switch", "-q", "--detach", repo.prCommit]);
    const pr = runScan(repo.directory, temp, {
      EVENT_NAME: "pull_request", BASE_REF: "main", GITLEAKS_ARGS: join(repo.directory, "args-pr"),
      UNRELATED_SHA: repo.unrelated, LEAK_SHA: leak, REQUIRED_SHA: repo.prCommit,
    });
    expect(pr.status, pr.stderr).toBe(0);
  });

  it("refuses a missing or unsafe pull_request base ref before launching gitleaks", () => {
    const repo = checkout();
    const temp = placeGitleaks(repo.directory, scopeStub());
    const args = join(repo.directory, "args");
    for (const base of ["", "main --all", "--all", "main..other", "HEAD", "main~1", "absent"]) {
      const result = runScan(repo.directory, temp, {
        EVENT_NAME: "pull_request", BASE_REF: base, GITLEAKS_ARGS: args, UNRELATED_SHA: repo.unrelated,
      });
      expect(result.status, base).not.toBe(0);
      expect(existsSync(args), base).toBe(false);
    }
  });

  it("the unrelated remote commit is visible to git log --all and hidden from HEAD and origin/main..HEAD", () => {
    const repo = checkout();
    const listed = (args: string[]) => git(repo.directory, ["rev-list", ...args]).split("\n");
    expect(listed(["--all"])).toContain(repo.unrelated);
    expect(listed(["HEAD"])).not.toContain(repo.unrelated);
    expect(listed(["origin/main..HEAD"])).not.toContain(repo.unrelated);
    expect(listed(["origin/main..HEAD"])).toContain(repo.prCommit);
  });

  const gitleaksBin = gitleaksOnPath();
  it.skipIf(!gitleaksBin)("gitleaks 8.30.1 reports the unrelated branch only when the scan is unscoped", () => {
    const bin = gitleaksBin ?? "";
    const version = spawnSync(bin, ["version"], { encoding: "utf8" });
    expect(version.stdout.trim()).toBe("8.30.1");
    const repo = checkout();
    const temp = mkdtempSync(join(repo.directory, "real-"));
    symlinkSync(bin, join(temp, "gitleaks"));
    const invoke = (args: string[], cwd = repo.directory) => spawnSync(bin, ["git", ".", "--redact=100", "--no-banner", ...args], {
      cwd, encoding: "utf8",
    });
    const unscoped = invoke([]);
    expect(unscoped.status).toBe(1);
    expect(summaryLine(unscoped.stderr)).toMatch(/leaks found: [1-9]/u);

    const ranged = runScan(repo.directory, temp, { EVENT_NAME: "pull_request", BASE_REF: "main" });
    expect(ranged.status, summaryLine(ranged.stderr)).toBe(0);
    expect(summaryLine(ranged.stderr)).toMatch(/no leaks found/u);

    git(repo.directory, ["switch", "-q", "main"]);
    const head = runScan(repo.directory, temp, { EVENT_NAME: "push" });
    expect(head.status, summaryLine(head.stderr)).toBe(0);
    expect(summaryLine(head.stderr)).toMatch(/no leaks found/u);

    git(repo.directory, ["switch", "-q", "pr"]);
    writeFileSync(join(repo.directory, "pr-leak.txt"), `${markerLine()}\n`);
    git(repo.directory, ["add", "pr-leak.txt"]);
    git(repo.directory, ["commit", "-qm", "pr-secret"]);
    git(repo.directory, ["switch", "-q", "--detach", "main"]);
    git(repo.directory, ["merge", "-q", "--no-ff", "pr", "-m", "merge pr"]);
    const prLeak = runScan(repo.directory, temp, { EVENT_NAME: "pull_request", BASE_REF: "main" });
    expect(prLeak.status).toBe(1);
    expect(summaryLine(prLeak.stderr)).toMatch(/leaks found: [1-9]/u);

    git(repo.directory, ["switch", "-q", "main"]);
    const stillClean = runScan(repo.directory, temp, { EVENT_NAME: "workflow_dispatch" });
    expect(stillClean.status, summaryLine(stillClean.stderr)).toBe(0);

    writeFileSync(join(repo.directory, "main-leak.txt"), `${markerLine()}\n`);
    git(repo.directory, ["add", "main-leak.txt"]);
    git(repo.directory, ["commit", "-qm", "main-secret"]);
    const headLeak = runScan(repo.directory, temp, { EVENT_NAME: "schedule" });
    expect(headLeak.status).toBe(1);
    expect(summaryLine(headLeak.stderr)).toMatch(/leaks found: [1-9]/u);
  });
});
