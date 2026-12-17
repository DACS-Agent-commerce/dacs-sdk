// The only writer is the validated file selector. Keep this module internal.
// Concurrent operations and their async descendants inherit their own pins.
import { AsyncLocalStorage } from "node:async_hooks";
import type { RigProfile } from "./rig.js";

export const rigScope: AsyncLocalStorage<RigProfile> = new AsyncLocalStorage<RigProfile>();
export const activeRig = (): RigProfile | undefined => rigScope.getStore();
