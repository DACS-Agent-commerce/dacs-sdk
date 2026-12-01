import { DacsError } from "./errors.js";

/**
 * Compile-time sink for a closed discriminant. A switch that handles every
 * member of a union leaves `value` typed `never`; adding a member without a
 * case fails typecheck here instead of falling through at runtime.
 */
export function assertNever(value: never, label = "discriminant"): never {
  throw new DacsError(`unhandled ${label}: ${String(value)}`);
}
