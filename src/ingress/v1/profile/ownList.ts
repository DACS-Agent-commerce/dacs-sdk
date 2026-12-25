// Pure local own-list admission checks: turn a single read of this installation's
// list into an expected participant and, once identity is proven, an admission record.
import { parseCanonicalClaimReference, sameCanonicalClaimIdentity } from "../../../identity/claimReference.js";
import { deepFreeze } from "../../../internal/deepFreeze.js";
import { isRecord } from "../../../internal/isRecord.js";
import type { Result } from "../contract/types.js";
import {
  admissionRefusal,
  type AdmissionRecord,
  type ExpectedParticipant,
  type VersionPin,
} from "./admission.js";
import { MODULE_NAMES, isModuleVersions } from "./policy.js";

export {
  ADMISSION_REFUSALS,
  admissionRefusal,
  type AdmissionRecord,
  type ExpectedParticipant,
  type VersionPin,
} from "./admission.js";

/** One party that a person of this installation has added. */
export interface OwnListEntry {
  readonly party: string;
  readonly pin: VersionPin;
  readonly addedAt: number;
}

/** The list as it was read, in one read. Undefined means that it couldn't be read. */
export type OwnList = readonly OwnListEntry[] | undefined;

export interface SessionAsk {
  readonly jobId: string;
  readonly role: "buyer" | "seller";
  readonly party: string;
}

const HEX40 = /^[0-9a-f]{40}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const ENTRY_KEYS = ["party", "pin", "addedAt"] as const;
const PIN_KEYS = ["base", "revision", "modules"] as const;
const EXPECTED_KEYS = ["jobId", "role", "party", "pin"] as const;
const RECORD_KEYS = ["jobId", "role", "party", "pin", "admittedAt"] as const;

const hasKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

const isRole = (value: unknown): value is "buyer" | "seller" => value === "buyer" || value === "seller";
const isJobId = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isTimestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const canonicalParty = (value: unknown): string | null => {
  const parsed = parseCanonicalClaimReference(value);
  return parsed === null ? null : `${parsed.identity.scheme}:${parsed.identity.identifier}`;
};

const isVersionPin = (value: unknown): value is VersionPin =>
  isRecord(value) &&
  hasKeys(value, PIN_KEYS) &&
  typeof value.base === "string" &&
  HEX40.test(value.base) &&
  typeof value.revision === "string" &&
  IDENTIFIER.test(value.revision) &&
  isModuleVersions(value.modules);

const sameVersionPin = (left: VersionPin, right: VersionPin): boolean =>
  left.base === right.base &&
  left.revision === right.revision &&
  MODULE_NAMES.every((name) => left.modules[name] === right.modules[name]);

const copyVersionPin = (pin: VersionPin): VersionPin =>
  deepFreeze({
    base: pin.base,
    revision: pin.revision,
    modules: {
      CORE: pin.modules.CORE,
      "DACS-1": pin.modules["DACS-1"],
      "DACS-2": pin.modules["DACS-2"],
      "DACS-3": pin.modules["DACS-3"],
      "DACS-4": pin.modules["DACS-4"],
      "DACS-5": pin.modules["DACS-5"],
    },
  });

const isReadableList = (list: unknown): list is readonly OwnListEntry[] => {
  if (!Array.isArray(list)) return false;
  for (const entry of list) {
    if (!isRecord(entry) || !hasKeys(entry, ENTRY_KEYS)) return false;
    if (canonicalParty(entry.party) === null) return false;
    if (!isTimestamp(entry.addedAt)) return false;
    if (!isRecord(entry.pin)) return false;
  }
  return true;
};

const isExpectedParticipant = (value: unknown): value is ExpectedParticipant =>
  isRecord(value) &&
  hasKeys(value, EXPECTED_KEYS) &&
  isJobId(value.jobId) &&
  isRole(value.role) &&
  canonicalParty(value.party) !== null &&
  isVersionPin(value.pin);

const isAdmissionRecord = (value: unknown): value is AdmissionRecord =>
  isRecord(value) &&
  hasKeys(value, RECORD_KEYS) &&
  isJobId(value.jobId) &&
  isRole(value.role) &&
  canonicalParty(value.party) !== null &&
  isVersionPin(value.pin) &&
  isTimestamp(value.admittedAt);

/** Whether the list allows a first message with this party. */
export function expectParticipant(
  list: OwnList,
  own: VersionPin,
  ask: SessionAsk,
): Result<ExpectedParticipant> {
  if (!isReadableList(list)) {
    return admissionRefusal("ADMISSION-LIST-UNREADABLE", "Your list couldn't be read. Nothing was started.");
  }
  if (!isRecord(ask) || !isJobId(ask.jobId) || !isRole(ask.role)) {
    return admissionRefusal("ADMISSION-OTHER-SESSION", "The session details are not valid.");
  }
  const party = canonicalParty(ask.party);
  if (party === null) {
    return admissionRefusal("ADMISSION-NOT-LISTED", "This party is not on this installation's list.");
  }
  const matches = list.filter((entry) => sameCanonicalClaimIdentity(entry.party, party));
  if (matches.length === 0) {
    return admissionRefusal("ADMISSION-NOT-LISTED", "This party is not on this installation's list.");
  }
  if (matches.length > 1) {
    return admissionRefusal("ADMISSION-LISTED-TWICE", "This party is on your list twice. Remove it and add it once.");
  }
  const entry = matches[0]!;
  if (!isVersionPin(own) || !isVersionPin(entry.pin) || !sameVersionPin(entry.pin, own)) {
    return admissionRefusal(
      "ADMISSION-OTHER-VERSION",
      "You added this party for another version of this program. Check it again and add it again.",
    );
  }
  return {
    ok: true,
    value: deepFreeze({
      jobId: ask.jobId,
      role: ask.role,
      party,
      pin: copyVersionPin(own),
    }),
  };
}

/** The record, once the party has proven control of the identity it presents. */
export function admitParticipant(
  expected: ExpectedParticipant | null | undefined,
  proven: SessionAsk,
  now: number,
): Result<AdmissionRecord> {
  if (!isExpectedParticipant(expected)) {
    return admissionRefusal("ADMISSION-MISSING", "This purchase has no version admission expectation.");
  }
  if (!isRecord(proven) || !isJobId(proven.jobId) || !isRole(proven.role)) {
    return admissionRefusal("ADMISSION-OTHER-SESSION", "The proven session details do not match the expectation.");
  }
  if (proven.jobId !== expected.jobId || proven.role !== expected.role) {
    return admissionRefusal("ADMISSION-OTHER-SESSION", "The admission record is for another session.");
  }
  if (!sameCanonicalClaimIdentity(expected.party, proven.party)) {
    return admissionRefusal("ADMISSION-OTHER-PARTY", "The proven party does not match the expected party.");
  }
  if (!isTimestamp(now)) {
    return admissionRefusal("ADMISSION-MISSING", "The admission time is not valid.");
  }
  return {
    ok: true,
    value: deepFreeze({
      jobId: expected.jobId,
      role: expected.role,
      party: canonicalParty(expected.party)!,
      pin: copyVersionPin(expected.pin),
      admittedAt: now,
    }),
  };
}

/** Asked again before each step that signs or pays while the purchase is unpaid. */
export function stillAdmitted(
  record: AdmissionRecord | null | undefined,
  list: OwnList,
  own: VersionPin,
  session: SessionAsk,
): Result<AdmissionRecord> {
  if (!isAdmissionRecord(record)) {
    return admissionRefusal("ADMISSION-MISSING", "This purchase has no valid admission record.");
  }
  if (!isRecord(session) || !isJobId(session.jobId) || !isRole(session.role)) {
    return admissionRefusal("ADMISSION-OTHER-SESSION", "The session details do not match the admission record.");
  }
  if (record.jobId !== session.jobId || record.role !== session.role) {
    return admissionRefusal("ADMISSION-OTHER-SESSION", "The admission record is for another session.");
  }
  if (!sameCanonicalClaimIdentity(record.party, session.party)) {
    return admissionRefusal("ADMISSION-OTHER-PARTY", "The admission record names another party.");
  }
  if (!isVersionPin(own) || !sameVersionPin(record.pin, own)) {
    return admissionRefusal(
      "ADMISSION-OTHER-VERSION",
      "You added this party for another version of this program. Check it again and add it again.",
    );
  }
  const checked = expectParticipant(list, own, session);
  if (!checked.ok) return checked;
  return {
    ok: true,
    value: deepFreeze({
      jobId: record.jobId,
      role: record.role,
      party: canonicalParty(record.party)!,
      pin: copyVersionPin(record.pin),
      admittedAt: record.admittedAt,
    }),
  };
}
