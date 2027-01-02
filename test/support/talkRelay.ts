import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { RelayConfig } from "../../src/wire/talkRelay.js";

type Role = "buyer" | "seller" | "outsider";
type Example = {
  entry: { origin: string; nodeKey: string; l2psUid: string };
  seeds: Record<"buyer" | "seller" | "node", string> & { outsider?: string };
  frames: { url: string; hello: { timestamp: number; payload: { session: string } } };
};
type Frame = { type: string; payload: Record<string, unknown>; timestamp: number; requestId?: string };
type Trace = { role: Role; direction: "in" | "out"; raw: string };
type Row = {
  id: string; timestamp: number; from: string; to: string; l2psUid: string;
  encrypted: { nonce: string; ciphertext: string; ephemeralKey: string }; messageHash: string;
  l2psTxHash: string | null; status: "delivered" | "queued" | "sent";
};
type Fault = {
  role?: Role;
  type: string;
  effect: "drop" | "disconnect" | "duplicate" | "reorder" | "corrupt" | "delay" | "rate" | "blocked"
    | "crash-before" | "crash-after";
  ms?: number;
  change?: (frame: Frame) => void;
};
type RecordBase = { role: string; jobId: string; revision: number };

const hash = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
const isAccount = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const wire = (v: unknown) => JSON.stringify(v, (_, obj) => obj && typeof obj === "object" && !Array.isArray(obj)
  ? Object.fromEntries(Object.keys(obj).sort().map(k => [k, obj[k]])) : obj);
const domain = "l2ps-im:v2";
const origins = ["wss://relay.purchase.test", "wss://relay.invalid", "wss://talk.example.invalid"];
const frameLimit = 1024 * 1024;

function decode(value: unknown, length: number) {
  if (typeof value !== "string" || value.length !== Math.ceil(length * 4 / 3)) return;
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length === length && bytes.toString("base64url") === value) return bytes;
}

function actor(seed: string) {
  const prefix = Buffer.from([48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 112, 4, 34, 4, 32]);
  const key = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([prefix, Buffer.from(seed, "hex")]) });
  const publicKey = createPublicKey(key);
  return {
    publicKey, account: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    proof: (text: string) => sign(null, Buffer.from(text), key).toString("hex"),
  };
}

function store(records: Map<string, RecordBase>, write: (op: string, commit: () => void) => void) {
  const id = (role: string, jobId: string) => JSON.stringify([role, jobId]);
  return {
    load(role: string, jobId: string) {
      const row = records.get(id(role, jobId));
      return row ? { status: "ok", record: structuredClone(row) } as const : { status: "missing" } as const;
    },
    create<T extends RecordBase>(row: T) {
      const index = id(row.role, row.jobId);
      const old = records.get(index);
      if (old) return wire(old) === wire(row) ? { status: "existing", record: structuredClone(old) } as const
        : { status: "conflict", reason: "different record" } as const;
      write("create", () => records.set(index, structuredClone(row)));
      return { status: "created", record: structuredClone(row) } as const;
    },
    compareAndSwap<T extends RecordBase>(role: string, jobId: string, revision: number, row: T) {
      const index = id(role, jobId);
      const old = records.get(index);
      if (!old) return { status: "missing" } as const;
      if (old.revision !== revision || row.revision !== revision + 1 || role !== row.role || jobId !== row.jobId)
        return { status: "stale" } as const;
      write("compareAndSwap", () => records.set(index, structuredClone(row)));
      return { status: "written", record: structuredClone(row) } as const;
    },
  };
}

/** A local WebSocket peer. The clock moves only on advance, including advance(0) for open events. */
export function createRelayStandIn(examples: Example | { rules: Example }, chainId = 12345) {
  const sample = "rules" in examples ? examples.rules : examples;
  const { entry, seeds, frames } = sample;
  const fixed = (label: string) => hash(seeds.node + "/" + label);
  const node = actor(seeds.node);
  const nodeKey = node.account, ownName = "0x" + nodeKey; // The node writes its own key with 0x.
  const l2psUid = "dacs-p2-testnet";
  const { origin } = entry;
  if (!origins.includes(origin) || entry.nodeKey !== nodeKey || entry.l2psUid !== l2psUid) throw new Error("relay pin");
  const people = { buyer: actor(seeds.buyer), seller: actor(seeds.seller), outsider: actor(seeds.outsider ?? fixed("outsider")) };
  const faults: Fault[] = [];
  const trace: Trace[] = [];
  const online = new Map<string, Socket>();
  const sockets = new Set<Socket>();
  const rows: Row[] = [];
  const queued = new Set<Row>(), waited = new Set<Row>();
  const used = new Set<string>(); // Accepted proofs, for all connections of this run.
  const timers: { at: number; run: () => void }[] = [];
  let now = frames.hello.timestamp;

  function take(role: Role, type: string) {
    const index = faults.findIndex(f => (!f.role || f.role === role) && f.type === type);
    if (index >= 0) return faults.splice(index, 1)[0];
  }

  function after(ms: number) {
    if (!Number.isSafeInteger(ms) || ms < 0 || !Number.isSafeInteger(now + ms)) throw new RangeError("elapsed time");
    return now + ms;
  }

  function later(ms: number, run: () => void) {
    timers.push({ at: after(ms), run });
    timers.sort((a, b) => a.at - b.at);
  }

  function advance(ms: number) {
    const end = after(ms);
    while (timers.length && timers[0]!.at <= end) {
      const task = timers.shift()!;
      now = task.at;
      task.run();
    }
    now = end;
  }

  class Socket extends EventTarget {
    readyState = 0;
    readonly account: string;
    private readonly held: Record<Trace["direction"], (() => void)[]> = { in: [], out: [] };
    private lastProof = -1;
    private lastActivity = now;

    constructor(readonly role: Role, readonly url: string, readonly session: string, challenge: string) {
      super();
      this.account = people[role].account;
      sockets.add(this);
      later(0, () => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
        const data = node.proof([domain, "hello", ownName, session, challenge].join(":"));
        this.emit("hello", { nodeKey: ownName, session, proofDomain: domain, signature: { type: "ed25519", data } });
        this.watchIdle();
      });
    }

    private watchIdle() {
      const left = this.lastActivity + 120_000 - now;
      if (this.readyState !== 1) return;
      if (left <= 0) this.close();
      else later(left, () => this.watchIdle());
    }

    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.held.in.length = this.held.out.length = 0;
      sockets.delete(this);
      if (online.get(this.account) === this) {
        online.delete(this.account);
        this.tellOthers("peer_left");
      }
      this.dispatchEvent(new Event("close"));
    }

    private tellOthers(type: "peer_joined" | "peer_left") {
      for (const other of [...online.values()]) if (other !== this) other.emit(type, { publicKey: this.account });
    }

    private dispatch(direction: Trace["direction"], frame: Frame, fault: Fault | undefined, action: () => void) {
      if (fault?.effect === "drop") return;
      if (fault?.effect === "disconnect") return this.close();
      if (fault?.effect === "corrupt") {
        if (fault.change) fault.change(frame);
        else frame.type = "invalid";
      }
      if (fault?.effect === "delay") return later(fault.ms ?? 1, () => { if (this.readyState === 1) action(); });
      const queue = this.held[direction];
      if (fault?.effect === "reorder") {
        queue.push(action);
        return;
      }
      const held = queue.splice(0);
      action();
      if (fault?.effect === "duplicate" && this.readyState === 1) action();
      for (const release of held) {
        if (this.readyState !== 1) break;
        release();
      }
    }

    emit(type: string, payload: Frame["payload"], requestId?: string) {
      const frame = { type, payload: structuredClone(payload), timestamp: now, requestId };
      this.dispatch("in", frame, take(this.role, type), () => {
        if (this.readyState !== 1) return;
        const raw = wire(frame);
        if (Buffer.byteLength(raw) > frameLimit) return this.close();
        trace.push({ role: this.role, direction: "in", raw });
        this.dispatchEvent(new MessageEvent("message", { data: raw }));
      });
    }

    send(raw: string) {
      if (this.readyState !== 1) throw new Error("closed");
      if (Buffer.byteLength(raw) > frameLimit) return this.close();
      this.lastActivity = now;
      trace.push({ role: this.role, direction: "out", raw });
      const frame: Frame = JSON.parse(raw);
      const fault = take(this.role, frame.type);
      if (fault?.effect === "rate") return this.emit("error", { code: "RATE_LIMITED", message: "rate limited", retryAfterMs: fault.ms ?? 1100 }, frame.requestId);
      if (fault?.effect === "blocked") return this.emit("error", { code: "L2PS_DISABLED", message: "blocked" }, frame.requestId);
      this.dispatch("out", frame, fault, () => this.receive(frame, fault));
    }

    private valid(frame: Frame, subject: unknown) {
      const { timestamp, type, payload: { proof } } = frame;
      if (!isAccount(subject) || !Number.isSafeInteger(timestamp) || Math.abs(timestamp - now) > 300_000 ||
          timestamp <= this.lastProof || typeof proof !== "string" || !/^[0-9a-f]{128}$/.test(proof) || used.has(proof)) return false;
      const text = [domain, type, ownName, this.session, l2psUid, subject, timestamp].join(":");
      if (!verify(null, Buffer.from(text), people[this.role].publicKey, Buffer.from(proof, "hex"))) return false;
      used.add(proof);
      this.lastProof = timestamp;
      return true;
    }

    private receive(frame: Frame, fault?: Fault) {
      const { type, requestId, payload: p } = frame;
      const refuse = () => this.emit("error", { code: "INVALID_MESSAGE", message: "invalid" }, requestId);
      if (!requestId || !p) return refuse();
      if (type === "register") {
        if (online.get(this.account) === this || p.publicKey !== this.account || p.l2psUid !== l2psUid ||
            !this.valid(frame, p.publicKey)) return refuse();
        // The new connection takes the place first, so the others see it join and never see the old one leave.
        const replaced = online.get(this.account);
        online.set(this.account, this);
        replaced?.close();
        const onlinePeers = [...online.keys()].filter(account => account !== this.account);
        this.emit("registered", { success: true, publicKey: this.account, l2psUid, onlinePeers }, requestId);
        this.tellOthers("peer_joined");
        for (const row of queued) {
          if (row.to !== this.account || this.readyState !== 1) continue;
          queued.delete(row);
          this.push(row, true);
          row.status = "sent";
        }
        return;
      }
      if (online.get(this.account) !== this) return refuse();
      if (type === "history") {
        const { peerKey, before, beforeId } = p;
        if (p.limit !== 32 || !isAccount(peerKey) || !this.valid(frame, peerKey)) return refuse();
        const continuation = before !== undefined || beforeId !== undefined;
        if (continuation && (typeof before !== "number" || !Number.isSafeInteger(before) || before <= 0 ||
            typeof beforeId !== "string" || !beforeId || beforeId.includes("\0"))) return refuse();
        const matches = rows.filter(r =>
          ((r.from === this.account && r.to === peerKey) || (r.from === peerKey && r.to === this.account)) &&
          (!continuation || r.timestamp < Number(before) || (r.timestamp === before && r.id < String(beforeId))));
        const messages = matches.slice(0, 32);
        if (!continuation && messages.length === 32 && matches[32]?.timestamp === messages[0]!.timestamp) {
          const payload = { messages, hasMore: true };
          let size = Buffer.byteLength(wire({ type: "history_response", timestamp: now, requestId, payload }));
          while (matches[messages.length]?.timestamp === messages[0]!.timestamp) {
            const row = matches[messages.length]!;
            size += 1 + Buffer.byteLength(wire(row));
            // Only extend for a complete tie. A final page spells hasMore as false, one byte longer.
            if (size + Number(messages.length + 1 === matches.length) > frameLimit) {
              messages.length = 32;
              break;
            }
            messages.push(row);
          }
        }
        return this.emit("history_response", { messages, hasMore: messages.length < matches.length }, requestId);
      }
      if (type !== "send" || Object.keys(p).length !== 3 || !isAccount(p.to) || p.to === this.account ||
          !isAccount(p.messageHash) || !p.encrypted) return refuse();
      const { to, messageHash } = p;
      const encrypted = p.encrypted as Row["encrypted"];
      const combined = decode(encrypted.ciphertext, 16_400);
      if (Object.keys(encrypted).length !== 3 || !isAccount(encrypted.ephemeralKey) || !decode(encrypted.nonce, 12) ||
          !combined || hash(combined) !== messageHash) return refuse();
      const answer = (waiting: boolean, extra = {}) => waiting ? this.emit("message_queued", { messageHash, status: "queued", ...extra }, requestId)
        : this.emit("message_sent", { messageHash, l2psStatus: "submitted", ...extra }, requestId);
      const earlier = rows.find(r => r.from === this.account && r.to === to && r.messageHash === messageHash);
      // The node answers a repeat of a message that once waited in the queue as queued, also after it was delivered.
      if (earlier) return answer(waited.has(earlier), { duplicate: true });
      if (fault?.effect === "crash-before") return this.close();
      const recipient = online.get(to);
      const id = "m" + String(rows.length + 1).padStart(6, "0");
      const row: Row = { from: this.account, to, messageHash, encrypted, l2psUid, timestamp: now, id,
        l2psTxHash: hash("tx/" + id), status: recipient ? "delivered" : "queued" };
      rows.unshift(row);
      if (!recipient) for (const set of [queued, waited]) set.add(row);
      if (fault?.effect === "crash-after") return this.close();
      recipient?.push(row, false);
      answer(!recipient);
    }

    private push({ from, encrypted, messageHash }: Row, offline: boolean) {
      this.emit("message", { from, encrypted, messageHash, offline });
    }
  }

  const saved = new Map<Role, Map<string, Map<string, RecordBase>>>();
  const counts = { buyer: 0, seller: 0, outsider: 0 };
  const draws = { buyer: 0, seller: 0, outsider: 0 };
  const epochs = { buyer: 0, seller: 0, outsider: 0 };
  function host(role: Role) {
    const owner = people[role];
    const epoch = epochs[role];
    const alive = () => { if (epochs[role] !== epoch) throw new Error("stopped"); };
    const records = saved.get(role) ?? new Map<string, Map<string, RecordBase>>();
    saved.set(role, records);
    const stores = (name: string) => {
      const rows = records.get(name) ?? new Map<string, RecordBase>();
      records.set(name, rows);
      return store(rows, (op, commit) => {
        alive();
        const fault = take(role, name + "." + op);
        if (fault?.effect !== "crash-before") commit();
        if (fault?.effect === "crash-before" || fault?.effect === "crash-after") {
          stop(role);
          throw new Error("interrupted");
        }
      });
    };
    const config: RelayConfig = {
      relay: { origin, nodeKey, l2psUid }, chainIdentity: fixed("chain"), rpcUrl: "https://chain.example.invalid/",
      now: () => now, until: null,
      async read(body, signal) {
        alive();
        signal.throwIfAborted();
        const { message } = JSON.parse(body).params[0];
        const expected = { method: "nodeCall", params: [{ type: "nodeCall", message, sender: null, receiver: null,
          timestamp: null, data: {}, extra: "" }] };
        if (!isDeepStrictEqual(JSON.parse(body), expected)) throw new Error("invalid RPC");
        const blocked = take(role, message)?.effect === "blocked";
        const fork = { currentHeight: 10, activationHeight: null, activated: false };
        const results: Record<string, unknown> = {
          getNetworkInfo: { chainId, forks: { l2psGate: blocked ? { ...fork, activationHeight: 1, activated: true } : fork, l2psSettlement: fork } },
        };
        if (!Object.hasOwn(results, message)) throw new Error("unknown RPC");
        const bytes = Buffer.from(wire({ result: 200, response: results[message] }));
        return { status: 200, contentLength: String(bytes.length),
          body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }) };
      },
    };
    return {
      role, account: owner.account, config, now: config.now, stores: { lifecycle: stores("lifecycle"), talk: stores("talk") },
      randomBytes(size: number) {
        alive();
        if (!Number.isInteger(size) || size < 1 || size > 32) throw new RangeError("size");
        return Buffer.from(fixed("random/" + role + "/" + draws[role]++), "hex").subarray(0, size);
      },
      socket(url?: string) {
        alive();
        const id = role + "/" + counts[role];
        const prefix = origin + "/?hello=";
        const first = role === "buyer" && counts[role] === 0;
        const target = url ?? (first ? frames.url : prefix + fixed("challenge/" + id).slice(0, 32));
        const challenge = target.slice(prefix.length);
        if (!target.startsWith(prefix) || !/^[a-f0-9]{32}$/.test(challenge)) throw new Error("relay URL");
        counts[role]++;
        // One session for every connection, as in the node. Only a restart of the node changes it.
        return new Socket(role, target, frames.hello.payload.session, challenge);
      },
      proof(type: "register" | "history", session: string, subject: string, timestamp: number) {
        alive();
        return owner.proof(`${domain}:${type}:${ownName}:${session}:${l2psUid}:${subject}:${timestamp}`);
      },
    };
  }
  function stop(role: Role) {
    epochs[role]++;
    for (const socket of sockets) if (socket.role === role) socket.close();
  }
  return {
    host, advance, script: (...next: Fault[]) => { faults.push(...next); },
    frames: () => structuredClone(trace),
    restart(role: Role) { stop(role); return host(role); },
  };
}
