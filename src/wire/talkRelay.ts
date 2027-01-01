import { admitRawJson, DEFAULT_RAW_JSON_MAX_BYTES } from "../canonical/rawJson.js";
import { isStrictEd25519Input } from "../crypto/ed25519Strict.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import { bytesToHex, hexBytes } from "../internal/hexBytes.js";
import { activeRig } from "../internal/rig-context.js";
import { selectedNodeEndpoint, TP1_APPROVED_IDENTITY_RECORD } from "./profile.js";
import { hasKeys, isHash, isRecord, isUint, ownedFields } from "./validate.js";

export interface Relay {
  readonly origin: string;
  readonly nodeKey: string;
  readonly l2psUid: "dacs-p2-testnet";
}

export interface InstalledRelay {
  readonly chainIdentity: string;
  readonly chainId: number;
  readonly relay: Relay;
}

export const installedRelays: readonly InstalledRelay[] = deepFreeze([]);

const fields = ["origin", "nodeKey", "l2psUid"] as const;

export function parseRelay(value: unknown): Relay | null {
  try {
    if (!hasKeys(value, fields)) return null;
    const { origin, nodeKey, l2psUid } = ownedFields(value, fields);
    if (typeof origin !== "string" || !isHash(nodeKey) || l2psUid !== "dacs-p2-testnet") return null;
    const match = /^wss:\/\/([a-z0-9.-]{1,253})(?::([1-9][0-9]{0,4}))?$/.exec(origin);
    if (!match || new URL(origin).origin !== origin) return null;
    const host = match[1]!;
    if (/^[0-9.]+$/.test(host) ||
        !host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
    return Object.freeze({ origin, nodeKey, l2psUid });
  } catch {
    return null;
  }
}

function supportedNode(version: string): boolean {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const [major, minor, patch] = version.split(".").map(Number);
  return major! >= 25 || (major === 24 && minor! >= 15) ||
    (major === 22 && (minor! > 22 || (minor === 22 && patch! >= 2)));
}

export async function relayRuntime(): Promise<boolean> {
  try {
    if (typeof process !== "undefined" && process.versions?.node && !supportedNode(process.versions.node)) return false;
    if (typeof WebSocket !== "function") return false;
    const { subtle } = crypto;
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const info = await subtle.digest("SHA-256", salt);
    // Public verification vector for the empty message (RFC 8032, section 7.1).
    const rfcPoint = hexBytes("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a").slice();
    const signature = hexBytes("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
      "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b").slice();
    const publicKey = await subtle.importKey("raw", rfcPoint, "Ed25519", false, ["verify"]);
    if (!await subtle.verify("Ed25519", publicKey, signature, new Uint8Array())) return false;
    const pair = await subtle.generateKey("X25519", false, ["deriveBits"]);
    if (!("publicKey" in pair)) return false;
    const bits = await subtle.deriveBits({ name: "X25519", public: pair.publicKey }, pair.privateKey, 256);
    const secret = await subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
    const aes = await subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info }, secret,
      { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const algorithm = { name: "AES-GCM", iv: salt.slice(0, 12) };
    const sealed = await subtle.encrypt(algorithm, aes, salt);
    const plain = await subtle.decrypt(algorithm, aes, sealed);
    return plain.byteLength === salt.length && new Uint8Array(plain).every((b, i) => b === salt[i]);
  } catch {
    return false;
  }
}

export interface RelayResponse {
  status: number;
  contentLength: string | null;
  body: ReadableStream<Uint8Array>;
}

export interface RelayConfig {
  relay: Relay;
  chainIdentity: string;
  rpcUrl: string;
  /** JSON POST bound to rpcUrl (page: its fixed proxy), redirect error, credentials omit, cache no-store. */
  read(body: string, signal: AbortSignal): Promise<RelayResponse>;
  now(): number;
  /** Last applicable millisecond, null on shared connections. */
  until: number | null;
}

/**
 * Retry `clock` as for `offline`. Display the following in seller diagnostics and on the buyer's screen.
 * "Your computer's clock went back. The connection is made again once the clock has caught up."
 */
export type RelayCode = "offline" | "clock" | "hello" | "denied" | "relay" | "runtime" | "size" | "cancelled" | "expired" | "unknown";

export interface RelayReport {
  status: "unconfigured" | "blocked" | "unknown" | "ready";
  reason: RelayCode | null;
  origin: string | null;
  nodeKey: string | null;
  l2psUid: string | null;
  chainId: number | null;
  height: number | null;
  checkedAt: number | null;
  gate: boolean | null;
  settlement: boolean | null;
  validator: boolean | null;
  stake: string | null;
}

const freshness = 60_000;
const maxBytes = DEFAULT_RAW_JSON_MAX_BYTES;
class Refusal extends Error {
  constructor(readonly code: RelayCode, readonly missing = false) { super(code); }
}

function refuse(code: RelayCode = "unknown", missing = false): never {
  throw new Refusal(code, missing);
}

let lastTime = 0;
function time(config: RelayConfig, signal: AbortSignal): number {
  if (signal.aborted) refuse("cancelled");
  const now = config.now();
  if (!isUint(now) || !isUint(now + freshness)) refuse();
  if (now < lastTime) {
    invalidate("clock");
    refuse("clock");
  }
  if (signal.aborted) refuse("cancelled");
  if (config.until !== null) {
    if (!isUint(config.until)) refuse();
    if (now > config.until) refuse("expired");
  }
  return now;
}

function installation(config: RelayConfig): InstalledRelay {
  const { chainIdentity, rpcUrl } = config;
  if (!installedRelays.length || config.relay == null || !rpcUrl) refuse("relay", true);
  const pin = installedRelays[0];
  const rig = activeRig();
  if (installedRelays.length !== 1 || !pin || !hasKeys(pin, ["chainIdentity", "chainId", "relay"]) ||
      !isHash(chainIdentity) || chainIdentity !== pin.chainIdentity || !isUint(pin.chainId) ||
      chainIdentity !== (rig?.chain.genesisHash ?? TP1_APPROVED_IDENTITY_RECORD.chainIdentity) ||
      (rig && pin.chainId !== rig.signatureChainId)) refuse("relay");
  const relay = parseRelay(config.relay);
  if (!relay || !parseRelay(pin.relay) || fields.some(k => relay[k] !== pin.relay[k]) ||
      !selectedNodeEndpoint(rpcUrl, { chainIdentity }) ||
      new URL(rpcUrl).hostname.replace(/\.$/, "") === new URL(relay.origin).hostname) refuse("relay");
  return pin;
}

interface Scope {
  config: RelayConfig;
  signal: AbortSignal;
  pin: InstalledRelay;
  root: string;
}

function current(scope: Scope): number {
  const { config, signal, root, pin } = scope;
  const now = time(config, signal);
  if (installation(config) !== pin || root !== config.rpcUrl) refuse("relay");
  lastTime = now;
  return now;
}

// Settle even if a transport ignores cancellation. Its late result has no authority.
async function bounded<T>(scope: Scope, end: number, timeout: () => RelayCode,
  work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const { signal, config } = scope;
  const start = current(scope);
  const limit = Math.min(end, config.until === null ? Infinity : config.until + 1);
  if (start >= limit) refuse(timeout());
  const controller = new AbortController();
  const cancel = () => controller.abort(new Refusal("cancelled"));
  const timer = limit - start > 2_147_483_647 ? undefined :
    setTimeout(() => controller.abort(new Refusal(limit < end ? "expired" : timeout())), limit - start);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const stopped = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });
    const value = await Promise.race([stopped, work(controller.signal)]);
    if (current(scope) >= end) refuse(timeout());
    return value;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    controller.abort();
  }
}

function decode(bytes: Uint8Array): unknown {
  if (bytes.length > maxBytes) refuse("size");
  let depth = 0, quoted = false;
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (quoted && c === 92) i++;
    else if (c === 34) quoted = !quoted;
    else if (!quoted && (c === 91 || c === 123)) {
      if (++depth > 16) refuse("size");
    } else if (!quoted && (c === 93 || c === 125)) depth--;
  }
  return admitRawJson(bytes);
}

function unwrap(answer: unknown): unknown {
  if (!isRecord(answer) || !Object.hasOwn(answer, "result") || answer.result !== 200 || !Object.hasOwn(answer, "response") ||
      Object.keys(answer).some(k => !["result", "response", "extra", "require_reply"].includes(k)) ||
      ("require_reply" in answer && answer.require_reply !== false) ||
      ("extra" in answer && answer.extra !== null && answer.extra !== "") ||
      (isRecord(answer.response) && "error" in answer.response)) return undefined;
  return answer.response;
}

async function query(scope: Scope, total: number, message: string): Promise<unknown> {
  const data = message === "getNetworkInfo" ? {} : { address: scope.pin.relay.nodeKey };
  const body = JSON.stringify({ method: "nodeCall", params: [
    { type: "nodeCall", message, sender: null, receiver: null, timestamp: null, data, extra: "" },
  ] });
  const end = Math.min(total, current(scope) + 10_000);
  try {
    return await bounded(scope, end, () => "unknown", async signal => {
      const response = await scope.config.read(body, signal);
      if (signal.aborted || current(scope) >= end) refuse();
      const length = response.contentLength;
      if (length !== null) {
        if (typeof length !== "string" || !/^\d+$/.test(length)) return undefined;
        if (Number(length) > maxBytes) refuse("size");
      }
      if (response.status !== 200) return undefined;
      const reader = response.body.getReader();
      const cancel = () => { void reader.cancel().catch(() => {}); };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const bytes = new Uint8Array(maxBytes);
        let offset = 0;
        for (;;) {
          const chunk = await reader.read();
          if (signal.aborted || current(scope) >= end) refuse();
          if (chunk.done) return unwrap(decode(bytes.subarray(0, offset)));
          if (!(chunk.value instanceof Uint8Array)) return undefined;
          if (offset + chunk.value.length > maxBytes) refuse("size");
          bytes.set(chunk.value, offset);
          offset += chunk.value.length;
        }
      } finally {
        signal.removeEventListener("abort", cancel);
        cancel();
      }
    });
  } catch (error) {
    current(scope);
    if (error instanceof Refusal && error.code !== "unknown") throw error;
    return undefined;
  }
}

function fork(value: unknown) {
  if (!isRecord(value)) refuse();
  const { currentHeight: height, activationHeight: at, activated } = value;
  if (!isUint(height) || !height || !(at === null || isUint(at)) ||
      activated !== (at !== null && height >= at)) refuse();
  return { height, at, activated };
}

type Switch = ReturnType<typeof fork>;
interface Tip { gate: Switch; settlement: Switch; progress: number }
let tip: Tip | undefined;
let observedRoot: string | undefined;
const connections = new Set<(code: RelayCode) => void>();

function invalidate(code: RelayCode): void {
  for (const close of connections) close(code);
}

function observe(gate: Switch, settlement: Switch, at: number): void {
  if (gate.height !== settlement.height) refuse();
  if (tip && gate.height < tip.gate.height) refuse();
  if (tip && gate.height === tip.gate.height) {
    if (gate.at !== tip.gate.at || settlement.at !== tip.settlement.at || at - tip.progress >= freshness) refuse();
    return;
  }
  if (tip && (gate.at !== tip.gate.at || settlement.at !== tip.settlement.at ||
      gate.activated !== tip.gate.activated || settlement.activated !== tip.settlement.activated)) invalidate("relay");
  tip = { gate, settlement, progress: at };
}

async function inspect(scope: Scope, report: RelayReport): Promise<void> {
  const ready = await relayRuntime();
  const start = current(scope);
  if (!ready) refuse("runtime");
  report.checkedAt = start;
  const total = start + 30_000;
  const network = await query(scope, total, "getNetworkInfo");
  const observed = current(scope);
  if (observed >= total || !isRecord(network) || !isUint(network.chainId)) refuse();
  report.chainId = network.chainId;
  if (network.chainId !== scope.pin.chainId) refuse("relay");
  if (!isRecord(network.forks)) refuse();
  const gate = fork(network.forks.l2psGate);
  const settlement = fork(network.forks.l2psSettlement);
  observe(gate, settlement, start);
  if (!tip || observed - tip.progress >= freshness) refuse();
  report.height = gate.height;
  report.gate = gate.activated;
  report.settlement = settlement.activated;
  if (gate.activated) refuse("relay");
  const validator = await query(scope, total, "getValidatorInfo");
  if (current(scope) >= total) refuse();
  report.validator = validator === null ? false : isRecord(validator) ? true : null;
  const stake = await query(scope, total, "getStakedAmount");
  const now = current(scope);
  if (typeof stake === "string" && /^(0|[1-9][0-9]*)$/.test(stake)) report.stake = stake;
  if (report.validator || (report.stake !== null && report.stake !== "0")) refuse("relay");
  if (now >= total || now - tip.progress >= freshness ||
      report.validator !== false || report.stake !== "0") refuse();
}

// One installation, one ordered sequence of observations across checks and reconnects.
let queue = Promise.resolve();

export async function checkRelay(config: RelayConfig, signal: AbortSignal): Promise<Readonly<RelayReport>> {
  const report: RelayReport = { status: "unknown", reason: "unknown", origin: null, nodeKey: null, l2psUid: null,
    chainId: null, height: null, checkedAt: null, gate: null, settlement: null, validator: null, stake: null };
  try {
    const now = time(config, signal);
    const pin = installation(config);
    lastTime = now;
    Object.assign(report, pin.relay);
    const scope = { config, signal, pin, root: config.rpcUrl };
    await bounded(scope, Infinity, () => "unknown", pending => {
      const check = queue.then(() => {
        const queued = { ...scope, signal: pending };
        current(queued);
        if (observedRoot && observedRoot !== scope.root) invalidate("relay");
        observedRoot = scope.root;
        return inspect(queued, report);
      });
      queue = check.catch(() => {});
      return check;
    });
    current(scope);
    report.status = "ready";
    report.reason = null;
  } catch (error) {
    const { code, missing } = error instanceof Refusal ? error : new Refusal("unknown");
    report.reason = signal.aborted ? "cancelled" : code;
    if (report.checkedAt !== null && report.reason !== "cancelled" && report.reason !== "expired") invalidate(report.reason);
    if (report.reason === "relay") report.status = missing ? "unconfigured" : "blocked";
    if (report.reason === "size" || report.reason === "runtime") report.status = "blocked";
  }
  return Object.freeze(report);
}

export type RelayResult<T> = { ok: false; code: RelayCode } | { ok: true; value: T };

export interface RelayAction<T> {
  /** Inclusive job cutoff for this action. */
  readonly until: number;
  talkAllowed(): boolean;
  /** Synchronous. Guard delivery separately after any asynchronous signing. */
  run(): T extends PromiseLike<unknown> ? never : T;
}

export interface RelayConnection {
  readonly socket: WebSocket;
  readonly session: string;
  guard<T>(signal: AbortSignal, action: RelayAction<T>): Promise<RelayResult<T>>;
  close(): void;
}

function reason(error: unknown, fallback: RelayCode = "unknown"): RelayCode {
  return error instanceof Refusal ? error.code : fallback;
}

async function verifyHello(data: unknown, relay: Relay, challenge: string, live: () => void): Promise<string> {
  if (typeof data !== "string") refuse("hello");
  if (data.length > maxBytes) refuse("size");
  const encoder = new TextEncoder();
  const frame = decode(encoder.encode(data));
  if (!hasKeys(frame, ["type", "payload", "timestamp"]) || frame.type !== "hello" || !isUint(frame.timestamp) ||
      !hasKeys(frame.payload, ["nodeKey", "session", "proofDomain", "signature"])) refuse("hello");
  const { nodeKey, session, proofDomain, signature } = frame.payload;
  if (nodeKey !== relay.nodeKey || !isHash(session) || proofDomain !== "l2ps-im:v2" ||
      !hasKeys(signature, ["type", "data"]) || signature.type !== "ed25519" ||
      typeof signature.data !== "string" || !/^[0-9a-f]{128}$/.test(signature.data)) refuse("hello");
  const raw = hexBytes(relay.nodeKey).slice();
  const proof = hexBytes(signature.data).slice();
  if (!isStrictEd25519Input(raw, proof)) refuse("hello");
  const key = await crypto.subtle.importKey("raw", raw, "Ed25519", false, ["verify"]);
  live();
  const message = encoder.encode(`l2ps-im:v2:hello:${nodeKey}:${session}:${challenge}`);
  const valid = await crypto.subtle.verify("Ed25519", key, proof, message);
  live();
  if (!valid) refuse("hello");
  return session;
}

async function handshake(scope: Scope, socket: WebSocket, challenge: string, end: number, live: () => void) {
  let opened = false, received = false;
  const timeout = (): RelayCode => opened ? "hello" : "offline";
  return bounded(scope, end, timeout, signal => new Promise<string>((resolve, reject) => {
    const ready = () => {
      if (signal.aborted || current(scope) >= end) refuse(timeout());
      live();
    };
    const open = () => { opened = true; };
    const message = (event: MessageEvent) => {
      try {
        ready();
        if (!opened || received) refuse("hello");
        received = true;
        void verifyHello(event.data, scope.pin.relay, challenge, ready).then(resolve, error => {
          reject(new Refusal(reason(error, "hello")));
        });
      } catch (error) {
        reject(error);
      }
    };
    socket.addEventListener("open", open);
    socket.addEventListener("message", message);
    signal.addEventListener("abort", () => {
      socket.removeEventListener("open", open);
      socket.removeEventListener("message", message);
    }, { once: true });
  }));
}

function fresh(checkedAt: number, now: number): boolean {
  return !!tip && now - checkedAt < freshness && now - tip.progress < freshness;
}

function guardFrames(scope: Scope, firstRead: number, live: () => number,
  close: (code: RelayCode) => void): RelayConnection["guard"] {
  let checkedAt = firstRead;
  let acting = false;
  let refreshing: Promise<void> | undefined;

  async function refresh() {
    try {
      const report = await checkRelay(scope.config, scope.signal);
      const now = live();
      if (report.reason || report.checkedAt === null || !fresh(report.checkedAt, now)) refuse(report.reason ?? "unknown");
      checkedAt = report.checkedAt;
    } catch (error) {
      close(reason(error));
    } finally {
      refreshing = undefined;
    }
  }

  return async function guard<T>(signal: AbortSignal, action: RelayAction<T>): Promise<RelayResult<T>> {
    function allowed() {
      if (signal.aborted) refuse("cancelled");
      const permission = action.talkAllowed();
      if (permission !== true) refuse(permission === false ? "denied" : "unknown");
      const now = live();
      if (!isUint(action.until) || !isUint(action.until + 1)) refuse();
      if (now > action.until) refuse("expired");
      if (signal.aborted) refuse("cancelled");
      return now;
    }
    try {
      // Defer a reentrant caller until the synchronous action returns.
      if (acting) await Promise.resolve();
      const now = allowed();
      if (refreshing || !fresh(checkedAt, now)) {
        refreshing ??= refresh();
        const pending = refreshing;
        await bounded({ ...scope, signal }, action.until + 1, () => "expired", () => pending);
        allowed();
      }
      if (!fresh(checkedAt, allowed())) refuse();
      acting = true;
      try {
        return { ok: true, value: action.run() };
      } finally {
        acting = false;
      }
    } catch (error) {
      return { ok: false, code: reason(error) };
    }
  };
}

export async function connectRelay(config: RelayConfig, signal: AbortSignal,
  onReport?: (report: Readonly<RelayReport>) => void): Promise<RelayResult<RelayConnection>> {
  const life = new AbortController();
  let socket: WebSocket | undefined;
  let closed: RelayCode | undefined;
  const cancel = () => close("cancelled");
  const lost = () => close("offline");
  function close(code: RelayCode) {
    if (closed) return;
    closed = code;
    connections.delete(close);
    signal.removeEventListener("abort", cancel);
    life.abort();
    socket?.removeEventListener("error", lost);
    socket?.removeEventListener("close", lost);
    try { socket?.close(); } catch {}
  }

  try {
    const root = config.rpcUrl;
    const report = await checkRelay(config, signal);
    onReport?.(report);
    if (report.reason || report.status !== "ready" || report.checkedAt === null) refuse(report.reason ?? "unknown");
    const scope = { config, root, signal: life.signal, pin: installation(config) };
    const checkedAt = report.checkedAt;
    const now = current({ ...scope, signal });
    if (now >= checkedAt + 30_000 || !fresh(checkedAt, now)) refuse();
    const challenge = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
    const url = `${scope.pin.relay.origin}/?hello=${challenge}`;
    const end = Math.min(checkedAt + 30_000, now + 10_000);
    if (signal.aborted || current(scope) >= end) refuse(signal.aborted ? "cancelled" : "offline");
    try { socket = new WebSocket(url); } catch { refuse("offline"); }
    if (signal.aborted) refuse("cancelled");
    signal.addEventListener("abort", cancel, { once: true });
    connections.add(close);
    socket.addEventListener("close", lost);
    socket.addEventListener("error", lost);

    function live(): number {
      try {
        if (closed) refuse(closed);
        const at = current(scope);
        if (!socket || socket.readyState !== 1 || socket.url !== url) refuse("offline");
        return at;
      } catch (error) {
        close(reason(error));
        throw error;
      }
    }

    const session = await handshake(scope, socket, challenge, end, live);
    const at = live();
    if (at >= end) refuse("hello");
    if (!fresh(checkedAt, at)) refuse();
    const guard = guardFrames(scope, checkedAt, live, close);
    return { ok: true, value: Object.freeze({ socket, session, guard, close: lost }) };
  } catch (error) {
    close(reason(error));
    return { ok: false, code: closed ?? "unknown" };
  }
}
