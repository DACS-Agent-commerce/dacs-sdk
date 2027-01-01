// The refusals of SR-2 source reads, and the owner-first search for one writer's storage program at a logical address.
// It owns no key and no journal, and it only reads.
import { logicalToStorageProgramName } from '@kynesyslabs/dacs';
import { resolveOwnedStorageProgram } from '@kynesyslabs/dacs/substrate';
import { isStorageProgramReply } from '../util/http.mjs';
import { addressForClaim } from '../signatures.mjs';

const NOT_PROVEN_ABSENT = 'the name index does not prove the program absent';
const NAME_PAGES = { pageSize: 50, maxPages: 8 };
const MAX_OTHERS_TO_END_HOLD = 32; // The most programs the name index may list when a denied hold ends.

/** An SR-2 refusal with its `code`; `cause`, when given, is the error that caused it. */
export class DemosSr2Error extends Error {
  constructor(code, message, { cause } = {}) { super(message, cause === undefined ? undefined : { cause }); this.code = code; }
}
export const reject = (code, message, options) => { throw new DemosSr2Error(code, message, options); };
// A source read that failed (transport, HTTP, reply limit, deadline or binding observation) rather than answered.
// The adapter marks the refusals it makes for one itself; a caller-supplied code never makes one.
const lookupFailures = new WeakSet();
export const isLookupFailure = (error) => lookupFailures.has(error);
export const lookupFailure = (code, message, cause) => {
  const error = new DemosSr2Error(code, message, { cause });
  lookupFailures.add(error);
  throw error;
};
/** The error a failed SR-2 source read threw, when `error` is the adapter's refusal for one; otherwise undefined. */
export const demosSr2LookupCause = (error) => (lookupFailures.has(error) ? error.cause : undefined);

/**
 * The searches of one adapter. `signal` is the caller's, `chainBinding()` checks the source binding, `retained(logicalAddress, writer)`
 * gives the saved plan, `nodeCall(message, data)` and `readProgram(address)` are the adapter's bounded reads, and
 * `validateOwnProgram(program)` refuses an own program that is too large.
 */
export function createSr2ProgramLookup({ signal, chainBinding, retained, nodeCall, readProgram, validateOwnProgram, failedOwnerList }) {
  // Whether `signal` ended at a deadline: AbortSignal.timeout's reason, or one of the two deadline errors this package aborts with.
  const deadlinePassed = () => signal?.aborted === true
    && (signal.reason?.name === 'TimeoutError' || signal.reason?.kind === 'timeout' || signal.reason?.code === 'source-read-timeout');
  const listPage = (programName, offset, limit, lookup) => nodeCall('searchStoragePrograms', { query: programName, options: { exactMatch: true, limit, offset } }, lookup);

  // Read known addresses first, check each candidate's exact owner before its
  // payload, then scan bounded name-index pages to detect duplicate owned programs.
  // `afterKnownFound(native)` runs between the two, for a known program of the writer.
  async function resolve(logicalAddress, expectedWriter, known = [], afterKnownFound = async () => {}) {
    const owner = addressForClaim(expectedWriter);
    const programName = logicalToStorageProgramName(logicalAddress);
    const lookup = { connectionId: (await chainBinding()).connectionId };
    const saved = await retained(logicalAddress, expectedWriter);
    let outcome;
    try {
      outcome = await resolveOwnedStorageProgram({
        logicalAddress,
        programName,
        expectedOwner: owner,
        knownAddresses: [...known, saved?.nativeAddress],
        cancelSignal: signal,
        isDeadlineReached: deadlinePassed,
        ...NAME_PAGES,
        readListPage: (offset, limit) => listPage(programName, offset, limit, lookup),
        readProgram: address => readProgram(address, lookup),
        isProgramReply: error => demosSr2LookupCause(error)?.storageProgramReply === true,
        readOwnerList: excluded => nodeCall('getStorageProgramsByOwner', { owner }, { ...lookup, excluded }),
        validateOwnProgram,
        afterKnownFound: async (native, runListCheck) => { await afterKnownFound(native); await runListCheck(); },
      });
    } catch (error) {
      if (error instanceof DemosSr2Error) throw error;
      if (signal?.aborted) lookupFailure('source-read-timeout', 'SR-2 observation passed its deadline', error);
      throw error;
    }
    // The adapter needs completeness for peer-selected CREATEs. Keep it out of the ordinary result fields.
    if (outcome.status === 'present') return Object.defineProperty({ program: outcome.program, lookup }, 'complete', { value: outcome.complete });
    if (outcome.status === 'absent') {
      if (saved) reject('indeterminate', 'retained handoff has no authenticated native readback');
      // `planWrite` plans a CREATE on this answer, so every listed address needs settled ownership.
      if (!outcome.complete) reject('indeterminate', NOT_PROVEN_ABSENT);
      return { lookup };
    }
    if (outcome.status === 'multiple-owned') reject('indeterminate', 'multiple programs belong to this logical address and writer');
    if (outcome.status === 'invalid') {
      if (outcome.reason === 'malformed-known-address') reject('invalid', 'malformed supplied native address');
      if (outcome.reason === 'program-name-mismatch') reject('invalid', 'name index and native program name differ');
      if (outcome.reason === 'logical-address-mismatch') reject('invalid', 'native metadata names another logical address');
      reject('indeterminate', 'native readback lacks an exact address, owner, data or metadata');
    }
    if (outcome.cause instanceof DemosSr2Error) throw outcome.cause;
    if (outcome.reason === 'list-pagination-limit') reject(signal === undefined ? 'indeterminate' : 'source-read-over-limit', 'name index exceeds the bounded pagination limit');
    if (outcome.reason === 'list-page-malformed') reject('indeterminate', 'malformed name-index page');
    if (outcome.reason === 'list-row-malformed') reject('indeterminate', 'malformed name-index candidate');
    // Only a failed read carries a cause; it is kept for diagnosis and never chooses the code.
    reject('indeterminate', 'native readback lacks an exact address, owner, data or metadata', { cause: outcome.cause });
  }

  // A denied unsigned handoff still needs one page of readable foreign programs. Only a
  // confirmed failure can also use the wallet list. Neither list may contain the plan itself.
  async function searchIndex(plan, lookup) {
    return resolveOwnedStorageProgram({
      logicalAddress: plan.logicalAddress,
      programName: plan.programName,
      expectedOwner: plan.owner,
      knownAddresses: [],
      cancelSignal: signal,
      ...(failedOwnerList ? {
        ...NAME_PAGES,
        isProgramReply: isStorageProgramReply,
        readOwnerList: excluded => failedOwnerList(plan.owner, new Set([...excluded, plan.nativeAddress])),
      } : { pageSize: 50, maxPages: 1 }),
      readListPage: async (offset, limit) => {
        const rows = await listPage(plan.programName, offset, limit, lookup);
        const listsPlan = Array.isArray(rows) && rows.some((row) => row?.storageAddress === plan.nativeAddress);
        return listsPlan ? null : rows;
      },
      readProgram: address => readProgram(address, lookup),
    });
  }

  async function assertNoneListed(plan, binding) {
    const lookup = await searchIndex(plan, binding);
    if (lookup.status === 'absent' && lookup.complete && (failedOwnerList || lookup.others <= MAX_OTHERS_TO_END_HOLD)) return;
    const sourceError = demosSr2LookupCause(lookup.cause);
    // A failed source read stays marked as one, with the error it threw.
    if (sourceError !== undefined) lookupFailure('indeterminate', NOT_PROVEN_ABSENT, sourceError);
    reject('indeterminate', NOT_PROVEN_ABSENT, { cause: lookup.cause });
  }

  return { resolve, assertNoneListed };
}
