import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
const dispositionModule = "../../scripts/registry-container-disposition.mjs";
const { registryDependencyViolations, classifyAcceptanceFailure } = await import(dispositionModule);
const roots: string[] = [];
const scratch = () => { const root = mkdtempSync(join(tmpdir(), "dacs-registry-bring-up-")); roots.push(root); return root; };
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
// Sources the stage functions, as the rehearsal does, and runs `body`.
const runStages = (body: string, env: Record<string, string>) => spawnSync("bash", ["--norc", "--noprofile", "-eu", "-c",
  `source scripts/registry-container-registry.sh\n${body}`], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env } });
const repoRoot = resolve(".");
// Same, from an empty directory, so only repo_root can locate the repository.
const runStagesFromElsewhere = (body: string, env: Record<string, string>) => spawnSync("bash", ["--norc", "--noprofile", "-eu", "-c",
  `source "$repo_root/scripts/registry-container-registry.sh"\n${body}`],
{ cwd: scratch(), encoding: "utf8", env: { PATH: process.env.PATH ?? "", repo_root: repoRoot, ...env } });

describe("registry network isolation", () => {
  it("keeps consumers and the image builder off the host network", () => {
    const log = join(scratch(), "commands");
    const result = runStages(`
pull_bounded() { :; }
docker() {
  printf '%s\\n' "$*" >> "$log"
  if [ "$1" = inspect ]; then echo 49152; fi
}
start_registry
printf '%s\\n' "$consumer_registry" "\${consumer_network_args[*]}" "\${build_network_args[*]}"`, {
      log, registry_log: join(scratch(), "registry.log"), registry_config: "/fixture/config.yaml",
      registry_network: "fixture-network", registry_container: "fixture-registry",
    });
    expect(result.status, result.stderr).toBe(0);
    const registry = result.stdout.trim().split("\n")[0];
    const manifest = { dependencies: { "@kynesyslabs/dacs": "1.0.0" } };
    const lock = { packages: { "": manifest, "node_modules/@kynesyslabs/dacs": { version: "1.0.0",
      resolved: `${registry}/@kynesyslabs/dacs/-/dacs-1.0.0.tgz`,
      integrity: "sha512-" + createHash("sha512").update("fixture archive").digest("base64"),
    } } };
    expect(registryDependencyViolations({ manifest, lock, registry })).toEqual([]);
    expect(result.stdout).toContain("http://host.docker.internal:4873\n--network fixture-network\n");
    expect(result.stdout).toContain("--builder fixture-network --load --network host");
    const commands = readFileSync(log, "utf8");
    expect(commands).toContain("buildx create --name fixture-network --driver docker-container --driver-opt network=fixture-network");
    expect(commands).toContain("--publish 127.0.0.1::4873");
    // Build-step host mode refers to the dedicated builder container, whose
    // network is fixture-network. Consumer and registry never use host mode.
    expect(commands).toContain("--network fixture-network --network-alias host.docker.internal");
    expect(commands).not.toMatch(/--network host|host-gateway/);
    expect(result.stdout.split("\n")[1]).toBe("--network fixture-network");
  });

  it("grants host networking to the dedicated builder and its build requests", () => {
    const log = join(scratch(), "commands");
    const result = runStages(`
pull_bounded() { :; }
docker() {
  printf '%s\\n' "$*" >> "$log"
  if [ "$1" = inspect ]; then echo 49152; fi
}
start_registry
printf '%s\\n' "\${build_network_args[*]}"`, {
      log, registry_log: join(scratch(), "registry.log"), registry_config: "/fixture/config.yaml",
      registry_network: "fixture-network", registry_container: "fixture-registry",
    });
    expect(result.status, result.stderr).toBe(0);
    const commands = readFileSync(log, "utf8");
    // Docker permits RUN --network=host only when the builder daemon and the
    // build request each grant the network.host entitlement.
    expect(commands).toContain("--buildkitd-flags --allow-insecure-entitlement network.host");
    expect(result.stdout.trim()).toContain("--allow network.host");
  });

  it("requires Buildx before creating resources", () => {
    const result = runStages(`
pull_bounded() { echo unexpected-pull; }
docker() { [ "$1 $2" != "buildx version" ] || return 42; echo unexpected-resource; }
start_registry`, { registry_network: "fixture", registry_container: "fixture", registry_log: "/dev/null", registry_config: "/fixture/config" });
    expect(result.status).toBe(42);
    expect(result.stdout).not.toMatch(/unexpected/);
  });

  it("pulls the builder image with the bounded retry before the builder that boots it", () => {
    const root = scratch(), commandLog = join(root, "commands");
    const result = runStages(`
pull_bounded() { printf 'pull %s\\n' "$*" >> "$command_log"; }
docker() {
  printf 'docker %s\\n' "$*" >> "$command_log"
  if [ "$1" = inspect ]; then echo 49152; fi
}
start_registry`, { command_log: commandLog, registry_log: join(root, "registry.log"), registry_config: "/fixture/config.yaml",
      registry_network: "fixture-network", registry_container: "fixture-registry" });
    expect(result.status, result.stderr).toBe(0);
    const commands = readFileSync(commandLog, "utf8");
    const pulled = commands.indexOf("pull --quiet moby/buildkit:buildx-stable-1"), created = commands.indexOf("buildx create");
    expect(pulled).toBeGreaterThanOrEqual(0);
    // The builder container boots from the pulled image, so the build stage fetches nothing from the registry itself.
    expect(created).toBeGreaterThan(pulled);
    expect(commands).toContain("--driver-opt image=moby/buildkit:buildx-stable-1");
  });
});

describe("registry host port", () => {
  it.each(["0", "65536"])("rejects unusable host port %s before exporting a registry URL", port => {
    const result = runStages(`
pull_bounded() { :; }
docker() { if [ "$1" = inspect ]; then printf '%s\\n' "$host_port_fixture"; fi; }
start_registry
echo started`, { host_port_fixture: port, registry_network: "fixture", registry_container: "fixture",
      registry_log: "/dev/null", registry_config: "/fixture/config" });
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stdout).not.toContain("started");
  });
});

describe("stage failure propagation", () => {
  const packageVersion = JSON.parse(readFileSync("package.json", "utf8")).version as string;
  const stageRoots = () => {
    const root = scratch();
    const artifactStage = join(root, "artifacts");
    const releaseSet = join(root, "release-set");
    mkdirSync(artifactStage);
    mkdirSync(releaseSet);
    return { root, artifactStage, releaseSet };
  };

  it("fails the release-set stage when a bounded command fails", () => {
    const { root, artifactStage, releaseSet } = stageRoots();
    // A valid provenance record would let the old pipeline masking reach success.
    writeFileSync(join(releaseSet, "release-provenance.json"),
      JSON.stringify({ version: packageVersion, source: { clean: true } }));
    const result = runStages(`
npm() { echo 11.19.0; }
run_bounded() { return 7; }
build_release_set
echo reached`, { repo_root: repoRoot, acceptance_root: join(root, "acceptance"), artifact_stage: artifactStage, release_set: releaseSet });
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stdout).not.toContain("reached");
  });

  it("packs the release set with the bootstrapped npm and never installs a client from the registry", () => {
    const { root, artifactStage, releaseSet } = stageRoots();
    writeFileSync(join(releaseSet, "release-provenance.json"),
      JSON.stringify({ version: packageVersion, source: { clean: true } }));
    const calls = join(root, "calls");
    const result = runStages(`
npm() { echo 11.19.0; }
run_bounded() { printf '%s\\n' "$*" >> "$calls"; }
build_release_set
echo reached`, { calls, repo_root: repoRoot, acceptance_root: join(root, "acceptance"), artifact_stage: artifactStage, release_set: releaseSet });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
      `npm --prefix ${repoRoot} run conformance:sync`,
      `npm --prefix ${repoRoot} run release:set:verify -- --output-dir ${releaseSet}`]);
  });

  it("runs the release-set stage's npm scripts and version read against repo_root from another directory", () => {
    const { root, artifactStage, releaseSet } = stageRoots();
    writeFileSync(join(releaseSet, "release-provenance.json"),
      JSON.stringify({ version: packageVersion, source: { clean: true } }));
    const result = runStagesFromElsewhere(`
npm() { echo 11.19.0; }
run_bounded() { :; }
build_release_set
printf '%s' "$version"`, { acceptance_root: join(root, "acceptance"), artifact_stage: artifactStage, release_set: releaseSet });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(packageVersion);
  });

  it("publishes with the repo_root publisher script from another directory", () => {
    const { root, releaseSet } = stageRoots();
    for (const name of ["kynesyslabs-dacs", "kynesyslabs-dacs-node", "create-dacs-agent"]) {
      writeFileSync(join(releaseSet, `${name}-${packageVersion}.tgz`), "fixture");
    }
    const calls = join(root, "publish-calls");
    const result = runStagesFromElsewhere(`
node() { printf '%s\\n' "$1" >> "$calls"; }
publish_release_set`, { release_set: releaseSet, version: packageVersion, host_registry: "http://127.0.0.1:1",
      auth_token: "fixture-auth-token", registry_log: join(root, "registry.log"), calls });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(calls, "utf8").trim().split("\n"))
      .toEqual(Array(3).fill(join(repoRoot, "scripts", "publish-exact-local-registry.mjs")));
  });

  it("exports the prefix of the bootstrapped npm so later host stages do not read the runner's bundled npm", () => {
    const { root, artifactStage, releaseSet } = stageRoots();
    writeFileSync(join(releaseSet, "release-provenance.json"),
      JSON.stringify({ version: packageVersion, source: { clean: true } }));
    const prefix = join(root, "bootstrap", "prefix");
    mkdirSync(join(prefix, "bin"), { recursive: true });
    writeFileSync(join(prefix, "bin", "npm"), "#!/bin/sh\necho 11.19.0\n", { mode: 0o755 });
    const result = runStages(`
run_bounded() { :; }
build_release_set
printf '%s\\n' "$npm_config_prefix"`, { PATH: `${join(prefix, "bin")}:${process.env.PATH ?? ""}`, repo_root: repoRoot,
      acceptance_root: join(root, "acceptance"), artifact_stage: artifactStage, release_set: releaseSet });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n").at(-1)).toBe(realpathSync(prefix));
  });

  it.each(["10.9.9", "11.19.1", ""])("refuses the release-set stage when the npm client is %j, not the bootstrapped 11.19.0", found => {
    const { root, artifactStage, releaseSet } = stageRoots();
    writeFileSync(join(releaseSet, "release-provenance.json"),
      JSON.stringify({ version: packageVersion, source: { clean: true } }));
    const calls = join(root, "calls");
    const result = runStages(`
npm() { echo "$found"; }
run_bounded() { printf '%s\\n' "$*" >> "$calls"; }
build_release_set
echo reached`, { found, calls, acceptance_root: join(root, "acceptance"), artifact_stage: artifactStage, release_set: releaseSet });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("reached");
    expect(result.stderr).toContain("acceptance-bootstrap.mjs");
    expect(existsSync(calls)).toBe(false);
  });

  it("fails registry start when a pinned image pull fails", () => {
    const root = scratch();
    const log = join(root, "commands");
    const result = runStages(`
pull_bounded() { return 7; }
docker() {
  printf '%s\\n' "$*" >> "$log"
  if [ "$1" = inspect ]; then echo 49152; fi
}
start_registry`, { log, registry_log: join(root, "registry.log"), registry_config: "/fixture/config.yaml",
      registry_network: "fixture-network", registry_container: "fixture-registry" });
    expect(result.status, result.stderr).not.toBe(0);
    expect(readFileSync(log, "utf8")).not.toContain("network create");
  });

  it("fails registry start when the registry container cannot start", () => {
    const root = scratch();
    const log = join(root, "commands");
    const result = runStages(`
pull_bounded() { :; }
docker() {
  printf '%s\\n' "$*" >> "$log"
  case "$1" in
    inspect) echo 49152 ;;
    run) return 9 ;;
  esac
}
start_registry`, { log, registry_log: join(root, "registry.log"), registry_config: "/fixture/config.yaml",
      registry_network: "fixture-network", registry_container: "fixture-registry" });
    expect(result.status, result.stderr).not.toBe(0);
    expect(readFileSync(log, "utf8")).not.toContain("inspect");
  });

  it("stops publishing at the first failed candidate", () => {
    const { root, releaseSet } = stageRoots();
    for (const name of ["kynesyslabs-dacs", "kynesyslabs-dacs-node", "create-dacs-agent"]) {
      writeFileSync(join(releaseSet, `${name}-${packageVersion}.tgz`), "fixture");
    }
    const calls = join(root, "publish-calls");
    const result = runStages(`
node() { printf 'publish\\n' >> "$calls"; return 9; }
publish_release_set
echo reached`, { repo_root: repoRoot, release_set: releaseSet, version: packageVersion, host_registry: "http://127.0.0.1:1",
      auth_token: "fixture-auth-token", registry_log: join(root, "registry.log"), calls });
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stdout).not.toContain("reached");
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["publish"]);
  });
});

function verdaccioConfig() {
  const path = join(scratch(), "verdaccio.yaml");
  const result = runStages("write_registry_config", { registry_config: path });
  expect(result.status, result.stderr).toBe(0);
  return readFileSync(path, "utf8");
}

describe("run-local Verdaccio configuration", () => {
  it.each(["@kynesyslabs/dacs", "@kynesyslabs/dacs-node", "create-dacs-agent"]
    .flatMap(name => ["publish", "unpublish"].map(operation => [name, operation])))(
    "permits only the run's publisher to write %s via %s", (name, operation) => {
      const rules = verdaccioConfig().split("\npackages:\n")[1]!.split(/\n(?=\S)/)[0]!;
      const body = rules.split(`  '${name}':\n`)[1]!.split(/\n {2}'/)[0]!;
      // $all includes anonymous users; $authenticated also includes other users.
      expect(body).toMatch(/^ {4}access: \$all$/m);
      expect(body).toMatch(new RegExp(`^ {4}${operation}: dacs-ci$`, "m"));
    });

  it.each(["@kynesyslabs/demosdk", "@kynesyslabs/*", "**"])(
    "allows reads but no local writes through the %s rule", (pattern) => {
      const rules = verdaccioConfig().split("\npackages:\n")[1]!.split(/\n(?=\S)/)[0]!;
      const body = rules.split(`  '${pattern}':\n`)[1]!.split(/\n {2}'/)[0]!;
      expect(body).toMatch(/^ {4}access: \$all$/m);
      // Missing publish denies all users; missing unpublish falls back to publish.
      expect(body).not.toMatch(/^ {4}(?:publish|unpublish):/m);
    });

  it("serves the candidates' @kynesyslabs scope only from this run's publish", () => {
    const block = verdaccioConfig().split("\npackages:\n")[1]!.split(/\n(?=\S)/)[0]!;
    // Verdaccio applies the first rule whose pattern matches the package name.
    const rules = [...block.matchAll(/^ {2}'([^']+)':\n((?: {4}.+\n?)+)/gm)].map(([, pattern, body]) => ({ pattern: pattern!,
      proxy: /^ {4}proxy: (\S+)$/m.exec(body!)?.[1] ?? null, publish: /^ {4}publish: /m.test(body!) }));
    const firstRule = (name: string) => rules.find(({ pattern }) => new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*/g, "\0").replace(/\*/g, "[^/]*").replace(/\0/g, ".*") + "$").test(name))!;
    for (const name of ["@kynesyslabs/dacs", "@kynesyslabs/dacs-node", "create-dacs-agent"]) {
      expect(firstRule(name), name).toMatchObject({ pattern: name, proxy: null, publish: true });
    }
    // A future candidate in the scope is never proxied either.
    expect(firstRule("@kynesyslabs/dacs-substrate")).toMatchObject({ pattern: "@kynesyslabs/*", proxy: null });
    expect(firstRule("@kynesyslabs/demosdk")).toMatchObject({ proxy: "npmjs", publish: false });
    expect(firstRule("viem")).toMatchObject({ pattern: "**", proxy: "npmjs" });
  });

  it("keeps Verdaccio's writable authentication state under its configured storage", () => {
    const config = verdaccioConfig();
    const storage = config.match(/^storage: (.+)$/m)![1]!;
    const authFile = config.match(/^    file: (.+)$/m)![1]!;
    expect(authFile.startsWith(storage + "/")).toBe(true);
    expect(readFileSync("scripts/registry-container-registry.sh", "utf8")).toContain('$registry_config:/verdaccio/conf/config.yaml:ro');
  });

  it("labels a configuration failure as its own stage", () => {
    const result = runStages("write_registry_config\nprintf '%s' \"$stage\"", { registry_config: join(scratch(), "verdaccio.yaml") });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("registry-config");
  });
});

const stub = `curl() {
  case "$*" in *--version*) echo "curl $TEST_CURL_VERSION"; return 0 ;; esac
  [ "$1" = --disable ] || return 99
  case "$*" in *"--connect-timeout 5"*) ;; *) return 99 ;; esac
  case "$*" in *"--max-time 15"*) ;; *) return 99 ;; esac
  case "$*" in *"--max-filesize 65536"*) ;; *) return 99 ;; esac
  return "$TEST_FAILURE_CODE"
}
sleep() { :; }
docker() { :; }
`;
describe("bounded registry requests", () => {
  it("keeps the named publishing account private with fresh credentials on each run", () => {
    const root = scratch();
    const request = join(root, "auth-request.json");
    const passwords: string[] = [];
    for (let run = 0; run < 2; run++) {
      const result = runStages(`http_json_curl=(--disable)
curl() {
  while [ "$#" -gt 0 ]; do
    if [ "$1" = --data ]; then printf '%s' "$2" > "$request"; break; fi
    shift
  done
  printf '{"token":"fixture-auth-token"}'
}
authenticate_registry
printf '%s' "$auth_token"`, {
        request, host_registry: "http://127.0.0.1:1", registry_log: join(root, "registry.log"),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe("fixture-auth-token");
      const body = JSON.parse(readFileSync(request, "utf8")) as { name: string; password: string };
      expect(body.name).toBe("dacs-ci");
      expect(body.password).toMatch(/^[a-f0-9]{64}$/);
      passwords.push(body.password);
    }
    expect(passwords[0]).not.toBe(passwords[1]);
  });

  it("sends the account-creation request once, without curl retry options", () => {
    const root = scratch();
    const calls = join(root, "curl-calls");
    const result = runStages(`http_json_curl=(--disable)
curl() {
  printf '%s\\n' "$*" >> "$calls"
  printf '{"token":"fixture-auth-token"}'
}
authenticate_registry`, { calls, host_registry: "http://127.0.0.1:1", registry_log: join(root, "registry.log") });
    expect(result.status, result.stderr).toBe(0);
    const requests = readFileSync(calls, "utf8").trim().split("\n");
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toMatch(/--retry/);
  });

  it("rejects a token outside the bearer-token character set", () => {
    const result = runStages(`http_json_curl=(--disable)
curl() { printf '%s' '{"token":"bad\\nvalue123"}'; }
authenticate_registry
printf '%s' "$auth_token"`, { host_registry: "http://127.0.0.1:1", registry_log: "/dev/null" });
    expect(result.status, result.stdout).not.toBe(0);
  });

  it.each([["readiness", "wait_for_registry"], ["authentication", "authenticate_registry"]])(
    "bounds a simulated stalled or oversized %s response and never publishes", (_kind, stage) => {
      const root = scratch();
      for (const failure of [28, 63]) {
        const result = runStages(`${stub}source scripts/bounded-http.sh\n${stage}\necho published > "$published"`, {
          TEST_CURL_VERSION: "8.5.0", TEST_FAILURE_CODE: String(failure), host_registry: "http://127.0.0.1:1",
          registry_container: "fixture", registry_log: join(root, "registry.log"), published: join(root, "published") });
        expect(result.status, result.stderr).toBe(failure);
        expect(existsSync(join(root, "published"))).toBe(false);
      }
    });

  it.each([["readiness", "wait_for_registry", "docker() { :; }"],
    ["authentication", "authenticate_registry", "curl() { printf 'unexpected-request'; }"]])(
    "refuses %s without the bounded HTTP settings", (_kind, stage, stubs) => {
      const result = runStages(`${stubs}
${stage}
echo reached`, { host_registry: "http://127.0.0.1:1", registry_container: "fixture",
        registry_log: join(scratch(), "registry.log") });
      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stdout).not.toContain("reached");
      expect(result.stdout).not.toContain("unexpected-request");
      expect(result.stderr).toContain("bounded registry HTTP settings are missing");
    });

  it.each([["empty", ""], ["malformed", "not-json"], ["option-like", "--version"]])(
    "refuses an %s readiness reply", (_kind, ping) => {
    const result = runStages(`
http_json_curl=(--disable)
curl() { printf '%s' "$TEST_PING"; }
sleep() { :; }
docker() { :; }
wait_for_registry
echo ready`, { TEST_PING: ping, host_registry: "http://127.0.0.1:1", registry_container: "fixture",
        registry_log: join(scratch(), "registry.log") });
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stdout).not.toContain("ready");
  });

  it("accepts a JSON object readiness reply", () => {
    const result = runStages(`
http_json_curl=(--disable)
curl() { printf '{}'; }
sleep() { :; }
docker() { :; }
wait_for_registry
printf 'ready=%s' "$ready"`, { host_registry: "http://127.0.0.1:1", registry_container: "fixture",
        registry_log: join(scratch(), "registry.log") });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("ready=1");
  });
});

describe("registry readiness failure record", () => {
  const retryLine = "registry ping did not succeed within 30 attempts";
  const refused = "curl: (7) Failed to connect to 127.0.0.1 port 4873 after 0 ms: Couldn't connect to server";
  // Runs a wait whose every ping is `curlBody`; returns the exit status and the registry log it left.
  const failingWait = (curlBody: string) => {
    const root = scratch();
    const registryLog = join(root, "registry.log");
    const result = runStages(`
http_json_curl=(--disable)
curl() {
${curlBody}
}
sleep() { :; }
docker() { echo "verdaccio container log"; }
wait_for_registry
echo reached`, { host_registry: "http://127.0.0.1:1", registry_container: "fixture", registry_log: registryLog,
      counter: join(root, "counter") });
    expect(result.stdout).not.toContain("reached");
    return { status: result.status, log: readFileSync(registryLog, "utf8") };
  };
  const classifyWait = ({ status, log }: { status: number | null; log: string }) => classifyAcceptanceFailure({
    stage: "registry-ready", exitCode: status, read: (name: string) => name === "registry.log" ? log : undefined }).failureClass;

  it("records curl's last error and the retry-exhaustion line in the registry log when the ping never succeeds", () => {
    const wait = failingWait(`echo "${refused}" >&2; return 7`);
    expect(wait.log.trim().split("\n")).toEqual(["verdaccio container log", refused, retryLine]);
  });

  it("exits the readiness wait with curl's final status and message, not an earlier attempt's", () => {
    const wait = failingWait(`n=$(cat "$counter" 2>/dev/null || echo 0)
echo $((n + 1)) > "$counter"
if [ "$n" -lt 29 ]; then echo "${refused}" >&2; return 7; fi
echo "curl: (28) Operation timed out after 15001 milliseconds" >&2
return 28`);
    expect(wait.status).toBe(28);
    expect(wait.log).toContain("curl: (28) Operation timed out");
    expect(wait.log).not.toContain("curl: (7)");
  });

  it("exits 1 with no curl line when the registry answers with a reply that is not ready", () => {
    const wait = failingWait("printf 'not-json'");
    expect(wait.status).toBe(1);
    expect(wait.log.trim().split("\n")).toEqual(["verdaccio container log", retryLine]);
  });

  it("classifies a registry that refuses every ping as network", () => {
    expect(classifyWait(failingWait(`echo "${refused}" >&2; return 7`))).toBe("network");
  });

  it("classifies a registry that rejects every ping with a client error as functional", () => {
    expect(classifyWait(failingWait(`echo "curl: (22) The requested URL returned error: 403" >&2; return 22`))).toBe("functional");
  });

  it("uses curl stderr, not a reply-body line that looks like a curl error", () => {
    const root = scratch();
    const registryLog = join(root, "registry.log");
    const result = runStages(`
set -o pipefail
http_json_curl=(--disable)
curl() {
  echo "curl: (63) Maximum file size exceeded" >&2
  echo "curl: (7) text supplied by the response body"
  return 63
}
sleep() { :; }
docker() { echo "verdaccio container log"; }
wait_for_registry`, { host_registry: "http://127.0.0.1:1", registry_container: "fixture",
      registry_log: registryLog });
    const log = readFileSync(registryLog, "utf8");
    expect(result.status).toBe(63);
    expect(log).toContain("curl: (63) Maximum file size exceeded");
    expect(log).not.toContain("curl: (7) text supplied by the response body");
    expect(classifyAcceptanceFailure({ stage: "registry-ready", exitCode: result.status,
      read: (name: string) => name === "registry.log" ? log : undefined }).failureClass).toBe("functional");
    expect(readdirSync(root).filter(name => name.startsWith("registry.log.curl-error."))).toEqual([]);
  });

  it("keeps the refusal and retry evidence when docker logs fails under pipefail", () => {
    const root = scratch();
    const registryLog = join(root, "registry.log");
    const result = runStages(`
set -o pipefail
http_json_curl=(--disable)
curl() { echo "${refused}" >&2; return 7; }
sleep() { :; }
docker() { echo "docker logs failed" >&2; return 9; }
wait_for_registry`, { host_registry: "http://127.0.0.1:1", registry_container: "fixture",
      registry_log: registryLog });
    const log = readFileSync(registryLog, "utf8");
    expect(result.status).toBe(7);
    expect(log).toContain("docker logs failed");
    expect(log).toContain(refused);
    expect(log).toContain(retryLine);
    expect(classifyAcceptanceFailure({ stage: "registry-ready", exitCode: result.status,
      read: (name: string) => name === "registry.log" ? log : undefined }).failureClass).toBe("network");
    expect(readdirSync(root).filter(name => name.startsWith("registry.log.curl-error."))).toEqual([]);
  });
});

// The alias is admitted by the existing policy; arbitrary bridge HTTP remains refused.
it.each(["http://fixture-registry:4873", "http://registry.invalid:4873"])("retains policy refusal for %s", registry => {
  expect(() => registryDependencyViolations({ manifest: {}, lock: { packages: { "": {} } }, registry }))
    .toThrow("HTTP on 127.0.0.1, localhost or host.docker.internal");
});
