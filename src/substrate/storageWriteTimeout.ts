import { canonicalize, sha256Hex } from "../canonical/index.js";
import { isRecord } from "../internal/isRecord.js";
import type { StorageWriteClosingBlock } from "./storageWriteFate.js";

/** A single-use record taken under the caller's lock, before any node read. */
export interface TimeoutProgress {
  readonly previous: unknown;
  readonly context: string;
  readonly witness?: unknown;
  readonly close: StorageWriteClosingBlock;
  isTimeout(error: unknown): boolean;
  remember(listed: StorageWriteClosingBlock): Promise<void>;
  save(row: unknown): Promise<void>;
  /** Receives the finished scan of a successful proof, for a later read of the same turn that runs out of time. */
  completed?(scan: { interrupted(errors: unknown[]): Promise<void> }): void;
}

function block(value: unknown): value is StorageWriteClosingBlock {
  return isRecord(value) && typeof value.number === "number" && Number.isSafeInteger(value.number) && value.number >= 0 &&
    typeof value.hash === "string" && /^[0-9a-f]{64}$/.test(value.hash);
}

// Keep only the terminal block of a contiguous scan plus any listing. A sent
// commitment uses the successor as its effective close, so bind both heights.
export function timeoutWindow(
  progress: TimeoutProgress, scope: string, first: number, closing: number, head: number, margin: number,
  fail: (detail: string) => never, route?: string, legacyScope?: string,
) {
  const { previous, close, witness } = progress;
  const digest = (prefix: unknown) => sha256Hex(canonicalize({ scope, context: progress.context, prefix }));
  let anchor: StorageWriteClosingBlock | undefined;
  let listed: StorageWriteClosingBlock | null = null;
  if (!block(close) || close.number > closing) fail("invalid closing block for the saved window");
  let priorListing: StorageWriteClosingBlock | null = null;
  const prior = isRecord(previous) && isRecord(previous.prefix) ? previous.prefix.route : undefined;
  // A row of another node address earns nothing, but it must still be this write's own row.
  if (previous != null) {
    const row = isRecord(previous) ? previous : {};
    const p = row.prefix;
    const old = legacyScope !== undefined && isRecord(p) &&
      row.binding === sha256Hex(canonicalize({ scope: legacyScope, context: progress.context, prefix: p }));
    if (!isRecord(p) || p.first !== first || !block(p.last) || p.last.number < first ||
        p.last.number >= close.number || typeof p.head !== "number" || !Number.isSafeInteger(p.head) ||
        p.head > head || p.last.number + margin > p.head ||
        !(p.listed === null || (block(p.listed) && p.listed.number >= first && p.listed.number <= p.last.number)) ||
        (!old && row.binding !== digest(p))) {
      return fail("the saved window does not match this write, chain, build or close");
    }
    // A validated legacy timeout has no node identity. Preserve its witness
    // checks, but rebuild the range before giving it any credit.
    if (!old && prior === route) {
      anchor = p.last;
      listed = p.listed;
    } else priorListing = p.listed;
  }

  // Once consumed, a listing can only contradict a fresh read. It never
  // supplies an anchor, a successful answer, or a new timeout entitlement.
  const seen = isRecord(witness) && isRecord(witness.prefix) && block(witness.prefix.listed) ? witness.prefix.listed : null;
  if (witness !== undefined && !seen) return fail("unreadable saved listing");
  if (seen && anchor && seen.number <= anchor.number &&
      (listed?.number !== seen.number || listed.hash !== seen.hash)) return fail("the saved prefix omits a listing");
  type Point = { last: StorageWriteClosingBlock; listed: StorageWriteClosingBlock | null };
  const pending: Point[] = [];
  let checked: Point | undefined;
  return {
    first: anchor?.number ?? first,
    async remember(number: number, hash: unknown) {
      const point = { number, hash };
      if (!block(point)) return fail("a listing has no block hash");
      await progress.remember(point);
    },
    checkListings(listings: StorageWriteClosingBlock[]) {
      if (priorListing && !listings.some(item => item.number === priorListing!.number && item.hash === priorListing!.hash)) {
        fail("a legacy listing changed or falls outside this window");
      }
      if (seen && !listings.some(item => item.number === seen.number && item.hash === seen.hash)) {
        fail("a saved listing changed or falls outside this window");
      }
    },
    earlier: listed && anchor && listed.number < anchor.number ? listed : null,
    visit(number: number, hash: unknown, present: boolean) {
      if (number === close.number && hash !== close.hash) fail("the saved closing block changed");
      if (anchor && number === anchor.number &&
          (hash !== anchor.hash || present !== (listed?.number === number))) {
        fail("the last saved block changed");
      }
      if (number < close.number) {
        const last = { number, hash };
        if (!block(last)) return fail("a block in the saved window has no hash");
        if (present) {
          if (listed && listed.number !== number) fail("multiple blocks list the signed hash");
          listed = last;
        }
        pending.push({ last, listed });
      }
      // Count actual linked, confirmed successors, even if the head is far ahead.
      if (pending.length && pending[0]!.last.number + margin <= number) checked = pending.shift();
    },
    async interrupted(errors: unknown[]) {
      if (seen || !checked || !errors.every(error => progress.isTimeout(error))) return;
      const prefix = { first, head, ...checked, ...(route && { route }) };
      await progress.save({ prefix, binding: digest(prefix) });
    },
  };
}
