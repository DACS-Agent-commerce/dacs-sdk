import { existsSync } from "node:fs";

// The seller configuration imports the client entry point, including its display dependencies.
const client = import.meta.resolve("@kynesyslabs/dacs-client");
if (!existsSync(new URL("./dacs/unpaid-closing.mjs", client))) {
  const { installDisplayImports } = await import("../../../packages/dacs-client/test/helpers/display-imports.mjs");
  const imports = installDisplayImports();
  try {
    await import(client);
  } finally {
    imports.deregister();
  }
}
