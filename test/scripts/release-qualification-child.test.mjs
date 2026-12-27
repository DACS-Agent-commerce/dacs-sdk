import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import test from "node:test";

const root = "/var/lib/dacs-qualification/child", nonce = "a".repeat(32);
const base = join(root, nonce);
const selected = { PATH: "/usr/bin:/usr/local/bin:/usr/bin:/bin", HOME: base + "-home", TMPDIR: base + "-tmp",
  LANG: "en_US.UTF-8", LC_ALL: "C", TZ: "Etc/UTC" };
const plugin = { ...selected, NODE_OPTIONS: "--import=file:///sdk/scripts/qualification-resolution-recorder.mjs",
  DACS_QUALIFICATION_RESOLUTION_SOCKET: "/var/lib/dacs-qualification/socket/q-" + nonce + "/r.sock",
  DACS_QUALIFICATION_RECORDER_FAILURE: base + "-recorder-failure" };
const sudo = { SUDO_COMMAND: "runner", SUDO_USER: "observer", SUDO_UID: "41", SUDO_GID: "42" };
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const prepare = ["prepare", selected.HOME, selected.TMPDIR];
const args = ["--test", "--test-concurrency=1", "--test-reporter=/sdk/scripts/qualification-test-reporter.mjs",
  "--test-reporter-destination=stdout", "/sdk/test/check.mjs"];
const run = ["run", encode(selected), "/usr/bin/node", ...args];
const refusal = reason => ({ code: "child_refused", reason });

test("the child shim keeps selected names and the four switch names only", async t => {
  const { childEnvironment, accountUidFromPasswd, childMainForTests } = await import("../../deploy/qualification-child.mjs");
  const account = "dacs-test", row = "dacs-test:x:4242:42::/home/test:/bin/false";
  assert.equal(accountUidFromPasswd(Buffer.from("other:x:1:1::/:/bin/sh\n" + row + "\n"), account), 4242);
  for (const bad of ["", row.replace(account, account + "er"), row + "\n" + row, row.slice(0, row.lastIndexOf(":")),
    ...["abc", "042", "0", "4294967295"].map(uid => row.replace("4242", uid)),
    Buffer.concat([Buffer.from(row + "\n"), Buffer.from([255])]), (row + "\n").padEnd(1024 * 1024 + 1)]) {
    assert.throws(() => accountUidFromPasswd(Buffer.from(bad), account), refusal("account-unresolved"));
  }
  const ambient = { ...sudo, USER: "user", LOGNAME: "login", SHELL: "shell", MAIL: "mail", NODE_PATH: "/other", npm_config_userconfig: "ignore" };
  for (const payload of [selected, plugin]) {
    for (const name of ["", "LANG", "LC_ALL", "TZ"]) {
      const expected = { ...payload };
      delete expected[name];
      assert.deepEqual(childEnvironment(encode(expected), ambient), { ...expected, ...sudo });
    }
  }
  for (const name of Object.keys(sudo)) {
    assert.throws(() => childEnvironment(encode(selected), { ...sudo, [name]: "" }), refusal("sudo-environment"));
    const previous = process.env[name];
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
    process.env[name] = sudo[name];
  }

  const calls = [], made = [], removed = [], signals = [], lookups = [];
  const child = new EventEmitter();
  child.kill = signal => signals.push(signal);
  const metadata = { isDirectory: () => true, isSymbolicLink: () => false, uid: 4242, mode: 0o40711 };
  const lookup = (properties, existing) => path => {
    calls.push(path);
    if (path === root || path === existing) return { ...metadata, ...properties };
    throw Object.assign(new Error("absent"), { code: "ENOENT" });
  };
  const accounts = { "dacs-test": 4242 };
  const ports = { geteuid: () => 4242, resolveAccountUid(name) { lookups.push(name); return accounts[name]; },
    lstat: lookup(), mkdirSync: (path, options) => made.push([path, options]), rmdirSync: path => removed.push(path),
    spawn(command, argv, options) { calls.push({ command, argv, options }); return child; } };
  const invoke = (argv, overrides) => childMainForTests(argv, { ...ports, ...overrides });
  const denied = async (argv, reason, overrides) => {
    calls.length = made.length = 0;
    await assert.rejects(invoke(argv, overrides), refusal(reason));
    assert.deepEqual(made, []);
    if (!reason.startsWith("child-")) assert.deepEqual(calls, []);
    assert.ok(calls.every(call => typeof call === "string"));
  };
  assert.equal(await invoke(prepare), 0);
  assert.deepEqual(lookups, [account]);
  assert.deepEqual(calls, [root, selected.HOME, selected.TMPDIR]);
  assert.deepEqual(made, prepare.slice(1).map(path => [path, { mode: 0o700 }]));
  for (const argv of [run, prepare]) {
    await denied(argv, "wrong-account", { geteuid: () => 4243 });
    await denied(argv, "account-unresolved", { resolveAccountUid: () => undefined });
  }
  for (const change of [{ uid: 4243 }, { isDirectory: () => false }, { isSymbolicLink: () => true }, { mode: 0o720 }, { mode: 0o702 }])
    await denied(prepare, "child-root-unsafe", { lstat: lookup(change) });
  for (const path of prepare.slice(1)) await denied(prepare, "child-path-exists", { lstat: lookup({}, path) });
  await denied(prepare, "child-root-unsafe", { lstat() { throw new Error("unreadable"); } });
  for (const argv of [["other"], prepare.slice(0, 2), [...prepare, "extra"], ["prepare", "home", "tmp"],
    ["prepare", selected.HOME, selected.HOME], ["prepare", selected.HOME, selected.TMPDIR.replace(nonce, "b".repeat(32))],
    ["prepare", base + "/../home", selected.TMPDIR], run.slice(0, -1), [...run, "--filter"],
    ["run", run[1], "node", ...args], run.map(arg => arg === "--test" ? "--eval" : arg)]) await denied(argv, "usage");
  const changes = [{ PATH: "/bin" }, { HOME: undefined }, { TMPDIR: "/tmp" }, { LANG: "x".repeat(65) }, { TZ: "a b" },
    { USER: "test" }, { NODE_OPTIONS: "--import=other" }, { ...plugin, NODE_OPTIONS: "--import=file:///other" },
    { ...plugin, DACS_QUALIFICATION_RESOLUTION_SOCKET: "/tmp/r.sock" }, { ...plugin, DACS_QUALIFICATION_RECORDER_FAILURE: "/tmp/f" }];
  for (const payload of [...changes.map(change => encode({ ...selected, ...change })), encode(null), encode([]), "bad!",
    run[1] + "=", Buffer.alloc(8193).toString("base64url"), Buffer.from([255]).toString("base64url")])
    await denied(["run", payload, ...run.slice(2)], "payload-invalid");
  await assert.rejects(invoke(prepare, { mkdirSync(path) {
    if (path === selected.TMPDIR) throw new Error("full");
    made.push(path);
  } }), refusal("create-failed"));
  assert.deepEqual(made, [selected.HOME]);
  assert.deepEqual(removed, [selected.HOME]);

  calls.length = lookups.length = 0;
  const before = process.listenerCount("SIGTERM");
  const pending = invoke(run);
  assert.deepEqual(lookups, [account]);
  assert.equal(calls.length, 1);
  const [{ command, argv, options }] = calls;
  assert.equal(command, run[2]);
  assert.deepEqual(argv, args);
  assert.deepEqual(options.env, { ...selected, ...sudo });
  assert.equal(options.stdio, "inherit");
  assert.ok(!options.shell && !options.detached);
  process.emit("SIGTERM");
  assert.deepEqual(signals, ["SIGTERM"]);
  child.emit("exit", 7, null);
  assert.equal(await pending, 7);
  assert.equal(process.listenerCount("SIGTERM"), before);
  const terminated = invoke(["run", encode(plugin), ...run.slice(2)]);
  child.emit("exit", null, "SIGTERM");
  assert.equal(await terminated, "SIGTERM");
  const failed = invoke(run);
  child.emit("error", new Error("could not start"));
  assert.equal(await failed, 1);
});
