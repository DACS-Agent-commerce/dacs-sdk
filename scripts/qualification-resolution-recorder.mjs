import { once } from "node:events";
import { createConnection } from "node:net";
import { closeSync, openSync, realpathSync, writeSync } from "node:fs";
import nodeModule from "node:module";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const { DACS_QUALIFICATION_RESOLUTION_SOCKET: path, DACS_QUALIFICATION_RECORDER_FAILURE: marker } = process.env;
let socket, failure;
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
  failure ??= Object.assign(new Error(message), { code });
  process.exitCode = 1;
  socket?.destroy();
  return failure;
}

if (!absolute(marker) || !absolute(path)) throw refuse("paths");
if (typeof nodeModule.registerHooks !== "function") throw refuse("hooks-unavailable");
try {
  socket = createConnection(path);
  await once(socket, "connect");
} catch { throw refuse("connect"); }
socket.on("error", () => refuse("write"));
socket.on("end", () => { if (!socket.writableEnded) refuse("disconnected"); });
socket.unref();

function realFile(url) {
  const path = fileURLToPath(url);
  try { return realpathSync(path); }
  catch (error) { if (error.code === "ENOENT") return path; throw error; }
}

const seen = new Set();
function resolve(specifier, context, nextResolve) {
  if (failure) throw failure;
  if (socket.destroyed || !socket.writable) throw refuse("disconnected");
  const result = nextResolve(specifier, context);
  if (result.url.startsWith("node:")) return result;
  try {
    const resolved = result.url.startsWith("file:") ? realFile(result.url) : result.url;
    const url = context.parentURL;
    const parent = url?.startsWith("file:") ? realFile(url) : url ?? null;
    const line = JSON.stringify({ specifier, parent, resolved }) + "\n";
    if (!seen.has(line)) {
      socket.write(line);
      seen.add(line);
    }
  } catch { throw refuse("write"); }
  return result;
}

try { nodeModule.registerHooks({ resolve }); }
catch { throw refuse("register"); }
process.once("beforeExit", () => {
  if (!failure) socket.ref().end();
});
process.on("exit", () => {
  if (failure || socket.writableLength) process.exitCode = 1;
});
