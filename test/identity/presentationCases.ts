import type {
  BundleRequirement,
  IdentityBundle,
  PresentationSignature,
} from "../../src/artifacts/types.js";
import type {
  AnswerOutcome,
  BothDirections,
  ChallengeState,
  Direction,
  ExpectationRefusal,
  PresentationSession,
  PresentedRefusal,
  ReplacementRefusal,
  TimeReading,
} from "../../src/identity/presentationContract.js";

export interface ExampleSession extends PresentationSession {
  readonly profile: string;
  readonly chain: string;
  readonly parties: Readonly<{
    buyer: string;
    seller: string;
    orchestrator: string;
  }>;
}

export interface KnownDigests {
  readonly requirement: string;
  readonly evaluation: string;
  readonly challenge: string;
  readonly bundle: string;
}

export interface ExpectationCase {
  readonly title: string;
  readonly session: PresentationSession;
  readonly requirements: BothDirections<Readonly<BundleRequirement> | undefined>;
  readonly expected: ExpectationRefusal | "ok";
}

export interface AnswerCase {
  readonly title: string;
  readonly state: ChallengeState;
  readonly sender: (subject: string, evaluator: string) => string | null;
  readonly job: string;
  readonly nonce: (issued: string) => string | undefined;
  readonly time: TimeReading;
  readonly replaced: boolean;
  readonly expected: AnswerOutcome;
}

export interface ReplacementCase {
  readonly title: string;
  readonly entries: readonly { readonly state: ChallengeState; readonly until: number }[];
  readonly nextUntil: number;
  readonly time: TimeReading;
  readonly expected: ReplacementRefusal | null;
}

export interface PresentedCase {
  readonly title: string;
  readonly presentedFor: (
    direction: Direction,
    evaluations: BothDirections<{
      readonly session: PresentationSession;
      readonly evaluator: string;
      readonly subject: string;
      readonly requirement: string;
    }>,
  ) => {
    readonly session: PresentationSession;
    readonly evaluator: string;
    readonly subject: string;
    readonly requirement: string;
  };
  readonly presentedBy: (subject: string, evaluator: string) => string;
  readonly expected: PresentedRefusal | null;
}

export const BUYER = `did:demos:agent:${"b".repeat(64)}`;
export const SELLER = `did:demos:agent:${"5".repeat(64)}`;
export const STRANGER = `did:demos:agent:${"0".repeat(64)}`;

export const SESSION: ExampleSession = {
  job: "01K0000000000000000000000A",
  profile: "1".repeat(64),
  chain: "2".repeat(64),
  parties: { buyer: BUYER, seller: SELLER, orchestrator: SELLER },
};

export const OTHER_JOB: ExampleSession = {
  ...SESSION,
  job: "01K0000000000000000000000B",
};

export const OTHER_ORCHESTRATOR: ExampleSession = {
  ...SESSION,
  parties: { ...SESSION.parties, orchestrator: BUYER },
};

export const NOTHING_ASKED: BundleRequirement = {
  requirementVersion: "1",
  required: [],
};

export const LEI_ASKED: BundleRequirement = {
  requirementVersion: "1",
  required: [{ scheme: "lei", verificationRequired: true }],
};

export const REQUIREMENTS: BothDirections<BundleRequirement> = {
  buyerAboutSeller: NOTHING_ASKED,
  sellerAboutBuyer: LEI_ASKED,
};

export const NONCES: BothDirections<string> = {
  buyerAboutSeller: "c1".repeat(32),
  sellerAboutBuyer: "c2".repeat(32),
};

export const UNTIL = 1_000_000;
export const JOB_DEADLINE = 2_000_000;

const PLACEHOLDER_SIGNATURE = "A".repeat(86);

function makeBundle(subject: string, nonce: string): IdentityBundle {
  return {
    bundleVersion: "1",
    presentedBy: subject,
    presentedAt: 500_000,
    sessionNonce: nonce,
    claims: [{ ref: subject }],
    presentation: {
      kind: "per-claim",
      signatures: [{ ref: subject, signature: PLACEHOLDER_SIGNATURE }],
    },
  };
}

export const BUNDLES: BothDirections<IdentityBundle> = {
  buyerAboutSeller: makeBundle(SELLER, NONCES.buyerAboutSeller),
  sellerAboutBuyer: makeBundle(BUYER, NONCES.sellerAboutBuyer),
};

export const OTHER_KINDS: readonly [
  PresentationSignature,
  PresentationSignature,
  PresentationSignature,
] = [
  { kind: "siwd", message: "m", signature: "s", address: "a" },
  { kind: "session-key", key: "k", signature: "s" },
  { kind: "sr1-root", rootClaim: BUYER, aggregateSignature: "s" },
];

export const KNOWN_DIGESTS: BothDirections<KnownDigests> = {
  buyerAboutSeller: {
    requirement:
      "b8f34ec689669f2eb8f8420e64c843d85970ac1f107ec27803240b7462154797",
    evaluation:
      "fafef221d83e53957cddf126f3aac74eed60544da637c274bd356dcb907d4cef",
    challenge:
      "915e4c69a8ada25d7543971a9abd5e502b1bbcd942827cd90cc9487526c6602e",
    bundle:
      "78233428d8dd24ea85ceb0a19cec0cbb0f2848a18e4662b232773b235fd10ef0",
  },
  sellerAboutBuyer: {
    requirement:
      "4541b0991143b76835081f54948f95f92062889f68995e4441a1d98d78d9ba4e",
    evaluation:
      "99d9ef097b90ecd7c0c1e1f735018cd8d772aeaa0ed85acea6c51d572a57d982",
    challenge:
      "294932e2c4e1ee2558fd725efbb2f33265c24f7f0ce1dc48dd0e1d6b61f0c60f",
    bundle:
      "4fc66a5640f18c1fd2feb24c819e16ed7965397120f7628d757cc5601624d44c",
  },
};

function withParam(ref: string): string {
  return `${ref}?jurisdiction=GB`;
}

function asKeyClaim(ref: string): string {
  return `key:${ref.slice("did:demos:agent:".length)}`;
}

function reverseKeys<T>(value: T): T {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const entries = Object.entries(value as Record<string, unknown>).reverse();
  return Object.fromEntries(entries.map(([k, v]) => [k, reverseKeys(v)])) as T;
}

export const EXPECTATION_CASES: readonly ExpectationCase[] = [
  {
    title: "two empty requirements are present, not missing",
    session: SESSION,
    requirements: {
      buyerAboutSeller: NOTHING_ASKED,
      sellerAboutBuyer: NOTHING_ASKED,
    },
    expected: "ok",
  },
  {
    title: "a missing buyer requirement is refused",
    session: SESSION,
    requirements: {
      buyerAboutSeller: undefined,
      sellerAboutBuyer: LEI_ASKED,
    },
    expected: "requirement-missing",
  },
  {
    title: "a missing seller requirement is refused",
    session: SESSION,
    requirements: {
      buyerAboutSeller: LEI_ASKED,
      sellerAboutBuyer: undefined,
    },
    expected: "requirement-missing",
  },
  {
    title: "one party on both sides is refused",
    session: {
      ...SESSION,
      parties: { ...SESSION.parties, buyer: BUYER, seller: BUYER },
    },
    requirements: REQUIREMENTS,
    expected: "same-party",
  },
  {
    title: "one party written with an extra parameter is still one party",
    session: {
      ...SESSION,
      parties: {
        ...SESSION.parties,
        buyer: BUYER,
        seller: withParam(BUYER),
      },
    },
    requirements: REQUIREMENTS,
    expected: "same-party",
  },
  {
    title: "a party claim that cannot be read is refused",
    session: {
      ...SESSION,
      parties: {
        ...SESSION.parties,
        buyer: `did:demos:agent:B${"b".repeat(63)}`,
        seller: `did:demos:agent:B${"b".repeat(63)}`,
      },
    },
    requirements: REQUIREMENTS,
    expected: "party-unreadable",
  },
];

export const ANSWER_CASES: readonly AnswerCase[] = [
  {
    title: "the right party in time uses up the challenge and is checked",
    state: "issued",
    sender: (subject) => subject,
    job: SESSION.job,
    nonce: (issued) => issued,
    time: { now: 999_999, uncertainty: 0 },
    replaced: false,
    expected: { state: "attempted", refusal: null, job: "goes-on" },
  },
  {
    title: "the right party written with an extra parameter is the right party",
    state: "issued",
    sender: (subject) => withParam(subject),
    job: SESSION.job,
    nonce: (issued) => issued,
    time: { now: 1, uncertainty: 0 },
    replaced: false,
    expected: { state: "attempted", refusal: null, job: "goes-on" },
  },
  {
    title:
      "the issued nonce from a stranger uses up the challenge and ends the unpaid job",
    state: "issued",
    sender: () => STRANGER,
    job: SESSION.job,
    nonce: (issued) => issued,
    time: { now: 1, uncertainty: 0 },
    replaced: false,
    expected: {
      state: "failed",
      refusal: "wrong-sender",
      job: "ends-if-unpaid",
    },
  },
  {
    title: "the issued nonce from the party that issued it ends the unpaid job",
    state: "issued",
    sender: (_subject, evaluator) => evaluator,
    job: SESSION.job,
    nonce: (issued) => issued,
    time: { now: 1, uncertainty: 0 },
    replaced: false,
    expected: {
      state: "failed",
      refusal: "wrong-sender",
      job: "ends-if-unpaid",
    },
  },
  {
    title: "the issued nonce from nobody the transport knows ends the unpaid job",
    state: "issued",
    sender: () => null,
    job: SESSION.job,
    nonce: (issued) => issued,
    time: { now: 1, uncertainty: 0 },
    replaced: false,
    expected: {
      state: "failed",
      refusal: "wrong-sender",
      job: "ends-if-unpaid",
    },
  },
  {
    title: "the same key written as another kind of claim is another sender",
    state: "issued",
    sender: (subject) => asKeyClaim(subject),
    job: SESSION.job,
    nonce: (issued) => issued,
    time: { now: 1, uncertainty: 0 },
    replaced: false,
    expected: {
      state: "failed",
      refusal: "wrong-sender",
      job: "ends-if-unpaid",
    },
  },
  {
    title: "after a wrong sender the right party is refused",
    state: "failed",
    sender: (subject) => subject,
    job: SESSION.job,
    nonce: (issued) => issued,
    time: { now: 2, uncertainty: 0 },
    replaced: false,
    expected: { state: "failed", refusal: "already-used", job: "goes-on" },
  },
  {
    title: "a message without a nonce changes nothing",
    state: "issued",
    sender: (subject) => subject,
    job: SESSION.job,
    nonce: () => undefined,
    time: { now: 1, uncertainty: 0 },
    replaced: false,
    expected: { state: "issued", refusal: "no-issued-nonce", job: "goes-on" },
  },
  {
    title: "a stranger without the issued nonce changes nothing",
    state: "issued",
    sender: () => STRANGER,
    job: SESSION.job,
    nonce: () => "f".repeat(64),
    time: { now: 1, uncertainty: 0 },
    replaced: false,
    expected: { state: "issued", refusal: "no-issued-nonce", job: "goes-on" },
  },
  {
    title: "the nonce in capitals is not the issued nonce",
    state: "issued",
    sender: (subject) => subject,
    job: SESSION.job,
    nonce: (issued) => issued.toUpperCase(),
    time: { now: 1, uncertainty: 0 },
    replaced: false,
    expected: { state: "issued", refusal: "no-issued-nonce", job: "goes-on" },
  },
  {
    title: "a late message without the issued nonce changes nothing",
    state: "issued",
    sender: (subject) => subject,
    job: SESSION.job,
    nonce: () => "f".repeat(64),
    time: { now: UNTIL, uncertainty: 0 },
    replaced: false,
    expected: { state: "issued", refusal: "no-issued-nonce", job: "goes-on" },
  },
  {
    title: "an answer exactly at the deadline is late",
    state: "issued",
    sender: (subject) => subject,
    job: SESSION.job,
    nonce: (issued) => issued,
    time: { now: UNTIL, uncertainty: 0 },
    replaced: false,
    expected: { state: "failed", refusal: "late", job: "ends-if-unpaid" },
  },
  {
    title: "an answer whose uncertainty reaches the deadline is late",
    state: "issued",
    sender: (subject) => subject,
    job: SESSION.job,
    nonce: (issued) => issued,
    time: { now: UNTIL - 10, uncertainty: 10 },
    replaced: false,
    expected: { state: "failed", refusal: "late", job: "ends-if-unpaid" },
  },
  {
    title: "an answer whose uncertainty stays before the deadline is in time",
    state: "issued",
    sender: (subject) => subject,
    job: SESSION.job,
    nonce: (issued) => issued,
    time: { now: UNTIL - 10, uncertainty: 9 },
    replaced: false,
    expected: { state: "attempted", refusal: null, job: "goes-on" },
  },
  {
    title: "a clock reading without its uncertainty is never in time",
    state: "issued",
    sender: (subject) => subject,
    job: SESSION.job,
    nonce: (issued) => issued,
    time: { now: 1 } as unknown as TimeReading,
    replaced: false,
    expected: { state: "failed", refusal: "late", job: "ends-if-unpaid" },
  },
  {
    title: "a clock reading with a negative uncertainty is never in time",
    state: "issued",
    sender: (subject) => subject,
    job: SESSION.job,
    nonce: (issued) => issued,
    time: { now: UNTIL + 3, uncertainty: -5 },
    replaced: false,
    expected: { state: "failed", refusal: "late", job: "ends-if-unpaid" },
  },
  {
    title: "a late stranger is named as the wrong sender",
    state: "issued",
    sender: () => STRANGER,
    job: SESSION.job,
    nonce: (issued) => issued,
    time: { now: UNTIL, uncertainty: 0 },
    replaced: false,
    expected: {
      state: "failed",
      refusal: "wrong-sender",
      job: "ends-if-unpaid",
    },
  },
  {
    title: "a second copy while the first is checked changes nothing",
    state: "attempted",
    sender: (subject) => subject,
    job: SESSION.job,
    nonce: (issued) => issued,
    time: { now: 2, uncertainty: 0 },
    replaced: false,
    expected: { state: "attempted", refusal: "already-used", job: "goes-on" },
  },
  {
    title: "a repeat after a good answer changes nothing",
    state: "accepted",
    sender: (subject) => subject,
    job: SESSION.job,
    nonce: (issued) => issued,
    time: { now: 2, uncertainty: 0 },
    replaced: false,
    expected: { state: "accepted", refusal: "already-used", job: "goes-on" },
  },
  {
    title: "a stranger's repeat after a good answer changes nothing",
    state: "accepted",
    sender: () => STRANGER,
    job: SESSION.job,
    nonce: (issued) => issued,
    time: { now: UNTIL, uncertainty: 0 },
    replaced: false,
    expected: { state: "accepted", refusal: "already-used", job: "goes-on" },
  },
];

export const REPLACEMENT_CASES: readonly ReplacementCase[] = [
  {
    title: "an unanswered challenge past its deadline may be replaced",
    entries: [{ state: "issued", until: UNTIL }],
    nextUntil: JOB_DEADLINE - 1,
    time: { now: UNTIL + 5, uncertainty: 5 },
    expected: null,
  },
  {
    title: "a challenge before its deadline is not replaced",
    entries: [{ state: "issued", until: UNTIL }],
    nextUntil: JOB_DEADLINE - 1,
    time: { now: UNTIL - 1, uncertainty: 0 },
    expected: "still-open",
  },
  {
    title: "a deadline that may not have passed yet is not past",
    entries: [{ state: "issued", until: UNTIL }],
    nextUntil: JOB_DEADLINE - 1,
    time: { now: UNTIL + 5, uncertainty: 6 },
    expected: "still-open",
  },
  {
    title: "a clock reading with a negative uncertainty proves no deadline past",
    entries: [{ state: "issued", until: UNTIL }],
    nextUntil: JOB_DEADLINE - 1,
    time: { now: UNTIL - 3, uncertainty: -5 },
    expected: "still-open",
  },
  {
    title: "a challenge being checked is not replaced",
    entries: [{ state: "attempted", until: UNTIL }],
    nextUntil: JOB_DEADLINE - 1,
    time: { now: UNTIL + 5, uncertainty: 0 },
    expected: "already-answered",
  },
  {
    title: "an accepted challenge is not replaced",
    entries: [{ state: "accepted", until: UNTIL }],
    nextUntil: JOB_DEADLINE - 1,
    time: { now: UNTIL + 5, uncertainty: 0 },
    expected: "already-answered",
  },
  {
    title: "a refused challenge is not replaced",
    entries: [{ state: "failed", until: UNTIL }],
    nextUntil: JOB_DEADLINE - 1,
    time: { now: UNTIL + 5, uncertainty: 0 },
    expected: "already-answered",
  },
  {
    title: "a late answer to a replaced challenge does not bar the next replacement",
    entries: [
      { state: "failed", until: UNTIL },
      { state: "issued", until: UNTIL + 10 },
    ],
    nextUntil: JOB_DEADLINE - 1,
    time: { now: UNTIL + 50, uncertainty: 0 },
    expected: null,
  },
  {
    title: "a late answer to the newest challenge bars any new one",
    entries: [
      { state: "issued", until: UNTIL },
      { state: "failed", until: UNTIL + 10 },
    ],
    nextUntil: JOB_DEADLINE - 1,
    time: { now: UNTIL + 50, uncertainty: 0 },
    expected: "already-answered",
  },
  {
    title: "a replacement that is still open is not replaced",
    entries: [
      { state: "issued", until: UNTIL },
      { state: "issued", until: UNTIL + 100 },
    ],
    nextUntil: JOB_DEADLINE - 1,
    time: { now: UNTIL + 50, uncertainty: 0 },
    expected: "still-open",
  },
  {
    title: "nothing is replaced once the job's deadline may have passed",
    entries: [{ state: "issued", until: UNTIL }],
    nextUntil: JOB_DEADLINE - 1,
    time: { now: JOB_DEADLINE - 3, uncertainty: 3 },
    expected: "job-deadline-passed",
  },
  {
    title: "a replacement that would end after the job is refused",
    entries: [{ state: "issued", until: UNTIL }],
    nextUntil: JOB_DEADLINE + 1,
    time: { now: UNTIL + 5, uncertainty: 0 },
    expected: "ends-after-job",
  },
  {
    title: "a replacement that ends exactly with the job is allowed",
    entries: [{ state: "issued", until: UNTIL }],
    nextUntil: JOB_DEADLINE,
    time: { now: UNTIL + 5, uncertainty: 0 },
    expected: null,
  },
];

export const PRESENTED_CASES: readonly PresentedCase[] = [
  {
    title:
      "the subject's own answer, read back with its members in another order, is accepted",
    presentedFor: (direction, evaluations) =>
      JSON.parse(JSON.stringify(reverseKeys(evaluations[direction]))),
    presentedBy: (subject) => subject,
    expected: null,
  },
  {
    title: "the subject's answer under its claim with an extra parameter is accepted",
    presentedFor: (direction, evaluations) => evaluations[direction],
    presentedBy: (subject) => withParam(subject),
    expected: null,
  },
  {
    title: "an answer made for the other direction is refused",
    presentedFor: (direction, evaluations) =>
      evaluations[
        direction === "buyerAboutSeller"
          ? "sellerAboutBuyer"
          : "buyerAboutSeller"
      ],
    presentedBy: (subject) => subject,
    expected: "other-evaluation",
  },
  {
    title: "an answer made for another job is refused",
    presentedFor: (direction, evaluations) => ({
      ...evaluations[direction],
      session: OTHER_JOB,
    }),
    presentedBy: (subject) => subject,
    expected: "other-evaluation",
  },
  {
    title: "an answer made under the other side's requirement is refused",
    presentedFor: (direction, evaluations) => {
      const other =
        direction === "buyerAboutSeller"
          ? "sellerAboutBuyer"
          : "buyerAboutSeller";
      return {
        ...evaluations[direction],
        requirement: evaluations[other].requirement,
      };
    },
    presentedBy: (subject) => subject,
    expected: "other-evaluation",
  },
  {
    title: "a bundle presented by the evaluator is refused",
    presentedFor: (direction, evaluations) => evaluations[direction],
    presentedBy: (_subject, evaluator) => evaluator,
    expected: "wrong-presenter",
  },
  {
    title: "a bundle presented by a stranger is refused",
    presentedFor: (direction, evaluations) => evaluations[direction],
    presentedBy: () => STRANGER,
    expected: "wrong-presenter",
  },
];
