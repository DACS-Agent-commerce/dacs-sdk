import { pinSessionRecipeRegistrySnapshot } from "../../src/agent/durableRecipePin.js";
import { createInMemoryFencedSessionStore } from "../../src/agent/fencedSessionStore.js";
import { sha256Hex } from "../../src/canonical/index.js";
import { authenticateInCodeRecipeSnapshot } from "../../src/registry/inCodeRecipe.js";
import { listSigner } from "../registry/inCodeList.js";

export async function sessionScope(jobId: string) {
  const store = createInMemoryFencedSessionStore();
  await store.create({ jobId, now: 0 });
  const granted = await store.acquireLease({ jobId, owner: "evaluator", ttlMs: 1_000_000, now: 0 });
  if (!granted.ok) throw new Error(granted.reason);
  const { owner, generation } = granted.lease;
  return { jobId, sessionStartHash: sha256Hex(jobId), store, leaseToken: { owner, generation }, now: 600_000 };
}

export async function sessionRegistry(jobId: string) {
  const authority = listSigner();
  const inCode = await authenticateInCodeRecipeSnapshot(authority.signedList(await authority.recipe()));
  return pinSessionRecipeRegistrySnapshot({ ...await sessionScope(jobId), inCode });
}
