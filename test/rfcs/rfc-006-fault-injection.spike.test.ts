/**
 * RFC 006 spike: a deterministic fault-injection model of one payment attempt.
 *
 * The model follows the rail windows documented in
 * docs/rfcs/rfc-006-fault-injection-harness.md. It does not import a
 * production rail and it does not broadcast.
 *
 * Attempt order matches pay-DEM: lease a nonce, sign, journal, broadcast once,
 * then deliver the ack and the provider webhook
 * (src/rails/payDem.ts:1809-1821). A dropped ack is observed only after that
 * commit (test/rails/idempotency.test.ts:128-149,
 * test/rails/x402BuyerSettlement.test.ts:697-722).
 */
import { describe, expect, it } from "vitest";

const MAX_CLOCK_SKEW_MS = 60_000;

type FaultKind =
  | "drop-ack-after-commit"
  | "delay"
  | "reorder"
  | "duplicate"
  | "crash-between-sign-and-journal";

const FAULT_KINDS = [
  "drop-ack-after-commit",
  "delay",
  "reorder",
  "duplicate",
  "crash-between-sign-and-journal",
] as const satisfies readonly FaultKind[];

interface ScheduledFault {
  readonly kind: FaultKind;
  readonly magnitude: number;
}

interface FaultSchedule {
  readonly seed: number;
  readonly faults: readonly ScheduledFault[];
}

type SlotState = "leased" | "signed" | "journaled" | "broadcast" | "released";

interface Slot {
  nonce: number;
  settlementKey: string;
  state: SlotState;
  txHash: string | null;
}

interface JournalRecord {
  settlementKey: string;
  nonce: number;
  txHash: string;
  stage: "prepared" | "broadcast-intent";
}

interface ChainEffect {
  settlementKey: string;
  nonce: number;
  txHash: string;
}

interface Delivery {
  kind: "ack" | "webhook";
  settlementKey: string;
  txHash: string;
  copy: number;
}

interface World {
  nextNonce: number;
  slots: Slot[];
  journals: Map<string, JournalRecord>;
  /** Torn temp bodies. Readers never parse these. */
  torn: Map<string, string>;
  chain: ChainEffect[];
  deliveries: Delivery[];
  webhookApplies: number;
}

interface Clock {
  generatedAt: number;
  admittedAt: number;
  now: number;
}

interface DriveInput extends Clock {
  settlementKey: string;
  faults: readonly ScheduledFault[];
}

type AttemptStatus =
  | "acked"
  | "ack-dropped"
  | "crashed-before-journal"
  | "adopted"
  | "refused-skew"
  | "partial-write";

interface AttemptReport {
  status: AttemptStatus;
  settlementKey: string;
  nonce: number | null;
  broadcast: boolean;
}

interface ReplayTrace {
  seed: number;
  faults: readonly ScheduledFault[];
  attempts: readonly AttemptReport[];
  chain: readonly ChainEffect[];
  deliveries: readonly Delivery[];
  slots: readonly Slot[];
  leakedNonces: readonly number[];
  leakedSlots: readonly string[];
  webhookApplies: number;
}

const SETTLED_CLOCK: Clock = { generatedAt: 1_000, admittedAt: 1_000, now: 1_000 };

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function scheduleFaults(seed: number, length: number): FaultSchedule {
  if (!Number.isInteger(length) || length < 0) {
    throw new Error("fault schedule length must be a non-negative integer");
  }
  const next = createPrng(seed);
  const faults: ScheduledFault[] = [];
  for (let index = 0; index < length; index += 1) {
    const kind = FAULT_KINDS[Math.floor(next() * FAULT_KINDS.length)];
    if (kind === undefined) throw new Error("fault kind index underflow");
    faults.push({ kind, magnitude: 1 + Math.floor(next() * 3) });
  }
  return { seed, faults };
}

/** Pin the lost-ack fault and let the seed draw delivery faults only. */
function lostAckSchedule(seed: number): FaultSchedule {
  const drawn = scheduleFaults(seed, 5);
  return {
    seed,
    faults: [
      { kind: "drop-ack-after-commit", magnitude: 1 },
      ...drawn.faults.filter((fault) =>
        fault.kind === "delay" || fault.kind === "reorder" || fault.kind === "duplicate"),
    ],
  };
}

function createWorld(): World {
  return {
    nextNonce: 1,
    slots: [],
    journals: new Map(),
    torn: new Map(),
    chain: [],
    deliveries: [],
    webhookApplies: 0,
  };
}

/**
 * Same window as fixed-price seller admission: reject when the draft is
 * older than the skew budget or dated more than the budget ahead of now
 * (packages/dacs-node/src/fixedPriceX402Profile.ts:2097-2098).
 */
function clockAdmits(clock: Clock): boolean {
  return clock.generatedAt + MAX_CLOCK_SKEW_MS >= clock.admittedAt
    && clock.generatedAt <= clock.now + MAX_CLOCK_SKEW_MS;
}

function slotFor(world: World, settlementKey: string): Slot | undefined {
  return world.slots.find((slot) => slot.settlementKey === settlementKey);
}

function leaseSlot(world: World, settlementKey: string): Slot {
  const existing = slotFor(world, settlementKey);
  if (existing) {
    if (existing.state === "released") {
      throw new Error(`released nonce ${existing.nonce} cannot be reused`);
    }
    return existing;
  }
  const conflicting = world.slots.find((slot) =>
    slot.state === "leased" || slot.state === "signed" || slot.state === "journaled");
  if (conflicting) {
    throw new Error(
      `previous wallet write is unresolved; refusing a potentially conflicting nonce ${conflicting.nonce}`,
    );
  }
  const nonce = world.nextNonce;
  world.nextNonce += 1;
  const slot: Slot = { nonce, settlementKey, state: "leased", txHash: null };
  world.slots.push(slot);
  return slot;
}

function signSlot(slot: Slot): void {
  if (slot.txHash === null) slot.txHash = `tx:${slot.settlementKey}:${slot.nonce}`;
  if (slot.state === "leased") slot.state = "signed";
}

function releaseUnsigned(world: World, settlementKey: string): void {
  const slot = slotFor(world, settlementKey);
  if (!slot) throw new Error(`no slot for ${settlementKey}`);
  if (slot.state !== "leased" || slot.txHash !== null) {
    throw new Error("only an unsigned lease can be released");
  }
  slot.state = "released";
}

function readJournal(world: World, settlementKey: string): JournalRecord | null {
  return world.journals.get(settlementKey) ?? null;
}

function commitJournal(world: World, slot: Slot): void {
  if (slot.txHash === null || slot.state === "leased" || slot.state === "released") {
    throw new Error("journal requires a signed slot");
  }
  world.torn.set(slot.settlementKey, "{");
  world.journals.set(slot.settlementKey, {
    settlementKey: slot.settlementKey,
    nonce: slot.nonce,
    txHash: slot.txHash,
    stage: "prepared",
  });
  world.torn.delete(slot.settlementKey);
  if (slot.state === "signed") slot.state = "journaled";
}

/**
 * Abort after the torn temporary and before rename. The published map is
 * unchanged and the nonce stays signed.
 */
function injectPartialWrite(world: World, input: DriveInput): AttemptReport {
  if (!clockAdmits(input)) {
    return {
      status: "refused-skew",
      settlementKey: input.settlementKey,
      nonce: null,
      broadcast: false,
    };
  }
  if (world.journals.has(input.settlementKey)) {
    throw new Error("partial write cannot replace a published journal");
  }
  const slot = leaseSlot(world, input.settlementKey);
  signSlot(slot);
  world.torn.set(input.settlementKey, "{");
  return {
    status: "partial-write",
    settlementKey: input.settlementKey,
    nonce: slot.nonce,
    broadcast: false,
  };
}

function broadcastOnce(world: World, slot: Slot): boolean {
  if (slot.txHash === null) throw new Error("broadcast before sign");
  const existing = world.chain.find((effect) => effect.settlementKey === slot.settlementKey);
  if (existing) {
    if (existing.nonce !== slot.nonce || existing.txHash !== slot.txHash) {
      throw new Error("stale nonce cannot replace the journaled transfer");
    }
    return false;
  }
  world.chain.push({
    settlementKey: slot.settlementKey,
    nonce: slot.nonce,
    txHash: slot.txHash,
  });
  const journal = world.journals.get(slot.settlementKey);
  if (!journal || journal.nonce !== slot.nonce || journal.txHash !== slot.txHash) {
    throw new Error("broadcast requires the published journal for this nonce");
  }
  world.journals.set(slot.settlementKey, { ...journal, stage: "broadcast-intent" });
  slot.state = "broadcast";
  return true;
}

function applyDeliveries(
  world: World,
  slot: Slot,
  faults: readonly ScheduledFault[],
  options: { readonly includeAck?: boolean } = {},
): { ackDropped: boolean } {
  if (slot.txHash === null) throw new Error("delivery without a signed hash");
  const queue: Delivery[] = [];
  if (options.includeAck !== false) {
    queue.push({ kind: "ack", settlementKey: slot.settlementKey, txHash: slot.txHash, copy: 0 });
  }
  queue.push({ kind: "webhook", settlementKey: slot.settlementKey, txHash: slot.txHash, copy: 0 });
  let ackDropped = false;
  for (const fault of faults) {
    if (fault.kind === "drop-ack-after-commit") {
      ackDropped = true;
    } else if (fault.kind === "duplicate") {
      const webhookCount = queue.filter((item) => item.kind === "webhook").length;
      for (let copy = 0; copy < fault.magnitude; copy += 1) {
        queue.push({
          kind: "webhook",
          settlementKey: slot.settlementKey,
          txHash: slot.txHash,
          copy: webhookCount + copy,
        });
      }
    } else if (fault.kind === "reorder") {
      const left = queue[0];
      const right = queue[1];
      if (left !== undefined && right !== undefined) {
        queue[0] = right;
        queue[1] = left;
      }
    } else if (fault.kind === "delay") {
      for (let step = 0; step < fault.magnitude; step += 1) {
        const deferred = queue.shift();
        if (deferred) queue.push(deferred);
      }
    }
  }
  const visible = ackDropped ? queue.filter((item) => item.kind !== "ack") : queue;
  for (const delivery of visible) {
    world.deliveries.push(delivery);
    if (delivery.kind === "webhook") world.webhookApplies += 1;
  }
  return { ackDropped };
}

function driveAttempt(world: World, input: DriveInput): AttemptReport {
  if (!clockAdmits(input)) {
    return {
      status: "refused-skew",
      settlementKey: input.settlementKey,
      nonce: null,
      broadcast: false,
    };
  }
  const journal = readJournal(world, input.settlementKey);
  const landed = world.chain.find((effect) => effect.settlementKey === input.settlementKey);
  if (journal && landed) {
    const slot = slotFor(world, input.settlementKey);
    if (!slot || slot.txHash === null || slot.nonce !== journal.nonce) {
      throw new Error("settled key lost its nonce binding");
    }
    // A retry observes the committed effect. It may receive another provider
    // callback. It does not mint a fresh acknowledgement for the dropped one.
    const deliveryFaults = input.faults.filter((fault) =>
      fault.kind === "duplicate" || fault.kind === "delay" || fault.kind === "reorder");
    if (deliveryFaults.length > 0) {
      applyDeliveries(world, slot, deliveryFaults, { includeAck: false });
    }
    return {
      status: "adopted",
      settlementKey: input.settlementKey,
      nonce: journal.nonce,
      broadcast: false,
    };
  }
  if (!journal && input.faults.some((fault) => fault.kind === "crash-between-sign-and-journal")) {
    const slot = leaseSlot(world, input.settlementKey);
    signSlot(slot);
    return {
      status: "crashed-before-journal",
      settlementKey: input.settlementKey,
      nonce: slot.nonce,
      broadcast: false,
    };
  }
  const slot = leaseSlot(world, input.settlementKey);
  signSlot(slot);
  commitJournal(world, slot);
  const broadcast = broadcastOnce(world, slot);
  const { ackDropped } = applyDeliveries(world, slot, input.faults);
  return {
    status: ackDropped ? "ack-dropped" : "acked",
    settlementKey: input.settlementKey,
    nonce: slot.nonce,
    broadcast,
  };
}

function leakedNonces(world: World): number[] {
  const leaked: number[] = [];
  const seen = new Map<number, string>();
  for (const slot of world.slots) {
    if (seen.has(slot.nonce)) leaked.push(slot.nonce);
    seen.set(slot.nonce, slot.settlementKey);
    const journal = world.journals.get(slot.settlementKey);
    const effect = world.chain.find((item) => item.nonce === slot.nonce);
    if (slot.state === "released") {
      if (slot.txHash !== null || effect || journal) leaked.push(slot.nonce);
    } else if (slot.state === "leased" || slot.state === "signed") {
      if (journal || effect) leaked.push(slot.nonce);
      if (slot.state === "signed" && slot.txHash === null) leaked.push(slot.nonce);
    } else if (!journal || journal.nonce !== slot.nonce || journal.txHash !== slot.txHash) {
      leaked.push(slot.nonce);
    } else if (slot.state === "broadcast") {
      if (!effect || effect.settlementKey !== slot.settlementKey || effect.txHash !== slot.txHash) {
        leaked.push(slot.nonce);
      }
    } else if (effect) {
      leaked.push(slot.nonce);
    }
  }
  for (let nonce = 1; nonce < world.nextNonce; nonce += 1) {
    if (!seen.has(nonce)) leaked.push(nonce);
  }
  for (const effect of world.chain) {
    const journal = world.journals.get(effect.settlementKey);
    if (!journal || journal.nonce !== effect.nonce || journal.txHash !== effect.txHash) {
      leaked.push(effect.nonce);
    }
  }
  return leaked;
}

function leakedSlots(world: World): string[] {
  const leaked: string[] = [];
  const seen = new Set<string>();
  for (const slot of world.slots) {
    if (seen.has(slot.settlementKey)) leaked.push(slot.settlementKey);
    seen.add(slot.settlementKey);
  }
  return leaked;
}

function assertInvariants(world: World): void {
  const nonces = leakedNonces(world);
  if (nonces.length > 0) throw new Error(`leaked nonces: ${nonces.join(",")}`);
  const slots = leakedSlots(world);
  if (slots.length > 0) throw new Error(`leaked slots: ${slots.join(",")}`);
  for (const key of world.torn.keys()) {
    if (world.journals.has(key)) throw new Error(`torn journal published for ${key}`);
  }
  const counts = new Map<string, number>();
  for (const effect of world.chain) {
    counts.set(effect.settlementKey, (counts.get(effect.settlementKey) ?? 0) + 1);
  }
  for (const [key, count] of counts) {
    if (count > 1) throw new Error(`settlement ${key} landed ${count} times`);
  }
}

function snapshot(world: World): Pick<
  ReplayTrace,
  "chain" | "deliveries" | "slots" | "leakedNonces" | "leakedSlots" | "webhookApplies"
> {
  return {
    chain: world.chain.map((effect) => ({ ...effect })),
    deliveries: world.deliveries.map((delivery) => ({ ...delivery })),
    slots: world.slots.map((slot) => ({ ...slot })),
    leakedNonces: leakedNonces(world),
    leakedSlots: leakedSlots(world),
    webhookApplies: world.webhookApplies,
  };
}

function replayLostAck(seed: number): ReplayTrace {
  const schedule = lostAckSchedule(seed);
  const world = createWorld();
  const key = "pay-dem:job-1:0";
  const first = driveAttempt(world, { settlementKey: key, faults: schedule.faults, ...SETTLED_CLOCK });
  const second = driveAttempt(world, { settlementKey: key, faults: [], ...SETTLED_CLOCK });
  assertInvariants(world);
  return {
    seed,
    faults: schedule.faults,
    attempts: [first, second],
    ...snapshot(world),
  };
}

describe("RFC 006 fault-injection spike", () => {
  it("draws a stable fault schedule from the seed", () => {
    expect(scheduleFaults(0x6, 8)).toEqual(scheduleFaults(0x6, 8));
    expect(scheduleFaults(0x6, 8)).not.toEqual(scheduleFaults(0x7, 8));
    const schedule = scheduleFaults(0x6, 8);
    expect(schedule.faults).toHaveLength(8);
    for (const fault of schedule.faults) {
      expect(FAULT_KINDS).toContain(fault.kind);
      expect(fault.magnitude).toBeGreaterThanOrEqual(1);
      expect(fault.magnitude).toBeLessThanOrEqual(3);
    }
  });

  it("replays a seeded lost acknowledgement and retry as one settlement", () => {
    for (let seed = 1; seed <= 48; seed += 1) {
      const trace = replayLostAck(seed);
      expect(replayLostAck(seed)).toEqual(trace);
      expect(trace.faults[0]).toEqual({ kind: "drop-ack-after-commit", magnitude: 1 });
      expect(trace.attempts[0]).toMatchObject({
        status: "ack-dropped",
        settlementKey: "pay-dem:job-1:0",
        nonce: 1,
        broadcast: true,
      });
      expect(trace.attempts[1]).toMatchObject({
        status: "adopted",
        nonce: 1,
        broadcast: false,
      });
      expect(trace.chain).toEqual([{
        settlementKey: "pay-dem:job-1:0",
        nonce: 1,
        txHash: "tx:pay-dem:job-1:0:1",
      }]);
      expect(trace.slots).toEqual([{
        nonce: 1,
        settlementKey: "pay-dem:job-1:0",
        state: "broadcast",
        txHash: "tx:pay-dem:job-1:0:1",
      }]);
      expect(trace.leakedNonces).toEqual([]);
      expect(trace.leakedSlots).toEqual([]);
      expect(trace.webhookApplies).toBeGreaterThanOrEqual(1);
      expect(trace.deliveries.some((delivery) => delivery.kind === "ack")).toBe(false);
    }
  });

  it("keeps two seeds' lost-ack ledgers identical when their delivery traces differ", () => {
    const left = replayLostAck(1);
    let right = replayLostAck(2);
    for (let seed = 3; seed <= 64 && JSON.stringify(left.deliveries) === JSON.stringify(right.deliveries); seed += 1) {
      right = replayLostAck(seed);
    }
    expect(left.deliveries).not.toEqual(right.deliveries);
    expect(left.chain).toEqual(right.chain);
    expect(left.leakedNonces).toEqual([]);
    expect(right.leakedNonces).toEqual([]);
  });

  it("holds the signed nonce across a crash before the journal and broadcasts once", () => {
    const world = createWorld();
    const key = "pay-dem:job-1:0";
    const crash: ScheduledFault = { kind: "crash-between-sign-and-journal", magnitude: 1 };
    const first = driveAttempt(world, { settlementKey: key, faults: [crash], ...SETTLED_CLOCK });
    expect(first).toEqual({
      status: "crashed-before-journal",
      settlementKey: key,
      nonce: 1,
      broadcast: false,
    });
    expect(readJournal(world, key)).toBeNull();
    expect(world.chain).toEqual([]);
    expect(world.slots[0]).toMatchObject({ nonce: 1, state: "signed" });

    const second = driveAttempt(world, { settlementKey: key, faults: [], ...SETTLED_CLOCK });
    expect(second).toMatchObject({ status: "acked", nonce: 1, broadcast: true });
    expect(world.nextNonce).toBe(2);
    expect(world.chain).toHaveLength(1);
    assertInvariants(world);
  });

  it("refuses a second nonce while the signed write is unresolved", () => {
    const world = createWorld();
    driveAttempt(world, {
      settlementKey: "pay-dem:job-a:0",
      faults: [{ kind: "crash-between-sign-and-journal", magnitude: 1 }],
      ...SETTLED_CLOCK,
    });
    expect(() => driveAttempt(world, {
      settlementKey: "pay-dem:job-b:0",
      faults: [],
      ...SETTLED_CLOCK,
    })).toThrow(/refusing a potentially conflicting nonce 1/);
    expect(world.nextNonce).toBe(2);
    expect(world.chain).toEqual([]);
    expect(leakedNonces(world)).toEqual([]);
    expect(leakedSlots(world)).toEqual([]);
  });

  it("does not admit a torn journal or release its nonce", () => {
    const world = createWorld();
    const key = "pay-dem:job-1:0";
    const torn = injectPartialWrite(world, { settlementKey: key, faults: [], ...SETTLED_CLOCK });
    expect(torn).toMatchObject({ status: "partial-write", nonce: 1, broadcast: false });
    expect(world.torn.get(key)).toBe("{");
    expect(readJournal(world, key)).toBeNull();
    expect(world.slots[0]).toMatchObject({ state: "signed", nonce: 1 });

    const retry = driveAttempt(world, { settlementKey: key, faults: [], ...SETTLED_CLOCK });
    expect(retry).toMatchObject({ status: "acked", nonce: 1, broadcast: true });
    expect(world.torn.has(key)).toBe(false);
    expect(readJournal(world, key)).toMatchObject({ nonce: 1, stage: "broadcast-intent" });
    expect(world.chain).toHaveLength(1);
    assertInvariants(world);
  });

  it("applies duplicate, reorder, and delay without a second settlement", () => {
    const key = "ap2:job-1:0";
    const plain = createWorld();
    driveAttempt(plain, { settlementKey: key, faults: [], ...SETTLED_CLOCK });
    expect(plain.deliveries.map((delivery) => delivery.kind)).toEqual(["ack", "webhook"]);
    expect(plain.webhookApplies).toBe(1);

    const reordered = createWorld();
    driveAttempt(reordered, {
      settlementKey: key,
      faults: [{ kind: "reorder", magnitude: 1 }],
      ...SETTLED_CLOCK,
    });
    expect(reordered.deliveries.map((delivery) => delivery.kind)).toEqual(["webhook", "ack"]);

    const delayed = createWorld();
    driveAttempt(delayed, {
      settlementKey: key,
      faults: [{ kind: "delay", magnitude: 1 }],
      ...SETTLED_CLOCK,
    });
    expect(delayed.deliveries.map((delivery) => delivery.kind)).toEqual(["webhook", "ack"]);

    const duplicated = createWorld();
    const first = driveAttempt(duplicated, {
      settlementKey: key,
      faults: [{ kind: "duplicate", magnitude: 2 }],
      ...SETTLED_CLOCK,
    });
    const second = driveAttempt(duplicated, {
      settlementKey: key,
      faults: [{ kind: "duplicate", magnitude: 2 }],
      ...SETTLED_CLOCK,
    });
    expect(first).toMatchObject({ status: "acked", broadcast: true, nonce: 1 });
    expect(second).toMatchObject({ status: "adopted", broadcast: false, nonce: 1 });
    expect(duplicated.chain).toHaveLength(1);
    expect(duplicated.webhookApplies).toBe(6);
    expect(duplicated.deliveries.filter((delivery) => delivery.kind === "webhook")).toHaveLength(6);
    assertInvariants(duplicated);
    assertInvariants(reordered);
    assertInvariants(delayed);
  });

  it("refuses a skewed clock before leasing a slot", () => {
    const world = createWorld();
    const key = "x402:job-1:0";
    const ahead = driveAttempt(world, {
      settlementKey: key,
      faults: [],
      generatedAt: 60_001,
      admittedAt: 0,
      now: 0,
    });
    const behind = driveAttempt(world, {
      settlementKey: key,
      faults: [],
      generatedAt: 0,
      admittedAt: 60_001,
      now: 60_001,
    });
    expect(ahead.status).toBe("refused-skew");
    expect(behind.status).toBe("refused-skew");
    expect(world.slots).toEqual([]);
    expect(world.nextNonce).toBe(1);
    expect(world.chain).toEqual([]);

    const boundary = driveAttempt(world, {
      settlementKey: key,
      faults: [],
      generatedAt: 0,
      admittedAt: 60_000,
      now: 0,
    });
    expect(boundary).toMatchObject({ status: "acked", nonce: 1, broadcast: true });
    assertInvariants(world);
  });

  it("keeps a released unsigned nonce in the ledger and does not reuse it", () => {
    const world = createWorld();
    const slot = leaseSlot(world, "pay-dem:abandoned:0");
    expect(slot).toMatchObject({ nonce: 1, state: "leased", txHash: null });
    releaseUnsigned(world, "pay-dem:abandoned:0");
    const next = driveAttempt(world, {
      settlementKey: "pay-dem:job-1:0",
      faults: [],
      ...SETTLED_CLOCK,
    });
    expect(next).toMatchObject({ nonce: 2, broadcast: true });
    expect(() => leaseSlot(world, "pay-dem:abandoned:0")).toThrow(/cannot be reused/);
    expect(world.slots.map((item) => item.nonce)).toEqual([1, 2]);
    assertInvariants(world);
  });

  it("preserves the invariants for every drawn five-kind schedule", () => {
    const seen = new Set<FaultKind>();
    for (let seed = 1; seed <= 64; seed += 1) {
      const schedule = scheduleFaults(seed, 6);
      for (const fault of schedule.faults) seen.add(fault.kind);
      const world = createWorld();
      const key = "pay-dem:drawn:0";
      const first = driveAttempt(world, { settlementKey: key, faults: schedule.faults, ...SETTLED_CLOCK });
      const recovery = schedule.faults.filter((fault) => fault.kind !== "crash-between-sign-and-journal");
      const second = driveAttempt(world, { settlementKey: key, faults: recovery, ...SETTLED_CLOCK });
      expect([first.broadcast, second.broadcast].filter(Boolean)).toHaveLength(1);
      expect(first.nonce).toBe(second.nonce);
      expect(world.chain).toHaveLength(1);
      assertInvariants(world);
      expect(replayTrace(seed)).toEqual(replayTrace(seed));
    }
    expect([...seen].sort()).toEqual([...FAULT_KINDS].sort());
  });
});

function replayTrace(seed: number): ReplayTrace {
  const schedule = scheduleFaults(seed, 6);
  const world = createWorld();
  const key = "pay-dem:drawn:0";
  const first = driveAttempt(world, { settlementKey: key, faults: schedule.faults, ...SETTLED_CLOCK });
  const recovery = schedule.faults.filter((fault) => fault.kind !== "crash-between-sign-and-journal");
  const second = driveAttempt(world, { settlementKey: key, faults: recovery, ...SETTLED_CLOCK });
  assertInvariants(world);
  return {
    seed,
    faults: schedule.faults,
    attempts: [first, second],
    ...snapshot(world),
  };
}
