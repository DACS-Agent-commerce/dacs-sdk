import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isPublishable, repoGateProblems, workspacePackages } from "./release-policy.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const problems = repoGateProblems(root);
if (problems.length > 0) {
  process.stderr.write(`${problems.join("\n")}\n`);
  process.exit(1);
}
const publishable = workspacePackages(root).filter(({ manifest }) => isPublishable(manifest)).map(({ manifest }) => manifest.name);
process.stdout.write(`release policy covers ${publishable.join(", ")}\n`);
