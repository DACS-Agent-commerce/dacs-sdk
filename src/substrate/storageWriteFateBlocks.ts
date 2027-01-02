import { isRecord } from "../internal/isRecord.js";
import type { timeoutWindow } from "./storageWriteTimeout.js";
import type { StorageWriteClosingBlock, StorageWriteFatePins } from "./storageWriteFate.js";

const HEX64 = /^[0-9a-f]{64}$/;
// Three serial answers at three seconds each fit within a ten-second request.
const BLOCKS_AT_ONCE = 3;
const MAX_TRANSACTIONS = 10_000;
// One process budget, equivalent to 64 full lists. Count even an empty block
// as 1,000 entries so that metadata and the number of chains are bounded too.
const MAX_WEIGHT = 64 * MAX_TRANSACTIONS;

interface Block {
  number: number;
  hash: unknown;
  previousHash: unknown;
  transactions: readonly string[];
  canonical: boolean;
}

interface LinkedBlock extends Block {
  hash: string;
  previousHash: string;
}

interface Tail {
  blocks: LinkedBlock[];
  interrupted: () => boolean;
}

interface Window {
  build: string;
  head: number;
  weight: number;
  byHash: Map<string, LinkedBlock>;
  tails: Map<string, Tail>;
}

interface Chain extends StorageWriteFatePins {
  connection: unknown;
  window?: Window;
  readers: number;
  revision: number;
}

// A call takes its own snapshot. Discarding a chain retires that snapshot
// for readers using it. A full scan can still finish on its own evidence.
const chains = new Set<Chain>();

function prune(chain: Chain): void {
  if (!chain.readers && !chain.window) chains.delete(chain);
}

function include(window: Window, block: LinkedBlock): void {
  if (window.byHash.has(block.hash)) return;
  const weight = Math.max(1_000, block.transactions.length);
  if (window.weight + weight > MAX_WEIGHT) return;
  window.weight += weight;
  window.byHash.set(block.hash, block);
}

function includeTail(window: Window, proof: string, tail: Tail): void {
  const weight = tail.blocks.reduce((sum, block) => sum + Math.max(1_000, block.transactions.length), 0);
  if (window.weight + weight > MAX_WEIGHT) return;
  window.weight += weight;
  window.tails.set(proof, tail);
}

// The wallet can still hit its deadline in the address and head reads after
// the proof returns. Keep only the interruption flag, not the caller's signal.
function watchDeadline(signal: AbortSignal): () => boolean {
  let stopped = signal.aborted;
  if (!stopped) signal.addEventListener("abort", () => { stopped = true; }, { once: true });
  return () => stopped;
}

function keep(chain: Chain, window: Window): void {
  // Merge against the latest snapshot, including ranges another reader finished.
  const prior = chain.window;
  if (prior) {
    if (prior.build !== window.build) {
      chains.delete(chain);
      return;
    }
    for (const block of prior.byHash.values()) include(window, block);
    window.head = Math.max(window.head, prior.head);
    for (const [proof, tail] of prior.tails) {
      if (!window.tails.has(proof) && tail.interrupted()) includeTail(window, proof, tail);
    }
  }
  chain.window = window;
  chains.delete(chain);
  chains.add(chain);
  let size = 0;
  for (const entry of [...chains].reverse()) {
    if (!entry.window) continue;
    size += entry.window.weight;
    if (size > MAX_WEIGHT) {
      delete entry.window;
      prune(entry);
    }
  }
}

function retainable(block: Block): block is LinkedBlock {
  return typeof block.hash === "string" && HEX64.test(block.hash) &&
    typeof block.previousHash === "string" && HEX64.test(block.previousHash) &&
    block.canonical && block.transactions.length <= MAX_TRANSACTIONS;
}

function sameBlock(saved: LinkedBlock, block: Block): boolean {
  return saved.number === block.number && saved.hash === block.hash && saved.previousHash === block.previousHash &&
    saved.transactions.length === block.transactions.length &&
    saved.transactions.every((tx, i) => tx === block.transactions[i]);
}

// Two confirmed blocks at one height, or under one hash, must be identical.
// Include margins whose caller has not been interrupted, or not yet.
function contradicts(window: Window, blocks: readonly Block[]): boolean {
  const heights = new Map<number, LinkedBlock>();
  const hashes = new Map<unknown, LinkedBlock>();
  for (const block of [...window.byHash.values(), ...[...window.tails.values()].flatMap((tail) => tail.blocks)]) {
    heights.set(block.number, block);
    hashes.set(block.hash, block);
  }
  return blocks.some((block) => [heights.get(block.number), hashes.get(block.hash)]
    .some((match) => match && !sameBlock(match, block)));
}

/** Any chain labels supplied by the node must match the pinned chain. */
export function onStorageWriteChain(value: Record<string, unknown>, pins: StorageWriteFatePins): boolean {
  return (!Object.hasOwn(value, "network") || value.network === pins.network) &&
    (!Object.hasOwn(value, "chainIdentity") || value.chainIdentity === pins.chainIdentity);
}

/** Local observations can rule out a proof, never qualify a deployment. */
export function observedBuild(info: Record<string, unknown>): string {
  const forks = isRecord(info.forks) ? info.forks : {};
  const states = ["referenceBlockRoom10", "nonceEnforcement", "nonceIntegrity"].map(name => {
    const fork = Object.hasOwn(forks, name) ? forks[name] : null;
    return isRecord(fork) ? { activated: fork.activated, activationHeight: fork.activationHeight } : fork;
  });
  const version: Record<string, unknown> = isRecord(info.nodeVersion) ? info.nodeVersion : {};
  return JSON.stringify({
    states, chainId: info.chainId, forkScheduleDigest: info.forkScheduleDigest,
    name: version.name, version: version.version, commit: version.commit,
    commitShort: version.commitShort, builtAt: version.builtAt, dirty: version.dirty,
  });
}

export function storageWriteFateBlocks(
  pins: StorageWriteFatePins,
  read: (number: number) => Promise<unknown>,
  unproven: (detail: string) => Error,
  margin: number,
  fresh = false,
  requireUniqueLists = true,
) {
  // Connection lookup can itself overlap a proof. A full scan stays independent
  // of snapshots published while its first connection read is outstanding.
  const available = new WeakSet<Window>();
  for (const chain of chains) if (chain.window) available.add(chain.window);
  let started: Chain | undefined;
  let saved: Window | undefined;
  let revision = 0;
  let rejection: { cause: unknown } | undefined;
  const { network, chainIdentity } = pins;
  const onChain = (value: Record<string, unknown>) => onStorageWriteChain(value, { network, chainIdentity });
  const byHash = new Map<string, LinkedBlock>();
  // Heights only plan fresh reads and detect disagreements. Each reused block
  // must be reached by its exact hash from a freshly read child.
  const heights = new Map<number, LinkedBlock>();
  let current: Window | undefined;
  let pendingTail: { proof: string; signal: AbortSignal; blocks: LinkedBlock[] } | undefined;
  // Margin blocks stay out of byHash. Keep them here to compare with other readers.
  const marginBlocks: Block[] = [];
  let resumed = false;

  function start(connection: unknown): void {
    started = [...chains].find((chain) => chain.network === network && chain.chainIdentity === chainIdentity &&
      chain.connection === connection) ?? { network, chainIdentity, connection, readers: 0, revision: 0 };
    chains.add(started);
    started.readers++;
    saved = started.window && available.has(started.window) ? started.window : undefined;
    revision = started.revision;
    for (const block of saved?.byHash.values() ?? []) heights.set(block.number, block);
  }

  function finish(): void {
    if (started) {
      started.readers--;
      prune(started);
    }
  }

  function discard(failure?: { cause: unknown }): void {
    rejection ??= failure;
    if (started) chains.delete(started);
  }

  // A listed write or an inconclusive reply ends reuse on later calls.
  // Readers with consistent block lists can finish their own checks.
  function forget(): void {
    if (started) {
      delete started.window;
      started.revision++;
    }
  }

  function mismatch(detail: string): never {
    discard();
    throw unproven(detail);
  }

  function check(): void {
    // Checks rethrow the first recorded cause, including null or undefined.
    // The scan consumes individual read errors in block order.
    if (rejection) throw rejection.cause;
    if ((saved && started && !chains.has(started)) || pins.network !== network || pins.chainIdentity !== chainIdentity) {
      mismatch("the chain changed during the proof");
    }
  }

  function checkUnique(number: number, hashes: readonly string[]) {
    if (new Set(hashes).size !== hashes.length) mismatch(`block ${number} lists a transaction twice`);
  }

  function checkChain(number: number, block: Record<string, unknown>, content: Record<string, unknown>) {
    if (!onChain(block) || !onChain(content)) mismatch(`block ${number} belongs to another chain`);
    // Both the linked scan and the resumable scan compare against a canonical hash.
    const entries = content.ordered_transactions;
    if (typeof block.hash !== "string" || !HEX64.test(block.hash) ||
        typeof content.previousHash !== "string" || !HEX64.test(content.previousHash) ||
        !Array.isArray(entries) || (requireUniqueLists && entries.length > MAX_TRANSACTIONS)) {
      mismatch(`block ${number} cannot be read`);
    }
    const hashes = Array.from(entries, (tx: unknown) => {
      if (typeof tx !== "string" || !/^(?:0x)?[0-9a-f]{64}$/i.test(tx)) mismatch(`block ${number} cannot be read`);
      return tx.slice(-64).toLowerCase();
    });
    if (requireUniqueLists) checkUnique(number, hashes);
    // Compare aliases as the same hash, but only reuse lists received in canonical form.
    return { transactions: hashes, canonical: hashes.every((tx, i) => tx === entries[i]) };
  }

  function identify(connection: unknown, info: Record<string, unknown>, rule: string): void {
    check();
    const build = JSON.stringify([rule, observedBuild(info)]);
    const prior = current ?? saved;
    if (prior && prior.build !== build) mismatch("the node build changed during the proof");
    if (connection == null || !network || !chainIdentity || !onChain(info) || !started || started.connection !== connection) {
      mismatch("the network or connection changed during the proof");
    }
    current ??= { build, head: 0, weight: 0, byHash, tails: new Map() };
  }

  function atHead(head: number): void {
    if (saved && head < saved.head) mismatch("the chain is behind the previously confirmed head");
    if (current) current.head = head;
  }

  async function readBlock(number: number, closing: StorageWriteClosingBlock): Promise<Block> {
    const block = await read(number);
    check();
    if (!isRecord(block) || block.number !== number || block.status !== "confirmed" ||
        !isRecord(block.content) || !Array.isArray(block.content.ordered_transactions)) {
      mismatch(`block ${number} cannot be read`);
    }
    const checked = checkChain(number, block, block.content);
    if (number === closing.number && block.hash !== closing.hash) {
      mismatch(`the saved closing block ${number} cannot be verified on this chain`);
    }
    const value = {
      number, hash: block.hash, ...checked,
      previousHash: Object.hasOwn(block.content, "previousHash") ? block.content.previousHash ?? null : undefined,
    };
    matchSaved(value);
    return value;
  }

  function matchSaved(value: Block): void {
    const { number } = value;
    const prior = heights.get(number);
    const exact = typeof value.hash === "string" && saved?.byHash.get(value.hash);
    if ((prior && !sameBlock(prior, value)) || (exact && exact.number !== number)) {
      mismatch(`the confirmed block at ${number} changed`);
    }
    for (const tail of saved?.tails.values() ?? []) {
      if (!tail.interrupted()) continue;
      const match = tail.blocks.find((block) => block.number === number || block.hash === value.hash);
      if (match && !sameBlock(match, value)) mismatch(`the confirmed block at ${number} changed`);
    }
  }

  async function scan(
    from: number, last: number, closing: StorageWriteClosingBlock, hash: string | null,
    retry?: { proof: string; signal: AbortSignal }, timeout?: ReturnType<typeof timeoutWindow>,
  ) {
    const first = timeout?.first ?? from;
    const listing: StorageWriteClosingBlock[] = [];
    if (timeout?.earlier) listing.push(timeout.earlier);
    // Normally refresh the entire margin. Once the ordinary cache has no more
    // progress to make, an interrupted signed proof can also keep its tail.
    // Reconnect it through a fresh read of the last verified block.
    const oldestFresh = last - margin + 1;
    const tail: LinkedBlock[] = [];
    const prior = retry && saved?.tails.get(retry.proof);
    const resume = !fresh && prior?.interrupted() ? prior.blocks : undefined;
    const boundary = resume?.at(-1);
    if (resume) resumed = true;
    let parent: Block | undefined;
    function visit(block: Block): void {
      // On a retry the closing block itself can be a retained parent.
      if (resume && block.number === closing.number && block.hash !== closing.hash) {
        mismatch(`the saved closing block ${closing.number} cannot be verified on this chain`);
      }
      if (parent) {
        if (typeof parent.hash !== "string" || !HEX64.test(parent.hash) || block.previousHash !== parent.hash) {
          mismatch(`block ${block.number} does not follow its predecessor`);
        }
        if (current && block.number < oldestFresh && retainable(parent) && retainable(block)) {
          for (const linked of [parent, block]) {
            const prior = byHash.get(linked.hash);
            if (prior && !sameBlock(prior, linked)) mismatch(`block ${linked.number} has a different height or content`);
            include(current, linked);
          }
        }
        if (!fresh && retry && block.number === oldestFresh + tail.length && retainable(block) &&
            !byHash.has(block.hash) && !tail.some((item) => item.hash === block.hash)) {
          tail.push(block);
          if (tail.length === 1 && byHash.size === oldestFresh - first &&
              [...byHash.values()].every((item) => heights.has(item.number))) {
            pendingTail = { ...retry, blocks: tail };
          }
        }
      }
      if (block.number >= oldestFresh) marginBlocks.push(block);
      const present = hash !== null && block.transactions.includes(hash);
      timeout?.visit(block.number, block.hash, present);
      if (present) {
        if (typeof block.hash !== "string" || !HEX64.test(block.hash)) mismatch(`block ${block.number} has no hash`);
        listing.push({ number: block.number, hash: block.hash });
      }
      parent = block;
    }

    // The ordinary scan reads both ends of each run and the closing block.
    // Both paths walk backwards by hash, then check the whole run in order.
    let next = first;
    function accept(child: Block): void {
      const gap: Block[] = [child];
      while (child.number > next) {
        const previous = typeof child.previousHash === "string" &&
          (resume?.find((block) => block.hash === child.previousHash) ?? saved?.byHash.get(child.previousHash));
        if (!previous || previous.number !== child.number - 1) {
          mismatch(`block ${child.number} does not follow its predecessor`);
        }
        // The ordinary in-memory cache bounds retention, not the size of
        // incoming lists. Recheck its bounded parents for a stricter caller.
        if (requireUniqueLists) checkUnique(previous.number, previous.transactions);
        if (resume) matchSaved(previous);
        gap.push(previous);
        child = previous;
      }
      for (const block of gap.reverse()) visit(block);
      next += gap.length;
    }

    // Consume each completed prefix in order, even when a later read in the
    // same batch runs out of time. Each call owns its reads and cancellation.
    for (let number = boundary?.number ?? first; number <= last;) {
      const batch = [];
      while (number <= last && batch.length < BLOCKS_AT_ONCE) {
        const n = number++;
        if (!fresh && n > first && n < oldestFresh - 1 && n !== closing.number &&
            heights.has(n - 1) && heights.has(n) && heights.has(n + 1)) continue;
        batch.push(readBlock(n, closing).then((block) => ({ block }), (error: unknown) => ({ error })));
      }
      // Even if an earlier read failed, another answer in this batch can
      // disprove absence. Persist it as a veto, without granting any progress.
      if (timeout && hash) {
        for (const result of await Promise.all(batch)) {
          if ("block" in result && result.block.transactions.includes(hash)) {
            await timeout.remember(result.block.number, result.block.hash);
          }
        }
      }
      for (const pending of batch) {
        const result = await pending;
        if ("error" in result) {
          // A concurrent refusal must win over the deadline. Never checkpoint
          // after a failed validation or a contradictory response.
          if (timeout) {
            const errors = (await Promise.all(batch)).flatMap(item => "error" in item ? [item.error] : []);
            await timeout.interrupted(errors);
          }
          throw result.error;
        }
        accept(result.block);
      }
    }
    timeout?.checkListings(listing);
    return listing;
  }

  function remember(): void {
    if (!started || !chains.has(started)) return;
    if (pins.network !== network || pins.chainIdentity !== chainIdentity) {
      discard();
      return;
    }
    // Another reader may have finished since this call took its snapshot.
    if (started.window && contradicts(started.window, [...byHash.values(), ...marginBlocks])) {
      discard();
      return;
    }
    if (started.revision === revision && current && byHash.size) {
      if (pendingTail) {
        const { proof, blocks, signal } = pendingTail;
        includeTail(current, proof, { blocks, interrupted: watchDeadline(signal) });
      }
      keep(started, current);
    }
  }

  function complete(): void {
    check();
    remember();
    // A borrowed margin cannot support a proof once other blocks contradict it.
    if (resumed) check();
  }

  return { start, identify, get build() { return current?.build; }, atHead, checkChain, scan, discard, forget, remember, complete, finish };
}
