import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../../src/canonical/hash.js";
import { canonicalize } from "../../../src/canonical/jcs.js";
import { capture, type Captured } from "../../../src/ingress/v1/bytes/capture.js";
import { REFUSALS } from "../../../src/ingress/v1/contract/refusals.js";
import type { AdmissionRecord, ExpectedParticipant } from "../../../src/ingress/v1/profile/admission.js";
import { hasExactModules } from "../../../src/ingress/v1/profile/exactModules.js";
import {
  createProfileGate,
  profileGate,
  type JobAct,
  type JobRole,
  type PaymentRecords,
  type ProfileGateInput,
  type SavedRequest,
  type Session,
} from "../../../src/ingress/v1/profile/gate.js";
import {
  PHASE1_MODULE_VERSIONS,
  PHASE1_PROFILE_ID,
  PHASE1_PROFILE_REVISION,
  PHASE1_RECORD_WRITES,
  isKnownProfile,
  type ModuleVersions,
  type Profile,
  type ProfilePolicy,
} from "../../../src/ingress/v1/profile/policy.js";
import { DACS_STANDARD_PIN } from "../../../src/version.js";

// @ts-expect-error stand-in.mjs is a plain Node ESM test helper without a declaration file
import * as rawStandIn from "../cases/v2/stand-in.mjs";

interface SharedExample {
  readonly id: string;
  readonly rule: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly expected: "accepted" | "refused";
  readonly word: string | null;
  readonly cause?: string;
  readonly next?: string;
  readonly want?: Readonly<Record<string, unknown>>;
}

const standIn = rawStandIn as { examples(rule?: string): readonly SharedExample[] };

const JOB_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OTHER_JOB_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const BUYER = "did:demos:agent:" + "1".repeat(64);
const SELLER = "did:demos:agent:" + "2".repeat(64);
const OTHER_PARTY = "did:demos:agent:" + "3".repeat(64);
const CHAIN = "a".repeat(64);
const OTHER_CHAIN = "b".repeat(64);
const FIXTURE_CHAIN = sha256Hex("dacs-chatgpt-plugin/demos-sr2-sdk-wire-fixture/v1");
const DIGEST = "c".repeat(64);
const OTHER_DIGEST = "d".repeat(64);
const TX_HASH = "e".repeat(64);
const NOW = 1_790_000_000_000;

const OLD_MODULES: ModuleVersions = Object.freeze({
  CORE: "0.3", "DACS-1": "0.7", "DACS-2": "0.6", "DACS-3": "0.5", "DACS-4": "0.8", "DACS-5": "0.5",
});
const NEW_MODULES: ModuleVersions = Object.freeze({
  CORE: "0.4", "DACS-1": "0.7", "DACS-2": "0.6", "DACS-3": "0.5", "DACS-4": "0.8", "DACS-5": "0.5",
});

const makeProfile = (overrides: Partial<Profile> = {}): Profile => ({
  id: PHASE1_PROFILE_ID,
  revision: PHASE1_PROFILE_REVISION,
  base: DACS_STANDARD_PIN,
  chainIdentity: CHAIN,
  pinVersion: "pin-v1",
  modules: { ...PHASE1_MODULE_VERSIONS },
  recordWrites: PHASE1_RECORD_WRITES,
  ...overrides,
});

const OLD_PROFILE = makeProfile({ revision: "R1", modules: OLD_MODULES });
const NEW_PROFILE = makeProfile({ revision: "R2", modules: NEW_MODULES });
const CANDIDATE_PROFILE = makeProfile();

const OLD_POLICY: ProfilePolicy = {
  active: { id: OLD_PROFILE.id, revision: OLD_PROFILE.revision, base: OLD_PROFILE.base, modules: OLD_PROFILE.modules, recordWrites: OLD_PROFILE.recordWrites },
  declared: [OLD_PROFILE],
  kept: [],
  earlierRevisions: ["TP-1"],
  refusedChainIdentities: [FIXTURE_CHAIN],
};

const NEW_POLICY: ProfilePolicy = {
  active: { id: NEW_PROFILE.id, revision: NEW_PROFILE.revision, base: NEW_PROFILE.base, modules: NEW_PROFILE.modules, recordWrites: NEW_PROFILE.recordWrites },
  declared: [NEW_PROFILE],
  kept: [OLD_PROFILE],
  earlierRevisions: ["TP-1"],
  refusedChainIdentities: [FIXTURE_CHAIN],
};

const DROPPED_POLICY: ProfilePolicy = {
  ...NEW_POLICY,
  kept: [],
};

const UNPAID: PaymentRecords = { started: null, proof: null };
const PAID: PaymentRecords = { started: { jobId: JOB_ID }, proof: { jobId: JOB_ID, txHash: TX_HASH } };
const UNKNOWN_RECORDS: readonly (PaymentRecords | undefined)[] = [
  { started: { jobId: JOB_ID }, proof: null },
  { started: { jobId: JOB_ID }, proof: undefined },
  { started: undefined, proof: { jobId: JOB_ID, txHash: TX_HASH } },
  { started: undefined, proof: undefined },
  undefined,
  { started: null, proof: { jobId: JOB_ID, txHash: TX_HASH } },
  { started: { jobId: OTHER_JOB_ID }, proof: { jobId: JOB_ID, txHash: TX_HASH } },
  { started: { jobId: JOB_ID }, proof: { jobId: OTHER_JOB_ID, txHash: TX_HASH } },
  { started: { jobId: JOB_ID }, proof: { jobId: JOB_ID, txHash: "e".repeat(63) } },
  { started: { jobId: JOB_ID }, proof: { jobId: JOB_ID, txHash: "E".repeat(64) } },
  { started: { jobId: JOB_ID }, proof: null },
  { started: null, proof: undefined },
  { started: undefined, proof: null },
];

const enc = (value: unknown): Uint8Array => new TextEncoder().encode(typeof value === "string" ? value : canonicalize(value));

const captureJson = (value: unknown): Captured => {
  const res = capture(enc(value));
  if (!res.ok) throw new Error(`unexpected capture refusal: ${res.error.code}`);
  return res.value;
};

const envelope = (profile: unknown, extra: Record<string, unknown> = {}): Captured =>
  captureJson({ payload: { jobId: JOB_ID, buyer: BUYER, seller: SELLER, profile, ...extra }, signature: "sig" });

const savedFrom = (profile: Profile, overrides: Record<string, unknown> = {}, policyDigest = DIGEST): SavedRequest => {
  const bytes = enc({ payload: { jobId: JOB_ID, buyer: BUYER, seller: SELLER, profile, ...overrides }, signature: "sig" });
  return { bytes, hash: sha256Hex(bytes), policyDigest };
};

const makeAdmission = (role: JobRole, profile: Profile, withAt = true, overrides: Record<string, unknown> = {}): AdmissionRecord | ExpectedParticipant => {
  const base: ExpectedParticipant = {
    jobId: JOB_ID,
    role: role === "buyer" ? "seller" : "buyer",
    party: role === "buyer" ? SELLER : BUYER,
    pin: { base: profile.base, revision: profile.revision, modules: { ...profile.modules } },
  };
  return { ...(withAt ? { ...base, admittedAt: NOW } : base), ...overrides };
};

const baseInput = (role: JobRole, localProfile: Profile, overrides: Partial<ProfileGateInput> = {}): ProfileGateInput => ({
  role,
  jobId: JOB_ID,
  buyer: BUYER,
  seller: SELLER,
  local: { profile: localProfile, policyDigest: DIGEST },
  jobSaved: false,
  saved: null,
  payment: UNPAID,
  peer: envelope(localProfile),
  admission: makeAdmission(role, localProfile, true),
  ...overrides,
});

const SELLER_PAID_ACTS: readonly JobAct[] = [
  "sign-payment-evidence", "write-payment-evidence", "sign-delivery-source",
  "write-deliverable", "sign-delivery-evidence", "write-delivery-evidence",
];
const SELLER_BOTH_ACTS: readonly JobAct[] = [
  "claim-receipt", "send-saved-bytes-again", "sign-answer", "sign-saved-state",
];
const BUYER_PAID_ACTS: readonly JobAct[] = ["sign-request", "sign-resume"];
const SHARED_BOTH_ACTS: readonly JobAct[] = ["save-result", "read-back"];
const ALL_ACTS: readonly JobAct[] = [...SELLER_PAID_ACTS, ...SELLER_BOTH_ACTS, ...BUYER_PAID_ACTS, ...SHARED_BOTH_ACTS];

describe("profile gate", () => {
  const oldGate = createProfileGate(OLD_POLICY);
  const newGate = createProfileGate(NEW_POLICY);
  const gateFor = (kind: "old" | "new") => (kind === "old" ? oldGate : newGate);
  const profileFor = (kind: "old" | "new") => (kind === "old" ? OLD_PROFILE : NEW_PROFILE);

  it("1. gives one answer for every payment state with an old or a new program on each side", () => {
    const savedOld = savedFrom(OLD_PROFILE);
    for (const buyer of ["old", "new"] as const) {
      for (const seller of ["old", "new"] as const) {
        const bGate = gateFor(buyer), sGate = gateFor(seller);
        const bProf = profileFor(buyer), sProf = profileFor(seller);

        // New purchase (expectation only -> identify)
        const bNew = bGate.verify(baseInput("buyer", bProf, { peer: envelope(sProf), admission: makeAdmission("buyer", bProf, false) }));
        const sNew = sGate.verify(baseInput("seller", sProf, { peer: envelope(bProf), admission: makeAdmission("seller", sProf, false) }));
        if (buyer === seller) {
          expect(bNew.ok && bNew.value.scope).toBe("identify");
          expect(sNew.ok && sNew.value.scope).toBe("identify");
        } else if (buyer === "old") {
          expect(!bNew.ok && bNew.error.code).toBe("PROFILE-PEER-UNKNOWN");
          expect(!sNew.ok && sNew.error.code).toBe("PROFILE-PEER-OLDER");
        } else {
          expect(!bNew.ok && bNew.error.code).toBe("PROFILE-PEER-OLDER");
          expect(!sNew.ok && sNew.error.code).toBe("PROFILE-PEER-UNKNOWN");
        }

        // A saved job speaks its own version on either program.
        for (const [role, gate, local, other] of [["buyer", bGate, bProf, sProf], ["seller", sGate, sProf, bProf]] as const) {
          const input = baseInput(role, local, { jobSaved: true, saved: savedOld, peer: envelope(OLD_PROFILE), admission: makeAdmission(role, OLD_PROFILE) });
          const result = gate.verify(input);
          expect(result).toMatchObject({ ok: true, value: { scope: "admit", profile: OLD_PROFILE } });
          expect(result.ok && gate.enable(result.value).ok).toBe(true);
          if (other === NEW_PROFILE) {
            const code = local === OLD_PROFILE ? "PROFILE-PEER-UNKNOWN" : "PROFILE-PEER-NEWER";
            expect(gate.verify({ ...input, peer: envelope(other) })).toMatchObject({ ok: false, error: { code } });
          }
          for (const revision of ["TP-1", "unknown"]) {
            const saved = savedFrom({ ...OLD_PROFILE, revision });
            expect(gate.verify({ ...input, saved })).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-POLICY-CHANGED" } });
          }
        }

        // Paid & not known (no discovery document passed; admission omitted)
        for (const [payment, expectedScope] of [[PAID, "finish-paid"], [UNKNOWN_RECORDS[0]!, "read-back"]] as const) {
          const bRes = bGate.verify(baseInput("buyer", bProf, { jobSaved: true, saved: savedOld, payment, peer: undefined, admission: undefined }));
          const sRes = sGate.verify(baseInput("seller", sProf, { jobSaved: true, saved: savedOld, payment, peer: undefined, admission: undefined }));
          expect(bRes.ok && bRes.value.scope).toBe(expectedScope);
          expect(sRes.ok && sRes.value.scope).toBe(expectedScope);
          expect(bRes.ok && bRes.value.profile).toStrictEqual(OLD_PROFILE);
          expect(sRes.ok && sRes.value.profile).toStrictEqual(OLD_PROFILE);
        }
      }
    }
    // Peer speaking updated profile on a paid job under kept profile is refused alone.
    const peerNew = newGate.verify(baseInput("seller", NEW_PROFILE, { jobSaved: true, saved: savedOld, payment: PAID, peer: envelope(NEW_PROFILE), admission: undefined }));
    expect(!peerNew.ok && peerNew.error.code).toBe("PROFILE-PEER-NEWER");
  });

  it("binds a kept unpaid request to its chain, signed bytes and admission across policy changes", () => {
    const saved = savedFrom(OLD_PROFILE, {}, OTHER_DIGEST);
    const input = baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved, peer: envelope(OLD_PROFILE), admission: makeAdmission("buyer", OLD_PROFILE) });
    const resume = (policy: ProfilePolicy, changes: Partial<ProfileGateInput> = {}) => createProfileGate(policy).verify({ ...input, ...changes });
    expect(resume({ ...NEW_POLICY, declared: [] })).toMatchObject({ ok: true, value: { profile: OLD_PROFILE, scope: "admit" } });
    expect(resume(NEW_POLICY, { admission: makeAdmission("buyer", OLD_PROFILE, false) })).toMatchObject({ ok: true, value: { scope: "identify" } });
    expect(resume(NEW_POLICY, { admission: makeAdmission("buyer", NEW_PROFILE) })).toMatchObject({ ok: false, error: { code: "ADMISSION-OTHER-VERSION" } });
    const unsigned = enc({ payload: { jobId: JOB_ID, buyer: BUYER, seller: SELLER, profile: OLD_PROFILE } });
    for (const damaged of [{ ...saved, bytes: unsigned, hash: sha256Hex(unsigned) }, { ...saved, hash: DIGEST }, { ...saved, policyDigest: "" }]) {
      expect(resume(NEW_POLICY, { saved: damaged }).ok).toBe(false);
    }
    const changed = { ok: false, error: { code: "PROFILE-JOB-POLICY-CHANGED" } };
    for (const policyDigest of ["", "not-a-digest", "C".repeat(64)]) {
      expect(resume(NEW_POLICY, { saved: { ...saved, policyDigest } })).toMatchObject(changed);
      expect(resume(NEW_POLICY, { saved: { ...saved, policyDigest }, payment: PAID, peer: undefined, admission: undefined }), "a paid purchase still finishes")
        .toMatchObject({ ok: true, value: { scope: "finish-paid" } });
    }
    expect(resume({ ...DROPPED_POLICY, declared: [NEW_PROFILE, OLD_PROFILE] })).toMatchObject(changed);
    for (const profile of [{ ...OLD_PROFILE, revision: "TP-1" }, { ...OLD_PROFILE, chainIdentity: OTHER_CHAIN }]) {
      expect(resume({ ...NEW_POLICY, kept: [profile] }, { saved: savedFrom(profile) })).toMatchObject(changed);
    }
    const refused = { ...OLD_PROFILE, chainIdentity: FIXTURE_CHAIN };
    expect(resume({ ...NEW_POLICY, kept: [refused] }, { saved: savedFrom(refused) })).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-CONTRADICTORY" } });
  });

  it("2. a program set back to an older version refuses an unpaid job and holds a paid one", () => {
    const savedNew = savedFrom(NEW_PROFILE);
    const unpaid = oldGate.verify(baseInput("buyer", OLD_PROFILE, { jobSaved: true, saved: savedNew, peer: envelope(OLD_PROFILE) }));
    expect(!unpaid.ok && unpaid.error.code).toBe("PROFILE-JOB-POLICY-CHANGED");
    for (const payment of [PAID, UNKNOWN_RECORDS[0]!]) {
      const heldRes = oldGate.verify(baseInput("buyer", OLD_PROFILE, { jobSaved: true, saved: savedNew, payment, peer: undefined, admission: undefined }));
      expect(!heldRes.ok && heldRes.error.code).toBe("PROFILE-JOB-HELD");
      expect(!heldRes.ok && heldRes.error.next).toBe("operator");
    }
  });

  it("3. refuses every other profile and names only versions it knows", () => {
    const sentinel = "SECRET-PEER-TEXT-999";
    const rows: readonly [string, unknown, string][] = [
      ["missing profile", undefined, "PROFILE-PEER-MISSING"],
      ["null profile", null, "PROFILE-PEER-MISSING"],
      ["missing revision", { ...NEW_PROFILE, revision: undefined }, "PROFILE-PEER-MISSING"],
      ["empty revision", { ...NEW_PROFILE, revision: "" }, "PROFILE-PEER-UNKNOWN"],
      ["TP-1", { ...NEW_PROFILE, revision: "TP-1", modules: undefined }, "PROFILE-PEER-REVISION-OLD"],
      ["known older revision", OLD_PROFILE, "PROFILE-PEER-OLDER"],
      ["unknown revision", { ...NEW_PROFILE, revision: sentinel }, "PROFILE-PEER-UNKNOWN"],
      ["missing modules", { ...NEW_PROFILE, modules: undefined }, "PROFILE-PEER-MISSING"],
      ["missing module key", { ...NEW_PROFILE, modules: { CORE: "0.4" } }, "PROFILE-PEER-MISSING"],
      ["missing id", { ...NEW_PROFILE, id: undefined }, "PROFILE-PEER-MISSING"],
      ["extra field", { ...NEW_PROFILE, extra: sentinel }, "PROFILE-PEER-UNKNOWN"],
      ["wrong id", { ...NEW_PROFILE, id: sentinel }, "PROFILE-PEER-UNKNOWN"],
      ["wrong base", { ...NEW_PROFILE, base: "0".repeat(40) }, "PROFILE-PEER-UNKNOWN"],
      ["extra module", { ...NEW_PROFILE, modules: { ...NEW_MODULES, EXTRA: "1.0" } }, "PROFILE-PEER-UNKNOWN"],
      ["malformed module", { ...NEW_PROFILE, modules: { ...NEW_MODULES, CORE: sentinel } }, "PROFILE-PEER-UNKNOWN"],
      ["bad chain form", { ...NEW_PROFILE, chainIdentity: sentinel }, "PROFILE-PEER-UNKNOWN"],
      ["bad pinVersion", { ...NEW_PROFILE, pinVersion: " " + sentinel }, "PROFILE-PEER-UNKNOWN"],
      ["refused chain", { ...NEW_PROFILE, chainIdentity: FIXTURE_CHAIN }, "PROFILE-CHAIN-MISMATCH"],
      ["older module", { ...NEW_PROFILE, modules: { ...NEW_MODULES, CORE: "0.3" } }, "PROFILE-PEER-OLDER"],
      ["newer module", { ...NEW_PROFILE, modules: { ...NEW_MODULES, "DACS-5": "0.10" } }, "PROFILE-PEER-NEWER"],
      ["mixed modules", { ...NEW_PROFILE, modules: { ...NEW_MODULES, CORE: "0.3", "DACS-1": "0.8" } }, "PROFILE-PEER-CONTRADICTORY"],
      ["chain mismatch", { ...NEW_PROFILE, chainIdentity: OTHER_CHAIN }, "PROFILE-CHAIN-MISMATCH"],
      ["pin mismatch", { ...NEW_PROFILE, pinVersion: "pin-v2" }, "PROFILE-CHAIN-MISMATCH"],
    ];
    for (const [label, prof, code] of rows) {
      const res = newGate.checkPeer(envelope(prof), NEW_PROFILE);
      expect(res.ok, label).toBe(false);
      if (!res.ok) {
        expect(res.error.code, label).toBe(code);
        expect(JSON.stringify(res), label).not.toContain(sentinel);
      }
    }
    // Numeric comparison: 0.10 is newer than 0.9.
    const r9 = makeProfile({ revision: "R9", modules: { ...OLD_MODULES, CORE: "0.9" } });
    const g9 = createProfileGate({ ...OLD_POLICY, active: { id: r9.id, revision: r9.revision, base: r9.base, modules: r9.modules, recordWrites: r9.recordWrites }, declared: [r9] });
    const r10 = g9.checkPeer(envelope({ ...r9, modules: { ...r9.modules, CORE: "0.10" } }), r9);
    expect(!r10.ok && r10.error.code).toBe("PROFILE-PEER-NEWER");
    // Local refused chain & saved refused chain.
    const badLocal = newGate.verify(baseInput("buyer", { ...NEW_PROFILE, chainIdentity: FIXTURE_CHAIN }));
    expect(!badLocal.ok && badLocal.error.code).toBe("PROFILE-LOCAL-CONTRADICTORY");
    const badSaved = newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom({ ...NEW_PROFILE, chainIdentity: FIXTURE_CHAIN }) }));
    expect(!badSaved.ok && badSaved.error.code).toBe("PROFILE-JOB-CONTRADICTORY");
    // Same party with advisory query parameter.
    const sameParty = newGate.verify(baseInput("buyer", NEW_PROFILE, { seller: `${BUYER}?note=abc` }));
    expect(!sameParty.ok && sameParty.error.code).toBe("PROFILE-PARTIES-INVALID");
    // Policy with two kept revisions (R0 and R1) and active R2.
    const r0 = makeProfile({ revision: "R0", modules: { ...OLD_MODULES, CORE: "0.2" } });
    const twoKeptGate = createProfileGate({ ...NEW_POLICY, kept: [r0, OLD_PROFILE] });
    expect(twoKeptGate.checkPeer(envelope(OLD_PROFILE), r0)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-NEWER" } });
    expect(twoKeptGate.checkPeer(envelope(r0), OLD_PROFILE)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-OLDER" } });
    expect(twoKeptGate.checkPeer(envelope(NEW_PROFILE), r0)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-NEWER" } });
    expect(twoKeptGate.checkPeer(envelope(r0), NEW_PROFILE)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-OLDER" } });
    for (const saved of [r0, OLD_PROFILE]) {
      const paid = twoKeptGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom(saved), payment: PAID, peer: undefined, admission: undefined }));
      expect(paid.ok && paid.value.scope).toBe("finish-paid");
      expect(paid.ok && paid.value.profile).toStrictEqual(saved);
    }
    // Two kept revisions with equal module versions give the same refusal regardless of kept order.
    const eqA = makeProfile({ revision: "R1A", modules: OLD_MODULES });
    const eqB = makeProfile({ revision: "R1B", modules: OLD_MODULES });
    for (const kept of [[eqA, eqB], [eqB, eqA]] as const) {
      const eqGate = createProfileGate({ ...NEW_POLICY, kept: [...kept] });
      expect(eqGate.checkPeer(envelope(eqA), eqB)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-CONTRADICTORY" } });
      expect(eqGate.checkPeer(envelope(eqB), eqA)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-CONTRADICTORY" } });
      expect(eqGate.checkPeer(envelope(NEW_PROFILE), eqA)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-NEWER" } });
      expect(eqGate.checkPeer(envelope(eqA), NEW_PROFILE)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-OLDER" } });
    }
    // Exact comparison for module version numbers above 2^53.
    const hugeBase = "9007199254740992";
    const hugeNext = "9007199254740993";
    const hugeProfile = makeProfile({ revision: "RH", modules: { ...OLD_MODULES, CORE: `${hugeBase}.${hugeBase}` } });
    const hugeGate = createProfileGate({ ...OLD_POLICY, active: { id: hugeProfile.id, revision: hugeProfile.revision, base: hugeProfile.base, modules: hugeProfile.modules, recordWrites: hugeProfile.recordWrites }, declared: [hugeProfile] });
    expect(hugeGate.checkPeer(envelope({ ...hugeProfile, modules: { ...hugeProfile.modules, CORE: `${hugeNext}.${hugeBase}` } }), hugeProfile)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-NEWER" } });
    expect(hugeGate.checkPeer(envelope({ ...hugeProfile, modules: { ...hugeProfile.modules, CORE: `${hugeBase}.${hugeNext}` } }), hugeProfile)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-NEWER" } });
    expect(hugeGate.checkPeer(envelope({ ...hugeProfile, modules: { ...hugeProfile.modules, CORE: `${hugeBase}.9007199254740991` } }), hugeProfile)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-OLDER" } });
    expect(hugeGate.checkPeer(envelope({ ...hugeProfile, modules: { ...hugeProfile.modules, CORE: `${"9".repeat(30)}.0` } }), hugeProfile)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-NEWER" } });
  });

  it("4. accepts the versions in one written form only", () => {
    const exact = canonicalize(NEW_MODULES);
    const outer = `{\n  "payload": {\n    "jobId": "${JOB_ID}",\n    "profile": {\n      "pinVersion": "pin-v1",\n      "id": "${NEW_PROFILE.id}",\n      "revision": "${NEW_PROFILE.revision}",\n      "base": "${NEW_PROFILE.base}",\n      "chainIdentity": "${CHAIN}",\n      "modules":${exact},\n      "recordWrites": "${NEW_PROFILE.recordWrites}"\n    }\n  },\n  "signature": "sig"\n}`;
    expect(hasExactModules(captureJson(outer))).toBe(true);
    expect(newGate.checkPeer(captureJson(outer), NEW_PROFILE).ok).toBe(true);

    const badForms: readonly [string, string][] = [
      ["swapped keys", exact.replace('"CORE":"0.4","DACS-1":"0.7"', '"DACS-1":"0.7","CORE":"0.4"')],
      ["escaped name", exact.replace('"CORE"', '"\\u0043ORE"')],
      ["escaped version", exact.replace('"0.4"', '"\\u0030.4"')],
      ["space inside", exact.replace('"CORE":"0.4"', '"CORE": "0.4"')],
    ];
    for (const [label, bad] of badForms) {
      const text = `{"payload":{"decoy":{"modules":${exact}},"profile":${canonicalize({ ...NEW_PROFILE, modules: {} }).replace('"modules":{}', `"modules":${bad}`)}}}`;
      const res = newGate.checkPeer(captureJson(text), NEW_PROFILE);
      expect(!res.ok && res.error.code, label).toBe("PROFILE-PEER-UNKNOWN");
    }
    const escapedKey = `{"payload":{"profile":${canonicalize({ ...NEW_PROFILE, modules: {} }).replace('"modules":{}', `"\\u006dodules":${exact}`)}}}`;
    expect(!newGate.checkPeer(captureJson(escapedKey), NEW_PROFILE).ok).toBe(true);

    // Non-canonical delegation.payload.profile.modules is refused even when payload.profile.modules is exact.
    const spaced = exact.replace('"CORE":"0.4"', '"CORE": "0.4"');
    const withDelegation = `{"payload":{"profile":${canonicalize(NEW_PROFILE)}},"delegation":{"payload":{"profile":${canonicalize({ ...NEW_PROFILE, modules: {} }).replace('"modules":{}', `"modules":${spaced}`)}}}}`;
    const delRes = newGate.checkPeer(captureJson(withDelegation), NEW_PROFILE);
    expect(!delRes.ok && delRes.error.code).toBe("PROFILE-PEER-UNKNOWN");

    // Doubled name (plain or escaped) is rejected by capture as DUPLICATE-MEMBER.
    for (const dup of ['{"CORE":"0.3","CORE":"0.4"}', '{"CORE":"0.3","\\u0043ORE":"0.4"}']) {
      const cap = capture(enc(`{"payload":{"profile":{"modules":${dup}}}}`));
      expect(!cap.ok && cap.error.code).toBe("DUPLICATE-MEMBER");
    }
  });

  it("5-6. refuses TP-1 peer by name before signing on both buyer and seller sides", () => {
    const tp1 = envelope({ ...NEW_PROFILE, revision: "TP-1", modules: undefined });
    for (const role of ["buyer", "seller"] as const) {
      const res = newGate.verify(baseInput(role, NEW_PROFILE, { peer: tp1 }));
      expect(!res.ok && res.error.code).toBe("PROFILE-PEER-REVISION-OLD");
      expect(!res.ok && res.error.reason).toBe("The other side uses profile TP-1. Needed here: profile R2.");
    }
    const localTp1 = newGate.verify(baseInput("buyer", { ...NEW_PROFILE, revision: "TP-1", modules: undefined } as unknown as Profile));
    expect(!localTp1.ok && localTp1.error.code).toBe("PROFILE-LOCAL-OLDER");
    expect(!localTp1.ok && localTp1.error.reason).toBe("This program uses profile TP-1. Needed here: profile R2.");
    // Control: matching profile succeeds and enables once.
    const ok = newGate.verify(baseInput("buyer", NEW_PROFILE));
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(newGate.enable(ok.value).ok).toBe(true);
  });

  it("7-19. enforces the closed list of acts for paid and not-known jobs on both programs", () => {
    const savedOld = savedFrom(OLD_PROFILE);
    const forbidden = [
      "hand-out-payment", "offer-payment", "approve-payment", "second-transfer", "release-transfer",
      "new-agreement", "new-commitment", "new-delegation", "new-purchase", "sign-bundle",
      "__proto__", "constructor", "toString", "valueOf", "hasOwnProperty", "enable",
    ];
    for (const gate of [oldGate, newGate]) {
      const localProf = gate === oldGate ? OLD_PROFILE : NEW_PROFILE;
      for (const role of ["buyer", "seller"] as const) {
        for (const [payment, isPaid] of [[PAID, true], ...UNKNOWN_RECORDS.map((r) => [r, false] as const)] as const) {
          const s = gate.verify(baseInput(role, localProf, { jobSaved: true, saved: savedOld, payment, peer: undefined, admission: undefined }));
          expect(s.ok).toBe(true);
          if (!s.ok) continue;
          expect(s.value.profile).toStrictEqual(OLD_PROFILE);
          expect(gate.enable(s.value)).toMatchObject({ ok: false, error: { code: "PROFILE-NO-NEW-PURCHASE" } });
          for (const act of ALL_ACTS) {
            const expectedAllowed =
              SHARED_BOTH_ACTS.includes(act) ||
              (role === "seller" && SELLER_BOTH_ACTS.includes(act)) ||
              (isPaid && role === "seller" && SELLER_PAID_ACTS.includes(act)) ||
              (isPaid && role === "buyer" && BUYER_PAID_ACTS.includes(act));
            const res = gate.allow(s.value, act);
            expect(res.ok, `${role}:${isPaid}:${act}`).toBe(expectedAllowed);
            if (!res.ok) expect(res.error.code).toBe("PROFILE-ACT-NOT-ALLOWED");
          }
          for (const bad of forbidden) {
            const res = gate.allow(s.value, bad as JobAct);
            expect(!res.ok && res.error.code, bad).toBe("PROFILE-ACT-NOT-ALLOWED");
          }
        }
        // Control: for an unpaid admitted job on either side, allow refuses every act.
        const admitted = gate.verify(baseInput(role, localProf));
        expect(admitted.ok && admitted.value.scope).toBe("admit");
        if (admitted.ok) {
          for (const act of ALL_ACTS) {
            expect(gate.allow(admitted.value, act), `admit:${role}:${act}`).toMatchObject({ ok: false, error: { code: "PROFILE-ACT-NOT-ALLOWED" } });
          }
        }
      }
    }
  });

  it("20. treats missing or contradicting records and uncertain jobSaved as not known or held", () => {
    const savedOld = savedFrom(OLD_PROFILE);
    for (const payment of UNKNOWN_RECORDS) {
      const heldNew = newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: false, saved: null, payment }));
      expect(!heldNew.ok && heldNew.error.code).toBe("PROFILE-JOB-HELD");
      const heldMissing = newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: null, payment }));
      expect(!heldMissing.ok && heldMissing.error.code).toBe("PROFILE-JOB-HELD");
      const rb = newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedOld, payment, peer: undefined }));
      expect(rb.ok && rb.value.scope).toBe("read-back");
    }
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: undefined, saved: savedOld, peer: undefined }))).toMatchObject({ ok: true, value: { scope: "read-back" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: false, saved: savedOld, peer: undefined }))).toMatchObject({ ok: true, value: { scope: "read-back" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: false, saved: null, payment: PAID }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-HELD" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: false, saved: undefined }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-HELD" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: undefined }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-HELD" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: "false" as unknown as boolean, saved: null }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-HELD" } });
  });

  it("reports a missing local policy before comparing unpaid digests", () => {
    const input = baseInput("buyer", NEW_PROFILE, {
      jobSaved: true, saved: savedFrom(NEW_PROFILE, {}, "incomplete"),
      local: { profile: NEW_PROFILE, policyDigest: "incomplete" },
    });
    expect(newGate.verify(input)).toMatchObject({ ok: false, error: { code: "PROFILE-LOCAL-MISSING" } });
  });

  it("limits a paid job with contradictory saved status to read-back", () => {
    const input = baseInput("buyer", NEW_PROFILE, {
      jobSaved: false, saved: savedFrom(NEW_PROFILE), payment: PAID, peer: undefined,
    });
    expect(newGate.verify(input)).toMatchObject({ ok: true, value: { scope: "read-back" } });
  });

  it("names the unknown profile when holding a paid job", () => {
    const input = baseInput("buyer", NEW_PROFILE, {
      jobSaved: true, saved: savedFrom(OLD_PROFILE), payment: PAID, peer: undefined,
    });
    const result = createProfileGate(DROPPED_POLICY).verify(input);
    expect(!result.ok && result.error.reason).toContain("names a profile that this program cannot use here");
  });

  it("21. binds sessions to one gate and lets admit be enabled once only", () => {
    const s = newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom(NEW_PROFILE) }));
    expect(s.ok && s.value.scope).toBe("admit");
    if (!s.ok) return;
    const copy: Session = { ...s.value };
    expect(() => newGate.enable(copy)).toThrow(TypeError);
    expect(() => newGate.allow(copy, "read-back")).toThrow(TypeError);
    expect(() => oldGate.enable(s.value)).toThrow(TypeError);
    expect(() => oldGate.allow(s.value, "read-back")).toThrow(TypeError);
    expect(newGate.enable(s.value).ok).toBe(true);
    expect(() => newGate.enable(s.value)).toThrow(TypeError);
  });

  it("22-24. validates saved request integrity, keeps profile across restart, and holds dropped profiles", () => {
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: null }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-MISSING" } });
    const good = savedFrom(NEW_PROFILE);
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: { ...good, bytes: enc("changed") } }))).toMatchObject({ ok: false, error: { code: "INPUT-CHANGED" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: { ...good, hash: "bad" } }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-CONTRADICTORY" } });
    const nonCanon = enc(`{ "payload": ${canonicalize({ jobId: JOB_ID, buyer: BUYER, seller: SELLER, profile: NEW_PROFILE })} }`);
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: { bytes: nonCanon, hash: sha256Hex(nonCanon), policyDigest: DIGEST } }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-CONTRADICTORY" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom(NEW_PROFILE, { jobId: OTHER_JOB_ID }) }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-CONTRADICTORY" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom(NEW_PROFILE, {}, "not-a-digest") }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-POLICY-CHANGED" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom(NEW_PROFILE, {}, "C".repeat(64)) }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-POLICY-CHANGED" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom(NEW_PROFILE, {}, null as unknown as string) }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-POLICY-CHANGED" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom(NEW_PROFILE, { buyer: OTHER_PARTY }) }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-CONTRADICTORY" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom(NEW_PROFILE, { seller: OTHER_PARTY }) }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-CONTRADICTORY" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom(NEW_PROFILE, { buyer: OTHER_PARTY }), payment: PAID, peer: undefined, admission: undefined }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-HELD" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom(NEW_PROFILE, { seller: OTHER_PARTY }), payment: PAID, peer: undefined, admission: undefined }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-HELD" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { local: { profile: NEW_PROFILE, policyDigest: undefined } }))).toMatchObject({ ok: false, error: { code: "PROFILE-LOCAL-MISSING" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom(NEW_PROFILE, {}, OTHER_DIGEST) }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-POLICY-CHANGED" } });
    // Saved delegation is accepted; expectation alone gives identify.
    const delegation = savedFrom(NEW_PROFILE, { kind: "seller-session-delegation" });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: delegation }))).toMatchObject({ ok: true, value: { scope: "admit" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { admission: makeAdmission("buyer", NEW_PROFILE, false) }))).toMatchObject({ ok: true, value: { scope: "identify" } });

    // Restart after update with missing policyDigest still finishes paid and reads back.
    const savedOld = savedFrom(OLD_PROFILE);
    const restarted = newGate.verify(baseInput("buyer", NEW_PROFILE, { local: { profile: NEW_PROFILE, policyDigest: undefined }, jobSaved: true, saved: savedOld, payment: PAID, peer: undefined, admission: undefined }));
    expect(restarted.ok && restarted.value.scope).toBe("finish-paid");
    expect(restarted.ok && restarted.value.profile).toStrictEqual(OLD_PROFILE);

    // Dropped profile and damaged saved requests hold paid jobs with next: "operator".
    const droppedGate = createProfileGate(DROPPED_POLICY);
    for (const saved of [
      null,
      undefined,
      savedOld,
      { ...savedOld, hash: "bad" },
      { ...savedOld, bytes: enc("tampered") },
      savedFrom(OLD_PROFILE, { jobId: OTHER_JOB_ID }),
    ]) {
      const res = droppedGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved, payment: PAID, peer: undefined, admission: undefined }));
      expect(!res.ok && res.error.code).toBe("PROFILE-JOB-HELD");
      expect(!res.ok && res.error.next).toBe("operator");
    }
  });

  it("25-26. checks whole-profile equality for known profiles and keeps candidate offline-only", () => {
    for (const altered of [
      { ...OLD_PROFILE, revision: "R99" },
      { ...OLD_PROFILE, id: "other" },
      { ...OLD_PROFILE, base: "0".repeat(40) },
      { ...OLD_PROFILE, chainIdentity: OTHER_CHAIN },
      { ...OLD_PROFILE, pinVersion: "pin-v2" },
    ]) {
      expect(isKnownProfile(altered, NEW_PROFILE, NEW_POLICY)).toBe(false);
    }
    const cand = profileGate.verify(baseInput("buyer", CANDIDATE_PROFILE));
    expect(cand.ok && cand.value.scope).toBe("offline-only");
    if (cand.ok) {
      expect(profileGate.enable(cand.value)).toMatchObject({ ok: false, error: { code: "PROFILE-CANDIDATE-NOT-ENABLED" } });
      expect(profileGate.allow(cand.value, "read-back")).toMatchObject({ ok: false, error: { code: "PROFILE-ACT-NOT-ALLOWED" } });
    }
  });

  it("27. keeps profile source files free of store, clock, network, environment, and wire references", () => {
    const forbidden = [/["']node:/, /\/wire\//, /\bprocess\b/, /\bDate\b/, /\bperformance\b/, /\bfetch\b/, /\bMath\.random\b/, /\bcrypto\b/, /\bglobalThis\b/];
    for (const file of ["policy.ts", "admission.ts", "exactModules.ts", "gate.ts"]) {
      const source = readFileSync(`src/ingress/v1/profile/${file}`, "utf8");
      for (const pattern of forbidden) expect(source, `${file}:${pattern}`).not.toMatch(pattern);
    }
  });

  it("28-30. enforces admission record presence, session/party/version match, and identify scope", () => {
    const missingCases: readonly unknown[] = [
      undefined,
      null,
      {},
      { jobId: JOB_ID, role: "seller", party: SELLER },
      { ...makeAdmission("buyer", NEW_PROFILE, true), extra: 1 },
      { ...makeAdmission("buyer", NEW_PROFILE, false), admittedAt: undefined },
      NEW_PROFILE,
    ];
    for (const admission of missingCases) {
      expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { admission: admission as AdmissionRecord }))).toMatchObject({
        ok: false, error: { code: "ADMISSION-MISSING" },
      });
    }
    for (const role of ["buyer", "seller"] as const) {
      const ownParty = role === "buyer" ? BUYER : SELLER;
      const otherKey = role === "buyer" ? "2".repeat(64) : "1".repeat(64);
      expect(newGate.verify(baseInput(role, NEW_PROFILE, { admission: makeAdmission(role, NEW_PROFILE, true, { jobId: OTHER_JOB_ID }) })), `${role}:other-job`).toMatchObject({
        ok: false, error: { code: "ADMISSION-OTHER-SESSION" },
      });
      expect(newGate.verify(baseInput(role, NEW_PROFILE, { admission: makeAdmission(role, NEW_PROFILE, true, { role }) })), `${role}:own-role`).toMatchObject({
        ok: false, error: { code: "ADMISSION-OTHER-SESSION" },
      });
      expect(newGate.verify(baseInput(role, NEW_PROFILE, { admission: makeAdmission(role, NEW_PROFILE, true, { party: OTHER_PARTY }) })), `${role}:other-party`).toMatchObject({
        ok: false, error: { code: "ADMISSION-OTHER-PARTY" },
      });
      expect(newGate.verify(baseInput(role, NEW_PROFILE, { admission: makeAdmission(role, NEW_PROFILE, true, { party: ownParty }) })), `${role}:own-party`).toMatchObject({
        ok: false, error: { code: "ADMISSION-OTHER-PARTY" },
      });
      expect(newGate.verify(baseInput(role, NEW_PROFILE, { admission: makeAdmission(role, NEW_PROFILE, true, { party: "key:" + otherKey }) })), `${role}:key-scheme`).toMatchObject({
        ok: false, error: { code: "ADMISSION-OTHER-PARTY" },
      });
      expect(newGate.verify(baseInput(role, NEW_PROFILE, { admission: makeAdmission(role, NEW_PROFILE, true, { pin: { base: "0".repeat(40), revision: NEW_PROFILE.revision, modules: NEW_MODULES } }) })), `${role}:base`).toMatchObject({
        ok: false, error: { code: "ADMISSION-OTHER-VERSION" },
      });
      expect(newGate.verify(baseInput(role, NEW_PROFILE, { admission: makeAdmission(role, NEW_PROFILE, true, { pin: { base: NEW_PROFILE.base, revision: "R1", modules: NEW_MODULES } }) })), `${role}:rev`).toMatchObject({
        ok: false, error: { code: "ADMISSION-OTHER-VERSION" },
      });
      expect(newGate.verify(baseInput(role, NEW_PROFILE, { admission: makeAdmission(role, NEW_PROFILE, true, { pin: { base: NEW_PROFILE.base, revision: NEW_PROFILE.revision, modules: { ...NEW_MODULES, CORE: "0.3" } } }) })), `${role}:mod`).toMatchObject({
        ok: false, error: { code: "ADMISSION-OTHER-VERSION" },
      });

      // Expectation alone gives identify: enable returns ADMISSION-MISSING, allow refuses every act.
      const idRes = newGate.verify(baseInput(role, NEW_PROFILE, { admission: makeAdmission(role, NEW_PROFILE, false) }));
      expect(idRes.ok && idRes.value.scope, `${role}:identify`).toBe("identify");
      if (idRes.ok) {
        expect(newGate.enable(idRes.value), `${role}:enable-identify`).toMatchObject({ ok: false, error: { code: "ADMISSION-MISSING" } });
        for (const act of ALL_ACTS) {
          expect(newGate.allow(idRes.value, act), `${role}:allow-identify:${act}`).toMatchObject({ ok: false, error: { code: "PROFILE-ACT-NOT-ALLOWED" } });
        }
      }
      expect(newGate.verify(baseInput(role, NEW_PROFILE)), `${role}:admit`).toMatchObject({ ok: true, value: { scope: "admit" } });
    }
    // Paid and not known ignore admission completely.
    const savedOld = savedFrom(OLD_PROFILE);
    for (const [payment, scope] of [[PAID, "finish-paid"], [UNKNOWN_RECORDS[0]!, "read-back"]] as const) {
      const withAdm = newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedOld, payment, peer: undefined, admission: makeAdmission("buyer", OLD_PROFILE) }));
      const withoutAdm = newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedOld, payment, peer: undefined, admission: undefined }));
      expect(withAdm).toMatchObject({ ok: true, value: { scope } });
      expect(withoutAdm).toMatchObject({ ok: true, value: { scope } });
    }
  });

  it("accepts saved bytes and hash alone and compares parties by identity for paid and not-known jobs", () => {
    const savedOld = savedFrom(OLD_PROFILE);
    const savedNew = savedFrom(NEW_PROFILE);
    const acceptedSavedRows: readonly [string, SavedRequest][] = [
      ["missing policyDigest", { bytes: savedOld.bytes, hash: savedOld.hash } as SavedRequest],
      ["undefined policyDigest", { bytes: savedOld.bytes, hash: savedOld.hash, policyDigest: undefined } as unknown as SavedRequest],
      ["malformed policyDigest", { bytes: savedOld.bytes, hash: savedOld.hash, policyDigest: "not-a-digest" }],
      ["uppercase policyDigest", { bytes: savedOld.bytes, hash: savedOld.hash, policyDigest: "C".repeat(64) }],
      ["null policyDigest", { bytes: savedOld.bytes, hash: savedOld.hash, policyDigest: null } as unknown as SavedRequest],
      ["additional member", { bytes: savedOld.bytes, hash: savedOld.hash, policyDigest: DIGEST, extra: "note" } as SavedRequest],
      ["missing policyDigest with additional member", { bytes: savedOld.bytes, hash: savedOld.hash, extra: 1 } as unknown as SavedRequest],
    ];
    const checkPaidOrUnknownSession = (res: ReturnType<typeof newGate.verify>, role: JobRole, isPaid: boolean, label: string) => {
      expect(res.ok, label).toBe(true);
      if (!res.ok) return;
      expect(res.value.scope, label).toBe(isPaid ? "finish-paid" : "read-back");
      expect(res.value.profile, label).toStrictEqual(OLD_PROFILE);
      expect(newGate.enable(res.value), label).toMatchObject({ ok: false, error: { code: "PROFILE-NO-NEW-PURCHASE" } });
      for (const act of ALL_ACTS) {
        const expectedAllowed =
          SHARED_BOTH_ACTS.includes(act) ||
          (role === "seller" && SELLER_BOTH_ACTS.includes(act)) ||
          (isPaid && role === "seller" && SELLER_PAID_ACTS.includes(act)) ||
          (isPaid && role === "buyer" && BUYER_PAID_ACTS.includes(act));
        expect(newGate.allow(res.value, act).ok, `${label}:${act}`).toBe(expectedAllowed);
      }
      for (const bad of ["hand-out-payment", "approve-payment", "new-purchase", "sign-bundle"]) {
        expect(newGate.allow(res.value, bad as JobAct), `${label}:${bad}`).toMatchObject({ ok: false, error: { code: "PROFILE-ACT-NOT-ALLOWED" } });
      }
    };

    const states = [[PAID, true], [UNKNOWN_RECORDS[0]!, false]] as const;
    for (const role of ["buyer", "seller"] as const) {
      for (const [payment, isPaid] of states) {
        const stateLabel = isPaid ? "paid" : "unknown";
        for (const [label, saved] of acceptedSavedRows) {
          const res = newGate.verify(baseInput(role, NEW_PROFILE, {
            local: { profile: NEW_PROFILE, policyDigest: undefined },
            jobSaved: true, saved, payment, peer: undefined, admission: undefined,
          }));
          checkPaidOrUnknownSession(res, role, isPaid, `${role}:${stateLabel}:${label}`);
        }

        const partyAcceptedRows: readonly [string, SavedRequest, Partial<ProfileGateInput>][] = [
          ["saved buyer advisory param", savedFrom(OLD_PROFILE, { buyer: `${BUYER}?note=abc` }), {}],
          ["saved seller advisory param", savedFrom(OLD_PROFILE, { seller: `${SELLER}?note=xyz` }), {}],
          ["both advisory params differ", savedFrom(OLD_PROFILE, { buyer: `${BUYER}?a=1`, seller: `${SELLER}?b=2` }), { buyer: `${BUYER}?c=3`, seller: `${SELLER}?d=4` }],
          ["input advisory param", savedOld, { buyer: `${BUYER}?note=abc`, seller: `${SELLER}?note=xyz` }],
        ];
        for (const [label, saved, extra] of partyAcceptedRows) {
          const res = newGate.verify(baseInput(role, NEW_PROFILE, {
            local: { profile: NEW_PROFILE, policyDigest: undefined },
            jobSaved: true, saved, payment, peer: undefined, admission: undefined, ...extra,
          }));
          checkPaidOrUnknownSession(res, role, isPaid, `${role}:${stateLabel}:${label}`);
        }

        let extraGetterHits = 0;
        const savedWithGetter = {
          bytes: savedOld.bytes, hash: savedOld.hash,
          get extra() { extraGetterHits += 1; return 1; },
        } as unknown as SavedRequest;
        const nonCanon = enc(`{ "payload": ${canonicalize({ jobId: JOB_ID, buyer: BUYER, seller: SELLER, profile: OLD_PROFILE })} }`);
        const exactMods = canonicalize(OLD_MODULES);
        const spacedMods = exactMods.replace('"CORE":"0.3"', '"CORE": "0.3"');
        const badModsBytes = enc(`{"payload":{"buyer":"${BUYER}","jobId":"${JOB_ID}","profile":${canonicalize({ ...OLD_PROFILE, modules: {} }).replace('"modules":{}', `"modules":${spacedMods}`)},"seller":"${SELLER}"},"signature":"sig"}`);
        const heldRows: readonly [string, SavedRequest][] = [
          ["changed bytes", { ...savedOld, bytes: enc("changed") }],
          ["wrong hash", { ...savedOld, hash: "0".repeat(64) }],
          ["missing hash", { bytes: savedOld.bytes } as SavedRequest],
          ["missing bytes", { hash: savedOld.hash } as SavedRequest],
          ["malformed hash", { ...savedOld, hash: "bad" }],
          ["another job", savedFrom(OLD_PROFILE, { jobId: OTHER_JOB_ID })],
          ["other buyer", savedFrom(OLD_PROFILE, { buyer: OTHER_PARTY })],
          ["other buyer with param", savedFrom(OLD_PROFILE, { buyer: `${OTHER_PARTY}?note=abc` })],
          ["other seller", savedFrom(OLD_PROFILE, { seller: OTHER_PARTY })],
          ["other seller with param", savedFrom(OLD_PROFILE, { seller: `${OTHER_PARTY}?note=abc` })],
          ["other buyer scheme", savedFrom(OLD_PROFILE, { buyer: `key:${"1".repeat(64)}` })],
          ["other seller scheme", savedFrom(OLD_PROFILE, { seller: `key:${"2".repeat(64)}` })],
          ["swapped parties", savedFrom(OLD_PROFILE, { buyer: SELLER, seller: BUYER })],
          ["non-canonical buyer param", savedFrom(OLD_PROFILE, { buyer: `${BUYER}?b=2&a=1` })],
          ["unknown profile", savedFrom({ ...OLD_PROFILE, revision: "R99" })],
          ["refused chain identity", savedFrom({ ...OLD_PROFILE, chainIdentity: FIXTURE_CHAIN })],
          ["non-canonical bytes", { bytes: nonCanon, hash: sha256Hex(nonCanon), policyDigest: DIGEST }],
          ["non-exact modules", { bytes: badModsBytes, hash: sha256Hex(badModsBytes), policyDigest: DIGEST }],
          ["getter extra member", savedWithGetter],
        ];
        for (const [label, saved] of heldRows) {
          const res = newGate.verify(baseInput(role, NEW_PROFILE, {
            jobSaved: true, saved, payment, peer: undefined, admission: undefined,
          }));
          expect(res, `${role}:${stateLabel}:${label}`).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-HELD", next: "operator" } });
        }
        expect(extraGetterHits, `${role}:${stateLabel}:getter`).toBe(0);
      }
    }

    // Unpaid jobs keep the strict saved row shape and exact party text checks.
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: { bytes: savedNew.bytes, hash: savedNew.hash } as SavedRequest }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-CONTRADICTORY" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: { hash: savedNew.hash, policyDigest: DIGEST } as SavedRequest }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-CONTRADICTORY" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: { ...savedNew, extra: 1 } as SavedRequest }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-CONTRADICTORY" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: { ...savedNew, policyDigest: "not-a-digest" } }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-POLICY-CHANGED" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom(NEW_PROFILE, { buyer: `${BUYER}?note=abc` }) }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-CONTRADICTORY" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom(NEW_PROFILE, { seller: `${SELLER}?note=abc` }) }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-CONTRADICTORY" } });
  });

  it("reads peer bytes once through capture and rejects getters, inherited names, proxies, and forged captures", () => {
    let valueReads = 0;
    const real = envelope(NEW_PROFILE);
    const forgedValueGetter = {
      size: real.size, originalHash: real.originalHash, canonicalHash: real.canonicalHash,
      original: real.original, canonical: real.canonical,
      get value() { valueReads += 1; return NEW_PROFILE; },
    } as unknown as Captured;
    expect(newGate.checkPeer(forgedValueGetter, NEW_PROFILE)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-UNKNOWN" } });
    expect(valueReads).toBe(0);

    const forgedHash = { ...real, originalHash: "0".repeat(64) } as unknown as Captured;
    expect(newGate.checkPeer(forgedHash, NEW_PROFILE)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-UNKNOWN" } });

    const forgedCanonicalHash = { ...real, canonicalHash: "0".repeat(64) } as unknown as Captured;
    expect(newGate.checkPeer(forgedCanonicalHash, NEW_PROFILE)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-UNKNOWN" } });

    const forgedSize = { ...real, size: real.size + 1 } as unknown as Captured;
    expect(newGate.checkPeer(forgedSize, NEW_PROFILE)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-UNKNOWN" } });

    // Same parsed value, canonical hash, and byte length, but different raw bytes from original().
    const spacedJson = ` { "payload": ${canonicalize({ jobId: JOB_ID, buyer: BUYER, seller: SELLER, profile: NEW_PROFILE })}, "signature": "sig" }`;
    const tabbedJson = `\t{ "payload": ${canonicalize({ jobId: JOB_ID, buyer: BUYER, seller: SELLER, profile: NEW_PROFILE })}, "signature": "sig" }`;
    const spacedCap = captureJson(spacedJson);
    const otherBytesCap = {
      ...spacedCap,
      original: () => enc(tabbedJson),
    } as unknown as Captured;
    expect(newGate.checkPeer(otherBytesCap, NEW_PROFILE)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-UNKNOWN" } });

    const proxyCap = new Proxy(real, {});
    expect(newGate.checkPeer(proxyCap, NEW_PROFILE)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-UNKNOWN" } });

    const proxyBytesCap = {
      size: real.size, originalHash: real.originalHash, canonicalHash: real.canonicalHash,
      value: real.value, canonical: real.canonical,
      original: () => new Proxy(real.original(), {}),
    } as unknown as Captured;
    expect(newGate.checkPeer(proxyBytesCap, NEW_PROFILE)).toMatchObject({ ok: false, error: { code: "BYTE-INPUT-REQUIRED" } });

    // Mutation of caller bytes after capture does not affect checkPeer.
    const rawBytes = enc({ payload: { profile: NEW_PROFILE } });
    const captured = capture(rawBytes);
    expect(captured.ok).toBe(true);
    rawBytes.fill(0);
    if (captured.ok) expect(newGate.checkPeer(captured.value, NEW_PROFILE).ok).toBe(true);

    // Getters, inherited properties, proxies, and extra members on input/local/profile/payment/admission never throw.
    let getterHits = 0;
    const profileWithGetter = { ...NEW_PROFILE, get id() { getterHits += 1; return NEW_PROFILE.id; } };
    expect(newGate.verify({ ...baseInput("buyer", NEW_PROFILE), local: { profile: profileWithGetter, policyDigest: DIGEST } })).toMatchObject({ ok: false, error: { code: "PROFILE-LOCAL-UNKNOWN" } });
    expect(getterHits).toBe(0);

    let modGetterHits = 0;
    const modulesWithGetter = { ...NEW_MODULES, get CORE() { modGetterHits += 1; return "0.4"; } };
    expect(newGate.verify({ ...baseInput("buyer", NEW_PROFILE), local: { profile: { ...NEW_PROFILE, modules: modulesWithGetter }, policyDigest: DIGEST } })).toMatchObject({ ok: false, error: { code: "PROFILE-LOCAL-UNKNOWN" } });
    expect(modGetterHits).toBe(0);

    const inheritedProfile = Object.assign(Object.create({ id: NEW_PROFILE.id }), {
      revision: NEW_PROFILE.revision, base: NEW_PROFILE.base, chainIdentity: CHAIN, pinVersion: "pin-v1", modules: NEW_MODULES, recordWrites: NEW_PROFILE.recordWrites,
    });
    expect(newGate.verify({ ...baseInput("buyer", NEW_PROFILE), local: { profile: inheritedProfile, policyDigest: DIGEST } })).toMatchObject({ ok: false, error: { code: "PROFILE-LOCAL-UNKNOWN" } });
    expect(newGate.verify({ ...baseInput("buyer", NEW_PROFILE), local: { profile: new Proxy(NEW_PROFILE, {}), policyDigest: DIGEST } })).toMatchObject({ ok: false, error: { code: "PROFILE-LOCAL-UNKNOWN" } });
    expect(newGate.verify({ ...baseInput("buyer", NEW_PROFILE), local: { profile: NEW_PROFILE, policyDigest: DIGEST, extra: 1 } } as ProfileGateInput)).toMatchObject({ ok: false, error: { code: "PROFILE-LOCAL-UNKNOWN" } });
    expect(newGate.verify(new Proxy(baseInput("buyer", NEW_PROFILE), {}))).toMatchObject({ ok: false, error: { code: "PROFILE-LOCAL-UNKNOWN" } });
    expect(newGate.verify({ ...baseInput("buyer", NEW_PROFILE), extra: 1 } as ProfileGateInput)).toMatchObject({ ok: false, error: { code: "PROFILE-LOCAL-UNKNOWN" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { payment: new Proxy(UNPAID, {}) }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-HELD" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { saved: new Proxy(savedFrom(NEW_PROFILE), {}), jobSaved: true }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-CONTRADICTORY" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { saved: { ...savedFrom(NEW_PROFILE), extra: 1 } as SavedRequest, jobSaved: true }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-CONTRADICTORY" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { admission: new Proxy(makeAdmission("buyer", NEW_PROFILE) as object, {}) as AdmissionRecord }))).toMatchObject({ ok: false, error: { code: "ADMISSION-MISSING" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { admission: makeAdmission("buyer", NEW_PROFILE, true, { pin: Object.create({ base: NEW_PROFILE.base, revision: NEW_PROFILE.revision, modules: NEW_MODULES }) }) }))).toMatchObject({ ok: false, error: { code: "ADMISSION-MISSING" } });
    let admGetterHits = 0;
    const admWithGetter = { ...makeAdmission("buyer", NEW_PROFILE, true), get party() { admGetterHits += 1; return SELLER; } };
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { admission: admWithGetter }))).toMatchObject({ ok: false, error: { code: "ADMISSION-MISSING" } });
    expect(admGetterHits).toBe(0);
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { peer: envelope(NEW_PROFILE) }))).toMatchObject({ ok: true, value: { scope: "admit" } });
    expect(() => newGate.verify({ ...baseInput("buyer", NEW_PROFILE), role: "other" as JobRole })).toThrow(TypeError);

    // peer: null means no peer given on new, paid, and not-known jobs.
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { peer: null as unknown as Captured }))).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-MISSING" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom(OLD_PROFILE), payment: PAID, peer: null as unknown as Captured, admission: undefined }))).toMatchObject({ ok: true, value: { scope: "finish-paid" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom(OLD_PROFILE), payment: UNKNOWN_RECORDS[0]!, peer: null as unknown as Captured, admission: undefined }))).toMatchObject({ ok: true, value: { scope: "read-back" } });

    // checkPeer snapshots expected.modules once and rejects getters or proxies without reading them.
    let expModHits = 0;
    const expModulesGetter = { ...NEW_MODULES, get CORE() { expModHits += 1; return "0.4"; } };
    expect(() => newGate.checkPeer(envelope(NEW_PROFILE), { ...NEW_PROFILE, modules: expModulesGetter })).toThrow(TypeError);
    expect(expModHits).toBe(0);
    let expProxyHits = 0;
    const expModulesProxy = new Proxy(NEW_MODULES, { get(t, k, r) { expProxyHits += 1; return Reflect.get(t, k, r); } });
    expect(() => newGate.checkPeer(envelope(NEW_PROFILE), { ...NEW_PROFILE, modules: expModulesProxy })).toThrow(TypeError);
    expect(expProxyHits).toBe(0);

    // Revoked proxies produce refusals rather than throwing.
    const makeRevoked = () => {
      const pair = Proxy.revocable({}, {});
      pair.revoke();
      return pair.proxy;
    };
    const rev = makeRevoked();
    expect(newGate.checkPeer(rev as Captured, NEW_PROFILE)).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-UNKNOWN" } });
    expect(newGate.verify(rev as ProfileGateInput)).toMatchObject({ ok: false, error: { code: "PROFILE-LOCAL-UNKNOWN" } });
    expect(newGate.verify({ ...baseInput("buyer", NEW_PROFILE), local: rev as ProfileGateInput["local"] })).toMatchObject({ ok: false, error: { code: "PROFILE-LOCAL-UNKNOWN" } });
    expect(newGate.verify({ ...baseInput("buyer", NEW_PROFILE), local: { profile: rev as Profile, policyDigest: DIGEST } })).toMatchObject({ ok: false, error: { code: "PROFILE-LOCAL-UNKNOWN" } });
    expect(newGate.verify({ ...baseInput("buyer", NEW_PROFILE), local: { profile: { ...NEW_PROFILE, modules: rev as unknown as ModuleVersions }, policyDigest: DIGEST } })).toMatchObject({ ok: false, error: { code: "PROFILE-LOCAL-UNKNOWN" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { payment: rev as PaymentRecords }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-HELD" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { saved: rev as SavedRequest, jobSaved: true }))).toMatchObject({ ok: false, error: { code: "PROFILE-JOB-CONTRADICTORY" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { peer: rev as Captured }))).toMatchObject({ ok: false, error: { code: "PROFILE-PEER-UNKNOWN" } });
    expect(newGate.verify(baseInput("buyer", NEW_PROFILE, { admission: rev as AdmissionRecord }))).toMatchObject({ ok: false, error: { code: "ADMISSION-MISSING" } });
    expect(() => newGate.enable(rev as Session)).toThrow("session was not issued by this gate");
    expect(() => newGate.allow(rev as Session, "read-back")).toThrow("session was not issued by this gate");
  });

  it("reaches every PROFILE-* refusal word in the contract table", () => {
    const profileWords = Object.keys(REFUSALS).filter((w) => w.startsWith("PROFILE-"));
    expect(profileWords).toHaveLength(20);
    const seen = new Set<string>();
    const record = (res: { ok: boolean; error?: { code: string } }) => { if (!res.ok && res.error) seen.add(res.error.code); };
    const savedNew = savedFrom(NEW_PROFILE);
    const savedOld = savedFrom(OLD_PROFILE);
    record(newGate.verify({ ...baseInput("buyer", NEW_PROFILE), local: { profile: null, policyDigest: DIGEST } }));
    record(newGate.verify({ ...baseInput("buyer", NEW_PROFILE), local: { profile: { ...NEW_PROFILE, revision: "UNKNOWN" }, policyDigest: DIGEST } }));
    record(newGate.verify({ ...baseInput("buyer", NEW_PROFILE), local: { profile: OLD_PROFILE, policyDigest: DIGEST } }));
    record(newGate.verify({ ...baseInput("buyer", NEW_PROFILE), local: { profile: { ...NEW_PROFILE, modules: { ...NEW_MODULES, CORE: "0.9" } }, policyDigest: DIGEST } }));
    record(newGate.verify({ ...baseInput("buyer", NEW_PROFILE), local: { profile: { ...NEW_PROFILE, chainIdentity: FIXTURE_CHAIN }, policyDigest: DIGEST } }));
    record(newGate.verify(baseInput("buyer", NEW_PROFILE, { seller: BUYER })));
    record(newGate.verify(baseInput("buyer", NEW_PROFILE, { peer: undefined })));
    record(newGate.verify(baseInput("buyer", NEW_PROFILE, { peer: envelope({ ...NEW_PROFILE, revision: "TP-1", modules: undefined }) })));
    record(newGate.verify(baseInput("buyer", NEW_PROFILE, { peer: envelope(OLD_PROFILE) })));
    record(newGate.verify(baseInput("buyer", NEW_PROFILE, { peer: envelope({ ...NEW_PROFILE, modules: { ...NEW_MODULES, CORE: "0.9" } }) })));
    record(newGate.verify(baseInput("buyer", NEW_PROFILE, { peer: envelope({ ...NEW_PROFILE, modules: { ...NEW_MODULES, CORE: "0.3", "DACS-1": "0.8" } }) })));
    record(newGate.verify(baseInput("buyer", NEW_PROFILE, { peer: envelope({ ...NEW_PROFILE, revision: "UNKNOWN" }) })));
    record(newGate.verify(baseInput("buyer", NEW_PROFILE, { peer: envelope({ ...NEW_PROFILE, chainIdentity: OTHER_CHAIN }) })));
    record(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: null })));
    record(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedFrom(NEW_PROFILE, { jobId: OTHER_JOB_ID }) })));
    record(createProfileGate(DROPPED_POLICY).verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedOld })));
    record(newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: null, payment: PAID })));
    const cand = profileGate.verify(baseInput("buyer", CANDIDATE_PROFILE));
    if (cand.ok) {
      record(profileGate.enable(cand.value));
      record(profileGate.allow(cand.value, "read-back"));
    }
    const paid = newGate.verify(baseInput("buyer", NEW_PROFILE, { jobSaved: true, saved: savedNew, payment: PAID, peer: undefined }));
    if (paid.ok) record(newGate.enable(paid.value));
    expect([...seen].sort()).toStrictEqual([...profileWords].sort());
  });

  it("matches all shared profile.* examples directly", () => {
    const profileExamples = standIn.examples().filter((e) => e.rule.startsWith("profile."));
    // 5 profile.act, 24 profile.job, 6 profile.local, 1 profile.parties, 9 profile.peer
    expect(profileExamples.length).toBe(45);

    const wrapRaw = (raw: unknown): Captured => {
      const text = raw && typeof raw === "object" && "rawUtf8Text" in raw && typeof raw.rawUtf8Text === "string"
        ? raw.rawUtf8Text
        : JSON.stringify(raw);
      const res = capture(enc(text));
      if (!res.ok) throw new Error(`capture failed: ${res.error.code}`);
      return res.value;
    };

    const wrapSaved = (raw: unknown): SavedRequest | null | undefined => {
      if (raw === null || raw === undefined) return raw;
      const rec = raw as Record<string, unknown>;
      const rawBytes = rec.bytes;
      const bytes = rawBytes && typeof rawBytes === "object" && "rawUtf8Text" in rawBytes && typeof rawBytes.rawUtf8Text === "string"
        ? enc(rawBytes.rawUtf8Text)
        : enc(rec);
      return {
        bytes,
        hash: typeof rec.hash === "string" ? rec.hash : sha256Hex(bytes),
        policyDigest: String(rec.policyDigest),
      };
    };

    for (const ex of profileExamples) {
      const inp = ex.input;
      if (ex.rule === "profile.act") {
        const s = profileGate.verify({
          role: (inp.role as JobRole | undefined) ?? "buyer",
          jobId: JOB_ID,
          buyer: BUYER,
          seller: SELLER,
          local: { profile: CANDIDATE_PROFILE, policyDigest: DIGEST },
          jobSaved: true,
          saved: savedFrom(CANDIDATE_PROFILE),
          payment: inp.sessionScope === "finish-paid" ? PAID : UNKNOWN_RECORDS[0]!,
          admission: undefined,
        });
        expect(s.ok, ex.id).toBe(true);
        if (!s.ok) continue;
        const res = inp.call === "enable" ? profileGate.enable(s.value) : profileGate.allow(s.value, inp.act as JobAct);
        if (ex.expected === "accepted") {
          expect(res.ok, ex.id).toBe(true);
        } else {
          expect(res.ok, ex.id).toBe(false);
          if (!res.ok) {
            expect(res.error.code, ex.id).toBe(ex.word);
            expect(res.error.cause, ex.id).toBe(ex.cause);
            expect(res.error.next, ex.id).toBe(ex.next);
          }
        }
        continue;
      }
      const localObj = inp.local as { profile: Profile; policyDigest: unknown };
      const role: JobRole = ex.rule === "profile.local" ? "buyer" : (inp.role as JobRole);
      const gateInput: ProfileGateInput = {
        role,
        jobId: inp.jobId,
        buyer: inp.buyer,
        seller: inp.seller,
        local: localObj,
        jobSaved: inp.jobSaved as boolean | undefined,
        saved: wrapSaved(inp.saved),
        payment: inp.payment as PaymentRecords | undefined,
        peer: "peer" in inp ? wrapRaw(inp.peer) : undefined,
        admission: inp.admission as AdmissionRecord | null | undefined,
      };
      const verified = profileGate.verify(gateInput);
      const res = inp.call === "enable" && verified.ok ? profileGate.enable(verified.value) : verified;
      if (ex.expected === "accepted") {
        expect(res.ok, ex.id).toBe(true);
        if (res.ok && ex.want?.scope) expect((res.value as Session).scope, ex.id).toBe(ex.want.scope);
      } else {
        expect(res.ok, ex.id).toBe(false);
        if (!res.ok) {
          expect(res.error.code, ex.id).toBe(ex.word);
          expect(res.error.cause, ex.id).toBe(ex.cause);
          expect(res.error.next, ex.id).toBe(ex.next);
        }
      }
    }
  });

  it("freezes issued sessions and refuses non-canonical jobId, buyer, and seller", () => {
    const identified = newGate.verify(
      baseInput("buyer", NEW_PROFILE, { admission: makeAdmission("buyer", NEW_PROFILE, false) }),
    );
    expect(identified.ok).toBe(true);
    if (identified.ok) {
      expect(identified.value.scope).toBe("identify");
      expect(Object.isFrozen(identified.value)).toBe(true);
      expect(() => {
        (identified.value as { scope: Session["scope"] }).scope = "admit";
      }).toThrow(TypeError);
      expect(identified.value.scope).toBe("identify");
      const enabled = newGate.enable(identified.value);
      expect(enabled.ok).toBe(false);
      if (!enabled.ok) expect(enabled.error.code).toBe("ADMISSION-MISSING");
    }

    const badJob = newGate.verify(
      baseInput("buyer", NEW_PROFILE, {
        jobId: "job 1",
        admission: makeAdmission("buyer", NEW_PROFILE, true, { jobId: "job 1" }),
      }),
    );
    expect(badJob.ok).toBe(false);
    if (!badJob.ok) expect(badJob.error.code).toBe("job.id_noncanonical");

    const badBuyer = newGate.verify(baseInput("buyer", NEW_PROFILE, { buyer: undefined }));
    expect(badBuyer.ok).toBe(false);
    if (!badBuyer.ok) expect(badBuyer.error.code).toBe("identity.claim_reference_noncanonical");

    const badSeller = newGate.verify(baseInput("seller", NEW_PROFILE, { seller: undefined }));
    expect(badSeller.ok).toBe(false);
    if (!badSeller.ok) expect(badSeller.error.code).toBe("identity.claim_reference_noncanonical");
  });
});
