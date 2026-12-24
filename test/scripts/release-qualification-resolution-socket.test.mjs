import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import * as files from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { QualificationEvidenceError } from "../../scripts/produce-qualification-manifest.mjs";
import {
  MAX_SOCKET_CONNECTIONS, RESOLUTION_LINE_MAX_BYTES, SOCKET_DIRECTORY_PARENT, SOCKET_DRAIN_MS, openResolutionSocket,
} from "../../scripts/qualification-resolution-socket.mjs";

const observerUid = process.getuid();
const socketGid = process.getgid();
const invocation = { code: "test_run_unobserved", reason: "runner-invocation" };
const mismatch = { code: "test_run_unobserved", reason: "resolution-mismatch" };

async function setup(t, pathBytes) {
  let root = await files.realpath(tmpdir());
  // The socket path adds a slash, "s", six random characters and a 42-byte suffix to the root. A long root would pass the limit.
  if (Buffer.byteLength(root) > 40) root = await files.realpath("/tmp");
  const top = await files.mkdtemp(join(root, "s"));
  // Nest the parent so that the socket path has exactly pathBytes bytes.
  const nested = pathBytes === undefined ? 0 : pathBytes - Buffer.byteLength(top) - 43;
  const parent = pathBytes === undefined ? top : join(top, "n".repeat(nested));
  if (parent !== top) await files.mkdir(parent);
  let socket;
  t.after(async () => {
    try {
      if (socket) {
        await socket.dispose();
        await assert.rejects(files.lstat(dirname(socket.socketPath)), { code: "ENOENT" });
      }
      assert.ok((await files.lstat(parent)).isDirectory());
    } finally {
      await files.rm(top, { recursive: true, force: true });
    }
  });
  await files.chown(parent, observerUid, socketGid);
  await files.chmod(parent, 0o2710);
  const entry = await files.lstat(parent);
  assert.equal(entry.mode & 0o7777, 0o2710);
  assert.equal(entry.gid, socketGid);

  const calls = { lstat: [], mkdir: [], chmod: [], rm: [], realpath: [] };
  const fs = {};
  for (const method of Object.keys(calls)) {
    fs[method] = (...args) => {
      calls[method].push(args);
      return files[method](...args);
    };
  }
  async function open(options) {
    socket = await openResolutionSocket({ parent, socketGid, observerUid, fs, ...options });
    return socket;
  }
  return { parent, calls, fs, open };
}

async function openSocket(t, pathBytes) {
  return (await setup(t, pathBytes)).open();
}

function withCause(expected, code) {
  return error => {
    assert.ok(error instanceof QualificationEvidenceError);
    assert.equal(error.code, expected.code);
    assert.equal(error.reason, expected.reason);
    assert.equal(error.cause.code, code);
    return true;
  };
}

async function client(path) {
  const stream = connect(path);
  await once(stream, "connect");
  stream.on("data", () => assert.fail("the listener sent bytes"));
  return { stream, closed: once(stream, "close") };
}

/** Resolves the listener's side of the next connection and what it reports before it closes. */
function nextAccepted(t) {
  return new Promise(resolve => {
    const name = "net.server.socket";
    const listener = ({ socket }) => {
      unsubscribe(name, listener);
      const events = [];
      for (const event of ["end", "error"]) socket.on(event, () => events.push(event));
      resolve({ socket, events });
    };
    subscribe(name, listener);
    t.after(() => unsubscribe(name, listener));
  });
}

async function send(path, ...pieces) {
  const { stream, closed } = await client(path);
  for (const piece of pieces) stream.write(piece);
  stream.end();
  await closed;
}

function changeGroup(fs, name) {
  const { lstat } = fs;
  fs.lstat = async path => {
    const entry = await lstat(path);
    if (name(path)) entry.gid++;
    return entry;
  };
}

test("the resolution socket keeps whole lines and refuses a damaged log or an unsafe directory", async t => {
  const mask = process.umask(0o022);
  t.after(() => process.umask(mask));

  await t.test("returns whole lines from two connections in the order they arrive", async t => {
    assert.equal(SOCKET_DIRECTORY_PARENT, "/var/lib/dacs-qualification/socket");
    const { parent, open, calls } = await setup(t);
    const { socketPath, finish, dispose } = await open();
    const directory = dirname(socketPath);
    assert.equal(dirname(directory), parent);
    assert.match(basename(directory), /^q-[0-9a-f]{32}$/);
    assert.equal(socketPath, join(directory, "r.sock"));
    assert.deepEqual(calls.mkdir, [[directory, { mode: 0o710 }]]);
    assert.deepEqual(calls.chmod, [[socketPath, 0o660]]);
    assert.deepEqual(calls.lstat, [[parent], [directory], [socketPath]]);
    const entry = await files.lstat(directory);
    assert.equal(entry.mode & 0o7777, 0o2710);
    assert.equal(entry.gid, socketGid);
    assert.equal((await files.lstat(socketPath)).mode & 0o7777, 0o660);
    await send(socketPath, '{"a":', '1}\n');
    await send(socketPath, '{"b":2}\n');
    assert.deepEqual(await finish(), Buffer.from('{"a":1}\n{"b":2}\n'));
    await assert.rejects(finish(), withCause(mismatch, "ERR_SERVER_NOT_RUNNING"));
    const disposal = dispose();
    await disposal;
    assert.equal(dispose(), disposal);
    assert.deepEqual(calls.rm, [[directory, { recursive: true, force: true }]]);
  });

  await t.test("keeps a line whole when another connection writes between its pieces", async t => {
    const { socketPath, finish } = await openSocket(t);
    const { stream, closed } = await client(socketPath);
    stream.write("part");
    await send(socketPath, '{"b":2}\n');
    stream.end("ial\n");
    await closed;
    assert.deepEqual(await finish(), Buffer.from('{"b":2}\npartial\n'));
  });

  await t.test("keeps a line of exactly one mebibyte and refuses one byte more", async t => {
    assert.equal(RESOLUTION_LINE_MAX_BYTES, 1024 * 1024);
    const line = Buffer.alloc(RESOLUTION_LINE_MAX_BYTES, 0xff);
    const good = await openSocket(t);
    await send(good.socketPath, line, "\n");
    assert.deepEqual(await good.finish(), Buffer.concat([line, Buffer.from("\n")]));
    const bad = await openSocket(t);
    const { stream, closed } = await client(bad.socketPath);
    stream.write(line);
    stream.write("x");
    await closed;
    await assert.rejects(bad.finish(), mismatch);
  });

  await t.test("refuses a partial last line at connection close", async t => {
    const { socketPath, finish } = await openSocket(t);
    await send(socketPath, '{"a":1}\n{"b"');
    await assert.rejects(finish(), mismatch);
  });

  await t.test("refuses a connection that drops mid-line, with or without an end event", async t => {
    for (const side of ["client", "listener"]) {
      const { socketPath, finish } = await openSocket(t);
      const accepted = nextAccepted(t);
      const { stream, closed } = await client(socketPath);
      const { socket, events } = await accepted;
      const received = once(socket, "data");
      stream.write('{"a":1}\n{"b"');
      await received;
      // Destroying the accepted side closes it with neither an end nor an error event.
      (side === "client" ? stream : socket).destroy();
      await assert.rejects(finish(), mismatch, side);
      await closed;
      if (side === "listener") assert.deepEqual(events, []);
    }
  });

  await t.test("refuses a log after the listener reports an error", async t => {
    const { socketPath, finish } = await openSocket(t);
    const accepted = nextAccepted(t);
    const { closed } = await client(socketPath);
    const { socket } = await accepted;
    socket.server.emit("error", Object.assign(new Error("accept failed"), { code: "EMFILE" }));
    await closed;
    await assert.rejects(finish(), withCause(mismatch, "EMFILE"));
  });

  await t.test("keeps exactly the report limit and refuses one byte more in total", async t => {
    const half = Buffer.alloc(16 * 1024 * 1024, 97);
    for (let i = RESOLUTION_LINE_MAX_BYTES - 1; i < half.length; i += RESOLUTION_LINE_MAX_BYTES) half[i] = 10;
    for (const extra of [false, true]) {
      const { socketPath, finish } = await openSocket(t);
      await send(socketPath, half);
      await send(socketPath, half);
      if (extra) {
        const { stream, closed } = await client(socketPath);
        stream.write("x");
        await closed;
        await assert.rejects(finish(), mismatch);
      } else {
        assert.deepEqual(await finish(), Buffer.concat([half, half]));
      }
    }
  });

  await t.test("refuses a connection still open after the drain wait", async t => {
    assert.equal(SOCKET_DRAIN_MS, 5000);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { socketPath, finish } = await openSocket(t);
    const { stream, closed } = await client(socketPath);
    stream.write("line\n");
    await send(socketPath);
    let settled = false;
    const refusal = assert.rejects(finish().finally(() => { settled = true; }), mismatch);
    t.mock.timers.tick(SOCKET_DRAIN_MS - 1);
    await setImmediate();
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    await refusal;
    await closed;
    const control = await openSocket(t);
    await send(control.socketPath, "\n");
    assert.deepEqual(await control.finish(), Buffer.from("\n"));
  });

  await t.test("refuses more connections than the suite entry limit", async t => {
    assert.equal(MAX_SOCKET_CONNECTIONS, 10_000);
    const { socketPath, finish } = await openSocket(t);
    for (let i = 0; i < MAX_SOCKET_CONNECTIONS; i += 100) {
      await Promise.all(Array.from({ length: 100 }, () => send(socketPath)));
    }
    await send(socketPath);
    await assert.rejects(finish(), mismatch);
  });

  await t.test("refuses an unsafe parent before creating anything", async t => {
    for (const options of [{ socketGid: -1 }, { observerUid: 0.5 }, { parent: "relative" },
      { socketGid: socketGid + 1 }, { observerUid: observerUid + 1 }, 0o755, 0o710, "link"]) {
      const { parent, calls, open } = await setup(t);
      const link = join(parent, "link");
      if (options === "link") await files.symlink(parent, link);
      if (typeof options === "number") await files.chmod(parent, options);
      const input = options === "link" ? { parent: link } : typeof options === "number" ? {} : options;
      await assert.rejects(open(input), invocation);
      if (options.socketGid === -1 || options.observerUid === 0.5 || options.parent) assert.deepEqual(calls.realpath, []);
      assert.deepEqual(calls.mkdir, []);
      assert.deepEqual(await files.readdir(parent), options === "link" ? ["link"] : []);
    }
  });

  await t.test("refuses an unsafe per-run directory before listening and removes it", async t => {
    const target = await setup(t);
    for (const fault of [0o710, 0o755, "group", "link"]) {
      const { open, calls, fs, parent } = await setup(t);
      const { mkdir } = fs;
      fs.mkdir = async (path, options) => {
        if (fault === "link") {
          calls.mkdir.push([path, options]);
          return files.symlink(target.parent, path);
        }
        await mkdir(path, options);
        if (typeof fault === "number") await files.chmod(path, fault);
      };
      if (fault === "group") changeGroup(fs, path => path !== parent);
      await assert.rejects(open(), invocation);
      assert.equal(calls.mkdir.length, 1);
      assert.deepEqual(calls.chmod, []);
      assert.equal(calls.rm.length, 1);
      await assert.rejects(files.lstat(calls.rm[0][0]), { code: "ENOENT" });
      assert.ok((await files.lstat(target.parent)).isDirectory());
    }
  });

  await t.test("refuses a socket path over one hundred bytes before creating anything", async t => {
    const { open, calls } = await setup(t, 101);
    await assert.rejects(open(), invocation);
    assert.deepEqual(calls.mkdir, []);
    const boundary = await openSocket(t, 100);
    assert.equal(Buffer.byteLength(boundary.socketPath), 100);
    assert.deepEqual(await boundary.finish(), Buffer.alloc(0));
  });

  await t.test("refuses an existing per-run name and leaves it in place", async t => {
    const { open, calls, fs } = await setup(t);
    const { mkdir } = fs;
    fs.mkdir = async (path, options) => {
      await files.mkdir(path);
      return mkdir(path, options);
    };
    await assert.rejects(open(), withCause(invocation, "EEXIST"));
    assert.deepEqual(calls.rm, []);
    assert.ok((await files.lstat(calls.mkdir[0][0])).isDirectory());
  });

  await t.test("reports a file error as its own refusal and keeps that error as the cause", async t => {
    const { open, calls, fs, parent } = await setup(t);
    const { lstat } = fs;
    const foreign = Object.assign(new QualificationEvidenceError("test_run_incomplete", "other check"), { reason: "report-missing" });
    fs.lstat = async path => {
      if (path !== parent) throw foreign;
      return lstat(path);
    };
    await assert.rejects(open(), error => {
      assert.deepEqual({ code: error.code, reason: error.reason }, invocation);
      assert.equal(error.cause, foreign);
      return true;
    });
    assert.equal(calls.rm.length, 1);
  });

  await t.test("refuses a socket with the wrong group after listening and closes it", async t => {
    const { open, calls, fs } = await setup(t);
    changeGroup(fs, path => path.endsWith("/r.sock"));
    await assert.rejects(open(), invocation);
    const [[path]] = calls.chmod;
    await assert.rejects(client(path), { code: "ENOENT" });
    await assert.rejects(files.lstat(dirname(path)), { code: "ENOENT" });
  });

  await t.test("refuses finish after dispose", async t => {
    const { socketPath, finish, dispose } = await openSocket(t);
    const { closed } = await client(socketPath);
    await send(socketPath);
    const waiting = assert.rejects(finish(), mismatch);
    await dispose();
    await closed;
    await waiting;
    await assert.rejects(finish(), withCause(mismatch, "ERR_SERVER_NOT_RUNNING"));
    const idle = await openSocket(t);
    await idle.dispose();
    await assert.rejects(idle.finish(), withCause(mismatch, "ERR_SERVER_NOT_RUNNING"));
  });
});
