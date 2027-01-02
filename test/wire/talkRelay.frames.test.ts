import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RigProfile } from "../../src/internal/rig-context.js";
import type { connectRelay, RelayConfig, RelayConnection } from "../../src/wire/talkRelay.js";
import { createTalkFrames, type FrameJob } from "../../src/wire/talkFrames.js";
import type { Frame } from "../../src/wire/talkFrameReader.js";
import { stepText } from "../fixtures/talkWire/steps.mjs";

const { rules } = JSON.parse(stepText);
const decode = (text: string) => JSON.parse(Buffer.from(text, "base64url").toString());
const { challenge, hello } = rules.connections.seller;
const greeting = decode(hello);
const { nodeKey: ownName, session } = greeting.payload;
const nodeKey = ownName.slice(2);
const { messages: [row] } = decode(rules.history).payload;
const { to: account, from: peer, l2psUid, encrypted, messageHash } = row;
const outsider = decode(rules.connections.outsider.register).payload.publicKey;
const box = { encrypted, messageHash };
const push = decode(rules.offline);
const signature = "aa".repeat(64);
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const start = 100_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function jobFor(remote: string = peer) {
  const controller = new AbortController();
  let largest = 0;
  return {
    controller, peer: remote, jobId: "job-" + remote.slice(0, 4), signal: controller.signal, until: start + 300_000,
    now: () => largest = Math.max(largest, Date.now()),
    talkAllowed: vi.fn<FrameJob["talkAllowed"]>(() => true),
    current: vi.fn(() => true),
    reserve: vi.fn<FrameJob["reserve"]>(async () => true),
    sign: vi.fn<FrameJob["sign"]>(async () => () => signature),
    persist: vi.fn<FrameJob["persist"]>(async () => true),
    stage: vi.fn<FrameJob["stage"]>(async () => () => true),
    wake: vi.fn<FrameJob["wake"]>(),
  } satisfies FrameJob & { controller: AbortController };
}

function site() {
  const sent: Frame[] = [];
  const sockets: Socket[] = [];
  const connections: AbortSignal[] = [];
  const guards: AbortSignal[] = [];
  const onWrite: (frame: Frame, socket: Socket) => boolean = () => false;
  const inside: (signal: AbortSignal) => void = () => {};
  const refresh: (signal: AbortSignal) => Promise<boolean> = async () => true;
  const state = {
    height: 10, gate: false, settlement: false, chainId: 12345, hello: greeting, tick: true,
    onWrite, inside, refresh,
  };
  const config: RelayConfig = {
    relay: { origin: "wss://talk.example.invalid", nodeKey, l2psUid },
    chainIdentity: "cd".repeat(32), rpcUrl: "https://chain.example.invalid/", until: 1, now: Date.now,
    read: vi.fn(async body => {
      const fork = (active: boolean) => ({ currentHeight: state.height, activationHeight: active ? 1 : null, activated: active });
      const network = { chainId: state.chainId, forks: { l2psGate: fork(state.gate), l2psSettlement: fork(state.settlement) } };
      const method = JSON.parse(body).params[0].message;
      const response = method === "getNetworkInfo" ? network : undefined;
      const bytes = new TextEncoder().encode(JSON.stringify({ result: 200, response }));
      return { status: 200, contentLength: null, body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }) };
    }),
  };
  class Socket extends EventTarget {
    readyState = 1;
    constructor(readonly url = "") { super(); sockets.push(this); }
    message(frame: unknown) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
    }
    send(raw: string) {
      const frame: Frame = JSON.parse(raw);
      sent.push(frame);
      const { requestId, type, payload } = frame;
      if (state.onWrite(frame, this)) return;
      const timestamp = Date.now();
      if (type === "register") {
        if (state.tick) vi.setSystemTime(timestamp + 1);
        this.message({ type: "registered", timestamp, requestId, payload: { success: true, publicKey: account, l2psUid, onlinePeers: [] } });
      } else if (type === "history") {
        this.page(frame, [], false);
      } else {
        this.message({ type: "message_sent", requestId, timestamp, payload: { messageHash: payload.messageHash, l2psStatus: "submitted" } });
      }
    }
    page(frame: Frame, messages: unknown[], hasMore: boolean) {
      this.message({ type: "history_response", timestamp: Date.now(), requestId: frame.requestId, payload: { messages, hasMore } });
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
  }

  const connect: typeof connectRelay = vi.fn<typeof connectRelay>(async (shared, signal) => {
    connections.push(signal);
    if (shared.until !== null) return { ok: false, code: "expired" };
    const socket = new Socket();
    const connection: RelayConnection = {
      socket: socket as unknown as WebSocket, session, close: () => socket.close(),
      async guard(signal, action) {
        guards.push(signal);
        if (!await state.refresh(signal)) return { ok: false, code: "relay" };
        if (signal.aborted) return { ok: false, code: "cancelled" };
        if (Date.now() > action.until) return { ok: false, code: "expired" };
        try {
          const permission = action.talkAllowed();
          if (permission !== true) return { ok: false, code: permission === false ? "denied" : "unknown" };
        } catch { return { ok: false, code: "unknown" }; }
        state.inside(signal);
        return { ok: true, value: action.run() };
      },
    };
    return { ok: true, value: connection };
  });
  const create = (dial = connect) => createTalkFrames(account, config, dial);
  return { sent, sockets, connections, guards, state, config, Socket, create, connect };
}

async function clearance() {
  const s = site();
  vi.resetModules();
  const context = await import("../../src/internal/rig-context.js");
  const { relay, chainIdentity } = s.config;
  const pin = { relay, chainIdentity, chainId: 12345 };
  vi.spyOn(context, "activeRig").mockReturnValue({ chain: { genesisHash: chainIdentity },
    signatureChainId: pin.chainId, rpcOrigins: ["https://chain.example.invalid"] } as RigProfile);
  await import("../../src/wire/profile.js");
  const freeze = await import("../../src/internal/deepFreeze.js");
  const provision = vi.spyOn(freeze, "deepFreeze").mockReturnValueOnce(freeze.deepFreeze([pin]));
  const { connectRelay } = await import("../../src/wire/talkRelay.js");
  provision.mockRestore();
  vi.stubGlobal("WebSocket", class extends s.Socket {
    constructor(url: string) {
      super(url);
      queueMicrotask(() => { this.dispatchEvent(new Event("open")); this.message(s.state.hello); });
    }
  });
  const random = crypto.getRandomValues.bind(crypto);
  vi.spyOn(crypto, "getRandomValues").mockImplementation(data => {
    if (data instanceof Uint8Array && data.length === 16) data.set(Buffer.from(challenge, "hex"));
    else random(data);
    return data;
  });
  return { ...s, frames: s.create(connectRelay) };
}

it("Clearance requires the chain, gate, runtime and pinned hello before signing", async () => {
  const s = await clearance();
  const job = jobFor();
  const refuse = async (code: string) => {
    expect(await s.frames.scanHistory(job)).toEqual({ ok: false, code });
    expect(job.sign).not.toHaveBeenCalled();
    expect(s.sent).toHaveLength(0);
  };
  const descriptor = Object.getOwnPropertyDescriptor(process.versions, "node")!;
  try {
    for (const [version, supported] of [["22.22.1", false], ["22.22.2", true], ["23.0.0", false],
      ["24.14.9", false], ["24.15.0", true], ["25.0.0", true]] as const) {
      Object.defineProperty(process.versions, "node", { value: version, configurable: true });
      s.state.chainId = 0;
      await refuse(supported ? "relay" : "runtime");
    }
  } finally { Object.defineProperty(process.versions, "node", descriptor); }
  s.state.chainId = 12345;
  s.state.gate = true;
  await refuse("relay");
  s.state.gate = false;
  s.state.height++;
  s.state.settlement = true;
  s.state.hello = { ...greeting, payload: { ...greeting.payload, session: outsider } };
  await refuse("hello");
  s.state.hello = greeting;
  expect(await s.frames.scanHistory(job)).toEqual({ ok: true });
  expect(s.sockets.at(-1)?.url).toBe(s.config.relay.origin + "/?hello=" + challenge);
  expect(job.sign).toHaveBeenCalledTimes(2);
});

it("Clearance refreshes from the first read at sixty seconds and holds a stale or regressing tip", async () => {
  const s = await clearance();
  const job = jobFor();
  expect(await s.frames.scanHistory(job)).toEqual({ ok: true });
  vi.setSystemTime(start + 59_999);
  expect(await s.frames.send(job, box)).toEqual({ disposition: "indeterminate" });
  expect(s.config.read).toHaveBeenCalledTimes(1);
  vi.setSystemTime(start + 60_000);
  expect(await s.frames.send(job, box)).toMatchObject({ ok: false });
  expect(s.config.read).toHaveBeenCalledTimes(2);
  expect(s.sockets[0]?.readyState).toBe(3);
  s.state.height--;
  expect(await s.frames.scanHistory(job)).toEqual({ ok: false, code: "unknown" });
  expect(job.sign).toHaveBeenCalledTimes(2);
  expect(s.sent).toHaveLength(3);
});

it("Clearance reports clock rollback offline and retains the greatest talk reading until catch-up", async () => {
  const s = await clearance();
  const job = jobFor();
  expect(await s.frames.scanHistory(job)).toEqual({ ok: true });
  const largest = job.now();
  vi.setSystemTime(largest - 1);
  const clock = { ok: false, code: "clock", reason: "clock", status: "unknown", state: "offline",
    text: "Your computer's clock went back. The connection is made again once the clock has caught up." };
  expect(await s.frames.send(job, box)).toEqual(clock);
  expect(s.sockets[0]?.readyState).toBe(3);
  expect(await s.frames.scanHistory(job)).toEqual(clock);
  expect(job.now()).toBe(largest);
  expect(s.sockets).toHaveLength(1);
  expect(job.sign).toHaveBeenCalledTimes(2);
  vi.setSystemTime(largest);
  await advance(1100);
  expect(await s.frames.scanHistory(job)).toEqual({ ok: true });
  expect(s.sockets).toHaveLength(2);
});

it("Two jobs share one connection signal and refresh while cancellation, expiry and permission stay local", async () => {
  for (const change of ["cancel", "expire", "deny"]) {
    vi.setSystemTime(start);
    const s = site(), frames = s.create(), first = jobFor(), second = jobFor(outsider);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const refresh = vi.fn(async () => { await pending; return true; });
    const shared = refresh();
    s.state.refresh = () => shared;
    const a = frames.scanHistory(first), b = frames.scanHistory(second);
    await advance(0);
    expect(s.connections).toHaveLength(1);
    expect(s.connections[0]).not.toBe(first.signal);
    expect(s.connections[0]).not.toBe(second.signal);
    if (change === "cancel") first.controller.abort();
    if (change === "expire") first.until = start - 1;
    if (change === "deny") first.talkAllowed.mockReturnValue(false);
    expect(s.connections[0]!.aborted).toBe(false);
    release();
    await advance(2);
    expect(await a).toMatchObject({ ok: false });
    expect(await b).toEqual({ ok: true });
    expect(first.sign).not.toHaveBeenCalled();
    expect(second.sign).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledOnce();
    expect(s.guards).toContain(first.signal);
    expect(s.guards).toContain(second.signal);
    first.controller.abort();
    expect(s.sockets[0]!.readyState).toBe(1);
    second.controller.abort();
    expect(s.sockets[0]!.readyState).toBe(3);
    frames.close();
    frames.close();
  }
});

it("Two jobs recheck inside signing, sending and acceptance and close together on failed clearance", async () => {
  for (const action of [2, 5, 13]) {
    for (const change of ["cancel", "expire", "deny", "revision"]) {
      vi.setSystemTime(start);
      const s = site(), frames = s.create(), first = jobFor(), second = jobFor(outsider);
      let count = 0;
      s.state.inside = signal => {
        if (signal !== first.signal || ++count !== action) return;
        if (change === "cancel") first.controller.abort();
        if (change === "expire") first.until = Date.now() - 1;
        if (change === "deny") first.talkAllowed.mockReturnValue(false);
        if (change === "revision") first.current.mockReturnValue(false);
      };
      s.state.onWrite = (frame, socket) => {
        if (frame.type !== "history" || frame.payload.peerKey !== peer) return false;
        socket.page(frame, [row], false);
        return true;
      };
      const a = frames.scanHistory(first);
      const b = frames.scanHistory(second);
      await advance(2202);
      expect(await a).toMatchObject({ ok: false });
      expect(await b).toEqual({ ok: true });
      expect(first.stage).not.toHaveBeenCalled();
      if (action === 2) expect(first.sign).not.toHaveBeenCalled();
      expect(s.sent.filter(f => f.type === "register")).toHaveLength(1);
      expect(s.sent.filter(f => f.type === "history" && f.payload.peerKey === peer)).toHaveLength(action === 13 ? 1 : 0);
      if (action === 5) expect(second.sign.mock.calls[0]![0].action).toBe("register");
      s.state.refresh = async () => false;
      expect(await frames.send(second, box)).toMatchObject({ ok: false });
      expect(s.sockets[0]!.readyState).toBe(3);
      expect(s.sent.some(f => f.type === "send")).toBe(false);
    }
  }
});

it("Foreign peer registration, presence and retired events confer no membership", async () => {
  const s = site(), frames = s.create(), job = jobFor();
  s.state.onWrite = (frame, socket) => {
    socket.message({ type: "peer_joined", payload: { publicKey: outsider }, timestamp: start });
    socket.message({ ...push, payload: { ...push.payload, from: outsider } });
    socket.message({ type: "registered", timestamp: start, requestId: frame.requestId,
      payload: { success: true, publicKey: outsider, l2psUid, onlinePeers: [] } });
    return true;
  };
  expect(await frames.scanHistory(job)).toMatchObject({ ok: false });
  expect(s.sockets[0]?.readyState).toBe(3);
  expect(s.sent).toHaveLength(1);
  s.state.onWrite = () => false;
  expect(await frames.scanHistory(job)).toEqual({ ok: true });
  s.sockets[0]!.message(push);
  s.sockets[1]!.message({ ...push, payload: { ...push.payload, from: outsider } });
  for (const type of ["peer_joined", "peer_left"]) s.sockets[1]!.message({ type, timestamp: start, payload: { publicKey: peer } });
  await advance(0);
  expect(job.stage).not.toHaveBeenCalled();
  expect(s.sockets[1]?.readyState).toBe(1);
});

it("All pages signs each increasing millisecond and follows time and id past old and familiar boxes", async () => {
  const s = site(), frames = s.create(), job = jobFor();
  const old = { ...row, encrypted: { ...encrypted, nonce: "b".repeat(16) } };
  const last = { ...row, encrypted: { ...encrypted, nonce: "c".repeat(16) }, timestamp: 1, id: "stop" };
  const tied = Array.from({ length: 33 }, (_, i) => ({ ...old, timestamp: 3, id: String(99 - i) }));
  s.state.tick = false;
  s.state.onWrite = (frame, socket) => {
    if (frame.type === "register") {
      socket.message(push);
      return false;
    }
    const { beforeId } = frame.payload;
    if (!beforeId) socket.page(frame, tied, true);
    else if (beforeId === "67") {
      socket.message({ ...push, payload: { ...box, from: peer } });
      socket.page(frame, [{ ...row, timestamp: 3, id: "66" },
        { ...last, timestamp: 3, id: "65", from: account, to: peer },
        { ...last, timestamp: 3, id: "64", messageHash: outsider }, { ...old, timestamp: 2, id: "a" }], true);
    } else socket.page(frame, [last], false);
    return true;
  };
  const done = frames.scanHistory(job);
  await advance(0);
  expect(s.sent).toHaveLength(1);
  await advance(1100);
  expect(s.sent).toHaveLength(2);
  expect(job.stage.mock.calls.map(([item]) => item.encrypted.nonce)).toEqual([encrypted.nonce, old.encrypted.nonce]);
  await advance(1);
  expect(job.stage).toHaveBeenCalledTimes(2);
  await advance(1100);
  expect(await done).toEqual({ ok: true });
  expect(s.sent.map(f => f.timestamp)).toEqual([start, start + 1, start + 1101, start + 2201]);
  expect(s.sent[2]?.payload).toMatchObject({ before: 3, beforeId: "67" });
  expect(s.sent[3]?.payload).toMatchObject({ before: 2, beforeId: "a" });
  expect(new Set(s.sent.map(f => f.requestId)).size).toBe(4);
  for (const [i, frame] of s.sent.entries()) {
    const expected = ["l2ps-im:v2", frame.type, "0x" + nodeKey, session, l2psUid, i ? peer : account, frame.timestamp].join(":");
    expect(job.sign.mock.calls[i]![0]).toMatchObject({ text: expected, jobId: job.jobId, session });
    expect(frame.payload).toMatchObject(i ? { peerKey: peer, proof: signature, limit: 32 } :
      { publicKey: account, proof: signature, l2psUid });
  }
  expect(job.stage.mock.calls.map(([item]) => item.encrypted.nonce)).toEqual([encrypted.nonce, old.encrypted.nonce, last.encrypted.nonce]);
});

it("All pages leaves stalled or unfinished history incomplete at the cutoff and restarts from newest", async () => {
  for (const stall of [true, false]) {
    vi.setSystemTime(start);
    const s = site(), frames = s.create(), job = jobFor();
    if (!stall) job.until = start + 1100;
    s.state.onWrite = (frame, socket) => {
      if (frame.type !== "history") return false;
      socket.page(frame, [row], true);
      return true;
    };
    const done = frames.scanHistory(job);
    await advance(1101);
    expect(await done).toMatchObject({ ok: false });
    expect(await frames.send(job, box)).toMatchObject({ ok: false });
    expect(s.sent).toHaveLength(stall ? 3 : 2);
    expect(job.stage).toHaveBeenCalledOnce();
    if (stall) {
      expect(s.sockets[0]!.readyState).toBe(3);
      s.state.onWrite = () => false;
      const again = frames.scanHistory(job);
      await advance(1100);
      expect(await again).toEqual({ ok: true });
      expect(s.sent.at(-1)?.payload).not.toHaveProperty("beforeId");
    }
  }
});

it("All pages buffers pushes, stages one application and scans joined peers after idle loss", async () => {
  const s = site(), frames = s.create(), a = jobFor(), b = jobFor(outsider);
  const applied = new Set<string>();
  a.stage.mockImplementation(async item => () => { applied.add(item.messageHash); return true; });
  s.state.onWrite = (frame, socket) => {
    if (frame.type === "register") socket.message(push);
    if (frame.type !== "history" || frame.payload.peerKey !== peer) return false;
    socket.page(frame, [row], false);
    return true;
  };
  const one = frames.scanHistory(a), two = frames.scanHistory(b);
  await advance(1100);
  expect(await one).toEqual({ ok: true });
  expect(await two).toEqual({ ok: true });
  expect(a.stage).toHaveBeenCalledOnce();
  s.sockets[0]!.message(push);
  await advance(0);
  expect(a.stage).toHaveBeenCalledTimes(2);
  await advance(120_000);
  s.sockets[0]!.close();
  expect(a.wake).toHaveBeenCalledOnce();
  expect(b.wake).toHaveBeenCalledOnce();
  const again = frames.scanHistory(b);
  await advance(1100);
  expect(await again).toEqual({ ok: true });
  expect(s.connections).toHaveLength(2);
  expect(s.sent.filter(f => f.type === "history").map(f => f.payload.peerKey)).toEqual([peer, outsider, outsider, peer]);
  expect(a.stage).toHaveBeenCalledTimes(3);
  expect(applied.size).toBe(1);
});

it("All pages checks request identity, type, byte limit and the ten second response bound", async () => {
  for (const kind of ["id", "type", "size", "multibyte", "empty", "continuation", "timeout"]) {
    vi.setSystemTime(start);
    const s = site(), frames = s.create(), job = jobFor();
    s.state.onWrite = (frame, socket) => {
      if (frame.type !== "history") return false;
      if (kind === "timeout") return true;
      if (kind === "size") socket.message("x".repeat(1_048_576));
      else if (kind === "multibyte") socket.page(frame, [{ ...row, id: "é".repeat(524_288) }], false);
      else if (kind === "empty") socket.page(frame, [], true);
      else if (kind === "continuation") {
        if (frame.payload.beforeId) socket.page(frame, [], false);
        else socket.page(frame, [{ ...row, from: account, to: peer }], true);
      }
      else if (kind === "id") socket.page({ ...frame, requestId: "other" }, [], false);
      else socket.message({ ...frame, type: "registered" });
      return true;
    };
    const done = frames.scanHistory(job);
    await advance(9999);
    if (kind === "timeout") expect(s.sockets[0]!.readyState).toBe(1);
    await advance(1);
    expect(await done).toMatchObject({ ok: false });
    expect(s.sockets[0]?.readyState).toBe(3);
    expect(job.stage).not.toHaveBeenCalled();
  }
});

it("All pages paces sends and honors retryAfterMs without granting delivery credit", async () => {
  const s = site(), frames = s.create(), job = jobFor();
  expect(await frames.scanHistory(job)).toEqual({ ok: true });
  const pending = Array.from({ length: 5 }, () => frames.send(job, box));
  await advance(999);
  expect(s.sent.filter(f => f.type === "send")).toHaveLength(4);
  await advance(1);
  expect(await Promise.all(pending)).toEqual(Array(5).fill({ disposition: "indeterminate" }));
  s.state.onWrite = (frame, socket) => {
    socket.message({ ...frame, type: "error", payload: { code: "RATE_LIMITED", retryAfterMs: 5500, message: "private" } });
    return true;
  };
  expect(await frames.send(job, box)).toEqual({ ok: false, code: "offline" });
  s.state.onWrite = () => false;
  await advance(5499);
  expect(await frames.scanHistory(job)).toEqual({ ok: false, code: "offline" });
  expect(s.connections).toHaveLength(1);
  await advance(1);
  expect(await frames.scanHistory(job)).toEqual({ ok: true });
  s.state.onWrite = (frame, socket) => {
    socket.message({ ...frame, type: "message_queued", payload: { messageHash: outsider, status: "queued" } });
    return true;
  };
  expect(await frames.send(job, box)).toEqual({ ok: false, code: "offline" });
  expect(s.sockets.at(-1)?.readyState).toBe(3);
});

it("All pages treats message_sent failed as handed over only and resends the same saved bytes", async () => {
  const s = site(), frames = s.create(), job = jobFor();
  expect(await frames.scanHistory(job)).toEqual({ ok: true });
  s.state.onWrite = (frame, socket) => {
    if (frame.type !== "send") return false;
    socket.message({ type: "message_sent", requestId: frame.requestId, timestamp: Date.now(),
      payload: { messageHash: frame.payload.messageHash, l2psStatus: "failed" } });
    return true;
  };
  const saved = structuredClone(box);
  expect(await frames.send(job, saved)).toEqual({ disposition: "indeterminate" });
  await advance(1100);
  expect(await frames.scanHistory(job)).toEqual({ ok: true });
  expect(await frames.send(job, saved)).toEqual({ disposition: "indeterminate" });
  const sends = s.sent.filter(frame => frame.type === "send");
  expect(sends).toHaveLength(2);
  expect(sends[0]!.payload).toEqual({ to: job.peer, ...saved });
  expect(JSON.stringify(sends[1]!.payload)).toBe(JSON.stringify(sends[0]!.payload));
  frames.close();
});

it("Clearance requires all proof facilities and durable reservation and storage before releasing a proof", async () => {
  for (const name of ["reserve", "sign", "persist", "stage", "talkAllowed", "current"] as const) {
    const s = site(), job = jobFor();
    Reflect.deleteProperty(job, name);
    expect(await s.create().scanHistory(job)).toEqual({ ok: false, code: "runtime" });
    expect(s.connections).toHaveLength(0);
  }
  for (const crash of ["before reserve", "after reserve", "after sign", "before persist", "after persist", "none"]) {
    vi.setSystemTime(start);
    const s = site(), job = jobFor();
    const saved = new Map<string, string | null>();
    function bind(j: ReturnType<typeof jobFor>, point: string) {
      function cut(at: string) {
        if (point === at) throw new Error("interrupted");
      }
      j.reserve.mockImplementation(async proof => {
        cut("before reserve");
        if (saved.has(proof.text)) return false;
        saved.set(proof.text, null);
        cut("after reserve");
        return true;
      });
      j.sign.mockImplementation(async proof => () => {
        if (saved.get(proof.text) !== null) throw new Error("slot");
        cut("after sign");
        return signature;
      });
      j.persist.mockImplementation(async (proof, value) => {
        cut("before persist");
        saved.set(proof.text, value);
        cut("after persist");
        return true;
      });
    }
    bind(job, crash);
    const frames = s.create();
    const result = await frames.scanHistory(job);
    expect(result.ok).toBe(crash === "none");
    expect(s.sent).toHaveLength(crash === "none" ? 2 : 0);
    expect(job.sign).toHaveBeenCalledTimes(crash === "none" ? 2 : crash.endsWith("reserve") ? 0 : 1);
    expect([...saved.values()]).toEqual(crash === "none" ? [signature, signature] :
      crash === "before reserve" ? [] : [crash === "after persist" ? signature : null]);
    frames.close();
    const prior = [...saved.entries()];
    vi.setSystemTime(start + 5000);
    const resumed = jobFor();
    bind(resumed, "none");
    expect(await s.create().scanHistory(resumed)).toEqual({ ok: true });
    expect([...saved.entries()].slice(0, prior.length)).toEqual(prior);
    expect(saved.size).toBe(prior.length + 2);
  }
});

it.each(["clock", "relay", "unknown"])("Two jobs receive the shared clearance reason %s",
  async reason => {
    const s = await clearance(), a = jobFor(), b = jobFor(outsider);
    expect(await s.frames.scanHistory(a)).toEqual({ ok: true });
    await advance(1100);
    expect(await s.frames.scanHistory(b)).toEqual({ ok: true });
    if (reason === "clock") vi.setSystemTime(Date.now() - 1);
    else {
      vi.setSystemTime(start + 60_000);
      s.state.height++;
      if (reason === "relay") s.state.gate = true;
      else s.state.chainId = -1;
    }
    expect(await s.frames.send(a, box)).toMatchObject({ ok: false, code: reason });
    expect(b.wake).toHaveBeenCalledExactlyOnceWith(reason);
    expect(a.wake).toHaveBeenCalledExactlyOnceWith(reason);
    expect(s.sockets[0]!.readyState).toBe(3);
  });

it("Two jobs check prepared signatures and stage writes at the point of use", async () => {
  for (const action of ["sign", "stage"]) {
    for (const change of ["cancel", "expire", "stop", "deny"]) {
      const s = site(), frames = s.create(), a = jobFor(), b = jobFor(outsider);
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const effect = vi.fn();
      if (action === "sign") a.sign.mockImplementation(async (_proof, signal) => {
        expect(signal).toBe(a.signal);
        await pending;
        return () => { effect(); return signature; };
      });
      else {
        s.state.onWrite = (frame, socket) => {
          if (frame.type !== "history") return false;
          socket.page(frame, [row], false);
          return true;
        };
        a.stage.mockImplementation(async (_box, _at, signal) => {
          expect(signal).toBe(a.signal);
          await pending;
          return () => { effect(); return true; };
        });
      }
      const result = frames.scanHistory(a);
      await advance(0);
      expect(action === "sign" ? a.sign : a.stage).toHaveBeenCalledOnce();
      const other = frames.scanHistory(b);
      if (change === "cancel") a.controller.abort();
      if (change === "expire") a.until = Date.now() - 1;
      if (change === "stop") a.current.mockReturnValue(false);
      if (change === "deny") a.talkAllowed.mockReturnValue(false);
      release();
      await advance(1101);
      expect(await result).toMatchObject({ ok: false });
      expect(effect).not.toHaveBeenCalled();
      expect(await other).toEqual({ ok: true });
      frames.close();
    }
  }
});

it("Two jobs keep an unreadable permission local and check again inside send", async () => {
  const s = site(), frames = s.create(), a = jobFor(), b = jobFor(outsider);
  await frames.scanHistory(a);
  await advance(1100);
  await frames.scanHistory(b);
  for (const fault of ["throw", "nonboolean", "revision", "deny", "expire", "cancel"]) {
    s.state.refresh = async signal => {
      await Promise.resolve();
      if (signal === a.signal && fault === "throw") a.talkAllowed.mockImplementationOnce(() => { throw Error(); });
      if (signal === a.signal && fault === "nonboolean") a.talkAllowed.mockReturnValueOnce(1 as unknown as boolean);
      return true;
    };
    s.state.inside = signal => {
      if (signal === a.signal && fault === "revision") a.current.mockReturnValue(false);
      if (signal === a.signal && fault === "deny") a.talkAllowed.mockReturnValue(false);
      if (signal === a.signal && fault === "expire") a.until = Date.now() - 1;
      if (signal === a.signal && fault === "cancel") a.controller.abort();
    };
    expect(await frames.send(a, box)).toMatchObject({ ok: false });
    expect(s.sent.filter(f => f.type === "send")).toHaveLength(0);
    a.current.mockReturnValue(true);
    a.talkAllowed.mockReturnValue(true);
    a.until = start + 300_000;
  }
  expect(b.wake).not.toHaveBeenCalled();
  expect(await frames.send(b, box)).toEqual({ disposition: "indeterminate" });
});

it("All pages cancels pending connects, scans and sends and releases job listeners on close", async () => {
  for (const point of ["connect", "history", "send"]) {
    const s = site(), job = jobFor();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const frames = s.create(async (...args) => {
      if (point === "connect") await pending;
      return s.connect(...args);
    });
    const add = vi.spyOn(job.signal, "addEventListener"), remove = vi.spyOn(job.signal, "removeEventListener");
    s.state.onWrite = frame => frame.type === point;
    if (point === "send") await frames.scanHistory(job);
    const result = point === "send" ? frames.send(job, box) : frames.scanHistory(job);
    await advance(0);
    frames.close();
    frames.close();
    expect(await result).toEqual({ ok: false, code: "cancelled" });
    expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]![1]);
    release();
    await advance(0);
    expect(s.sockets[0]?.readyState).toBe(3);
  }
});

it("All pages rechecks an early timer and stops a pending proof save after the inclusive end", async () => {
  const s = site(), job = jobFor(), frames = s.create();
  job.until = start + 5;
  let now = start;
  job.now = () => now;
  const save = vi.fn();
  job.persist.mockImplementation(async () => new Promise<boolean>(resolve => { save.mockImplementation(resolve); }));
  const result = frames.scanHistory(job);
  const completed = vi.fn();
  void result.then(completed);
  now = job.until;
  await advance(1);
  expect(completed).not.toHaveBeenCalled();
  now++;
  await advance(1);
  expect(await result).toEqual({ ok: false, code: "expired" });
  save(true);
  await advance(0);
  expect(s.sent).toHaveLength(0);
});

it("Two jobs keep sixteen pushes and hold only the full peer until a fresh scan", async () => {
  const s = site(), frames = s.create(), a = jobFor(), b = jobFor(outsider);
  await frames.scanHistory(b);
  const items = Array.from({ length: 17 }, (_, n) => ({
    ...push, payload: { ...push.payload, encrypted: { ...encrypted, nonce: String(n).padStart(16, "a") } },
  }));
  s.state.onWrite = (frame, socket) => {
    if (frame.type === "history") for (const item of items) socket.message(item);
    return false;
  };
  const full = frames.scanHistory(a);
  await advance(1100);
  expect(await full).toEqual({ ok: false, code: "size" });
  expect(b.wake).not.toHaveBeenCalled();
  expect(a.wake).toHaveBeenCalledExactlyOnceWith("size");
  expect(a.stage.mock.calls.map(([item]) => item.encrypted.nonce)).toEqual(items.slice(0, 16).map(i => i.payload.encrypted.nonce));
  expect(await frames.send(a, box)).toMatchObject({ ok: false });
  expect(await frames.send(b, box)).toEqual({ disposition: "indeterminate" });
  s.state.onWrite = (frame, socket) => {
    socket.page(frame, [{ ...row, encrypted: items[16]!.payload.encrypted }], false);
    return true;
  };
  const recovery = frames.scanHistory(a);
  await advance(1100);
  expect(await recovery).toEqual({ ok: true });
  expect(a.stage).toHaveBeenCalledTimes(17);
  expect(s.sockets).toHaveLength(1);
});

it("All pages keeps queued work through reconnect and ignores retired replies and stage completions", async () => {
  const s = site(), frames = s.create(), job = jobFor(), write = vi.fn(() => true);
  await frames.scanHistory(job);
  let release!: () => void;
  job.stage.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(write); }));
  const old = s.sockets[0]!;
  old.message(push);
  await advance(1100);
  expect(job.stage).toHaveBeenCalledOnce();
  old.close();
  const recovery = frames.scanHistory(job);
  for (const frame of s.sent) old.message({ ...frame, type: frame.type === "history" ? "history_response" : "registered" });
  expect(await recovery).toEqual({ ok: true });
  release();
  await advance(0);
  expect(job.stage).toHaveBeenCalledTimes(2);
  expect(write).not.toHaveBeenCalled();
  expect(s.sockets[1]!.readyState).toBe(1);
});

it("Two jobs report a failed automatic scan and a throwing push clock locally", async () => {
  const s = site(), frames = s.create(), a = jobFor(), b = jobFor(outsider);
  await frames.scanHistory(a);
  await advance(1100);
  await frames.scanHistory(b);
  s.sockets[0]!.close();
  a.current.mockReturnValue(false);
  await advance(1100);
  await frames.scanHistory(b);
  expect(a.wake).toHaveBeenLastCalledWith("denied");
  a.now = () => { throw Error(); };
  s.sockets[1]!.message(push);
  expect(a.wake).toHaveBeenLastCalledWith("unknown");
  expect(await frames.send(b, box)).toEqual({ disposition: "indeterminate" });
});

it("Two jobs pace history, sends and retries by elapsed time across wall clock jumps", async () => {
  const s = site(), frames = s.create(), a = jobFor(), b = jobFor(outsider);
  await frames.scanHistory(a);
  vi.setSystemTime(Date.now() + 6000);
  const joined = frames.scanHistory(b);
  await advance(1099);
  expect(s.sent.filter(f => f.type === "history")).toHaveLength(1);
  await advance(1);
  expect(await joined).toEqual({ ok: true });
  for (const job of [a, b, a, b]) await frames.send(job, box);
  vi.setSystemTime(Date.now() + 6000);
  const next = frames.send(a, box);
  await advance(999);
  expect(s.sent.filter(f => f.type === "send")).toHaveLength(4);
  await advance(1);
  expect(await next).toEqual({ disposition: "indeterminate" });
  s.sockets[0]!.message({ type: "error", timestamp: 1, payload: { retryAfterMs: 5500 } });
  vi.setSystemTime(Date.now() + 6000);
  await advance(5499);
  expect(await frames.scanHistory(b)).toEqual({ ok: false, code: "offline" });
  expect(s.connections).toHaveLength(1);
  await advance(1);
  expect(await frames.scanHistory(b)).toEqual({ ok: true });
  frames.close();
});

it("All pages closes on rate errors and stores only safe retry deadlines", async () => {
  for (const retryAfterMs of [0, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
    const s = site(), frames = s.create(), job = jobFor();
    await frames.scanHistory(job);
    await advance(1100);
    s.sockets[0]!.message({ type: "error", timestamp: 1, payload: { retryAfterMs } });
    expect(s.sockets[0]!.readyState).toBe(3);
    expect(await frames.scanHistory(job)).toEqual({ ok: true });
    frames.close();
  }
});

it("All pages sends only after a complete scan with lower hex signatures", async () => {
  for (const value of [signature.toUpperCase(), signature.slice(2), 1]) {
    const s = site(), frames = s.create(), job = jobFor();
    job.sign.mockResolvedValueOnce(() => value as string);
    expect(await frames.scanHistory(job)).toEqual({ ok: false, code: "denied" });
    expect(job.persist).not.toHaveBeenCalled();
    expect(s.sent).toHaveLength(0);
  }
  const s = site(), frames = s.create(), job = jobFor();
  expect(await frames.send(job, box)).toEqual({ ok: false, code: "offline" });
  await frames.scanHistory(job);
  const scanning = frames.scanHistory(job);
  expect(await frames.send(job, box)).toEqual({ ok: false, code: "offline" });
  await advance(1100);
  expect(await scanning).toEqual({ ok: true });
  expect(s.sent.some(f => f.type === "send")).toBe(false);
});
