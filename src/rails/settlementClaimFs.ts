import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";

import { sha256Hex } from "../canonical/hash.js";
import { DacsError } from "../errors.js";
import {
  exclusiveWritePrivateFile,
  preparePrivateStoreDirectory,
  readPrivateFile,
} from "../filesystem/privateStore.js";

/**
 * Cross-process settlement submit fence (#1407).
 *
 * A process-local session store or in-memory settlement log cannot see another
 * OS process. This fence is a create-once private file, published with
 * `link(2)`, keyed by the settlement id. The creator may sign. Every other
 * process reads that claim and stops before signing or broadcast. A missing
 * store, an unreadable file, or a conflicting record fails closed and never
 * becomes permission to submit.
 *
 * The claim is not stolen when the holder exits. A crash after broadcast and
 * before the outcome is durable must not let the next process sign a second
 * transfer. Restart recovery belongs to a shared durable settlement log; this
 * fence only answers "who may submit".
 */

const LABEL = "cross-process settlement claim";
const claimHolders = new AsyncLocalStorage<ReadonlySet<string>>();

const TOKEN_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface CrossProcessSettlementClaim {
  readonly status: "claimed" | "held";
  readonly key: string;
  readonly owner: string;
  readonly pid: number;
  readonly token: string;
  readonly createdAt: number;
}

interface ClaimRecord {
  version: 1;
  key: string;
  owner: string;
  pid: number;
  token: string;
  createdAt: number;
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function invalid(message: string): DacsError {
  return new DacsError(message);
}

function assertKey(key: string): void {
  if (typeof key !== "string" || key.length === 0 || key.length > 512 ||
      key.includes("\0") || key.trim() !== key) {
    throw invalid("settlement claim key is invalid");
  }
}

function assertOwner(owner: string): void {
  if (typeof owner !== "string" || owner.length === 0 || owner.length > 200 ||
      owner.trim() !== owner || !/^[\x20-\x7e]+$/.test(owner)) {
    throw invalid("settlement claim owner is invalid");
  }
}

function assertDirectory(directory: string): string {
  if (typeof directory !== "string" || directory.length === 0 ||
      directory.includes("\0") || directory.trim() !== directory) {
    throw invalid(
      "settlement claim directory must be a non-empty path; refusing to send",
    );
  }
  return resolve(directory);
}

/** Absolute path of the create-once claim file for `key`. */
export function crossProcessSettlementClaimPath(
  directory: string,
  key: string,
): string {
  assertKey(key);
  return join(assertDirectory(directory), "claims", `${sha256Hex(key)}.json`);
}

function parseClaim(text: string, key: string): ClaimRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new DacsError(
      `settlement claim for ${key} cannot be verified; refusing to send`,
      { cause },
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) ||
      Object.getPrototypeOf(parsed) !== Object.prototype) {
    throw invalid(
      `settlement claim for ${key} cannot be verified; refusing to send`,
    );
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  const expected = ["version", "key", "owner", "pid", "token", "createdAt"];
  if (keys.length !== expected.length || expected.some((name) => !keys.includes(name)) ||
      record.version !== 1 || record.key !== key ||
      typeof record.owner !== "string" || record.owner.length === 0 ||
      record.owner.length > 200 || !/^[\x20-\x7e]+$/.test(record.owner) ||
      typeof record.pid !== "number" || !Number.isSafeInteger(record.pid) ||
      record.pid <= 0 || typeof record.token !== "string" ||
      !TOKEN_RE.test(record.token) || typeof record.createdAt !== "number" ||
      !Number.isSafeInteger(record.createdAt) || record.createdAt < 0) {
    throw invalid(
      `settlement claim for ${key} cannot be verified; refusing to send`,
    );
  }
  return {
    version: 1,
    key,
    owner: record.owner,
    pid: record.pid,
    token: record.token,
    createdAt: record.createdAt,
  };
}

function publish(record: ClaimRecord): CrossProcessSettlementClaim {
  return Object.freeze({
    status: "claimed",
    key: record.key,
    owner: record.owner,
    pid: record.pid,
    token: record.token,
    createdAt: record.createdAt,
  });
}

async function readClaim(path: string, key: string): Promise<ClaimRecord> {
  let text: string;
  try {
    text = await readPrivateFile(path, "utf8", LABEL);
  } catch (error) {
    if (errno(error) === "ENOENT") {
      throw new DacsError(
        `settlement claim for ${key} disappeared before it could be verified; refusing to send`,
        { cause: error },
      );
    }
    throw new DacsError(
      `settlement claim for ${key} cannot be verified; refusing to send`,
      { cause: error },
    );
  }
  return parseClaim(text, key);
}

/**
 * Create the claim or observe the one already published.
 * `claimed` means this call created it, or this async context already holds
 * its token. `held` means another process (or another context) owns it.
 */
export async function acquireCrossProcessSettlementClaim(input: Readonly<{
  directory: string;
  key: string;
  owner: string;
}>): Promise<CrossProcessSettlementClaim> {
  assertKey(input.key);
  assertOwner(input.owner);
  const root = await preparePrivateStoreDirectory(assertDirectory(input.directory), LABEL);
  const claims = await preparePrivateStoreDirectory(join(root, "claims"), LABEL);
  const path = join(claims, `${sha256Hex(input.key)}.json`);
  const record: ClaimRecord = {
    version: 1,
    key: input.key,
    owner: input.owner,
    pid: process.pid,
    token: randomUUID(),
    createdAt: Date.now(),
  };
  try {
    await exclusiveWritePrivateFile(path, `${JSON.stringify(record)}\n`, LABEL);
    return publish(record);
  } catch (error) {
    if (errno(error) !== "EEXIST") {
      throw new DacsError(
        `settlement claim for ${input.key} cannot be verified; refusing to send`,
        { cause: error },
      );
    }
  }
  const existing = await readClaim(path, input.key);
  if (claimHolders.getStore()?.has(existing.token) === true) {
    return publish(existing);
  }
  return Object.freeze({
    status: "held",
    key: existing.key,
    owner: existing.owner,
    pid: existing.pid,
    token: existing.token,
    createdAt: existing.createdAt,
  });
}

/**
 * Run `operation` as the holder of `token` so a later gate on the same claim
 * observes this context instead of treating the winner as a second submitter.
 */
export function holdingSettlementClaim<T>(
  token: string,
  operation: () => Promise<T>,
): Promise<T> {
  if (!TOKEN_RE.test(token)) {
    throw invalid("settlement claim token is invalid; refusing to send");
  }
  const next = new Set(claimHolders.getStore());
  next.add(token);
  return claimHolders.run(next, operation);
}

/**
 * Fail closed unless this caller may submit `key`.
 *
 * - `undefined` directory: no fence (single-process compatibility).
 * - `null`: the caller has no shared store. Refuse before any send.
 * - directory: acquire the shared claim. Held, corrupt, or unreadable
 *   claims throw and do not grant submit authority.
 */
export async function assertCrossProcessSettlementClaim(input: Readonly<{
  directory: string | null | undefined;
  key: string;
  owner: string;
}>): Promise<{ token: string } | undefined> {
  if (input.directory === undefined) return undefined;
  if (input.directory === null) {
    throw invalid("no shared settlement claim store; refusing to send");
  }
  const claim = await acquireCrossProcessSettlementClaim({
    directory: input.directory,
    key: input.key,
    owner: input.owner,
  });
  if (claim.status === "held") {
    throw invalid(
      `settlement claim is held by ${claim.owner} (pid ${claim.pid}) for ${claim.key}; refusing to send`,
    );
  }
  return { token: claim.token };
}
