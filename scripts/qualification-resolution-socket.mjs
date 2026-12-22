import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import { QualificationEvidenceError } from "./produce-qualification-manifest.mjs";
import { QUALIFICATION_SUITE_MAX_ENTRIES, QUALIFICATION_TEST_REPORT_MAX_BYTES } from "./qualification-test-run.mjs";

/** Provisioned parent of the observer's per-run directories. */
export const SOCKET_DIRECTORY_PARENT = "/var/lib/dacs-qualification/socket";
/** Maximum bytes in a resolution line, excluding its newline. */
export const RESOLUTION_LINE_MAX_BYTES = 1024 * 1024;
/** Total connections allowed per run, including closed ones. */
export const MAX_SOCKET_CONNECTIONS = QUALIFICATION_SUITE_MAX_ENTRIES;
/** Time to drain open connections after the runner exits, in milliseconds. */
export const SOCKET_DRAIN_MS = 5000;
const SOCKET_PATH_MAX_BYTES = 100;
const DIRECTORY_MODE = 0o2710;
const SOCKET_MODE = 0o660;

function refuse(reason, message, cause) {
  const error = new QualificationEvidenceError("test_run_unobserved", message, cause === undefined ? undefined : { cause });
  error.reason = reason;
  return error;
}

async function checkEntry(fs, path, kind, { observerUid, socketGid }, mode) {
  const entry = await fs.lstat(path);
  if (!entry[kind]() || entry.uid !== observerUid || entry.gid !== socketGid || (entry.mode & 0o7777) !== mode) {
    throw refuse("runner-invocation", `Unexpected type, owner, group or mode at ${path}`);
  }
}

function createResolutionLog() {
  const connections = new Set();
  const lines = [];
  let count = 0, received = 0, failure;
  function fail(message, cause) {
    failure ??= refuse("resolution-mismatch", message, cause);
    for (const connection of connections) connection.destroy();
  }

  const server = createServer(connection => {
    if (failure) return connection.destroy();
    connections.add(connection);
    connection.on("close", () => connections.delete(connection));
    connection.on("error", cause => fail("Resolution connection failed", cause));
    if (++count > MAX_SOCKET_CONNECTIONS) return fail("Too many resolution connections");
    const pending = [];
    let length = 0;
    connection.on("data", chunk => {
      received += chunk.length;
      if (received > QUALIFICATION_TEST_REPORT_MAX_BYTES) return fail("Resolution log is too large");
      let start = 0;
      for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
        if (length + end - start > RESOLUTION_LINE_MAX_BYTES) return fail("Resolution line is too long");
        length = 0;
        start = end + 1;
      }
      // Append all completed lines together so even a chunk of empty lines needs only one slice.
      if (start) {
        for (const piece of pending) lines.push(piece);
        lines.push(chunk.subarray(0, start));
        pending.length = 0;
      }
      length += chunk.length - start;
      if (length > RESOLUTION_LINE_MAX_BYTES) return fail("Resolution line is too long");
      if (start < chunk.length) pending.push(chunk.subarray(start));
    });
    connection.on("end", () => {
      if (length) fail("Resolution connection ended with a partial line");
    });
  });
  server.on("error", cause => fail("Resolution listener failed", cause));
  function finish() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(`A resolution connection is still open after ${SOCKET_DRAIN_MS} ms`), SOCKET_DRAIN_MS);
      server.close(cause => {
        clearTimeout(timer);
        if (cause) fail("Resolution listener could not close", cause);
        if (failure) reject(failure);
        else resolve(Buffer.concat(lines));
      });
    });
  }
  return { server, fail, finish };
}

/** Return socketPath, finish (log bytes or resolution-mismatch) and dispose. Failed opens clean up before throwing runner-invocation. */
export async function openResolutionSocket({ parent, socketGid, observerUid, fs }) {
  const ids = { socketGid, observerUid };
  if (typeof parent !== "string" || !parent.startsWith("/") || !Object.values(ids).every(id => Number.isSafeInteger(id) && id >= 0)) {
    throw refuse("runner-invocation", "Invalid resolution socket parent or ids");
  }
  const { server, fail, finish } = createResolutionLog();
  let created, disposal;
  async function close() {
    fail("Resolution socket disposed");
    if (server.listening) await new Promise(resolve => server.close(resolve));
    if (created) await fs.rm(created, { recursive: true, force: true });
  }
  const dispose = () => (disposal ??= close());
  try {
    if (await fs.realpath(parent) !== parent) throw refuse("runner-invocation", "Resolution socket parent is not canonical");
    await checkEntry(fs, parent, "isDirectory", ids, DIRECTORY_MODE);
    const directory = join(parent, `q-${randomBytes(16).toString("hex")}`);
    const socketPath = join(directory, "r.sock");
    if (Buffer.byteLength(socketPath) > SOCKET_PATH_MAX_BYTES) throw refuse("runner-invocation", "Resolution socket path is too long");
    // Inherit setgid from the parent. Changing the directory mode afterwards can clear it.
    await fs.mkdir(directory, { mode: 0o710 });
    created = directory;
    await checkEntry(fs, directory, "isDirectory", ids, DIRECTORY_MODE);
    await new Promise((resolve, reject) => server.once("error", reject).listen(socketPath, resolve));
    await fs.chmod(socketPath, SOCKET_MODE);
    await checkEntry(fs, socketPath, "isSocket", ids, SOCKET_MODE);
    return { socketPath, finish, dispose };
  } catch (cause) {
    await dispose().catch(() => undefined);
    if (cause instanceof QualificationEvidenceError) throw cause;
    throw refuse("runner-invocation", "Could not open the resolution socket", cause);
  }
}
