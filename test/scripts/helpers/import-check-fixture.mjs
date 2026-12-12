// An installed consumer for the release import check, written from literal files with no npm install. Its one package
// exports a plain root, a listed `./wallet/durable-journal`, an unlisted `./other-sqlite` and a listed `./exits-early`
// whose module calls process.exit(0) on import. The root module writes `imported-root` beside itself when imported.
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const IMPORT_CHECK_PACKAGE = "import-check-fixture";
const NODE20_SQLITE_REFUSAL = "Object.assign(new Error('No such built-in module: node:sqlite'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' })";
// `real` imports node:sqlite, which only Node 20 lacks; `thrown` throws Node 20's refusal of it on every Node.
const SQLITE_MODULE = { real: "import 'node:sqlite';\n", thrown: `throw ${NODE20_SQLITE_REFUSAL};\n` };
const MODULES = {
  "index.mjs": "import { writeFileSync } from 'node:fs';\nwriteFileSync(new URL('./imported-root', import.meta.url), '');\nexport const ready = true;\n",
  "exits-early.mjs": "process.exit(0);\n",
};

/**
 * Writes the consumer under `directory` and returns `{ consumer, artifacts, manifest, files, marker }`: `artifacts` holds the
 * one artifact `consumeImports` reads, with `rejections` as its Node 20 list, and `marker` is the root's import marker.
 */
export async function writeImportCheckFixture(directory, { sqliteMode, rejections = ["./wallet/durable-journal", "./exits-early"] }) {
  const sqlite = SQLITE_MODULE[sqliteMode];
  if (sqlite === undefined) throw new TypeError("sqliteMode must be 'real' or 'thrown'");
  const consumer = join(directory, "consumer"), installed = join(consumer, "node_modules", IMPORT_CHECK_PACKAGE);
  const manifest = { name: IMPORT_CHECK_PACKAGE, version: "1.0.0", type: "module", exports: {
    ".": "./index.mjs", "./wallet/durable-journal": "./wallet/durable-journal.mjs", "./other-sqlite": "./other-sqlite.mjs", "./exits-early": "./exits-early.mjs" } };
  const sources = { ...MODULES, "wallet/durable-journal.mjs": sqlite, "other-sqlite.mjs": sqlite, "package.json": JSON.stringify(manifest) };
  await mkdir(join(installed, "wallet"), { recursive: true });
  await writeFile(join(consumer, "package.json"), JSON.stringify({ name: "import-check-consumer", version: "1.0.0", private: true, type: "module" }));
  for (const [file, text] of Object.entries(sources)) await writeFile(join(installed, file), text);
  const files = Object.keys(sources).sort();
  return { consumer: await realpath(consumer), artifacts: [{ definition: { node20ImportRejections: rejections }, manifest, files }], manifest, files,
    marker: join(installed, "imported-root") };
}
