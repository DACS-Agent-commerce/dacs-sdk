import { historyPage, readBox, readFrame, isRegistered, sendNotice, type Box, type Cursor, type Frame } from "./talkFrameReader.js";
import { parseRelay, type connectRelay, type RelayCode, type RelayConfig, type RelayConnection } from "./talkRelay.js";
import type { DeliveryCode } from "./talkDeliveryOrder.js";
import { isHash, isUint } from "./validate.js";

interface Proof {
  readonly jobId: string;
  readonly account: string;
  readonly session: string;
  readonly action: "register" | "history";
  readonly subject: string;
  readonly timestamp: number;
  readonly text: string;
}

// Prepare asynchronously. Start the effect synchronously under a fresh guard.
type FrameCode = RelayCode | DeliveryCode;
type Effect<T> = () => T | Promise<T>;

export interface FrameJob {
  jobId: string;
  peer: string;
  signal: AbortSignal;
  until: number;
  now(): number;
  talkAllowed(jobId: string): boolean;
  current(): boolean;
  reserve(proof: Proof): Promise<boolean>;
  sign(proof: Proof, signal: AbortSignal): Promise<Effect<string>>;
  persist(proof: Proof, signature: string): Promise<boolean>;
  stage(box: Box, observedAt: number, signal: AbortSignal, live: boolean): Promise<Effect<boolean | FrameCode>>;
  wake(reason: FrameCode): void;
}

function stop(code: FrameCode): never {
  throw code;
}

// A fixed origin keeps account pacing independent of wall clock adjustments.
function paceTime() {
  return Math.floor(performance.timeOrigin) + Math.floor(performance.now());
}

function failure(error: unknown) {
  const code = error === "clock" || error === "cancelled" || error === "denied" || error === "expired" ||
    error === "store" || error === "changed" || error === "missing" || error === "invalid" ||
    error === "waiting" || error === "agreement" || error === "conflict" ||
    error === "runtime" || error === "size" || error === "unknown" || error === "relay" || error === "hello" ? error : "offline";
  return code === "clock" ? { ok: false, code, status: "unknown", reason: "clock", state: "offline",
    text: "Your computer's clock went back. The connection is made again once the clock has caught up." } as const :
    { ok: false, code } as const;
}

type Result = ReturnType<typeof failure> | { ok: true };
type Delivery = { box: Box; observedAt: number };
interface Member {
  job: FrameJob;
  leave(): void;
  queue: Delivery[];
  held?: FrameCode;
  scan?: Promise<Result>;
  ready?: Link;
  draining?: Promise<void>;
}

interface Link {
  life: AbortController;
  reason?: RelayCode;
  connected: Promise<RelayConnection>;
  connection?: RelayConnection;
  registration?: Promise<Frame | undefined>;
  pending: Map<string, (frame?: Frame) => void>;
  lastProof: number;
}

// One instance per account and installed relay, owned by the account worker.
export function createTalkFrames(account: string, config: RelayConfig, connect: typeof connectRelay) {
  const relay = parseRelay(config.relay);
  const members = new Map<string, Member>();
  let active: Link | undefined;
  let closed = false;
  let serial = Promise.resolve();
  let sequence = 0, retryAt = 0, historyAt = 0;
  const sends: number[] = [];

  function permitted(job: FrameJob) {
    try { return job.talkAllowed(job.jobId) === true; }
    catch { return false; }
  }

  function check(job: FrameJob, link?: Link) {
    if (closed || job.signal.aborted || members.get(job.peer)?.job !== job) stop("cancelled");
    if (!permitted(job) || job.current() !== true) stop("denied");
    const now = job.now();
    if (!isUint(now) || !isUint(now + 10_000) || !isUint(job.until) || !isUint(job.until + 1)) stop("unknown");
    if (now > job.until) stop("expired");
    if (closed || job.signal.aborted) stop("cancelled");
    if (link && link !== active) stop(link.reason ?? "offline");
    return now;
  }

  function disconnect(link: Link, reason: RelayCode = "offline") {
    if (active !== link) return;
    active = undefined;
    link.reason = reason;
    link.life.abort();
    link.connection?.close();
    for (const complete of link.pending.values()) complete();
    for (const member of members.values()) {
      member.draining = undefined;
      member.scan = undefined;
      if (member.ready === link) {
        member.ready = undefined;
        member.job.wake(reason);
      }
    }
  }

  async function wait<T>(job: FrameJob, work: Promise<T> | null, link?: Link, delay?: number): Promise<T> {
    const now = check(job, link);
    let cancel!: () => void;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const interrupted = new Promise<T>((resolve, reject) => {
      cancel = () => {
        try {
          const at = check(job, link);
          if (work) timer = setTimeout(cancel, Math.min(job.until + 1 - at, 2_147_483_647));
          else resolve(undefined as T);
        } catch (error) { reject(error); }
      };
      job.signal.addEventListener("abort", cancel, { once: true });
      link?.life.signal.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(cancel, Math.min(job.until + 1 - now, delay ?? Infinity, 2_147_483_647));
    });
    try {
      const result = await (work ? Promise.race([work, interrupted]) : interrupted);
      check(job, link);
      return result;
    } finally {
      clearTimeout(timer);
      job.signal.removeEventListener("abort", cancel);
      link?.life.signal.removeEventListener("abort", cancel);
    }
  }

  async function guarded<T>(job: FrameJob, link: Link, action: (now: number) => T) {
    check(job, link);
    const result = await wait(job, link.connection!.guard(job.signal, {
      until: job.until, talkAllowed: () => permitted(job),
      run: () => {
        try {
          const value = Promise.resolve(action(check(job, link)));
          void value.catch(() => {});
          return { value };
        }
        catch (error) { return { error }; }
      },
    }), link);
    if (!result.ok) {
      if (result.code !== "cancelled" && result.code !== "expired" && result.code !== "denied") disconnect(link, result.code);
      stop(result.code);
    }
    if ("error" in result.value) throw result.value.error;
    return await wait(job, result.value.value, link);
  }

  async function apply<T>(job: FrameJob, link: Link, prepare: (signal: AbortSignal) => Promise<Effect<T>>) {
    const run = await guarded(job, link, () => prepare(job.signal));
    if (typeof run !== "function") stop("denied");
    return guarded(job, link, run);
  }

  function hold(member: Member, reason: FrameCode) {
    member.held = reason;
    member.ready = undefined;
    member.job.wake(reason);
  }

  function flush(member: Member, link: Link) {
    if (member.queue.length && member.ready === link && !member.scan && !member.draining) {
      void drain(member, link).catch(error => {
        if (member.ready === link) hold(member, failure(error).code);
      });
    }
  }

  function receive(link: Link, data: unknown) {
    if (link !== active) return;
    const frame = readFrame(data);
    if (!frame) return disconnect(link);
    if (frame.type === "peer_joined" || frame.type === "peer_left") return;
    if (frame.type === "error") {
      const delay = frame.payload.retryAfterMs;
      const now = paceTime();
      if (isUint(delay) && isUint(now + delay)) retryAt = Math.max(retryAt, now + delay);
      return disconnect(link);
    }
    if (frame.type === "message") {
      const member = members.get(String(frame.payload.from));
      if (!member || member.held) return;
      const box = readBox(frame.payload);
      if (!box) return;
      if (member.queue.length >= 16) return hold(member, "size");
      try {
        const observedAt = member.job.now();
        if (!isUint(observedAt)) stop("unknown");
        member.queue.push({ box, observedAt });
      } catch { return hold(member, "unknown"); }
      flush(member, link);
      return;
    }
    const finish = frame.requestId && link.pending.get(frame.requestId);
    if (finish) finish(frame);
    else disconnect(link);
  }

  async function open(link: Link) {
    if (link !== active) stop("cancelled");
    const result = await connect({ ...config, until: null }, link.life.signal);
    if (!result.ok) stop(result.code);
    const connection = result.value;
    if (link !== active || !isHash(connection.session) || connection.socket.readyState !== 1) {
      connection.close();
      stop(link !== active ? "cancelled" : "hello");
    }
    link.connection = connection;
    const { socket } = connection;
    socket.addEventListener("message", event => receive(link, event.data));
    for (const event of ["close", "error"]) socket.addEventListener(event, () => disconnect(link, connection.closeCode));
    return connection;
  }

  function dial(owner: Member): Link {
    const connected: Promise<RelayConnection> = Promise.resolve().then(() => open(link)).catch(error => {
      if (active === link) active = undefined;
      throw error;
    });
    const link: Link = { life: new AbortController(), connected, pending: new Map(), lastProof: -1 };
    active = link;
    for (const member of members.values()) {
      if (member === owner) continue;
      queueMicrotask(() => {
        const { job } = member;
        if (active !== link || member.scan || members.get(job.peer) !== member) return;
        void scanHistory(job).then(result => {
          if (!result.ok && !member.held && !member.ready && !member.scan && members.get(job.peer) === member) {
            job.wake(result.code);
          }
        });
      });
    }
    return link;
  }

  function exchange(link: Link, type: string, payload: object, timestamp: number) {
    const requestId = String(++sequence);
    const end = config.now() + 10_000;
    return new Promise<Frame | undefined>(resolve => {
      const timer = setTimeout(() => disconnect(link), 10_000);
      link.pending.set(requestId, frame => {
        clearTimeout(timer);
        link.pending.delete(requestId);
        if (!frame || config.now() >= end) {
          disconnect(link);
          resolve(undefined);
        } else resolve(frame);
      });
      try { link.connection!.socket.send(JSON.stringify({ type, payload, requestId, timestamp })); }
      catch { disconnect(link); }
    });
  }

  async function write(job: FrameJob, link: Link, type: Proof["action"] | "send", extra: object) {
    if (type === "register" && link.registration) return { response: link.registration };
    const due = type === "history" ? historyAt : type === "send" && sends.length === 4 ? sends[0]! + 1000 : 0;
    for (;;) {
      const now = check(job, link);
      const delay = Math.max(due - paceTime(), type === "send" ? 0 : link.lastProof + 1 - now);
      if (delay <= 0) break;
      await wait(job, null, link, delay);
    }
    let payload: object = extra;
    const timestamp = check(job, link);
    if (type !== "send") {
      link.lastProof = timestamp;
      const subject = type === "register" ? account : job.peer;
      const session = link.connection!.session;
      const text = ["l2ps-im:v2", type, "0x" + relay!.nodeKey, session, relay!.l2psUid, subject, timestamp].join(":");
      const proof = Object.freeze({ jobId: job.jobId, account, session, action: type, subject, timestamp, text });
      if (await guarded(job, link, () => job.reserve(proof)) !== true) stop("denied");
      const signature = await apply(job, link, signal => job.sign(proof, signal));
      if (typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature) ||
          await guarded(job, link, () => job.persist(proof, signature)) !== true) stop("denied");
      payload = { ...extra, proof: signature };
    }
    return await guarded(job, link, now => {
      if (type === "send" && members.get(job.peer)?.ready !== link) stop("offline");
      const at = paceTime();
      if (!isUint(at) || !isUint(at + 1100)) stop("unknown");
      if (type === "history") historyAt = at + 1100;
      if (type === "send") {
        sends.push(at);
        if (sends.length > 4) sends.shift();
      }
      const response = exchange(link, type, payload, type === "send" ? now : timestamp);
      if (type === "register") link.registration = response;
      return { response };
    });
  }

  async function request<T>(job: FrameJob, link: Link, type: Proof["action"] | "send", extra: object,
    accept: (frame: Frame) => T | null) {
    check(job, link);
    const turn = serial.then(() => write(job, link, type, extra));
    serial = turn.then(() => {}, () => {});
    const sent = await wait(job, turn, link);
    const frame = await wait(job, sent.response, link);
    if (!frame) stop("offline");
    const result = await guarded(job, link, () => accept(frame));
    if (result == null) {
      disconnect(link);
      stop("offline");
    }
    return result;
  }

  async function deliver(member: Member, link: Link, item: Delivery, seen: Set<string>) {
    const { box, observedAt } = item;
    const id = box.messageHash + box.encrypted.ephemeralKey + box.encrypted.nonce;
    if (seen.has(id)) return;
    const live = member.ready === link && !member.scan;
    const staged = await apply(member.job, link, signal => member.job.stage(box, observedAt, signal, live));
    if (staged !== true) stop(staged || "size");
    seen.add(id);
  }

  function drain(member: Member, link: Link, seen = new Set<string>()): Promise<void> {
    if (member.draining) return member.draining;
    const running = Promise.resolve().then(async () => {
      while (member.queue.length) {
        await deliver(member, link, member.queue[0]!, seen);
        check(member.job, link);
        member.queue.shift();
      }
    }).finally(() => { if (member.draining === running) member.draining = undefined; });
    return member.draining = running;
  }

  function register(job: FrameJob, link: Link) {
    return request(job, link, "register", { publicKey: account, l2psUid: relay!.l2psUid },
      frame => isRegistered(frame, account, relay!.l2psUid) || null);
  }

  async function scan(member: Member): Promise<Result> {
    const { job } = member;
    member.ready = undefined;
    try {
      check(job);
      if (paceTime() < retryAt) return failure("offline");
      member.held = undefined;
      const link = active ?? dial(member);
      await wait(job, link.connected, link);
      await register(job, link);
      const seen = new Set<string>();
      let cursor: Cursor | undefined;
      do {
        const extra = cursor ? { before: cursor.timestamp, beforeId: cursor.id } : {};
        const page = await request(job, link, "history", { peerKey: job.peer, limit: 32, ...extra },
          frame => frame.type === "history_response" ? historyPage(frame.payload, account, job.peer, relay!.l2psUid, cursor) : null);
        await drain(member, link, seen);
        if (member.held) stop(member.held);
        for (const box of page.boxes) await deliver(member, link, { box, observedAt: check(job, link) }, seen);
        cursor = page.next;
      } while (cursor);
      await drain(member, link, seen);
      check(job, link);
      if (member.held) stop(member.held);
      member.ready = link;
      return { ok: true };
    } catch (error) { return failure(error); }
  }

  function attach(job: FrameJob): Member | Promise<Result> {
    if (closed || job.signal?.aborted) return Promise.resolve(failure("cancelled"));
    if (!relay || !job.signal || !job.jobId || !isHash(account) || !isHash(job.peer) || job.peer === account ||
        [connect, config.now, config.read, job.now, job.current, job.talkAllowed, job.reserve, job.sign,
          job.persist, job.stage, job.wake].some(fn => typeof fn !== "function")) return Promise.resolve(failure("runtime"));
    let member = members.get(job.peer);
    if (member && member.job !== job) return Promise.resolve(failure("denied"));
    if (!member) {
      const leave = () => {
        members.delete(job.peer);
        if (!members.size && active) disconnect(active);
      };
      member = { job, queue: [], leave };
      members.set(job.peer, member);
      job.signal.addEventListener("abort", leave, { once: true });
    }
    return member;
  }

  function scanHistory(job: FrameJob): Promise<Result> {
    const member = attach(job);
    if (!("job" in member)) return member;
    if (member.scan) return member.scan;
    const running = scan(member).finally(() => {
      if (member.scan !== running) return;
      member.scan = undefined;
      if (member.ready) flush(member, member.ready);
    });
    return member.scan = running;
  }

  async function send(job: FrameJob, box: Box) {
    try {
      const link = active;
      if (!link || members.get(job.peer)?.ready !== link) stop("offline");
      const checked = readBox({ ...box });
      if (!checked) stop("denied");
      await request(job, link, "send", { to: job.peer, ...checked },
        frame => sendNotice(frame, checked.messageHash) || null);
      return { disposition: "indeterminate" } as const;
    } catch (error) { return failure(error); }
  }

  function close() {
    closed = true;
    for (const { job, leave } of members.values()) job.signal.removeEventListener("abort", leave);
    members.clear();
    if (active) disconnect(active);
  }
  return { scanHistory, send, close };
}
