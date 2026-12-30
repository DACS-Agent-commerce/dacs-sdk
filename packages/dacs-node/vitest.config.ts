import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

function coreSource(path: string): string {
  return fileURLToPath(new URL(`../../src/${path}/index.ts`, import.meta.url));
}

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@kynesyslabs\/dacs$/,
        replacement: fileURLToPath(new URL("../../src/index.ts", import.meta.url)),
      },
      { find: "@kynesyslabs/dacs/artifacts", replacement: coreSource("artifacts") },
      { find: "@kynesyslabs/dacs/canonical", replacement: coreSource("canonical") },
      { find: "@kynesyslabs/dacs/commerce", replacement: coreSource("commerce") },
      { find: "@kynesyslabs/dacs/crypto", replacement: coreSource("crypto") },
      { find: "@kynesyslabs/dacs/identity", replacement: coreSource("identity") },
      { find: "@kynesyslabs/dacs/ingress/v1", replacement: coreSource("ingress/v1") },
      { find: "@kynesyslabs/dacs/listing/read-only", replacement: fileURLToPath(new URL("../../src/listing/read-only.ts", import.meta.url)) },
      { find: "@kynesyslabs/dacs/negotiate", replacement: coreSource("negotiate") },
      { find: "@kynesyslabs/dacs/rails", replacement: coreSource("rails") },
      { find: "@kynesyslabs/dacs/seller", replacement: coreSource("seller") },
      { find: "@kynesyslabs/dacs/substrate", replacement: coreSource("substrate") },
      { find: "@kynesyslabs/dacs/wire", replacement: coreSource("wire") },
    ],
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Host recovery tests spawn separate workers and real child processes.
    // Bound outer concurrency so those safety fixtures are not starved by a
    // high-core machine running every SQLite-heavy file simultaneously.
    maxWorkers: 2,
  },
});
