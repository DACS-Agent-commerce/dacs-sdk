import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { publicEntries, validateFiles } from "./release-checks.mjs";
import { isPublishable, loadReleasePolicy, repoGateProblems, workspacePackages } from "./release-policy.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const problems = repoGateProblems(root);
if (problems.length > 0) throw new Error(`release policy refused the tree:\n${problems.join("\n")}`);

const policy = loadReleasePolicy(root);
const workspaces = workspacePackages(root);
const publishable = policy.packages.flatMap((entry) => {
  const workspace = workspaces.find((item) => item.manifest.name === entry.name);
  if (workspace === undefined || !isPublishable(workspace.manifest)) return [];
  return [{ entry, manifest: workspace.manifest, directory: resolve(root, entry.directory) }];
});
if (publishable.length === 0) throw new Error("no publishable workspace package to smoke");

function run(args, cwd) {
  const result = spawnSync("npm", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", npm_config_update_notifier: "false" },
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`npm ${args.join(" ")} failed (${String(result.status)})\n${result.stdout}${result.stderr}`);
  }
  return result.stdout;
}

function runCommand(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${String(result.status)})\n${result.stderr}`);
}

// npm ci records lockfile tarballs, not packuments, so a later offline
// `npm install` of these tarballs cannot resolve ranged dependencies.
// Link the verify job's already installed dependencies and import the
// extracted tarball bytes. Packed packages themselves are never linked.
async function linkInstalled(from, to, packedNames, prefix = "") {
  await mkdir(to, { recursive: true });
  for (const name of await readdir(from)) {
    const spec = prefix === "" ? name : `${prefix}/${name}`;
    if (packedNames.has(spec)) continue;
    const source = join(from, name);
    const target = join(to, name);
    if (existsSync(target)) continue;
    const info = await lstat(source);
    if (name.startsWith("@") && info.isDirectory() && !info.isSymbolicLink()) {
      await linkInstalled(source, target, packedNames, name);
      continue;
    }
    await symlink(source, target);
  }
}

for (const item of publishable) {
  if (typeof item.manifest.scripts?.build === "string" && !existsSync(join(item.directory, "dist"))) {
    throw new Error(`${item.manifest.name}: dist is missing; build before release:smoke`);
  }
}

const scratch = await mkdtemp(join(tmpdir(), "dacs-export-smoke-"));
try {
  const packed = [];
  for (const item of publishable) {
    const destination = join(scratch, item.entry.name.replaceAll("/", "-"));
    await mkdir(destination);
    const stdout = run(["pack", "--ignore-scripts", "--silent", "--json", "--pack-destination", destination], item.directory);
    const metadata = JSON.parse(stdout.slice(stdout.indexOf("[")));
    if (!Array.isArray(metadata) || metadata.length !== 1 || !Array.isArray(metadata[0]?.files)) {
      throw new Error(`${item.manifest.name}: npm pack metadata is invalid`);
    }
    const files = metadata[0].files.map((file) => file.path);
    validateFiles(item.entry, item.manifest, files);
    packed.push({
      manifest: item.manifest,
      files,
      tarball: join(destination, metadata[0].filename),
    });
    process.stdout.write(`${item.manifest.name}: packed ${files.length} files\n`);
  }

  if (!existsSync(join(root, "node_modules"))) {
    throw new Error("node_modules is missing; run npm ci before release:smoke");
  }
  const consumer = join(scratch, "consumer");
  await mkdir(join(consumer, "node_modules"), { recursive: true });
  await writeFile(join(consumer, "package.json"), `${JSON.stringify({
    name: "dacs-packed-export-smoke", version: "1.0.0", private: true, type: "module",
  })}\n`);
  const packedNames = new Set(packed.map((item) => item.manifest.name));
  await linkInstalled(join(root, "node_modules"), join(consumer, "node_modules"), packedNames);
  for (const item of packed) {
    const extract = join(scratch, `extract-${item.manifest.name.replaceAll("/", "-")}`);
    await mkdir(extract);
    runCommand("tar", ["-xzf", item.tarball, "-C", extract]);
    const destination = join(consumer, "node_modules", ...item.manifest.name.split("/"));
    await mkdir(dirname(destination), { recursive: true });
    await cp(join(extract, "package"), destination, { recursive: true });
    if ((await lstat(destination)).isSymbolicLink()) {
      throw new Error(`${item.manifest.name}: packed consumer entry is a link back to the workspace`);
    }
  }

  const entries = packed.flatMap((item) => publicEntries(item.manifest, item.files).map((entry) => ({
    spec: item.manifest.name + (entry.subpath === "." ? "" : entry.subpath.slice(1)),
    json: entry.json,
  })));
  // demosdk's extensionless operations import resolves only after the packed
  // host loader is registered. Import that export before @kynesyslabs/dacs/substrate.
  entries.sort((left, right) => Number(right.spec.endsWith("/demos-loader")) - Number(left.spec.endsWith("/demos-loader")));
  const imported = `packed exports imported: ${entries.length}`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const entries = ${JSON.stringify(entries)};
    for (const entry of entries) {
      const attributes = entry.json ? { with: { type: "json" } } : {};
      await import(entry.spec, attributes);
      console.log("imported " + entry.spec);
    }
    console.log(${JSON.stringify(imported)});
  `], { cwd: consumer, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0 || !result.stdout.includes(imported)) {
    throw new Error(`packed export import failed (${String(result.status)})\n${result.stdout}${result.stderr}`);
  }
  process.stdout.write(result.stdout);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
