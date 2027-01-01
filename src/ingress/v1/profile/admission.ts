// The shape of a local admission record and its own closed list of refusal words.
import { deepFreeze } from "../../../internal/deepFreeze.js";
import type { ProfilePolicy } from "./policy.js";
import { refusalsOf, type RefusalWords } from "../contract/refusals.js";

/** The version that an entry was made for: always this program's own pin at that time. */
export type VersionPin = Pick<ProfilePolicy["active"], "base" | "revision" | "modules">;

/** A party found on the list for one session, before it has proven who it is. */
export interface ExpectedParticipant {
  readonly jobId: string;
  readonly role: "buyer" | "seller";
  readonly party: string;
  readonly pin: VersionPin;
}

/** This installation's own record that one proven party may take part in one session. */
export interface AdmissionRecord extends ExpectedParticipant {
  readonly admittedAt: number;
}

export const ADMISSION_REFUSALS: RefusalWords = deepFreeze({
  "ADMISSION-NOT-LISTED": ["denied", "stop"],
  "ADMISSION-LISTED-TWICE": ["conflict", "operator"],
  "ADMISSION-OTHER-VERSION": ["conflict", "operator"],
  "ADMISSION-LIST-UNREADABLE": ["unavailable", "operator"],
  "ADMISSION-MISSING": ["missing", "new-unpaid-job"],
  "ADMISSION-OTHER-SESSION": ["conflict", "new-unpaid-job"],
  "ADMISSION-OTHER-PARTY": ["conflict", "stop"],
});
export const admissionRefusal = refusalsOf(ADMISSION_REFUSALS);
