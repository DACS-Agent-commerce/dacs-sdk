import { closeSync, constants, openSync, realpathSync, writeSync } from "node:fs";
import nodeModule from "node:module";
import { isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";

const { DACS_QUALIFICATION_TREE: root, DACS_QUALIFICATION_RESOLUTION_LOG: log,
  DACS_QUALIFICATION_RECORDER_FAILURE: marker } = process.env;
const absolute = path => typeof path === "string" && isAbsolute(path);

function refuse(reason) {
  const code = "plugin_regression_resolution_log_invalid", message = code + ": " + reason;
  try { writeSync(2, message + "\n"); } catch { /* The marker also works when stderr is closed. */ }
  if (absolute(marker)) {
    try {
      const file = openSync(marker, "wx");
      try { writeSync(file, reason); } finally { closeSync(file); }
    } catch { /* Any existing marker already refuses the run. */ }
  }
  throw Object.assign(new Error(message), { code });
}

if (![root, log, marker].every(absolute)) refuse("paths");
if (typeof nodeModule.registerHooks !== "function") refuse("hooks-unavailable");
let tree, file;
try { tree = realpathSync(root); file = openSync(log, constants.O_WRONLY | constants.O_APPEND); }
catch { refuse("open"); }

function realFile(url) {
  const path = fileURLToPath(url);
  try { return realpathSync(path); }
  catch (error) { if (error.code === "ENOENT") return path; throw error; }
}

const seen = new Set();
nodeModule.registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (!result.url.startsWith("file:")) return result;
    try {
      const resolved = realFile(result.url);
      const bare = !/^(?:[./#]|[a-z][a-z0-9+.-]*:)/i.test(specifier);
      if (bare || !resolved.startsWith(tree + sep) || resolved.split(sep).includes("node_modules")) {
        const url = context.parentURL;
        const parent = url?.startsWith("file:") ? realFile(url) : url ?? null;
        // Node can resolve this preload again from the working directory before entering the test file.
        if (parent === tree && specifier === import.meta.url && result.url === import.meta.url) return result;
        const line = JSON.stringify({ specifier, parent, resolved }) + "\n";
        if (!seen.has(line)) {
          if (writeSync(file, line) !== Buffer.byteLength(line)) throw new Error("short write");
          seen.add(line);
        }
      }
    } catch { refuse("append"); }
    return result;
  },
});
