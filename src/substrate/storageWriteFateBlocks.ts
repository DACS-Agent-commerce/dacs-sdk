import { isRecord } from "../internal/isRecord.js";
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
  transactions: readonly unknown[];
}

interface LinkedBlock extends Block {
  hash: string;
  previousHash: string;
  transactions: readonly string[];
}

interface Window {
  build: string;
  head: number;
  weight: number;
  byHash: Map<string, LinkedBlock>;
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

function keep(chain: Chain, window: Window): void {
  // Merge against the latest snapshot, including ranges another reader finished.
  const prior = chain.window;
  if (prior) {
    const heights = new Map<number, LinkedBlock>();
    for (const block of window.byHash.values()) heights.set(block.number, block);
    for (const block of prior.byHash.values()) {
      const match = heights.get(block.number) ?? window.byHash.get(block.hash);
      if (prior.build !== window.build || (match && !sameBlock(match, block))) {
        chains.delete(chain);
        return;
      }
      include(window, block);
    }
    window.head = Math.max(window.head, prior.head);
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
    block.transactions.length <= MAX_TRANSACTIONS &&
    block.transactions.every((tx) => typeof tx === "string" && HEX64.test(tx));
}

function sameBlock(saved: LinkedBlock, block: Block): boolean {
  return saved.number === block.number && saved.hash === block.hash && saved.previousHash === block.previousHash &&
    saved.transactions.length === block.transactions.length &&
    saved.transactions.every((tx, i) => tx === block.transactions[i]);
}

/** Any chain labels supplied by the node must match the pinned chain. */
export function onStorageWriteChain(value: Record<string, unknown>, pins: StorageWriteFatePins): boolean {
  return (!Object.hasOwn(value, "network") || value.network === pins.network) &&
    (!Object.hasOwn(value, "chainIdentity") || value.chainIdentity === pins.chainIdentity);
}

export function storageWriteFateBlocks(
  pins: StorageWriteFatePins,
  read: (number: number) => Promise<unknown>,
  unproven: (detail: string) => Error,
  margin: number,
  fresh = false,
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

  function checkChain(number: number, block: Record<string, unknown>, content: Record<string, unknown>): void {
    if (!onChain(block) || !onChain(content)) mismatch(`block ${number} belongs to another chain`);
    // Both the linked scan and the resumable scan compare against a canonical hash.
    const entries = content.ordered_transactions;
    if (!Array.isArray(entries)) mismatch(`block ${number} cannot be read`);
    const hashes = Array.from(entries, (tx: unknown) => {
      if (typeof tx !== "string" || !/^(?:0x)?[0-9a-f]{64}$/i.test(tx)) mismatch(`block ${number} cannot be read`);
      return tx.slice(-64).toLowerCase();
    });
    if (hashes.some((tx, i) => tx !== entries[i])) content.ordered_transactions = hashes;
  }

  function identify(connection: unknown, info: Record<string, unknown>, rule: string): void {
    check();
    const version: Record<string, unknown> = isRecord(info.nodeVersion) ? info.nodeVersion : {};
    const build = JSON.stringify({
      rule, chainId: info.chainId, forkScheduleDigest: info.forkScheduleDigest,
      name: version.name, version: version.version, commit: version.commit,
      commitShort: version.commitShort, builtAt: version.builtAt, dirty: version.dirty,
    });
    const prior = current ?? saved;
    if (prior && prior.build !== build) mismatch("the node build changed during the proof");
    if (!network || !chainIdentity || !onChain(info) || !started || started.connection !== connection) {
      mismatch("the network or connection changed during the proof");
    }
    current ??= { build, head: 0, weight: 0, byHash };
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
    checkChain(number, block, block.content);
    if (number === closing.number && block.hash !== closing.hash) {
      mismatch(`the saved closing block ${number} cannot be verified on this chain`);
    }
    const value = {
      number, hash: block.hash, transactions: [...block.content.ordered_transactions],
      previousHash: Object.hasOwn(block.content, "previousHash") ? block.content.previousHash ?? null : undefined,
    };
    const prior = heights.get(number);
    const exact = typeof value.hash === "string" && saved?.byHash.get(value.hash);
    if ((prior && !sameBlock(prior, value)) || (exact && exact.number !== number)) {
      mismatch(`the confirmed block at ${number} changed`);
    }
    return value;
  }

  async function scan(first: number, last: number, closing: StorageWriteClosingBlock, hash: string | null) {
    const listing: StorageWriteClosingBlock[] = [];
    // The final margin is always read again, even if the head has advanced.
    // Every older block has at least that many confirmed successors.
    const oldestFresh = last - margin + 1;
    let parent: Block | undefined;
    function visit(block: Block): void {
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
      }
      if (hash !== null && block.transactions.includes(hash)) {
        if (typeof block.hash !== "string" || !HEX64.test(block.hash)) mismatch(`block ${block.number} has no hash`);
        listing.push({ number: block.number, hash: block.hash });
      }
      parent = block;
    }

    // Always read both ends of a retained run and the closing block. Walk
    // backwards from each fresh answer, then check the whole run in order.
    let next = first;
    function accept(child: Block): void {
      const gap: Block[] = [child];
      while (child.number > next) {
        const previous = typeof child.previousHash === "string" && saved?.byHash.get(child.previousHash);
        if (!previous || previous.number !== child.number - 1) {
          mismatch(`block ${child.number} does not follow its predecessor`);
        }
        gap.push(previous);
        child = previous;
      }
      for (const block of gap.reverse()) visit(block);
      next += gap.length;
    }

    // Consume each completed prefix in order, even when a later read in the
    // same batch runs out of time. Each call owns its reads and cancellation.
    for (let number = first; number <= last;) {
      const batch = [];
      while (number <= last && batch.length < BLOCKS_AT_ONCE) {
        const n = number++;
        if (!fresh && n > first && n < oldestFresh - 1 && n !== closing.number &&
            heights.has(n - 1) && heights.has(n) && heights.has(n + 1)) continue;
        batch.push(readBlock(n, closing).then((block) => ({ block }), (error: unknown) => ({ error })));
      }
      for (const pending of batch) {
        const result = await pending;
        if ("error" in result) throw result.error;
        accept(result.block);
      }
    }
    return listing;
  }

  function remember(): void {
    if (!started || !chains.has(started)) return;
    if (pins.network !== network || pins.chainIdentity !== chainIdentity) {
      discard();
      return;
    }
    if (started.revision === revision && current && byHash.size) keep(started, current);
  }

  function complete(): void {
    check();
    remember();
  }

  return { start, identify, atHead, checkChain, scan, discard, forget, remember, complete, finish };
}
