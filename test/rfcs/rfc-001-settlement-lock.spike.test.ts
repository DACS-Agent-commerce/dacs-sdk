/**
 * Runnable spike for RFC 001. This file is the prototype.
 * It does not call production settlement stores.
 *
 * `afterObserve` pauses at the publish point so a test can prove exclusion.
 * The RFC signature has no hook.
 */
import { createHash, randomUUID } from "node:crypto";
import { open, link, unlink, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

type Stage = "fresh" | "reconcile";

type SettlementClaim =
  | { status: "acquired"; token: number; stage: Stage; expiresAt: number }
  | { status: "held"; token: number; owner: string; expiresAt: number }
  | { status: "outcome"; token: number }
  | { status: "conflict" };

interface ClaimInput {
  key: string;
  bindingHash: string;
  owner: string;
  now: number;
  leaseMs: number;
}

interface AcceptInput {
  key: string;
  bindingHash: string;
  owner: string;
  token: number;
  now: number;
}

interface CommitInput extends AcceptInput {
  outcome: string;
}

interface ObserveHook {
  afterObserve?: () => Promise<void>;
}

interface SettlementLock {
  claim(input: ClaimInput, hook?: ObserveHook): Promise<SettlementClaim>;
  accepts(input: AcceptInput): Promise<boolean>;
  commit(input: CommitInput): Promise<"recorded" | "stale" | "conflict">;
}

interface Row {
  bindingHash: string;
  token: number;
  owner: string;
  expiresAt: number;
  outcome?: string;
}

const directories: string[] = [];

afterEach(async () => {
  const pending = directories.splice(0);
  await Promise.all(pending.map((directory) => rm(directory, { recursive: true, force: true })));
});

function assertText(value: string, label: string): void {
  if (value.length === 0 || value.trim() !== value) {
    throw new Error(`${label} is empty`);
  }
}

function leaseExpiry(now: number, leaseMs: number): number {
  if (!Number.isSafeInteger(now) || now < 0 ||
      !Number.isSafeInteger(leaseMs) || leaseMs <= 0 ||
      now > Number.MAX_SAFE_INTEGER - leaseMs) {
    throw new Error("settlement lease timestamp or duration is invalid");
  }
  return now + leaseMs;
}

function validateClaim(input: ClaimInput): void {
  assertText(input.key, "settlement key");
  assertText(input.bindingHash, "binding hash");
  assertText(input.owner, "owner");
  leaseExpiry(input.now, input.leaseMs);
}

function validateAccept(input: AcceptInput): void {
  assertText(input.key, "settlement key");
  assertText(input.bindingHash, "binding hash");
  assertText(input.owner, "owner");
  if (!Number.isSafeInteger(input.token) || input.token <= 0 ||
      !Number.isSafeInteger(input.now) || input.now < 0) {
    throw new Error("settlement fence is invalid");
  }
}

function decide(row: Row | undefined, input: ClaimInput): { claim: SettlementClaim; row?: Row } {
  const expiresAt = leaseExpiry(input.now, input.leaseMs);
  if (row !== undefined && row.bindingHash !== input.bindingHash) {
    return { claim: { status: "conflict" } };
  }
  if (row?.outcome !== undefined) {
    return { claim: { status: "outcome", token: row.token } };
  }
  if (row !== undefined && row.expiresAt > input.now) {
    return {
      claim: {
        status: "held",
        token: row.token,
        owner: row.owner,
        expiresAt: row.expiresAt,
      },
    };
  }
  const token = row === undefined ? 1 : row.token + 1;
  if (!Number.isSafeInteger(token)) {
    throw new Error("settlement lease generation exhausted");
  }
  const next: Row = {
    bindingHash: input.bindingHash,
    token,
    owner: input.owner,
    expiresAt,
  };
  return {
    claim: {
      status: "acquired",
      token,
      stage: row === undefined ? "fresh" : "reconcile",
      expiresAt,
    },
    row: next,
  };
}

function judgeCommit(
  row: Row | undefined,
  input: CommitInput,
): "publish" | "recorded" | "stale" | "conflict" {
  assertText(input.outcome, "outcome");
  if (row === undefined) return "stale";
  if (row.bindingHash !== input.bindingHash) return "conflict";
  if (row.outcome !== undefined) {
    return row.outcome === input.outcome ? "recorded" : "conflict";
  }
  if (row.owner !== input.owner || row.token !== input.token || row.expiresAt <= input.now) {
    return "stale";
  }
  return "publish";
}

function accepts(row: Row | undefined, input: AcceptInput): boolean {
  return row !== undefined &&
    row.outcome === undefined &&
    row.bindingHash === input.bindingHash &&
    row.owner === input.owner &&
    row.token === input.token &&
    row.expiresAt > input.now;
}

class Mutex {
  #tail: Promise<void> = Promise.resolve();

  run<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#tail;
    let release: () => void = () => {};
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    const done = previous.then(operation);
    done.then(release, release);
    return done;
  }
}

function createTransactionLock(scope: "database" | "key"): SettlementLock {
  const rows = new Map<string, Row>();
  const database = new Mutex();
  const byKey = new Map<string, Mutex>();
  const mutexFor = (key: string): Mutex => {
    if (scope === "database") return database;
    const existing = byKey.get(key);
    if (existing !== undefined) return existing;
    const created = new Mutex();
    byKey.set(key, created);
    return created;
  };
  return {
    claim(input, hook) {
      validateClaim(input);
      return mutexFor(input.key).run(async () => {
        if (hook?.afterObserve !== undefined) await hook.afterObserve();
        const decision = decide(rows.get(input.key), input);
        if (decision.row !== undefined) rows.set(input.key, decision.row);
        return decision.claim;
      });
    },
    async accepts(input) {
      validateAccept(input);
      return mutexFor(input.key).run(async () => accepts(rows.get(input.key), input));
    },
    commit(input) {
      validateAccept(input);
      return mutexFor(input.key).run(async () => {
        const decision = judgeCommit(rows.get(input.key), input);
        if (decision !== "publish") return decision;
        const current = rows.get(input.key);
        if (current === undefined) return "stale";
        rows.set(input.key, { ...current, outcome: input.outcome });
        return "recorded";
      });
    },
  };
}

function errorCode(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "code" in error &&
      typeof (error as { code: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return undefined;
}

function keyDirectory(root: string, key: string): string {
  return join(root, createHash("sha256").update(key).digest("hex"));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseClaim(text: string, token: number): Row {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) ||
      typeof parsed.bindingHash !== "string" || parsed.bindingHash.length === 0 ||
      typeof parsed.owner !== "string" || parsed.owner.length === 0 ||
      parsed.token !== token ||
      typeof parsed.expiresAt !== "number" || !Number.isSafeInteger(parsed.expiresAt)) {
    throw new Error("corrupt settlement claim");
  }
  return {
    bindingHash: parsed.bindingHash,
    owner: parsed.owner,
    token,
    expiresAt: parsed.expiresAt,
  };
}

function parseOutcome(text: string, token: number): string {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || parsed.token !== token ||
      typeof parsed.outcome !== "string" || parsed.outcome.length === 0) {
    throw new Error("corrupt settlement outcome");
  }
  return parsed.outcome;
}

async function readLatest(directory: string): Promise<Row | undefined> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
  let token = 0;
  for (const name of names) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    const value = Number(name);
    if (value > token) token = value;
  }
  if (token === 0) return undefined;
  const claim = parseClaim(await readFile(join(directory, String(token)), "utf8"), token);
  try {
    const outcome = parseOutcome(
      await readFile(join(directory, `${token}.outcome`), "utf8"),
      token,
    );
    return { ...claim, outcome };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return claim;
    throw error;
  }
}

async function publishFile(directory: string, name: string, body: string, hook?: ObserveHook): Promise<boolean> {
  const temporary = join(directory, `.tmp-${randomUUID()}`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(body, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    if (hook?.afterObserve !== undefined) await hook.afterObserve();
    await link(temporary, join(directory, name));
    return true;
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  } finally {
    await unlink(temporary).catch((cleanup: unknown) => {
      if (errorCode(cleanup) !== "ENOENT") throw cleanup;
    });
  }
}

function createFsLinkLock(root: string): SettlementLock {
  const directoryFor = async (key: string): Promise<string> => {
    const directory = keyDirectory(root, key);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return directory;
  };
  return {
    async claim(input, hook) {
      validateClaim(input);
      const directory = await directoryFor(input.key);
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const decision = decide(await readLatest(directory), input);
        if (decision.row === undefined) return decision.claim;
        const published = await publishFile(
          directory,
          String(decision.row.token),
          JSON.stringify(decision.row),
          hook,
        );
        if (published) return decision.claim;
      }
      throw new Error("settlement lock claim did not converge");
    },
    async accepts(input) {
      validateAccept(input);
      return accepts(await readLatest(keyDirectory(root, input.key)), input);
    },
    async commit(input) {
      validateAccept(input);
      const directory = await directoryFor(input.key);
      const decision = judgeCommit(await readLatest(directory), input);
      if (decision !== "publish") return decision;
      const published = await publishFile(
        directory,
        `${input.token}.outcome`,
        JSON.stringify({ token: input.token, outcome: input.outcome }),
      );
      const latest = await readLatest(directory);
      if (latest === undefined || latest.token !== input.token) return "stale";
      if (!published && latest.outcome === undefined) {
        throw new Error("settlement outcome publish missing");
      }
      if (latest.outcome === undefined) return "stale";
      return latest.outcome === input.outcome ? "recorded" : "conflict";
    },
  };
}

async function openFsLock(): Promise<SettlementLock> {
  const root = await mkdirTemp();
  return createFsLinkLock(root);
}

async function mkdirTemp(): Promise<string> {
  const root = join(tmpdir(), `rfc001-settlement-lock-${randomUUID()}`);
  await mkdir(root, { mode: 0o700 });
  directories.push(root);
  return root;
}

function barrier(parties: number): () => Promise<void> {
  let arrived = 0;
  let open = false;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    if (open) return;
    arrived += 1;
    if (arrived >= parties) {
      open = true;
      release();
    }
    await gate;
  };
}

async function settleMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

const HASH = "binding-a";
const OTHER_HASH = "binding-b";
const KEY = "evm-erc20-usdc:job-1:0";

function claimInput(override: Partial<ClaimInput> = {}): ClaimInput {
  return {
    key: KEY,
    bindingHash: HASH,
    owner: "owner-a",
    now: 0,
    leaseMs: 1_000,
    ...override,
  };
}

interface Backend {
  name: string;
  exclusion: "database" | "key" | "link";
  open: () => Promise<SettlementLock>;
}

const backends: readonly Backend[] = [
  {
    name: "sqlite reserved lock",
    exclusion: "database",
    open: async () => createTransactionLock("database"),
  },
  {
    name: "postgres advisory lock",
    exclusion: "key",
    open: async () => createTransactionLock("key"),
  },
  {
    name: "filesystem link(2)",
    exclusion: "link",
    open: openFsLock,
  },
];

describe.each(backends)("$name", (backend) => {
  test("fencing tokens increase by one and a different binding does not mint one", async () => {
    const lock = await backend.open();
    const first = await lock.claim(claimInput());
    const secondKey = await lock.claim(claimInput({ key: "pay-dem:job-2:1", owner: "owner-b" }));
    expect(first).toEqual({ status: "acquired", token: 1, stage: "fresh", expiresAt: 1_000 });
    expect(secondKey).toEqual({ status: "acquired", token: 1, stage: "fresh", expiresAt: 1_000 });

    const conflict = await lock.claim(claimInput({ bindingHash: OTHER_HASH, owner: "owner-b" }));
    expect(conflict).toEqual({ status: "conflict" });
    expect(await lock.accepts({
      key: KEY, bindingHash: HASH, owner: "owner-a", token: 1, now: 0,
    })).toBe(true);

    const held = await lock.claim(claimInput({ owner: "owner-b", now: 999 }));
    expect(held).toEqual({ status: "held", token: 1, owner: "owner-a", expiresAt: 1_000 });

    const second = await lock.claim(claimInput({ owner: "owner-b", now: 1_000 }));
    const third = await lock.claim(claimInput({ owner: "owner-c", now: 2_000 }));
    expect(second).toEqual({ status: "acquired", token: 2, stage: "reconcile", expiresAt: 2_000 });
    expect(third).toEqual({ status: "acquired", token: 3, stage: "reconcile", expiresAt: 3_000 });
    expect(await lock.accepts({
      key: KEY, bindingHash: HASH, owner: "owner-a", token: 1, now: 2_000,
    })).toBe(false);
    expect(await lock.accepts({
      key: KEY, bindingHash: HASH, owner: "owner-b", token: 2, now: 2_000,
    })).toBe(false);
    expect(await lock.accepts({
      key: KEY, bindingHash: HASH, owner: "owner-c", token: 3, now: 2_000,
    })).toBe(true);
  });

  test("concurrent claims admit one owner", async () => {
    const lock = await backend.open();
    if (backend.exclusion === "link") {
      const parties = 5;
      let observed = 0;
      const arrive = barrier(parties);
      const results = await Promise.all(Array.from({ length: parties }, (_unused, index) =>
        lock.claim(claimInput({ owner: `owner-${index}` }), {
          afterObserve: async () => {
            observed += 1;
            await arrive();
          },
        })));
      expect(observed).toBe(parties);
      const acquired = results.filter((result) => result.status === "acquired");
      const held = results.filter((result) => result.status === "held");
      expect(acquired).toEqual([
        expect.objectContaining({ token: 1, stage: "fresh" }),
      ]);
      expect(held).toHaveLength(parties - 1);
      expect(held.every((result) => result.status === "held" && result.token === 1)).toBe(true);
      return;
    }

    let releaseFirst: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstInside = false;
    const first = lock.claim(claimInput({ owner: "owner-a" }), {
      afterObserve: async () => {
        firstInside = true;
        await gate;
      },
    });
    await settleMicrotasks();
    expect(firstInside).toBe(true);

    let sameKeyEntered = false;
    const sameKey = lock.claim(claimInput({ owner: "owner-b" }), {
      afterObserve: async () => {
        sameKeyEntered = true;
      },
    });
    await settleMicrotasks();
    expect(sameKeyEntered).toBe(false);

    let otherDone = false;
    const other = lock.claim(claimInput({ key: "other-job", owner: "owner-c" })).then((result) => {
      otherDone = true;
      return result;
    });
    await settleMicrotasks();
    if (backend.exclusion === "key") {
      expect(otherDone).toBe(true);
      await expect(other).resolves.toMatchObject({ status: "acquired", token: 1, stage: "fresh" });
    } else {
      expect(otherDone).toBe(false);
    }

    releaseFirst();
    await expect(first).resolves.toEqual({
      status: "acquired", token: 1, stage: "fresh", expiresAt: 1_000,
    });
    await expect(sameKey).resolves.toEqual({
      status: "held", token: 1, owner: "owner-a", expiresAt: 1_000,
    });
    expect(sameKeyEntered).toBe(true);
    if (backend.exclusion === "database") {
      await expect(other).resolves.toMatchObject({ status: "acquired", token: 1 });
    }
  });

  test("a stale owner is rejected after a successor claims", async () => {
    const lock = await backend.open();
    const first = await lock.claim(claimInput());
    expect(first.status).toBe("acquired");
    const successor = await lock.claim(claimInput({ owner: "owner-b", now: 1_000 }));
    expect(successor).toEqual({
      status: "acquired", token: 2, stage: "reconcile", expiresAt: 2_000,
    });

    expect(await lock.commit({
      key: KEY, bindingHash: HASH, owner: "owner-a", token: 1, now: 1_000, outcome: "tx-a",
    })).toBe("stale");
    expect(await lock.accepts({
      key: KEY, bindingHash: HASH, owner: "owner-a", token: 1, now: 1_000,
    })).toBe(false);
    expect(await lock.commit({
      key: KEY, bindingHash: HASH, owner: "owner-b", token: 2, now: 1_000, outcome: "tx-b",
    })).toBe("recorded");
    expect(await lock.commit({
      key: KEY, bindingHash: HASH, owner: "owner-b", token: 2, now: 1_000, outcome: "tx-b",
    })).toBe("recorded");
    expect(await lock.commit({
      key: KEY, bindingHash: HASH, owner: "owner-b", token: 2, now: 1_000, outcome: "tx-other",
    })).toBe("conflict");
    expect(await lock.claim(claimInput({ owner: "owner-c", now: 1_500 }))).toEqual({
      status: "outcome", token: 2,
    });
  });

  test("an expired lease after a crash is taken over by the next token", async () => {
    const lock = await backend.open();
    await expect(lock.claim(claimInput(), {
      afterObserve: async () => {
        throw new Error("crash before publish");
      },
    })).rejects.toThrow("crash before publish");
    expect(await lock.accepts({
      key: KEY, bindingHash: HASH, owner: "owner-a", token: 1, now: 0,
    })).toBe(false);

    const published = await lock.claim(claimInput({ owner: "owner-a" }));
    expect(published).toMatchObject({ status: "acquired", token: 1, stage: "fresh" });
    const duringLease = await lock.claim(claimInput({ owner: "owner-b", now: 500 }));
    expect(duringLease).toEqual({
      status: "held", token: 1, owner: "owner-a", expiresAt: 1_000,
    });

    const takeover = await lock.claim(claimInput({ owner: "owner-b", now: 1_000 }));
    expect(takeover).toEqual({
      status: "acquired", token: 2, stage: "reconcile", expiresAt: 2_000,
    });
    expect(await lock.accepts({
      key: KEY, bindingHash: HASH, owner: "owner-a", token: 1, now: 1_000,
    })).toBe(false);
    expect(await lock.accepts({
      key: KEY, bindingHash: HASH, owner: "owner-b", token: 2, now: 1_000,
    })).toBe(true);
    expect(await lock.commit({
      key: KEY, bindingHash: HASH, owner: "owner-a", token: 1, now: 1_000, outcome: "late",
    })).toBe("stale");
  });
});
