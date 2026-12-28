// Completes the in-process purchase in a process of its own, because that world replaces modules when it loads. Prints what its observer
// reads and the addresses of both parties.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORLD_TIME } from "../../../packages/dacs-client/test/helpers/completed-purchase-node.mjs";
import { substitutedQualificationSource } from "../../../packages/dacs-seller/test/helpers/cli-fixture-loader-hook.mjs";
import { makeFixtureDeploymentRecord } from "../../../packages/dacs-seller/test/helpers/fixture-deployment-record.mjs";

// The seller host takes no new order near or past the end of its packaged deployment record, and this world's clock is years later. So
// this process reads a record of the world's own time, signed by a fixture key. The host's check itself runs as shipped.
const qualification = new URL("../../../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs", import.meta.url).href;
const directory = realpathSync(mkdtempSync(join(tmpdir(), "reference-record-")));
try {
  const record = makeFixtureDeploymentRecord({ rpcUrl: "https://demosnode.discus.sh/", now: WORLD_TIME, directory });
  registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    return url === qualification ? { ...loaded, source: substitutedQualificationSource(String(loaded.source), record) } : loaded;
  } });
  const { observeCompletedPurchase } = await import("../../../packages/dacs-client/test/helpers/completed-purchase-observer.mjs");
  const { runCompletedPurchase } = await import("../../../packages/dacs-client/test/helpers/completed-purchase-world.mjs");
  const world = await runCompletedPurchase();
  try {
    const agreement = [...world.node.applied.values()].find(tx => tx.content.data[1]?.metadata?.artifactKind === "Agreement").content.data[1].data;
    const parties = Object.fromEntries(agreement.parties.map(({ role, primaryClaim }) => [role, "0x" + primaryClaim.split(":").at(-1)]));
    process.stdout.write(JSON.stringify({ transcript: observeCompletedPurchase(world), parties }) + "\n");
  } finally { await world.close(); }
} finally { rmSync(directory, { recursive: true, force: true }); }
process.exit(0);
