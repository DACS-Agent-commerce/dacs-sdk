// Completes the in-process purchase in a process of its own, because that world replaces modules when it loads. Prints what its observer
// reads and the addresses of both parties.
import { observeCompletedPurchase } from "../../../packages/dacs-client/test/helpers/completed-purchase-observer.mjs";
import { runCompletedPurchase } from "../../../packages/dacs-client/test/helpers/completed-purchase-world.mjs";

const world = await runCompletedPurchase();
try {
  const agreement = [...world.node.applied.values()].find(tx => tx.content.data[1]?.metadata?.artifactKind === "Agreement").content.data[1].data;
  const parties = Object.fromEntries(agreement.parties.map(({ role, primaryClaim }) => [role, "0x" + primaryClaim.split(":").at(-1)]));
  process.stdout.write(JSON.stringify({ transcript: observeCompletedPurchase(world), parties }) + "\n");
} finally { await world.close(); }
process.exit(0);
