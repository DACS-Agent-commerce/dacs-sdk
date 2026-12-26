import {
  type BundleVerification,
  type DemosAdapterConfig,
  type DemosWriteJournal,
  evaluateClaimRequirementQualification,
  evaluateRailAvailabilitySelection,
  verifyEvidenceBoundFaultBundle,
  evaluateEvidenceBoundSettlementSet,
  verifyFaultBundleExtendedPointer,
  buildEvidenceBoundTwoSidedBundle,
  deriveSettlementVerifiedReputation,
  deriveReplayableSettlementVerifiedReputation,
  replaySettlementVerifiedReputation,
  type EvidenceBoundBundleAuthority,
  type EvidenceBoundBundleVerifierDeps,
  type ClaimQualificationDeps,
  type ClaimQualificationRequirement,
  type ClaimQualificationBundleRequirement,
  type ClaimQualificationInput,
  type RailAvailabilityAuthority,
  type DeriveReputationDeps,
  type DeriveReputationValidationDeps,
  type AuthenticatedRatingResolution,
  type RatingRecord,
  type RatingPublicationEffectStore,
  type RatingPhasePlan,
  type RatingPhaseReadyHandoff,
  type FencedSessionStoreV2,
  type SubstrateAdapter,
  createBuyerRatingRecord,
  createSellerRatingRecord,
  isRatingRecord,
  publishRatingRecordDurably,
  createRatingPhasePlan,
  completeRatingPhase,
  captureRatingPhaseReadyHandoff,
  persistRatingPhaseHandoffDurably,
  recoverRatingPhaseHandoff,
  deriveReputationWithValidation,
  lookupBundleCopies,
  negotiablePriceBand,
  isNegotiablePriceWithinBand,
  verifyBundleCore,
} from "@kynesyslabs/dacs";
import { canonicalize } from "@kynesyslabs/dacs/canonical";
import { runFulfilmentCore } from "@kynesyslabs/dacs/seller";
import {
  advanceSolanaSplSettlement,
  createSolanaSplSettlementIntent,
  type SolanaSplAdapter,
  type SolanaSplSettlementStore,
  advanceAp2Settlement,
  deriveAp2IdempotencyKey,
  type Ap2BindingStore,
  type Ap2MandateVerifier,
  type Ap2ProviderAdapter,
} from "@kynesyslabs/dacs/rails";
import {
  MAX_INPUT_BYTES,
  MODULE_NAMES,
  PHASE1_MODULE_VERSIONS,
  PHASE1_PROFILE_REVISION,
  PLACEHOLDER_SIGNATURE_VALUE,
  SIGNING_PAIRS,
  admissionRefusal,
  admitParticipant,
  approvedPolicy,
  capture,
  checkAddress,
  checkAmount,
  checkClaim,
  checkJobId,
  expectParticipant,
  onePolicy,
  peerCode,
  peerRefusalText,
  profileGate,
  recordSigningBytes,
  refusal,
  signingBytes,
  stillAdmitted,
  type AdmissionRecord,
  type CaptureOptions,
  type Captured,
  type ExpectedParticipant,
  type JobAct,
  type JobRole,
  type LocalPolicy,
  type ModuleVersions,
  type OwnList,
  type OwnListEntry,
  type PaymentRecords,
  type Policy,
  type Profile,
  type ProfileGate,
  type ProfileGateInput,
  type Result,
  type SavedRequest,
  type Session,
  type SigningInput,
  type SigningPair,
  type VersionPin,
} from "@kynesyslabs/dacs/ingress/v1";

const config: DemosAdapterConfig = { rpc: "https://example.invalid" };
const verifier: typeof verifyBundleCore = verifyBundleCore;
const bundleLookup: typeof lookupBundleCopies = lookupBundleCopies;
const reputationDeps: DeriveReputationDeps = {
  trustBundles: true,
  resolvePartyRole: ({ jobId, partyPrimaryClaim }) =>
    jobId.length > 0 && partyPrimaryClaim.length > 0 ? "buyer" : undefined,
};
const priceBand = negotiablePriceBand({
  kind: "negotiable",
  bandCenter: { amount: "100", currency: "USDC" },
  minPct: 10,
  maxPct: 10,
});
const priceAccepted: boolean = isNegotiablePriceWithinBand("95", {
  kind: "negotiable",
  bandCenter: { amount: "100", currency: "USDC" },
  minPct: 10,
  maxPct: 10,
});
const canonical: string = canonicalize({ b: 2, a: 1 });
const fulfilment: typeof runFulfilmentCore = runFulfilmentCore;
const qualify: typeof evaluateClaimRequirementQualification =
  evaluateClaimRequirementQualification;
const selectRail: typeof evaluateRailAvailabilitySelection =
  evaluateRailAvailabilitySelection;
const verifyEvidenceBound: typeof verifyEvidenceBoundFaultBundle =
  verifyEvidenceBoundFaultBundle;
const evaluateExactSet: typeof evaluateEvidenceBoundSettlementSet =
  evaluateEvidenceBoundSettlementSet;
const verifyBundlePointer: typeof verifyFaultBundleExtendedPointer =
  verifyFaultBundleExtendedPointer;
const buildEvidenceBound: typeof buildEvidenceBoundTwoSidedBundle =
  buildEvidenceBoundTwoSidedBundle;
const deriveSettlementVerified: typeof deriveSettlementVerifiedReputation =
  deriveSettlementVerifiedReputation;
const deriveReplayableSettlementVerified:
  typeof deriveReplayableSettlementVerifiedReputation =
    deriveReplayableSettlementVerifiedReputation;
const replaySettlementVerified: typeof replaySettlementVerifiedReputation =
  replaySettlementVerifiedReputation;
const ratingValidator: (value: unknown) => value is RatingRecord = isRatingRecord;
const buyerRatingProducer: typeof createBuyerRatingRecord = createBuyerRatingRecord;
const sellerRatingProducer: typeof createSellerRatingRecord = createSellerRatingRecord;
const durableRatingPublisher: typeof publishRatingRecordDurably =
  publishRatingRecordDurably;
const ratingPhasePlanner: typeof createRatingPhasePlan = createRatingPhasePlan;
const ratingPhaseCompleter: typeof completeRatingPhase = completeRatingPhase;
const ratingHandoffCapturer: typeof captureRatingPhaseReadyHandoff =
  captureRatingPhaseReadyHandoff;
const durableRatingHandoffWriter: typeof persistRatingPhaseHandoffDurably =
  persistRatingPhaseHandoffDurably;
const durableRatingHandoffReader: typeof recoverRatingPhaseHandoff =
  recoverRatingPhaseHandoff;
declare const ratingPhasePlan: RatingPhasePlan;
declare const ratingPhaseHandoff: RatingPhaseReadyHandoff;
declare const fencedSessionStore: FencedSessionStoreV2;
const validatedReputationDeriver: typeof deriveReputationWithValidation =
  deriveReputationWithValidation;
declare const authenticatedRatingResolution: AuthenticatedRatingResolution;
const validatedReputationDeps: DeriveReputationValidationDeps = {
  validate: async () => true,
  trustBundlePartyRoles: true,
  resolveAndAuthenticateRating: async () => authenticatedRatingResolution,
};
declare const ratingEffectStore: RatingPublicationEffectStore;
const solanaAdvance: typeof advanceSolanaSplSettlement = advanceSolanaSplSettlement;
const solanaIntent: typeof createSolanaSplSettlementIntent = createSolanaSplSettlementIntent;
const ap2Advance: typeof advanceAp2Settlement = advanceAp2Settlement;
const ap2IdempotencyKey: string = deriveAp2IdempotencyKey("consumer-job", 0);

declare const adapter: SubstrateAdapter;
declare const journal: DemosWriteJournal;
declare const result: BundleVerification;
declare const qualificationInput: ClaimQualificationInput;
declare const qualificationDeps: ClaimQualificationDeps;
declare const qualificationMember: ClaimQualificationRequirement;
declare const qualificationRequirement: ClaimQualificationBundleRequirement;
declare const railAuthority: RailAvailabilityAuthority;
declare const ebfabAuthority: EvidenceBoundBundleAuthority;
declare const ebfabDeps: EvidenceBoundBundleVerifierDeps;
declare const solanaAdapter: SolanaSplAdapter;
declare const solanaStore: SolanaSplSettlementStore;
declare const ap2Store: Ap2BindingStore;
declare const ap2Verifier: Ap2MandateVerifier;
declare const ap2Provider: Ap2ProviderAdapter;

void config;
void verifier;
void bundleLookup;
void reputationDeps;
void priceBand;
void priceAccepted;
void canonical;
void fulfilment;
void ratingValidator;
void buyerRatingProducer;
void sellerRatingProducer;
void durableRatingPublisher;
void ratingPhasePlanner;
void ratingPhaseCompleter;
void ratingHandoffCapturer;
void durableRatingHandoffWriter;
void durableRatingHandoffReader;
void ratingPhasePlan;
void ratingPhaseHandoff;
void fencedSessionStore;
void validatedReputationDeriver;
void validatedReputationDeps;
void ratingEffectStore;
void qualify(qualificationInput, qualificationDeps);
void qualificationMember;
void qualificationRequirement;
void selectRail({}, railAuthority);
void verifyEvidenceBound(ebfabAuthority, ebfabDeps);
void evaluateExactSet;
void verifyBundlePointer;
void buildEvidenceBound;
void deriveSettlementVerified;
void deriveReplayableSettlementVerified;
void replaySettlementVerified;
void adapter;
void journal;
void result;
void solanaAdvance;
void solanaIntent;
void solanaAdapter;
void solanaStore;
void ap2Advance;
void ap2IdempotencyKey;
void ap2Store;
void ap2Verifier;
void ap2Provider;

const ingressLimit: number = MAX_INPUT_BYTES;
const ingressPairs: readonly SigningPair[] = SIGNING_PAIRS;
const ingressPlaceholder: string = PLACEHOLDER_SIGNATURE_VALUE;
const ingressRecord: Result<SigningInput> = recordSigningBytes({}, "Listing", () => false);
const ingressCaptureOptions: CaptureOptions = { maxBytes: ingressLimit };
const ingressCaptured: Result<Captured> = capture(new Uint8Array([123, 125]), ingressCaptureOptions);
const ingressJobId: Result<string> = checkJobId("job-1");
const ingressClaim: Result<string> = checkClaim("did:demos:agent:test");
const ingressAddress: Result<string> = checkAddress("addr", () => "addr");
const ingressAmount: Result<string> = checkAmount("1", 0);
const ingressPeerCode: string = peerCode("job_closed");
const ingressPeerRefusal: string = peerRefusalText(ingressPeerCode);
const ingressRefusal = refusal("BYTE-INPUT-REQUIRED");
const ingressSigning: Result<SigningInput> | undefined = ingressCaptured.ok
  ? signingBytes(ingressCaptured.value, "dacs-listing:v1:", "Listing")
  : undefined;

void ingressPairs;
void ingressPlaceholder;
void ingressRecord;
void ingressJobId;
void ingressClaim;
void ingressAddress;
void ingressAmount;
void ingressPeerCode;
void ingressPeerRefusal;
void ingressRefusal;
void ingressSigning;

const ingressModules: readonly string[] = MODULE_NAMES;
const ingressVersions: ModuleVersions = PHASE1_MODULE_VERSIONS;
const ingressRevision: string = PHASE1_PROFILE_REVISION;
const ingressGate: ProfileGate = profileGate;
const ingressOnePolicy: typeof onePolicy = onePolicy;
const ingressApprovedPolicy: typeof approvedPolicy = approvedPolicy;
const ingressExpect: typeof expectParticipant = expectParticipant;
const ingressAdmit: typeof admitParticipant = admitParticipant;
const ingressStillAdmitted: typeof stillAdmitted = stillAdmitted;
const ingressAdmissionRefusal: typeof admissionRefusal = admissionRefusal;

declare const ingressProfile: Profile;
declare const ingressJobAct: JobAct;
declare const ingressJobRole: JobRole;
declare const ingressPaymentRecords: PaymentRecords;
declare const ingressGateInput: ProfileGateInput;
declare const ingressSavedRequest: SavedRequest;
declare const ingressSession: Session;
declare const ingressPolicy: Policy;
declare const ingressLocalPolicy: LocalPolicy;
declare const ingressPin: VersionPin;
declare const ingressOwnListEntry: OwnListEntry;
declare const ingressOwnList: OwnList;
declare const ingressExpectedParticipant: ExpectedParticipant;
declare const ingressAdmissionRecord: AdmissionRecord;

void ingressModules;
void ingressVersions;
void ingressRevision;
void ingressGate;
void ingressOnePolicy;
void ingressApprovedPolicy;
void ingressExpect;
void ingressAdmit;
void ingressStillAdmitted;
void ingressAdmissionRefusal;
void ingressProfile;
void ingressJobAct;
void ingressJobRole;
void ingressPaymentRecords;
void ingressGateInput;
void ingressSavedRequest;
void ingressSession;
void ingressPolicy;
void ingressLocalPolicy;
void ingressPin;
void ingressOwnListEntry;
void ingressOwnList;
void ingressExpectedParticipant;
void ingressAdmissionRecord;
