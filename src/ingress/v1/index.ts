// Public entry point for @kynesyslabs/dacs/ingress/v1.
// Re-exports are named explicitly; never use wildcard re-exports.
export type { Refusal, Result } from "./contract/types.js";
export {
  MAX_INPUT_BYTES,
  capture,
  refusal,
  type CaptureOptions,
  type Captured,
} from "./bytes/capture.js";
export {
  checkAddress,
  checkAmount,
  checkClaim,
  checkJobId,
} from "./bytes/values.js";
export { peerCode, peerRefusalText } from "./bytes/peerText.js";
export {
  SIGNING_PAIRS,
  signingBytes,
  type SigningInput,
  type SigningPair,
} from "./signing/signing-bytes.js";
export { PLACEHOLDER_SIGNATURE_VALUE, signingBytesFor, type SigningRecordInput } from "./signing/record-signing-bytes.js";
export {
  MODULE_NAMES,
  PHASE1_MODULE_VERSIONS,
  PHASE1_PROFILE_REVISION,
  type ModuleVersions,
  type Profile,
} from "./profile/policy.js";
export {
  profileGate,
  type JobAct,
  type JobRole,
  type PaymentRecords,
  type ProfileGate,
  type ProfileGateInput,
  type SavedRequest,
  type Session,
} from "./profile/gate.js";
export { approvedPolicy, CREDENTIAL_AGE_DAYS, onePolicy, type LocalPolicy, type Policy } from "./contract/compatibility.js";
export {
  admissionRefusal,
  admitParticipant,
  expectParticipant,
  stillAdmitted,
  type AdmissionRecord,
  type ExpectedParticipant,
  type OwnList,
  type OwnListEntry,
  type VersionPin,
} from "./profile/ownList.js";
