import { register } from "node:module";

// Older demosdk releases publish one extensionless ESM directory import; the
// pinned release has none. Register a package-scoped resolver for that exact
// path so generated services do not need a general-purpose TypeScript transform
// loader in production.
register(new URL("./demosLoaderHook.js", import.meta.url));
