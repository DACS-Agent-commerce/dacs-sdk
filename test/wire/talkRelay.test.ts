import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkRelay, installedRelays, parseRelay, TP1_APPROVED_IDENTITY_RECORD } from "../../src/wire/index.js";
import type { InstalledRelay, Relay, RelayConfig, RelayResponse } from "../../src/wire/index.js";
import type { RigProfile } from "../../src/internal/rig-context.js";

const relay: Relay = { origin: "wss://talk.example.invalid:8443", nodeKey: "ab".repeat(32), l2psUid: "dacs-p2-testnet" };
const pin = { chainIdentity: "cd".repeat(32), chainId: 12345, relay };
const rpcUrl = "https://chain.example.invalid/";
const signal = new AbortController().signal;
const encoder = new TextEncoder();
const encode = (answer: unknown) => encoder.encode(JSON.stringify(answer));
const reply = (response: unknown) => encode({ result: 200, response });

function stream(...chunks: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({ start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk);
    controller.close();
  } });
}

function response(bytes: Uint8Array, contentLength: string | null = null, status = 200): RelayResponse {
  return { status, contentLength, body: stream(bytes) };
}

function fork(currentHeight: number, activationHeight: number | null) {
  return { currentHeight, activationHeight, activated: activationHeight !== null && currentHeight >= activationHeight };
}

function network(height = 10, gate: number | null = null, settlement: number | null = null) {
  return { chainId: pin.chainId, forks: { l2psGate: fork(height, gate), l2psSettlement: fork(height, settlement) } };
}

function host() {
  const clock = { now: 1000 };
  const answers: unknown[] = [network(), null, "0"];
  const reads = vi.fn<RelayConfig["read"]>(async body => {
    const message = JSON.parse(body).params[0].message;
    return response(reply(answers[["getNetworkInfo", "getValidatorInfo", "getStakedAmount"].indexOf(message)]));
  });
  const config: RelayConfig = { relay, chainIdentity: pin.chainIdentity, rpcUrl, read: reads, now: () => clock.now, until: null };
  return { config, clock, answers, reads };
}

// Substitute the private build table at module initialization only.
async function fixture(rows: InstalledRelay[] = [pin], useRig = true) {
  vi.resetModules();
  const context = await import("../../src/internal/rig-context.js");
  const rig = { chain: { genesisHash: pin.chainIdentity }, signatureChainId: pin.chainId,
    rpcOrigins: [rpcUrl.slice(0, -1), "https://second.invalid", "https://talk.example.invalid:1234"] };
  vi.spyOn(context, "activeRig").mockReturnValue(useRig ? rig as RigProfile : undefined);
  await import("../../src/wire/profile.js");
  const freeze = await import("../../src/internal/deepFreeze.js");
  const provision = vi.spyOn(freeze, "deepFreeze").mockReturnValueOnce(freeze.deepFreeze(rows));
  const api = await import("../../src/wire/talkRelay.js");
  provision.mockRestore();
  return { ...host(), ...api, rig };
}

const dials = vi.fn();
beforeEach(() => {
  dials.mockClear();
  vi.stubGlobal("WebSocket", dials);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("Pins require an installed, matching relay and canonical DNS origin", async () => {
  const { config, reads } = host();
  expect(installedRelays).toEqual([]);
  expect(Object.isFrozen(installedRelays)).toBe(true);
  expect(await checkRelay(config, signal)).toMatchObject({ status: "unconfigured", reason: "relay" });
  const copied = parseRelay(relay);
  expect(copied).toEqual(relay);
  expect(copied).not.toBe(relay);
  expect(Object.isFrozen(copied)).toBe(true);
  const getter = vi.fn(() => relay.origin);
  for (const bad of [null, [], {}, Object.create(relay), Object.assign(Object.create({ x: 1 }), relay),
    Object.defineProperty({ ...relay }, "origin", { get: getter }), { ...relay, x: 1 }, { ...relay, [Symbol()]: 1 },
    { ...relay, nodeKey: "0x" + relay.nodeKey }, { ...relay, nodeKey: relay.nodeKey.toUpperCase() },
    { ...relay, l2psUid: "" }]) expect(parseRelay(bad)).toBeNull();
  expect(getter).not.toHaveBeenCalled();
  for (const name of ["A", "127.0.0.1", "[::1]", "0x7f000001", "-a", "a-", "a..b", "a.", "a/b", "a/",
    "a?b", "a#b", "a@b", "a%20b", " a", "a:443", "a:0", "a:01", "a:65536", "a".repeat(64),
    "a.".repeat(126) + "ab"]) expect(parseRelay({ ...relay, origin: "wss://" + name })).toBeNull();
  expect(parseRelay({ ...relay, origin: "wss://a-b.invalid:65535" })).not.toBeNull();
  expect(parseRelay({ ...relay, origin: "https://a" })).toBeNull();
  const standIn = await fixture();
  for (const change of [{ origin: "wss://other.invalid" }, { nodeKey: "12".repeat(32) }, { l2psUid: "other" }]) {
    expect(await standIn.checkRelay({ ...config, relay: { ...relay, ...change } as Relay }, signal))
      .toMatchObject({ status: "blocked", reason: "relay" });
  }
  expect((await standIn.checkRelay({ ...config, chainIdentity: "ef".repeat(32) }, signal)).reason).toBe("relay");
  standIn.rig.signatureChainId++;
  expect((await standIn.checkRelay(config, signal)).reason).toBe("relay");
  for (const rows of [[pin, pin], [{ ...pin, chainId: -1 }]]) {
    expect((await (await fixture(rows)).checkRelay(config, signal)).reason).toBe("relay");
  }
  expect(reads).not.toHaveBeenCalled();
  expect(dials).not.toHaveBeenCalled();
});

it("Pins require the approved chain identity when no rig is selected", async () => {
  const { chainIdentity } = TP1_APPROVED_IDENTITY_RECORD;
  const approved = await fixture([{ ...pin, chainIdentity }], false);
  expect((await approved.checkRelay({ ...approved.config, chainIdentity }, signal)).status).toBe("ready");
  expect(approved.reads).toHaveBeenCalledTimes(3);
  const other = await fixture([pin], false);
  expect((await other.checkRelay(other.config, signal)).reason).toBe("relay");
  expect(other.reads).not.toHaveBeenCalled();
});

it("Matrix reports both switches and gives known participation priority over unreadable replies", async () => {
  const site = await fixture();
  let height = 10;
  for (const gate of [true, false]) for (const settlement of [true, false]) {
    for (const validator of [null, {}, undefined]) for (const stake of ["0", "1", undefined, "00", "01", 0, " 0", "-1"]) {
      height++;
      const { answers, reads, config } = host();
      answers.splice(0, 3, network(height, gate ? height : height + 1, settlement ? height - 1 : null), validator, stake);
      const entry = validator !== undefined && validator !== null;
      const blocked = gate || entry || stake === "1";
      const ready = !gate && validator === null && stake === "0";
      const report = await site.checkRelay(config, signal);
      expect(report).toEqual({ ...relay, chainId: pin.chainId, height, checkedAt: 1000, gate, settlement,
        validator: gate || validator === undefined ? null : entry, stake: !gate && (stake === "0" || stake === "1") ? stake : null,
        status: blocked ? "blocked" : ready ? "ready" : "unknown", reason: blocked ? "relay" : ready ? null : "unknown" });
      expect(Object.isFrozen(report)).toBe(true);
      expect(reads).toHaveBeenCalledTimes(gate ? 1 : 3);
    }
  }
  for (const bad of [response(reply("0"), null, 503), response(reply(0))]) {
    const { reads, config } = host();
    reads.mockResolvedValueOnce(response(reply(network(++height)))).mockResolvedValueOnce(response(reply({})))
      .mockResolvedValueOnce(bad);
    expect((await site.checkRelay(config, signal)).status).toBe("blocked");
    expect(reads).toHaveBeenCalledTimes(3);
  }
  for (const bad of [response(reply(null), null, 503), response(reply(0))]) {
    const { reads, config } = host();
    reads.mockResolvedValueOnce(response(reply(network(++height)))).mockResolvedValueOnce(bad)
      .mockResolvedValueOnce(response(reply("9")));
    expect((await site.checkRelay(config, signal)).status).toBe("blocked");
    expect(reads).toHaveBeenCalledTimes(3);
  }
  expect(dials).not.toHaveBeenCalled();
});

it("Envelope binds three keyless POSTs and admits bounded, exact responses", async () => {
  const site = await fixture();
  for (const root of ["/proxy", rpcUrl + "path", "https://talk.example.invalid:1234/"]) {
    expect((await site.checkRelay({ ...site.config, rpcUrl: root }, signal)).reason).toBe("relay");
  }
  expect(site.reads).not.toHaveBeenCalled();
  for (const destination of [rpcUrl, rpcUrl, "/proxy"]) {
    const { config, reads } = host();
    const posts: string[] = [];
    config.read = async (body, cancel) => {
      posts.push(destination);
      const upstream = await reads(body, cancel);
      return { status: upstream.status, contentLength: upstream.contentLength, body: upstream.body };
    };
    expect((await site.checkRelay(config, signal)).status).toBe("ready");
    expect(posts).toEqual([destination, destination, destination]);
    expect(reads.mock.calls.map(([body]) => JSON.parse(body))).toEqual(
      ["getNetworkInfo", "getValidatorInfo", "getStakedAmount"].map((message, i) => ({ method: "nodeCall", params: [
        { type: "nodeCall", message, sender: null, receiver: null, timestamp: null, data: i ? { address: relay.nodeKey } : {}, extra: "" },
      ] })));
  }
  const main = network();
  const ok = { result: 200, response: main };
  const bad = [
    response(reply(main), null, 503), response(reply(main), " 99"), response(new Uint8Array([0xff])),
    response(encoder.encode('{"result":200,"result":200,"response":' + JSON.stringify(main) + '}')),
    response(encoder.encode(JSON.stringify(ok) + "{}")),
    ...[{ ...ok, result: 503 }, { ...ok, result: "200" }, { ...ok, error: null }, { ...ok, other: 1 },
      { ...ok, extra: 0 }, { ...ok, require_reply: true }, { result: 200 }, main,
      { ...ok, response: { ...main, error: null } }, { ...ok, response: { ...main, chainId: "12345" } },
      ...[{}, { l2psGate: fork(10, null) }, { ...main.forks, l2psGate: fork(11, null) },
        { ...main.forks, l2psGate: { ...fork(10, 10), activated: false } },
        { ...main.forks, l2psSettlement: fork(10, -1) }].map(forks => ({ ...ok, response: { ...main, forks } })),
    ].map(answer => response(encode(answer))),
  ];
  for (const result of bad) {
    const { config, reads } = host();
    reads.mockResolvedValueOnce(result);
    expect(await site.checkRelay(config, signal)).toMatchObject({ status: "unknown", reason: "unknown" });
    expect(reads).toHaveBeenCalledTimes(1);
  }
  for (const result of [response(reply(null), null, 503), response(encode({ result: 503, response: null }))]) {
    const { config, reads } = host();
    reads.mockResolvedValueOnce(response(reply(main))).mockResolvedValueOnce(result);
    expect((await site.checkRelay(config, signal)).status).toBe("unknown");
  }
  const wrong = host();
  wrong.answers[0] = { chainId: 1 };
  expect(await site.checkRelay(wrong.config, signal)).toMatchObject({ status: "blocked", reason: "relay", chainId: 1 });
  expect(wrong.reads).toHaveBeenCalledTimes(1);
  const limit = 1_048_576;
  const start = encode({ ...ok, extra: "", require_reply: false });
  const rest = new Uint8Array(limit - start.length).fill(32);
  for (const length of [null, String(limit)]) for (const excess of [0, 1]) {
    const { config, reads } = host();
    reads.mockResolvedValueOnce({ status: 200, contentLength: length, body: stream(start, rest, new Uint8Array(excess)) });
    expect((await site.checkRelay(config, signal)).reason).toBe(excess ? "size" : null);
  }
  const oversize = response(reply(main), String(limit + 1));
  const opened = vi.spyOn(oversize.body, "getReader");
  site.reads.mockResolvedValueOnce(oversize);
  expect((await site.checkRelay(site.config, signal)).reason).toBe("size");
  expect(opened).not.toHaveBeenCalled();
  for (const depth of [14, 15]) {
    const { config, reads } = host();
    const nested = JSON.parse("[".repeat(depth) + "]".repeat(depth));
    reads.mockResolvedValueOnce(response(reply({ ...main, nested })));
    expect((await site.checkRelay(config, signal)).reason).toBe(depth === 14 ? null : "size");
  }
});

it("Envelope counts nesting outside strings and requires decimal length text or null", async () => {
  const site = await fixture();
  const bytes = reply({ ...network(), text: '[{"' + "[{".repeat(16) + "}]" });
  for (const length of [null, String(bytes.length)]) {
    site.reads.mockResolvedValueOnce(response(bytes, length));
    expect((await site.checkRelay(site.config, signal)).status).toBe("ready");
  }
  for (const length of ["", "abc", undefined]) {
    const result = response(bytes, length);
    if (length === undefined) Reflect.deleteProperty(result, "contentLength");
    const opened = vi.spyOn(result.body, "getReader");
    site.reads.mockResolvedValueOnce(result);
    expect((await site.checkRelay(site.config, signal)).reason).toBe("unknown");
    expect(opened).not.toHaveBeenCalled();
  }
});

it("Clock records time only for accepted installations", async () => {
  const site = await fixture();
  const other = { ...site.config, relay: { ...relay, origin: "wss://other.invalid" }, now: () => 90_000 };
  expect((await site.checkRelay(other, signal)).reason).toBe("relay");
  expect(site.reads).not.toHaveBeenCalled();
  const moving = host();
  moving.reads.mockImplementationOnce(async () => {
    moving.config.rpcUrl = "https://second.invalid/";
    moving.clock.now = 90_000;
    return response(reply(network()));
  });
  expect((await site.checkRelay(moving.config, signal)).reason).toBe("relay");
  expect((await site.checkRelay(site.config, signal)).status).toBe("ready");
  site.clock.now--;
  expect((await site.checkRelay(site.config, signal)).reason).toBe("clock");
  expect(site.reads).toHaveBeenCalledTimes(3);
});

it("Clock includes the last configured millisecond and refuses later checks before reading", async () => {
  vi.useFakeTimers();
  const site = await fixture();
  site.config.until = site.clock.now;
  expect((await site.checkRelay(site.config, signal)).status).toBe("ready");
  site.clock.now++;
  expect(await site.checkRelay(site.config, signal)).toMatchObject({ status: "unknown", reason: "expired" });
  expect(site.reads).toHaveBeenCalledTimes(3);
});

it("Clock orders simultaneous checks by admission through the last read", async () => {
  const site = await fixture();
  const started = deferred<void>();
  const last = deferred<RelayResponse>();
  site.reads.mockResolvedValueOnce(response(reply(network(11)))).mockResolvedValueOnce(response(reply(null)))
    .mockImplementationOnce(() => { started.resolve(); return last.promise; });
  const first = site.checkRelay(site.config, signal);
  await started.promise;
  const digest = vi.spyOn(crypto.subtle, "digest");
  const second = site.checkRelay(site.config, signal);
  await Promise.resolve();
  const overlapping = digest.mock.calls.length;
  last.resolve(response(reply("0")));
  expect(overlapping).toBe(0);
  expect((await first).status).toBe("ready");
  expect((await second).reason).toBe("unknown");
  expect(site.reads).toHaveBeenCalledTimes(4);
});

it("Clock remembers the highest coherent tip, read limits and the first read time", async () => {
  const site = await fixture();
  const { config, clock, reads, checkRelay: check } = site;
  reads.mockImplementationOnce(async () => { clock.now += 9000; return response(reply(network())); });
  expect(await check(config, signal)).toMatchObject({ status: "ready", checkedAt: 1000 });
  for (const [time, height, reason] of [[60999, 10, null], [61000, 10, "unknown"], [61001, 10, "unknown"],
    [61001, 11, null], [61001, 10, "unknown"]] as const) {
    clock.now = time;
    const job = host();
    job.answers[0] = network(height);
    expect((await check({ ...config, read: job.reads }, signal)).reason).toBe(reason);
  }
  for (const [answer, reason] of [[network(11, 12), "unknown"], [network(12, 12), "relay"], [network(11), "unknown"]] as const) {
    reads.mockResolvedValueOnce(response(reply(answer)));
    expect((await check(config, signal)).reason).toBe(reason);
  }
  clock.now = 61000;
  expect((await check(config, signal)).reason).toBe("clock");
  for (const n of [-1, 61000.5, NaN, Number.MAX_SAFE_INTEGER]) {
    clock.now = n;
    expect((await check(config, signal)).reason).toBe("unknown");
  }
  clock.now = 70000;
  for (let slow = 0; slow < 3; slow++) {
    const job = host();
    const answers = [network(13), null, "0"];
    job.reads.mockImplementation(async () => {
      if (job.reads.mock.calls.length - 1 === slow) clock.now += 10_000;
      return response(reply(answers.shift()));
    });
    expect((await check({ ...config, read: job.reads }, signal)).reason).toBe("unknown");
  }
  vi.useFakeTimers();
  let started!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  let stopped = false;
  reads.mockImplementationOnce(async (_body, abort) => {
    abort.addEventListener("abort", () => { stopped = true; });
    started();
    return new Promise<RelayResponse>(() => {});
  });
  const checking = check(config, signal);
  await pending;
  await vi.advanceTimersByTimeAsync(10_000);
  expect((await checking).reason).toBe("unknown");
  expect(stopped).toBe(true);
});

it("Runtime checks complete versions and exercises each required primitive before reading", async () => {
  const site = await fixture();
  const descriptor = Object.getOwnPropertyDescriptor(process.versions, "node")!;
  try {
    for (const [version, supported] of [["22.22.1", false], ["22.22.2", true], ["23.0.0", false],
      ["24.14.9", false], ["24.15.0", true], ["25.0.0", true]] as const) {
      Object.defineProperty(process.versions, "node", { value: version, configurable: true });
      const { config, reads } = host();
      expect((await site.checkRelay(config, signal)).reason).toBe(supported ? null : "runtime");
      expect(reads).toHaveBeenCalledTimes(supported ? 3 : 0);
    }
  } finally {
    Object.defineProperty(process.versions, "node", descriptor);
  }
  for (const primitive of ["WebSocket", "getRandomValues", "digest", "verify", "generateKey", "deriveBits", "deriveKey", "encrypt", "decrypt"]) {
    const original = crypto;
    const subtle = new Proxy(original.subtle, { get(target, name) {
      if (name === primitive) return undefined;
      return Reflect.get(target, name, target).bind(target);
    } });
    vi.stubGlobal("crypto", { subtle, getRandomValues: primitive === "getRandomValues" ? undefined : original.getRandomValues.bind(original) });
    vi.stubGlobal("WebSocket", primitive === "WebSocket" ? undefined : dials);
    expect((await site.checkRelay(site.config, signal)).reason).toBe("runtime");
    vi.unstubAllGlobals();
  }
  expect(site.reads).not.toHaveBeenCalled();
});

const session = "23".repeat(32);

function hello(challenge: string) {
  return { type: "hello", timestamp: 1000, payload: { session, proofDomain: "l2ps-im:v2", nodeKey: relay.nodeKey,
    signature: { type: "ed25519", data: challenge + "01".repeat(48) } } };
}

class Socket extends EventTarget {
  readyState = 0;
  close = vi.fn(() => { this.readyState = 3; });
  constructor(public url: string) { super(); }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  message(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  greet() {
    this.open();
    this.message(JSON.stringify(hello(this.url.split("=")[1]!)));
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function transport() {
  const sockets: Socket[] = [];
  const control = {
    dial: (socket: Socket) => socket.greet(),
    verify: async (signature: string, text: string) =>
      signature === signature.slice(0, 32) + "01".repeat(48) &&
      text === ["l2ps-im:v2", "hello", relay.nodeKey, session, signature.slice(0, 32)].join(":"),
  };
  vi.stubGlobal("WebSocket", class extends Socket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
      queueMicrotask(() => control.dial(this));
    }
  });
  const random = crypto.getRandomValues.bind(crypto);
  let draw = 0;
  vi.spyOn(crypto, "getRandomValues").mockImplementation(array => {
    if (array instanceof Uint8Array && array.length === 16) array.fill(++draw);
    else random(array);
    return array;
  });
  const verify = crypto.subtle.verify.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "verify").mockImplementation(async (algorithm, key, signature, data) => {
    if (!data.byteLength) return verify(algorithm, key, signature, data);
    if (algorithm !== "Ed25519" || !(signature instanceof Uint8Array) || !(data instanceof Uint8Array)) return false;
    return control.verify(Buffer.from(signature).toString("hex"), new TextDecoder().decode(data));
  });
  return { sockets, control };
}

type Site = Awaited<ReturnType<typeof fixture>>;

async function connect(site: Site, lifetime = signal) {
  const result = await site.connectRelay(site.config, lifetime);
  if (!result.ok) throw new Error(result.code);
  return result.value;
}

it("Proof checks the first text frame against each fresh challenge in Node and a page", async () => {
  const { sockets, control } = transport();
  const site = await fixture();
  const { config, connectRelay: open } = site;
  const reports = vi.fn();
  const denied = await open({ ...config, relay: { ...relay, origin: "wss://other.invalid" } }, signal, reports);
  expect(denied).toEqual({ ok: false, code: "relay" });
  expect(sockets).toHaveLength(0);
  expect(Object.isFrozen(reports.mock.calls[0]![0])).toBe(true);
  const descriptor = Object.getOwnPropertyDescriptor(process.versions, "node")!;
  try {
    for (const i of [1, 2]) {
      if (i === 2) Object.defineProperty(process.versions, "node", { value: undefined, configurable: true });
      const connection = await connect(site);
      const socket = sockets[i - 1]!;
      expect(socket.url).toBe(relay.origin + "/?hello=" + ("0" + i).repeat(16));
      expect(connection.socket).toBe(socket);
      expect(connection.session).toBe(session);
      connection.close();
      connection.close();
      expect(socket.close).toHaveBeenCalledTimes(1);
    }
  } finally {
    Object.defineProperty(process.versions, "node", descriptor);
  }
  for (const change of [
    { nodeKey: "11".repeat(32) }, { session: "42".repeat(32) }, { session: "a" }, { proofDomain: "other" },
    { signature: { type: "ed25519", data: "ff".repeat(64) } }, { signature: undefined }, { extra: null },
    { signature: { type: "ed25519", data: "01".repeat(64) } },
  ]) {
    control.dial = socket => {
      socket.open();
      const frame = hello(socket.url.split("=")[1]!);
      socket.message(JSON.stringify({ ...frame, payload: { ...frame.payload, ...change } }));
    };
    expect(await open(config, signal)).toEqual({ ok: false, code: "hello" });
    expect(sockets.at(-1)!.close).toHaveBeenCalledTimes(1);
  }
  const frame = hello("01".repeat(16));
  for (const data of [new Uint8Array(), JSON.stringify({ ...frame, timestamp: -1 }), JSON.stringify({ ...frame, requestId: "x" }),
    '{"type":"hello","type":"hello"}', "{}", JSON.stringify(frame), "x".repeat(1_048_577), "[".repeat(17)]) {
    control.dial = socket => { socket.open(); socket.message(data); };
    const size = data.length > 1_048_576 || data === "[".repeat(17);
    expect(await open(config, signal)).toEqual({ ok: false, code: size ? "size" : "hello" });
    expect(sockets.at(-1)!.close).toHaveBeenCalledTimes(1);
  }
  control.dial = socket => { socket.url = "wss://other.invalid"; socket.greet(); };
  expect(await open(config, signal)).toEqual({ ok: false, code: "offline" });
  expect(sockets.at(-1)!.close).toHaveBeenCalledTimes(1);
});

it("Proof verifies the signed hello under the pinned Ed25519 key and checks the encoding first", async () => {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  const other = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  const nodeKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
  const pinned = { ...relay, nodeKey };
  const site = await fixture([{ ...pin, relay: pinned }]);
  const verify = vi.spyOn(crypto.subtle, "verify");
  for (const mode of ["valid", "other key", "changed byte", "noncanonical"]) {
    const dial = deferred<Socket>();
    vi.stubGlobal("WebSocket", class extends Socket {
      constructor(url: string) { super(url); dial.resolve(this); }
    });
    const opening = site.connectRelay({ ...site.config, relay: pinned }, signal);
    const socket = await dial.promise;
    socket.open();
    const challenge = new URL(socket.url).searchParams.get("hello")!;
    const message = encoder.encode(["l2ps-im:v2", "hello", nodeKey, session, challenge].join(":"));
    const signer = mode === "other key" ? other : pair;
    const proof = Buffer.from(await crypto.subtle.sign("Ed25519", signer.privateKey, message));
    if (mode === "changed byte") proof[0] = proof[0]! ^ 1;
    if (mode === "noncanonical") proof.fill(0xff, 32);
    const frame = hello(challenge);
    frame.payload.nodeKey = nodeKey;
    frame.payload.signature.data = proof.toString("hex");
    verify.mockClear();
    socket.message(JSON.stringify(frame));
    const result = await opening;
    expect(verify, mode).toHaveBeenCalledTimes(mode === "noncanonical" ? 0 : 1);
    if (mode === "valid") {
      if (!result.ok) throw new Error(result.code);
      expect(result.value.socket).toBe(socket);
      expect(result.value.session).toBe(session);
      result.value.close();
    } else expect(result, mode).toEqual({ ok: false, code: "hello" });
    expect(socket.close).toHaveBeenCalledTimes(1);
  }
});

it("Proof requires open before the first frame and a live socket through the handshake", async () => {
  const { control, sockets } = transport();
  const site = await fixture();
  for (const event of ["early", "close", "error"]) {
    control.dial = socket => {
      if (event === "early") socket.readyState = 1;
      else {
        socket.open();
        socket.dispatchEvent(new Event(event));
      }
      socket.message(JSON.stringify(hello(socket.url.split("=")[1]!)));
    };
    expect(await site.connectRelay(site.config, signal)).toEqual({ ok: false, code: event === "early" ? "hello" : "offline" });
    expect(sockets.at(-1)!.close).toHaveBeenCalledTimes(1);
  }
});

it("Budget ends each dial and hello at ten seconds or the remaining total", async () => {
  vi.useFakeTimers();
  const { control, sockets } = transport();
  const site = await fixture();
  for (const opened of [false, true]) {
    const started = deferred<void>();
    control.dial = socket => {
      if (opened) socket.open();
      started.resolve();
    };
    const opening = site.connectRelay(site.config, signal);
    await started.promise;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await opening).toEqual({ ok: false, code: opened ? "hello" : "offline" });
    expect(sockets.at(-1)!.close).toHaveBeenCalledTimes(1);
  }
  for (const elapsed of [5999, 6000]) {
    const answers = [network(elapsed), null, "0"];
    site.reads.mockImplementation(async () => { site.clock.now += 8000; return response(reply(answers.shift())); });
    control.dial = socket => { site.clock.now += elapsed; socket.greet(); };
    const result = await site.connectRelay(site.config, signal);
    expect(result.ok).toBe(elapsed === 5999);
    if (result.ok) result.value.close();
    else expect(result.code).toBe("hello");
  }
});

it("Interruption discards pending reads, bodies and proofs across reconnects", async () => {
  const { sockets, control } = transport();
  const site = await fixture();
  for (const body of [false, true]) for (let index = 0; index < 3; index++) {
    const started = deferred<void>();
    const late = deferred<RelayResponse>();
    const cancelled = vi.fn();
    const abort = new AbortController();
    const job = host();
    for (let i = 0; i < index; i++) job.reads.mockResolvedValueOnce(response(reply(job.answers[i])));
    job.reads.mockImplementationOnce(async (_text, stopped) => {
      if (body) return { status: 200, contentLength: null, body: new ReadableStream({
        pull() { started.resolve(); }, cancel: cancelled,
      }, { highWaterMark: 0 }) };
      stopped.addEventListener("abort", cancelled);
      started.resolve();
      return late.promise;
    });
    const opening = site.connectRelay(job.config, abort.signal);
    await started.promise;
    abort.abort();
    expect(await opening).toEqual({ ok: false, code: "cancelled" });
    expect(cancelled).toHaveBeenCalledTimes(1);
    const next = await connect(site);
    late.resolve(response(reply(job.answers[index])));
    next.close();
    expect(job.reads).toHaveBeenCalledTimes(index + 1);
  }
  expect(sockets).toHaveLength(6);
  const prior = new AbortController();
  expect(await site.connectRelay(site.config, prior.signal, () => prior.abort())).toEqual({ ok: false, code: "cancelled" });
  expect(sockets).toHaveLength(6);
  for (const opened of [false, true]) {
    const during = new AbortController();
    control.dial = socket => {
      if (opened) socket.open();
      during.abort();
    };
    expect(await site.connectRelay(site.config, during.signal)).toEqual({ ok: false, code: "cancelled" });
    expect(sockets.at(-1)!.close).toHaveBeenCalledTimes(1);
  }
  control.dial = socket => socket.greet();
  const late = deferred<boolean>();
  const started = deferred<void>();
  const abort = new AbortController();
  const verify = control.verify;
  control.verify = () => { started.resolve(); return late.promise; };
  const old = site.connectRelay(site.config, abort.signal);
  await started.promise;
  abort.abort();
  expect(await old).toEqual({ ok: false, code: "cancelled" });
  const stale = sockets.at(-1)!;
  control.verify = verify;
  const next = await connect(site);
  late.resolve(true);
  stale.greet();
  stale.dispatchEvent(new Event("error"));
  expect(stale.close).toHaveBeenCalledTimes(1);
  expect(sockets.at(-1)!.close).not.toHaveBeenCalled();
  next.close();
});

function action(until = 100_000) {
  return { until, talkAllowed: vi.fn(() => true), run: vi.fn(() => "done") };
}

const lastReading = 301_000;
const steps = [1, 300_000];

async function expectClockRecovery(site: Site, sockets: Socket[], dialsBefore: number) {
  site.clock.now = lastReading - 1;
  expect(await site.connectRelay(site.config, signal)).toEqual({ ok: false, code: "clock" });
  expect(site.reads).toHaveBeenCalledTimes(3);
  expect(sockets).toHaveLength(dialsBefore);
  site.clock.now = lastReading;
  const next = await connect(site);
  expect(sockets).toHaveLength(dialsBefore + 1);
  expect(await next.guard(signal, action(lastReading))).toEqual({ ok: true, value: "done" });
  next.close();
}

it.each(steps)("Clock refuses a step back of %i ms before a check and closes the open socket", async step => {
  const { sockets } = transport();
  const site = await fixture();
  site.clock.now = lastReading;
  const connection = await connect(site);
  site.clock.now -= step;
  expect(await site.checkRelay(site.config, signal)).toMatchObject({ status: "unknown", reason: "clock", checkedAt: null });
  expect(sockets[0]!.close).toHaveBeenCalledTimes(1);
  await expectClockRecovery(site, sockets, 1);
  const frame = action(lastReading);
  expect(await connection.guard(signal, frame)).toEqual({ ok: false, code: "clock" });
  expect(frame.run).not.toHaveBeenCalled();
});

it.each(steps)("Clock refuses a step back of %i ms between the check and hello", async step => {
  const { sockets } = transport();
  const site = await fixture();
  site.clock.now = lastReading;
  const result = await site.connectRelay(site.config, signal, () => { site.clock.now -= step; });
  expect(result).toEqual({ ok: false, code: "clock" });
  await expectClockRecovery(site, sockets, 0);
});

it.each(steps)("Clock refuses a step back of %i ms on an open connection before sending", async step => {
  const { sockets } = transport();
  const site = await fixture();
  site.clock.now = lastReading;
  const connection = await connect(site);
  const frame = action(lastReading);
  site.clock.now -= step;
  expect(await connection.guard(signal, frame)).toEqual({ ok: false, code: "clock" });
  expect(frame.run).not.toHaveBeenCalled();
  expect(sockets[0]!.close).toHaveBeenCalledTimes(1);
  await expectClockRecovery(site, sockets, 1);
});

it("Cut checks permission, inclusive job ends and the live socket immediately before acting", async () => {
  const { sockets } = transport();
  const site = await fixture();
  const connection = await connect(site);
  const { guard } = connection;
  const lastSignature = 1000, lastArrival = 40_000;
  const sign = action(lastSignature);
  expect(await guard(signal, sign)).toEqual({ ok: true, value: "done" });
  site.clock.now++;
  expect(await guard(signal, sign)).toEqual({ ok: false, code: "expired" });
  expect(sign.run).toHaveBeenCalledTimes(1);
  const proposal = { type: "propose", generatedAt: lastSignature };
  const receive = action(lastArrival);
  receive.run.mockImplementation(() => {
    expect(proposal.generatedAt).toBeLessThanOrEqual(lastSignature);
    return proposal.type;
  });
  for (const time of [1001, lastArrival, lastArrival + 1]) {
    site.clock.now = time;
    expect((await guard(signal, receive)).ok).toBe(time <= lastArrival);
  }
  expect(receive.run).toHaveBeenCalledTimes(2);
  const revoked = action();
  revoked.talkAllowed.mockReturnValueOnce(true).mockReturnValue(false);
  expect(await guard(signal, revoked)).toEqual({ ok: false, code: "denied" });
  expect(revoked.run).not.toHaveBeenCalled();
  const uncertain = action();
  uncertain.talkAllowed.mockImplementation(() => { throw new Error(); });
  expect(await guard(signal, uncertain)).toEqual({ ok: false, code: "unknown" });
  expect(uncertain.run).not.toHaveBeenCalled();
  const abort = new AbortController();
  const cancelled = action();
  cancelled.talkAllowed.mockImplementationOnce(() => { abort.abort(); return true; });
  expect(await guard(abort.signal, cancelled)).toEqual({ ok: false, code: "cancelled" });
  const outer = action(), inner = action();
  const nested = deferred<void>();
  outer.run.mockImplementation(() => {
    void guard(signal, inner).then(() => nested.resolve());
    expect(inner.run).not.toHaveBeenCalled();
    return "done";
  });
  expect((await guard(signal, outer)).ok).toBe(true);
  await nested.promise;
  expect(inner.run).toHaveBeenCalledTimes(1);
  const send = action();
  send.talkAllowed.mockReturnValueOnce(true).mockImplementation(() => { sockets[0]!.readyState = 3; return true; });
  expect(await guard(signal, send)).toEqual({ ok: false, code: "offline" });
  expect(send.run).not.toHaveBeenCalled();
  expect(sockets[0]!.close).toHaveBeenCalledTimes(1);
  connection.close();
});

it("Refresh shares one chain check while cancellation, expiry and permission stay local", async () => {
  vi.useFakeTimers();
  const { sockets } = transport();
  const site = await fixture();
  const { clock, reads } = site;
  reads.mockImplementationOnce(async () => { clock.now += 5000; return response(reply(network())); });
  const { guard, close } = await connect(site);
  clock.now = 60999;
  expect((await guard(signal, action())).ok).toBe(true);
  expect(reads).toHaveBeenCalledTimes(3);
  clock.now++;
  const started = deferred<void>();
  const pending = deferred<RelayResponse>();
  reads.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
  const abort = new AbortController();
  const stopped = action(), late = action(clock.now), revoked = action(), other = action();
  const one = guard(abort.signal, stopped);
  const two = guard(signal, late);
  const three = guard(signal, revoked);
  const four = guard(signal, other);
  expect(other.run).not.toHaveBeenCalled();
  await started.promise;
  abort.abort();
  expect(await one).toEqual({ ok: false, code: "cancelled" });
  clock.now++;
  await vi.advanceTimersByTimeAsync(1);
  expect(await two).toEqual({ ok: false, code: "expired" });
  revoked.talkAllowed.mockReturnValue(false);
  pending.resolve(response(reply(network(11))));
  expect(await three).toEqual({ ok: false, code: "denied" });
  expect(await four).toEqual({ ok: true, value: "done" });
  for (const job of [stopped, late, revoked]) expect(job.run).not.toHaveBeenCalled();
  expect(other.run).toHaveBeenCalledTimes(1);
  expect(reads).toHaveBeenCalledTimes(6);
  expect(sockets[0]!.close).not.toHaveBeenCalled();
  clock.now += 60_000;
  site.answers[0] = network(11);
  const stalled = action(200_000);
  expect(await guard(signal, stalled)).toEqual({ ok: false, code: "unknown" });
  expect(stalled.run).not.toHaveBeenCalled();
  expect(sockets[0]!.close).toHaveBeenCalledTimes(1);
  close();
});

it("Clearance changes close the shared socket even when the waiting job cancels", async () => {
  const { sockets } = transport();
  for (const change of ["stake", "switch", "root", "pin", "clock", "loss", "conflict"]) {
    const site = await fixture();
    const { guard, close } = await connect(site);
    const socket = sockets.at(-1)!;
    const frame = action();
    const { clock, config, answers } = site;
    if (change === "stake") {
      const abort = new AbortController();
      const started = deferred<void>();
      const pending = deferred<RelayResponse>();
      const closed = deferred<void>();
      socket.close.mockImplementation(() => { closed.resolve(); });
      clock.now += 60_000;
      site.reads.mockResolvedValueOnce(response(reply(network(11)))).mockResolvedValueOnce(response(reply(null)))
        .mockImplementationOnce(() => { started.resolve(); return pending.promise; });
      const sending = guard(abort.signal, frame);
      await started.promise;
      abort.abort();
      expect(await sending).toEqual({ ok: false, code: "cancelled" });
      pending.resolve(response(reply("1")));
      await closed.promise;
    }
    if (change === "switch") { clock.now += 60_000; answers[0] = network(11, null, 11); }
    if (change === "root") config.rpcUrl = "https://second.invalid/";
    if (change === "pin") config.relay = { ...relay, nodeKey: "32".repeat(32) };
    if (change === "clock") clock.now--;
    if (change === "loss") socket.dispatchEvent(new Event("close"));
    if (change === "conflict") {
      answers[0] = network(10, 11);
      expect((await site.checkRelay(config, signal)).reason).toBe("unknown");
    }
    expect((await guard(signal, frame)).ok).toBe(false);
    expect(frame.run).not.toHaveBeenCalled();
    close();
    expect(socket.close).toHaveBeenCalledTimes(1);
    if (change === "stake") {
      expect((await site.connectRelay(config, signal))).toEqual({ ok: false, code: "unknown" });
      answers[0] = network(12);
      (await connect(site)).close();
      expect(site.reads).toHaveBeenCalledTimes(10);
    }
  }
});
