// Git for the release test worlds: a runner that reads no user or system configuration, and a local repository that stands
// in for the one git dependency the lock pins.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { lockedManifest } from "./loopback-npm-registry.mjs";

const GIT_IDENTITY = ["-c", "user.name=Release test", "-c", "user.email=release-test@example.invalid", "-c", "commit.gpgsign=false"];
const GIT_HOST = "https://github.com/";
const DEPENDENCY = { name: "avsc", repository: "Irys-xyz/avsc.git", branch: "csp-fixes" };

/** Runs git with `args` in `cwd` and returns its trimmed output; throws when git fails. */
export function git(cwd, ...args) {
  return execFileSync("git", [...GIT_IDENTITY, ...args], { cwd, encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}

/**
 * Creates, under the new directory `host`, a repository holding the manifest `lock` keeps for its git dependency. npm reads
 * that dependency on every install, even one that omits it as optional. Returns the `environment` with which git finds the
 * repository at the dependency's public address and may use no network transport, and the `resolution` npm then records.
 * Throws when `lock` does not pin the dependency.
 */
export function localGitDependency(host, lock) {
  const { name, repository, branch } = DEPENDENCY;
  const entry = lock.packages[`node_modules/${name}`];
  if (entry === undefined) throw new Error(`the lock does not pin the git dependency ${name}`);
  const root = join(host, repository);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify(lockedManifest(name, entry)));
  git(root, "init", "--quiet", "--initial-branch", branch);
  git(root, "add", "package.json");
  git(root, "commit", "--quiet", "--message", `${name} manifest`);
  return {
    environment: { GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${pathToFileURL(host).href}/.insteadOf`, GIT_CONFIG_VALUE_0: GIT_HOST },
    resolution: `git+ssh://git@github.com/${repository}#${git(root, "rev-parse", "HEAD")}`,
  };
}
