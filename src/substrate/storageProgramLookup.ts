import { isRecord } from "../internal/isRecord.js";

const NATIVE_ADDRESS = /^stor-[0-9a-f]{40}$/;
const EXACT_OWNER = /^0x[0-9a-f]{64}$/;
const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_MAX_PAGES = 8;
/** The most other programs read beside an own one at a known address. */
const MAX_OTHERS = 32;

export type OwnedStorageProgramInvalidReason =
  | "malformed-known-address"
  | "program-name-mismatch"
  | "program-payload-malformed"
  | "logical-address-mismatch";

export type OwnedStorageProgramIndeterminateReason =
  | "list-read-failed"
  | "list-page-malformed"
  | "list-row-malformed"
  | "list-pagination-limit"
  | "list-candidate-limit"
  | "program-read-failed"
  | "program-unreadable";

/**
 * `complete` is true only when the listing ended and ownership was settled for every candidate.
 * `others` counts the programs the list named that are not the own one, read or not; it does not change `complete`.
 * Only a complete answer may end a wallet hold or allow a CREATE; how many others a caller accepts is its own rule.
 */
export type OwnedStorageProgramResolution<
  TProgram extends Record<string, unknown> = Record<string, unknown>,
> =
  | { status: "present"; program: TProgram; source: "known" | "index"; complete: boolean; others: number }
  | { status: "absent"; complete: boolean; others: number }
  | { status: "multiple-owned"; addresses: [string, string] }
  | { status: "invalid"; reason: OwnedStorageProgramInvalidReason; address: string }
  | {
      status: "indeterminate";
      reason: OwnedStorageProgramIndeterminateReason;
      address?: string;
      cause?: unknown;
    };

export interface ResolveOwnedStorageProgramOptions {
  logicalAddress: string;
  programName: string;
  expectedOwner: string;
  knownAddresses?: readonly (string | undefined | null)[];
  cancelSignal?: AbortSignal;
  isCancelled?: (error: unknown) => boolean;
  isDeadlineReached?: () => boolean;
  pageSize?: number;
  maxPages?: number;
  maxIndexedCandidates?: number;
  readListPage: (offset: number, limit: number) => Promise<unknown>;
  readProgram: (address: string) => Promise<unknown>;
  /** A complete, checked wallet list on this lookup's connection, only for unresolved namesakes. */
  readOwnerList?: (excluded: ReadonlySet<string>) => Promise<readonly { storageAddress: string; programName: string }[]>;
  isProgramReply?: (error: unknown) => boolean;
  validateOwnProgram?: (program: Record<string, unknown>) => void;
  afterKnownFound?: (
    program: Record<string, unknown>,
    runListCheck: () => Promise<void>,
  ) => Promise<void>;
}

type ProgramInspection =
  | { kind: "owned"; program: Record<string, unknown> }
  | { kind: "foreign" }
  | { kind: "unreadable" }
  | { kind: "invalid"; reason: OwnedStorageProgramInvalidReason };

type ReadFailure = { reason: "program-read-failed" | "program-unreadable"; address: string; cause?: unknown };

const undecided = ({ reason, address, cause }: ReadFailure): OwnedStorageProgramResolution => ({
  status: "indeterminate",
  reason,
  address,
  ...(cause !== undefined ? { cause } : {}),
});

/** Whether the reader marked `cause` as the node's own answer that it holds nothing at the address. */
const isAddressMiss = (cause: unknown): boolean => isRecord(cause) && cause.observation === "native-address-miss";

/**
 * Checks a raw storage-program answer with owner-first ordering:
 * 1. `success === true`, exact requested `storageAddress`, and `owner` in exact
 *    `0x` + 64 lowercase hex form. Anything else is unreadable.
 * 2. A readable owner different from `expectedOwner` is skipped without reading
 *    `programName`, `data`, `metadata` or size.
 * 3. A readable owner matching `expectedOwner` must satisfy `programName`,
 *    `data`, `metadata`, `metadata.logicalAddress` and `validateOwnProgram`.
 */
function inspectProgram(
  address: string,
  value: unknown,
  expectedOwner: string,
  programName: string,
  logicalAddress: string,
  validateOwnProgram?: (program: Record<string, unknown>) => void,
): ProgramInspection {
  if (
    !isRecord(value) ||
    value.success !== true ||
    value.storageAddress !== address ||
    typeof value.owner !== "string" ||
    !EXACT_OWNER.test(value.owner)
  ) {
    return { kind: "unreadable" };
  }
  if (value.owner !== expectedOwner) {
    return { kind: "foreign" };
  }
  if (typeof value.programName !== "string") {
    return { kind: "invalid", reason: "program-payload-malformed" };
  }
  if (value.programName !== programName) {
    return { kind: "invalid", reason: "program-name-mismatch" };
  }
  if (!isRecord(value.data) || !isRecord(value.metadata)) {
    return { kind: "invalid", reason: "program-payload-malformed" };
  }
  if (value.metadata.logicalAddress !== logicalAddress) {
    return { kind: "invalid", reason: "logical-address-mismatch" };
  }
  validateOwnProgram?.(value);
  return { kind: "owned", program: value };
}

/** One wallet's programs, through the empty page. Short pages are not final.
 * A duplicate (including one across pages) can have displaced another program.
 * Check the last row again on each continuation. Only an overlap alone
 * followed by an empty page proves the end of a nonempty list.
 * One restart shares the byte budget with the first attempt.
 */
export async function readOwnerPrograms(
  owner: string,
  maxBytes: number,
  read: (data: { owner: string; limit: number; offset: number }, remaining: number) =>
    Promise<{ answer: unknown; bytes: number }>,
  known: readonly string[] = [],
  excluded?: ReadonlySet<string>,
): Promise<Record<string, unknown>> {
  const programs = new Map<string, Record<string, unknown>>();
  let last: Record<string, unknown> | undefined;
  let end = false, restarted = false;
  // Up to 1,000 programs in 21 overlapping pages, then the last row and the empty check.
  let pages = 0;
  while (pages < 23 && maxBytes > 0) {
    pages += 1;
    const offset = last && !end ? programs.size - 1 : programs.size;
    const { answer, bytes } = await read({ owner, limit: DEFAULT_PAGE_SIZE, offset }, maxBytes);
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxBytes ||
        !isRecord(answer) || answer.result !== 200 || !Array.isArray(answer.response) ||
        answer.response.length > DEFAULT_PAGE_SIZE ||
        Object.keys(answer).some((key) => !["result", "response", "require_reply", "extra"].includes(key)) ||
        ("require_reply" in answer && answer.require_reply !== false) ||
        ("extra" in answer && answer.extra !== null && answer.extra !== "")) {
      throw new Error("invalid wallet program page");
    }
    maxBytes -= bytes;
    const rows = answer.response;
    if ((end || !last) && !rows.length && known.every((address) => programs.has(address))) {
      return { ...answer, response: [...programs.values()] };
    }
    if (end || !rows.length || (last && JSON.stringify(rows[0]) !== JSON.stringify(last))) {
      if (restarted) break;
      restarted = true;
      programs.clear();
      last = undefined;
      end = false;
      pages = 0;
      continue;
    }
    end = Boolean(last && rows.length === 1);
    for (const row of last ? rows.slice(1) : rows) {
      if (!isRecord(row) || typeof row.storageAddress !== "string" || !NATIVE_ADDRESS.test(row.storageAddress) ||
          typeof row.programName !== "string" || !row.programName || ("owner" in row && row.owner !== owner) ||
          programs.has(row.storageAddress) || programs.size >= 1000) throw new Error("invalid or repeated wallet program");
      // A failed address on an owner page already requires a hold. No further page can change that.
      if (excluded?.has(row.storageAddress)) throw new Error("unresolved wallet program");
      programs.set(row.storageAddress, row);
      last = row;
    }
  }
  throw new Error("incomplete wallet program list");
}

/**
 * Resolves a logical address to the expected writer's storage program.
 *
 * Reads known addresses before the name index, validates each candidate's exact
 * owner before payload fields, continues scanning the index to detect duplicate
 * owned programs, preserves a known owned record across index or foreign-read
 * failures (ending only on caller cancellation or a second owned record), reads
 * at most 32 others beside it and none once `isDeadlineReached`, and reports
 * `absent` only when the list completes cleanly and every candidate has a
 * proven other owner. A row that gives another name is not a candidate and is
 * not read, so it leaves the answer incomplete. A known address whose read
 * failed answers with that failure, not with an own program found elsewhere or
 * a listed program's failure, unless the reader marked it as a miss at that
 * address: a marked miss is the last failure reported.
 */
export async function resolveOwnedStorageProgram(
  options: ResolveOwnedStorageProgramOptions,
): Promise<OwnedStorageProgramResolution> {
  const {
    logicalAddress,
    programName,
    expectedOwner,
    knownAddresses = [],
    cancelSignal,
    isCancelled,
    isDeadlineReached,
    pageSize = DEFAULT_PAGE_SIZE,
    maxPages = DEFAULT_MAX_PAGES,
    maxIndexedCandidates,
    readListPage,
    readProgram,
    validateOwnProgram,
    afterKnownFound,
  } = options;

  // An own program found only by the list is the answer once the list ended and every candidate was tried: a second one may follow it.
  // When one of the others could not be read, the answer is still `present`, with `complete: false`: that one can be a second own
  // program. Such an answer says which record was found; it ends no wallet hold and allows no first CREATE.
  const ownIsKnown = (): boolean => owned.length === 1 && knownSet.has(owned[0]!.address);
  // While other programs are read beside a known own one, a passed deadline ends that search and not the lookup.
  let readingOthers = false;
  const signalEnds = (): boolean =>
    Boolean(cancelSignal?.aborted) && !(readingOthers && ownIsKnown() && isDeadlineReached?.());
  const cancelled = (error?: unknown): boolean =>
    signalEnds() || Boolean(error !== undefined && isCancelled?.(error));
  const checkCancelled = (): void => {
    if (signalEnds()) throw cancelSignal!.reason;
  };

  if (!EXACT_OWNER.test(expectedOwner)) {
    return { status: "indeterminate", reason: "program-unreadable" };
  }

  const known: string[] = [];
  const knownSet = new Set<string>();
  for (const candidate of knownAddresses) {
    if (candidate === undefined || candidate === null) continue;
    if (!NATIVE_ADDRESS.test(candidate)) {
      return { status: "invalid", reason: "malformed-known-address", address: candidate };
    }
    if (!knownSet.has(candidate)) {
      knownSet.add(candidate);
      known.push(candidate);
    }
  }

  const owned: Array<{ address: string; program: Record<string, unknown> }> = [];
  // A claim of our ownership cannot prove it, but a failed read there must still hold.
  const claimed = new Set<string>();
  let mayList = true;
  // Every address the list named, and every address whose owner was settled.
  const listed = new Set<string>();
  const ownerRead = new Set<string>();
  let listEnded = false;
  const listFacts = (): { complete: boolean; others: number } => ({
    complete: listEnded && [...listed].every((address) => ownerRead.has(address)),
    others: [...listed].filter((address) => address !== owned[0]?.address).length,
  });
  const state: {
    knownFailure: ReadFailure | null;
    knownMiss: ReadFailure | null;
    listFailure: { reason: OwnedStorageProgramIndeterminateReason; cause?: unknown } | null;
    indexFailure: ReadFailure | null;
    invalidOwn: { status: "invalid"; reason: OwnedStorageProgramInvalidReason; address: string } | null;
    multipleOwned: { status: "multiple-owned"; addresses: [string, string] } | null;
  } = {
    knownFailure: null,
    knownMiss: null,
    listFailure: null,
    indexFailure: null,
    invalidOwn: null,
    multipleOwned: null,
  };

  const readCandidate = async (
    address: string,
    onFailure: (failure: ReadFailure) => void,
  ): Promise<"ok" | "failed" | "stop"> => {
    checkCancelled();
    let raw: unknown;
    try {
      raw = await readProgram(address);
    } catch (error) {
      if (cancelled(error)) throw error;
      if (!options.isProgramReply?.(error)) mayList = false;
      onFailure({ reason: "program-read-failed", address, cause: error });
      return "failed";
    }
    checkCancelled();
    const inspected = inspectProgram(address, raw, expectedOwner, programName, logicalAddress, validateOwnProgram);
    if (inspected.kind === "unreadable") {
      if (isRecord(raw) && raw.owner === expectedOwner) mayList = false;
      onFailure({ reason: "program-unreadable", address });
      return "failed";
    }
    ownerRead.add(address);
    if (inspected.kind === "foreign") return "ok";
    if (inspected.kind === "invalid") {
      state.invalidOwn = { status: "invalid", reason: inspected.reason, address };
      return "stop";
    }
    owned.push({ address, program: inspected.program });
    if (owned.length > 1) {
      state.multipleOwned = { status: "multiple-owned", addresses: [owned[0]!.address, owned[1]!.address] };
      return "stop";
    }
    return "ok";
  };

  // Phase 1: known addresses before any list read.
  for (const address of known) {
    const outcome = await readCandidate(address, (failure) => {
      if (isAddressMiss(failure.cause)) state.knownMiss ??= failure;
      else state.knownFailure ??= failure;
    });
    if (outcome === "stop") {
      return state.knownFailure !== null ? undecided(state.knownFailure) : (state.invalidOwn ?? state.multipleOwned!);
    }
  }

  // Phase 2 & 3: read list pages, then read distinct indexed candidates.
  const runListAndIndexPhase = async (): Promise<void> => {
    const indexed: string[] = [];
    const indexedSet = new Set<string>();

    for (let page = 0; page < maxPages; page += 1) {
      checkCancelled();
      let rows: unknown;
      try {
        rows = await readListPage(page * pageSize, pageSize);
      } catch (error) {
        if (cancelled(error)) throw error;
        state.listFailure = { reason: "list-read-failed", cause: error };
        break;
      }
      checkCancelled();
      if (!Array.isArray(rows) || rows.length > pageSize) {
        state.listFailure = { reason: "list-page-malformed" };
        break;
      }
      let badRow = false;
      for (const row of rows) {
        if (
          !isRecord(row) ||
          typeof row.storageAddress !== "string" ||
          !NATIVE_ADDRESS.test(row.storageAddress) ||
          typeof row.programName !== "string"
        ) {
          state.listFailure = { reason: "list-row-malformed" };
          badRow = true;
          break;
        }
        if (row.programName !== programName || listed.has(row.storageAddress) || knownSet.has(row.storageAddress)) mayList = false;
        if (row.owner === expectedOwner) claimed.add(row.storageAddress);
        listed.add(row.storageAddress);
        if (
          row.programName === programName &&
          !knownSet.has(row.storageAddress) &&
          !indexedSet.has(row.storageAddress)
        ) {
          indexedSet.add(row.storageAddress);
          indexed.push(row.storageAddress);
        }
      }
      if (badRow) break;
      if (maxIndexedCandidates !== undefined && indexed.length > maxIndexedCandidates) {
        state.listFailure = { reason: "list-candidate-limit" };
        break;
      }
      if (rows.length < pageSize) {
        listEnded = true;
        break;
      }
    }

    if (!listEnded && state.listFailure === null) {
      state.listFailure = { reason: "list-pagination-limit" };
    }
    if (state.listFailure !== null) return;

    readingOthers = true;
    let othersRead = 0;
    for (const address of indexed) {
      // Beside a known own program the others are read only to find a second one: at most MAX_OTHERS, and none past the deadline.
      if (ownIsKnown() && (othersRead >= MAX_OTHERS || isDeadlineReached?.())) return;
      const outcome = await readCandidate(address, (failure) => {
        if (claimed.has(address)) mayList = false;
        state.indexFailure ??= failure;
      });
      if (outcome === "stop") return;
      if (owned[0]?.address !== address) othersRead += 1;
    }
  };

  // Keep the name answer unless only unreadable candidates or the exact-name limit prevented a decision.
  // A listed failed address is an unreadable own program. Never turn its failure into a miss.
  const settleNamesakes = async (read: NonNullable<ResolveOwnedStorageProgramOptions["readOwnerList"]>) => {
    const excluded = new Set(knownSet);
    if (state.indexFailure) for (const address of listed) excluded.add(address);
    let rows;
    try {
      rows = await read(excluded);
    } catch (error) {
      if (cancelled(error)) throw error;
      return;
    }
    checkCancelled();
    const matches: string[] = [];
    for (const row of rows) {
      if (excluded.has(row.storageAddress) || (listed.has(row.storageAddress) && row.programName !== programName)) return;
      if (row.programName === programName) matches.push(row.storageAddress);
    }
    if (matches.length > 1 || [...claimed].some((address) => !matches.includes(address))) return;
    if (matches.length) {
      const address = matches[0]!;
      // One matching GET is the largest group. Let a journal waiter poll after the final page.
      await new Promise((resolve) => setTimeout(resolve, 25));
      const outcome = await readCandidate(address, () => {});
      if (outcome !== "ok" || !owned.length) return;
    }
    for (const address of listed) ownerRead.add(address);
    listEnded = true;
    state.indexFailure = state.listFailure = null;
  };

  if (owned.length === 1 && state.knownFailure === null && afterKnownFound) {
    await afterKnownFound(owned[0]!.program, runListAndIndexPhase);
  } else {
    await runListAndIndexPhase();
  }

  checkCancelled();
  if (options.readOwnerList && mayList && !owned.length && !state.knownFailure && !state.invalidOwn &&
      !isDeadlineReached?.() && (state.indexFailure || state.listFailure?.reason === "list-candidate-limit" ||
        state.listFailure?.reason === "list-pagination-limit")) {
    await settleNamesakes(options.readOwnerList);
    checkCancelled();
  }
  // A known address that could not be read is not answered by an own program at another one.
  if (state.knownFailure !== null && (owned.length > 0 || state.invalidOwn !== null)) return undecided(state.knownFailure);
  if (state.invalidOwn !== null) return state.invalidOwn;
  if (state.multipleOwned !== null) return state.multipleOwned;
  if (owned.length === 1) {
    return {
      status: "present",
      program: owned[0]!.program,
      source: knownSet.has(owned[0]!.address) ? "known" : "index",
      ...listFacts(),
    };
  }
  if (state.listFailure !== null) {
    return {
      status: "indeterminate",
      reason: state.listFailure.reason,
      ...(state.listFailure.cause !== undefined ? { cause: state.listFailure.cause } : {}),
    };
  }
  const failure = state.knownFailure ?? state.indexFailure ?? state.knownMiss;
  if (failure !== null) return undecided(failure);
  return { status: "absent", ...listFacts() };
}
