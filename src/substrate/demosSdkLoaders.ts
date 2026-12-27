import type { Identities as DemosIdentities } from "@kynesyslabs/demosdk/abstraction";
import type { StorageProgram as DemosStorageProgram } from "@kynesyslabs/demosdk/storage";
import type { Demos } from "@kynesyslabs/demosdk/websdk";
import { DacsError } from "../errors.js";

const DEMOSDK_PACKAGE = "@kynesyslabs/demosdk";
const MISSING_MODULE_CODES = new Set([
  "ERR_MODULE_NOT_FOUND",
  "MODULE_NOT_FOUND",
  "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_UNSUPPORTED_DIR_IMPORT",
]);

/**
 * Thrown when an operation requires the optional `@kynesyslabs/demosdk` peer
 * package and that package (or a required subpath) cannot be loaded.
 */
export class DemosSdkUnavailableError extends DacsError {
  readonly specifier: string;

  constructor(specifier: string, cause: unknown) {
    super(
      `DemosAdapter operation requires optional peer ${DEMOSDK_PACKAGE} (${specifier}); install ${DEMOSDK_PACKAGE} to enable Demos network, signing, storage, and identity operations`,
      { cause, category: "permanent" },
    );
    this.name = "DemosSdkUnavailableError";
    this.specifier = specifier;
  }
}

function errorField(error: unknown, key: string): unknown {
  if (error === null || typeof error !== "object") return undefined;
  return (error as Record<string, unknown>)[key];
}

const BARE_DEMOSDK_RE = /(?:^|['"`])@kynesyslabs[/\\]demosdk(?:$|['"`/\\])/;
const OWNED_DEMOSDK_RE = /^@kynesyslabs[/\\]demosdk(?:$|['"`/\\])/;
const NODE_MODULES_SPLIT_RE = /[/\\]node_modules[/\\]/;

function isModuleLoadFailureForDemosdk(error: unknown): boolean {
  const code = errorField(error, "code");
  const message = errorField(error, "message");
  if (typeof code !== "string" || !MISSING_MODULE_CODES.has(code) || typeof message !== "string") {
    return false;
  }
  const target = message.split(/\s+imported from\s+|\r?\nRequire stack:/)[0] ?? "";
  if (NODE_MODULES_SPLIT_RE.test(target)) {
    const owningSegment = target.split(NODE_MODULES_SPLIT_RE).at(-1) ?? "";
    return OWNED_DEMOSDK_RE.test(owningSegment);
  }
  return BARE_DEMOSDK_RE.test(target);
}

/** Normalize module load errors so only missing `@kynesyslabs/demosdk` wraps as unavailable. */
export function normalizeDemosdkLoadError(specifier: string, error: unknown): unknown {
  if (error instanceof DemosSdkUnavailableError) return error;
  if (isModuleLoadFailureForDemosdk(error)) {
    return new DemosSdkUnavailableError(specifier, error);
  }
  return error;
}

/** True when `error` (or its `.cause` chain) represents missing `@kynesyslabs/demosdk`. */
export function isMissingDemosdkError(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth += 1) {
    if (visited.has(current)) break;
    visited.add(current);
    if (current instanceof DemosSdkUnavailableError || isModuleLoadFailureForDemosdk(current)) {
      return true;
    }
    current = errorField(current, "cause");
  }
  return false;
}

function createCachedLoader<T>(
  specifier: string,
  loader: () => Promise<T>,
): () => Promise<T> {
  let cached: Promise<T> | undefined;
  return () => {
    if (cached === undefined) {
      cached = loader().catch((error: unknown) => {
        cached = undefined;
        throw normalizeDemosdkLoadError(specifier, error);
      });
    }
    return cached;
  };
}

/** Lazily load the `Demos` client constructor from `@kynesyslabs/demosdk/websdk`. */
export const loadDemosConstructor = createCachedLoader<typeof Demos>(
  `${DEMOSDK_PACKAGE}/websdk`,
  async () => (await import("@kynesyslabs/demosdk/websdk")).Demos,
);

/** Lazily load `StorageProgram` from `@kynesyslabs/demosdk/storage`. */
export const loadStorageProgram = createCachedLoader<typeof DemosStorageProgram>(
  `${DEMOSDK_PACKAGE}/storage`,
  async () => (await import("@kynesyslabs/demosdk/storage")).StorageProgram,
);

/** Lazily load `Identities` from `@kynesyslabs/demosdk/abstraction`. */
export const loadIdentities = createCachedLoader<typeof DemosIdentities>(
  `${DEMOSDK_PACKAGE}/abstraction`,
  async () => (await import("@kynesyslabs/demosdk/abstraction")).Identities,
);
