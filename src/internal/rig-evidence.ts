import { activeRig } from "./rig-context.js";

// Keep the protocol artifacts inside these local records byte exact. A reader
// authenticates the outer network stamp before handing the original object to
// its existing closed schema. Absence means TP-1 in both directions.

/** Attach the active rig stamp to a local record, or return it unchanged under TP-1. Throws if already stamped. */
export function stampEvidence<T extends object>(record: T): T {
  const rig = activeRig();
  if (Object.hasOwn(record, "networkProfile")) throw new Error("network_profile_conflict");
  return rig ? { ...record, networkProfile: rig.stamp } : record;
}

/** Verify and strip the outer network stamp against the active profile. Throws on mismatch. */
export function readEvidence<T>(record: T): T {
  const rig = activeRig();
  if (record && typeof record === "object" && Object.hasOwn(record, "networkProfile")) {
    const { networkProfile, ...body } = record as Record<string, unknown>;
    if (rig && networkProfile && typeof networkProfile === "object" && !Array.isArray(networkProfile) &&
        Object.keys(networkProfile).length === 2 &&
        Object.hasOwn(networkProfile, "kind") && (networkProfile as Record<string, unknown>).kind === "rig" &&
        Object.hasOwn(networkProfile, "hash") && (networkProfile as Record<string, unknown>).hash === rig.hash) {
      return body as T;
    }
  } else if (!rig) return record;
  throw new Error("network_profile_mismatch");
}

/** Return the canonical JSON network stamp for the active rig profile, or undefined under TP-1. */
export const networkStamp = (): string | undefined => JSON.stringify(activeRig()?.stamp);
