// Pure synchronous profile gate comparing local, peer, and saved job profiles
// together with payment records and this installation's admission record.
import { isProxy, snapshotCanonicalJsonRead } from "../../../canonical/snapshot.js";
import { sameCanonicalClaimIdentity } from "../../../identity/claimReference.js";
import { deepFreeze } from "../../../internal/deepFreeze.js";
import { capture, type Captured } from "../bytes/capture.js";
import { checkClaim, checkJobId } from "../bytes/values.js";
import { refusal } from "../contract/refusals.js";
import type { Result } from "../contract/types.js";
import { admissionRefusal, type AdmissionRecord, type ExpectedParticipant } from "./admission.js";
import { hasExactModules } from "./exactModules.js";
import {
  MODULE_NAMES, PHASE1_POLICY, PROFILE_KEYS, copyProfile, isHex64, isIdentifier, isKnownProfile,
  isModuleVersions, isProfileShape, isRecordWrites, isVersion, revisionsOf, sameModules, sameProfile, versionReason,
  type ModuleVersions, type Profile, type ProfilePolicy,
} from "./policy.js";

export type JobRole = "buyer" | "seller";
export type JobAct =
  | "claim-receipt" | "sign-payment-evidence" | "write-payment-evidence" | "sign-delivery-source"
  | "write-deliverable" | "sign-delivery-evidence" | "write-delivery-evidence" | "send-saved-bytes-again"
  | "sign-answer" | "sign-saved-state" | "sign-request" | "sign-resume" | "save-result" | "read-back";
export interface SavedRequest { readonly bytes: Uint8Array; readonly hash: string; readonly policyDigest: string }
export interface PaymentRecords {
  readonly started: { readonly jobId: string } | null | undefined;
  readonly proof: { readonly jobId: string; readonly txHash: string } | null | undefined;
}
export interface ProfileGateInput {
  readonly role: JobRole; readonly jobId: unknown; readonly buyer: unknown; readonly seller: unknown;
  readonly local: { readonly profile: unknown; readonly policyDigest: unknown };
  readonly jobSaved: boolean | undefined; readonly saved: SavedRequest | null | undefined;
  readonly payment: PaymentRecords | undefined; readonly peer?: Captured;
  readonly admission: AdmissionRecord | ExpectedParticipant | null | undefined;
}
export interface Session {
  readonly role: JobRole; readonly jobId: string; readonly profile: Profile;
  readonly scope: "offline-only" | "identify" | "admit" | "finish-paid" | "read-back";
}
export interface ProfileGate {
  checkPeer(envelope: Captured, expected: Profile): Result<Profile>;
  verify(input: ProfileGateInput): Result<Session>;
  enable(session: Session): Result<Session>;
  allow(session: Session, act: JobAct): Result<JobAct>;
}

const INPUT_KEYS = ["role", "jobId", "buyer", "seller", "local", "jobSaved", "saved", "payment", "peer", "admission"] as const;
const CAPTURED_KEYS = ["size", "originalHash", "canonicalHash", "value", "original", "canonical"] as const;
const SAVED_KEYS = ["bytes", "hash", "policyDigest"] as const;
const ADMISSION_KEYS = ["jobId", "role", "party", "pin", "admittedAt"] as const;
const HELD_MISSING = "This job is paid or may be paid, and it is held. Its saved request is missing or changed. Nothing was signed, sent or charged now, and its saved data stays as it is. Restore the saved request to go on.";
const HELD_PROFILE = "This job is paid or may be paid, and it is held. Its saved request names a profile that this program cannot use here. Nothing was signed, sent or charged now, and its saved data stays as it is. Start a program version that knows that profile to go on.";
const CODES = {
  local: ["PROFILE-LOCAL-MISSING", "PROFILE-LOCAL-UNKNOWN", "PROFILE-LOCAL-OLDER", "PROFILE-LOCAL-OLDER", "PROFILE-LOCAL-NEWER", "PROFILE-LOCAL-CONTRADICTORY", "PROFILE-LOCAL-CONTRADICTORY"],
  peer: ["PROFILE-PEER-MISSING", "PROFILE-PEER-UNKNOWN", "PROFILE-PEER-REVISION-OLD", "PROFILE-PEER-OLDER", "PROFILE-PEER-NEWER", "PROFILE-PEER-CONTRADICTORY", "PROFILE-CHAIN-MISMATCH"],
} as const;
const SELLER_PAID = new Set(["sign-payment-evidence", "write-payment-evidence", "sign-delivery-source", "write-deliverable", "sign-delivery-evidence", "write-delivery-evidence"]);
const SELLER_BOTH = new Set(["claim-receipt", "send-saved-bytes-again", "sign-answer", "sign-saved-state"]);
const BUYER_PAID = new Set(["sign-request", "sign-resume"]);
const BOTH_ROLES = new Set(["save-result", "read-back"]);

const has = (obj: object, key: string): boolean => Object.hasOwn(obj, key);
const held = (reason: string) => refusal("PROFILE-JOB-HELD", reason);
type Snap = { ok: "missing" } | { ok: "bad" } | { ok: "value"; data: Record<string, unknown> };

// Reads own enumerable data descriptors once without invoking getters, inheritance, or proxies.
function readOwn(value: unknown, allowed?: readonly string[]): Snap {
  if (value === undefined || value === null) return { ok: "missing" };
  if (typeof value !== "object" || isProxy(value)) return { ok: "bad" };
  try {
    if (Array.isArray(value)) return { ok: "bad" };
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return { ok: "bad" };
    const data = Object.create(null) as Record<string, unknown>;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string" || (allowed !== undefined && !allowed.includes(key))) return { ok: "bad" };
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !("value" in desc) || !desc.enumerable) return { ok: "bad" };
      data[key] = desc.value;
    }
    return { ok: "value", data };
  } catch { return { ok: "bad" }; }
}

function readCaptured(raw: unknown): Result<Captured> {
  const snap = readOwn(raw, CAPTURED_KEYS);
  if (snap.ok !== "value") return refusal(snap.ok === "missing" ? "PROFILE-PEER-MISSING" : "PROFILE-PEER-UNKNOWN");
  const d = snap.data;
  if (!CAPTURED_KEYS.every((k) => has(d, k)) || typeof d.original !== "function" || typeof d.canonical !== "function" ||
      typeof d.size !== "number" || !isHex64(d.originalHash) || !isHex64(d.canonicalHash)) return refusal("PROFILE-PEER-UNKNOWN");
  let bytes: unknown;
  try { bytes = Reflect.apply(d.original, raw, []); } catch { return refusal("PROFILE-PEER-UNKNOWN"); }
  const captured = capture(bytes as Uint8Array);
  if (!captured.ok) return captured;
  const v = captured.value;
  return v.originalHash === d.originalHash && v.canonicalHash === d.canonicalHash && v.size === d.size
    ? captured : refusal("PROFILE-PEER-UNKNOWN");
}

const cmpInt = (x: string, y: string): number => (x.length !== y.length ? x.length - y.length : x < y ? -1 : x > y ? 1 : 0);

function compareModules(a: ModuleVersions, b: ModuleVersions): "equal" | "older" | "newer" | "mixed" {
  let older = false, newer = false;
  for (const name of MODULE_NAMES) {
    const [am, an] = a[name].split(".") as [string, string];
    const [bm, bn] = b[name].split(".") as [string, string];
    const cmp = cmpInt(am, bm) || cmpInt(an, bn);
    if (cmp < 0) older = true;
    else if (cmp > 0) newer = true;
  }
  return older && newer ? "mixed" : older ? "older" : newer ? "newer" : "equal";
}

function classifyProfile(raw: unknown, needed: Profile, policy: ProfilePolicy, side: "local" | "peer", exactOk = true): Result<Profile> {
  const [cMiss, cUnk, cOldRev, cOld, cNew, cMix, cChain] = CODES[side];
  const snap = readOwn(raw);
  if (snap.ok !== "value") return refusal(snap.ok === "missing" ? cMiss : cUnk);
  const p = snap.data;
  if (!has(p, "revision") || p.revision === undefined || p.revision === null) return refusal(cMiss);
  if (typeof p.revision !== "string" || p.revision === "") return refusal(cUnk);
  const modsSnap = readOwn(has(p, "modules") ? p.modules : undefined);
  const safe: Record<string, unknown> = { revision: p.revision };
  if (modsSnap.ok === "value") safe.modules = modsSnap.data;
  const reason = () => versionReason(safe, needed, policy);
  if (p.revision !== needed.revision && policy.earlierRevisions.includes(p.revision)) {
    return refusal(cOldRev, side === "local"
      ? `This program uses profile ${p.revision}. Needed here: profile ${needed.revision}.`
      : reason());
  }
  if (p.revision !== needed.revision) {
    const revs = revisionsOf(policy);
    const isDeclared = !policy.earlierRevisions.includes(p.revision) && policy.declared.some((e) => e.revision === p.revision);
    if (!revs.includes(p.revision) && !isDeclared) return refusal(cUnk, reason());
    const entry = [policy.active, ...policy.declared, ...policy.kept].find((e) => e.revision === p.revision)!;
    const cmp = compareModules(entry.modules, needed.modules);
    if (cmp === "mixed") return refusal(cMix, reason());
    if (cmp === "older" || cmp === "newer") return refusal(cmp === "older" ? cOld : cNew, reason());
    if (p.revision === policy.active.revision) return refusal(cNew, reason());
    if (needed.revision === policy.active.revision) return refusal(cOld, reason());
    return refusal(cMix, reason());
  }
  if (modsSnap.ok !== "value") return refusal(modsSnap.ok === "missing" ? cMiss : cUnk, reason());
  const m = modsSnap.data;
  if (MODULE_NAMES.some((n) => !has(m, n) || m[n] === undefined || m[n] === null)) return refusal(cMiss, reason());
  if (!exactOk) return refusal(cUnk, "The module versions are not in their exact form.");
  if (PROFILE_KEYS.some((k) => !has(p, k) || p[k] === undefined || p[k] === null)) return refusal(cMiss);
  const pKeys = Object.keys(p);
  if (pKeys.length !== PROFILE_KEYS.length || pKeys.some((k) => !(PROFILE_KEYS as readonly string[]).includes(k))) return refusal(cUnk);
  if (p.id !== needed.id || p.base !== needed.base) return refusal(cUnk);
  if (!isRecordWrites(p.recordWrites) || p.recordWrites !== needed.recordWrites) return refusal(cUnk);
  if (Object.keys(m).length !== MODULE_NAMES.length || MODULE_NAMES.some((n) => !isVersion(m[n]))) return refusal(cUnk, reason());
  if (!isHex64(p.chainIdentity) || !isIdentifier(p.pinVersion)) return refusal(cUnk);
  if (policy.refusedChainIdentities.includes(p.chainIdentity)) return refusal(cChain, "The chain identity is not allowed.");
  const cmp = compareModules(m as unknown as ModuleVersions, needed.modules);
  if (cmp !== "equal") return refusal(cmp === "older" ? cOld : cmp === "newer" ? cNew : cMix, reason());
  if (p.chainIdentity !== needed.chainIdentity || p.pinVersion !== needed.pinVersion) {
    return refusal(cChain, "The chain identity or pin version does not match.");
  }
  return deepFreeze({ ok: true, value: copyProfile(p as unknown as Profile) });
}

function classifyLocal(raw: unknown, policy: ProfilePolicy): Result<Profile> {
  const s = readOwn(raw);
  const chainIdentity = s.ok === "value" && isHex64(s.data.chainIdentity) ? s.data.chainIdentity : "";
  const pinVersion = s.ok === "value" && isIdentifier(s.data.pinVersion) ? s.data.pinVersion : "";
  return classifyProfile(raw, { ...policy.active, chainIdentity, pinVersion }, policy, "local");
}

function checkPeerCaptured(envelope: unknown, expected: Profile, policy: ProfilePolicy): Result<Profile> {
  const captured = readCaptured(envelope);
  if (!captured.ok) return captured;
  const exactOk = hasExactModules(captured.value);
  const root = readOwn(captured.value.value);
  const payload = root.ok === "value" ? readOwn(root.data.payload) : { ok: "missing" as const };
  return classifyProfile(payload.ok === "value" && has(payload.data, "profile") ? payload.data.profile : undefined, expected, policy, "peer", exactOk);
}

function paymentState(raw: unknown, jobId: string): "unpaid" | "paid" | "unknown" {
  const s = readOwn(raw, ["started", "proof"]);
  if (s.ok !== "value" || !has(s.data, "started") || !has(s.data, "proof")) return "unknown";
  if (s.data.started === null && s.data.proof === null) return "unpaid";
  if (s.data.started === null || s.data.proof === null) return "unknown";
  const st = readOwn(s.data.started, ["jobId"]), pr = readOwn(s.data.proof, ["jobId", "txHash"]);
  return st.ok === "value" && pr.ok === "value" && st.data.jobId === jobId && pr.data.jobId === jobId && isHex64(pr.data.txHash) ? "paid" : "unknown";
}

function readSaved(raw: unknown, jobId: string, buyer: string, seller: string, active: Profile, policy: ProfilePolicy, paidOrUnknown: boolean): Result<{ readonly profile: Profile; readonly policyDigest: string | null }> {
  const bad = () => (paidOrUnknown ? held(HELD_MISSING) : refusal("PROFILE-JOB-CONTRADICTORY"));
  const s = readOwn(raw, paidOrUnknown ? undefined : SAVED_KEYS);
  if (s.ok !== "value" || !has(s.data, "bytes") || (!paidOrUnknown && !has(s.data, "policyDigest")) || !isHex64(s.data.hash)) return bad();
  const captured = capture(s.data.bytes as Uint8Array, { expectedHash: s.data.hash });
  if (!captured.ok) return paidOrUnknown ? held(HELD_MISSING) : captured;
  if (captured.value.originalHash !== captured.value.canonicalHash || !hasExactModules(captured.value)) return bad();
  const root = readOwn(captured.value.value);
  const pl = root.ok === "value" ? readOwn(root.data.payload) : { ok: "missing" as const };
  const sameParty = (a: unknown, b: string) => (paidOrUnknown ? sameCanonicalClaimIdentity(a, b) : a === b);
  if (pl.ok !== "value" || pl.data.jobId !== jobId || !sameParty(pl.data.buyer, buyer) || !sameParty(pl.data.seller, seller) || !has(pl.data, "profile")) return bad();
  const prof = pl.data.profile;
  if (paidOrUnknown) {
    return isKnownProfile(prof, active, policy)
      ? deepFreeze({ ok: true, value: { profile: copyProfile(prof), policyDigest: "" } }) : held(HELD_PROFILE);
  }
  if (!isProfileShape(prof) || policy.refusedChainIdentities.includes(prof.chainIdentity)) return refusal("PROFILE-JOB-CONTRADICTORY");
  if (!sameProfile(prof, active)) {
    if (!isKnownProfile(prof, active, policy) || !policy.kept.some((entry) => sameProfile(entry, prof))) return refusal("PROFILE-JOB-POLICY-CHANGED");
    if (root.ok !== "value" || typeof root.data.signature !== "string" || !root.data.signature.trim()) return bad();
  }
  const policyDigest = isHex64(s.data.policyDigest) ? s.data.policyDigest : null;
  return deepFreeze({ ok: true, value: { profile: copyProfile(prof), policyDigest } });
}

function checkAdmission(raw: unknown, role: JobRole, jobId: string, buyer: string, seller: string, active: Profile): Result<boolean> {
  const snap = readOwn(raw, ADMISSION_KEYS);
  if (snap.ok !== "value") return admissionRefusal("ADMISSION-MISSING");
  const a = snap.data, hasAt = has(a, "admittedAt");
  if (typeof a.jobId !== "string" || (a.role !== "buyer" && a.role !== "seller") || typeof a.party !== "string" ||
      (hasAt && (typeof a.admittedAt !== "number" || !Number.isSafeInteger(a.admittedAt) || a.admittedAt < 0))) return admissionRefusal("ADMISSION-MISSING");
  const pin = readOwn(a.pin, ["base", "revision", "modules"]);
  if (pin.ok !== "value" || typeof pin.data.base !== "string" || typeof pin.data.revision !== "string") return admissionRefusal("ADMISSION-MISSING");
  const mods = readOwn(pin.data.modules, MODULE_NAMES);
  if (mods.ok !== "value" || Object.keys(mods.data).length !== MODULE_NAMES.length) return admissionRefusal("ADMISSION-MISSING");
  if (a.jobId !== jobId || a.role !== (role === "buyer" ? "seller" : "buyer")) return admissionRefusal("ADMISSION-OTHER-SESSION");
  if (!sameCanonicalClaimIdentity(a.party, role === "buyer" ? seller : buyer)) return admissionRefusal("ADMISSION-OTHER-PARTY");
  if (pin.data.base !== active.base || pin.data.revision !== active.revision || !isModuleVersions(mods.data) || !sameModules(mods.data, active.modules)) {
    return admissionRefusal("ADMISSION-OTHER-VERSION");
  }
  return deepFreeze({ ok: true, value: hasAt });
}

export function createProfileGate(suppliedPolicy: ProfilePolicy): ProfileGate {
  const policy = deepFreeze(snapshotCanonicalJsonRead(suppliedPolicy, "policy"));
  const sessions = new WeakMap<Session, { used: boolean }>();
  const issue = (role: JobRole, jobId: string, profile: Profile, scope: Session["scope"]): Result<Session> => {
    const session: Session = Object.freeze({ role, jobId, profile: copyProfile(profile), scope });
    sessions.set(session, { used: false });
    return Object.freeze({ ok: true, value: session });
  };
  const requireSession = (session: Session): { used: boolean } => {
    const state = typeof session === "object" && session !== null ? sessions.get(session) : undefined;
    if (state === undefined) throw new TypeError("session was not issued by this gate");
    return state;
  };
  return Object.freeze({
    checkPeer(envelope: Captured, expected: Profile): Result<Profile> {
      const exp = readOwn(expected, PROFILE_KEYS);
      const mods = exp.ok === "value" && has(exp.data, "modules") ? readOwn(exp.data.modules, MODULE_NAMES) : { ok: "bad" as const };
      if (exp.ok !== "value" || mods.ok !== "value") throw new TypeError("expected must be a valid profile");
      const profile = { ...exp.data, modules: mods.data };
      if (!isProfileShape(profile)) throw new TypeError("expected must be a valid profile");
      return checkPeerCaptured(envelope, copyProfile(profile), policy);
    },
    verify(input: ProfileGateInput): Result<Session> {
      const inp = readOwn(input, INPUT_KEYS);
      if (inp.ok !== "value") return refusal("PROFILE-LOCAL-UNKNOWN");
      const d = inp.data;
      if (d.role !== "buyer" && d.role !== "seller") throw new TypeError("role must be buyer or seller");
      const localSnap = readOwn(d.local, ["profile", "policyDigest"]);
      if (localSnap.ok !== "value") return refusal(localSnap.ok === "missing" ? "PROFILE-LOCAL-MISSING" : "PROFILE-LOCAL-UNKNOWN");
      const localRes = classifyLocal(has(localSnap.data, "profile") ? localSnap.data.profile : undefined, policy);
      if (!localRes.ok) return localRes;
      const active = localRes.value;
      const jobRes = checkJobId(d.jobId); if (!jobRes.ok) return jobRes;
      const buyerRes = checkClaim(d.buyer); if (!buyerRes.ok) return buyerRes;
      const sellerRes = checkClaim(d.seller); if (!sellerRes.ok) return sellerRes;
      if (sameCanonicalClaimIdentity(buyerRes.value, sellerRes.value)) return refusal("PROFILE-PARTIES-INVALID");
      const jobId = jobRes.value, buyer = buyerRes.value, seller = sellerRes.value;
      const jobSaved = has(d, "jobSaved") && typeof d.jobSaved === "boolean" ? d.jobSaved : undefined;
      const rawSaved = has(d, "saved") ? d.saved : undefined;
      const rawState = paymentState(has(d, "payment") ? d.payment : undefined, jobId);
      const state = jobSaved === undefined || rawSaved === undefined || (jobSaved === false && rawSaved !== null) ? "unknown" : rawState;
      if (state !== "unpaid") {
        if (rawSaved === null || rawSaved === undefined) return held(HELD_MISSING);
        const savedRes = readSaved(rawSaved, jobId, buyer, seller, active, policy, true);
        if (!savedRes.ok) return savedRes;
        if (has(d, "peer") && d.peer !== undefined && d.peer !== null) {
          const peerRes = checkPeerCaptured(d.peer, savedRes.value.profile, policy);
          if (!peerRes.ok) return peerRes;
        }
        return issue(d.role, jobId, savedRes.value.profile, state === "paid" ? "finish-paid" : "read-back");
      }
      if (jobSaved === true && rawSaved === null) return refusal("PROFILE-JOB-MISSING");
      let savedProfile: Profile | undefined, savedDigest: string | null | undefined;
      if (rawSaved !== null) {
        const savedRes = readSaved(rawSaved, jobId, buyer, seller, active, policy, false);
        if (!savedRes.ok) return savedRes;
        savedProfile = savedRes.value.profile;
        savedDigest = savedRes.value.policyDigest;
      }
      const localDigest = has(localSnap.data, "policyDigest") ? localSnap.data.policyDigest : undefined;
      if (!isHex64(localDigest)) return refusal("PROFILE-LOCAL-MISSING");
      const expected = savedProfile ?? active;
      // For a kept request the local policy pins the entire saved profile across policy changes.
      const kept = !sameProfile(expected, active);
      // Its own digest may differ from today's, but an empty or malformed one is refused.
      if (savedDigest === null || (!kept && savedDigest !== undefined && savedDigest !== localDigest)) return refusal("PROFILE-JOB-POLICY-CHANGED");
      const peerRes = checkPeerCaptured(has(d, "peer") ? d.peer : undefined, expected, policy);
      if (!peerRes.ok) return peerRes;
      const admRes = checkAdmission(has(d, "admission") ? d.admission : undefined, d.role, jobId, buyer, seller, expected);
      if (!admRes.ok) return admRes;
      const declared = kept || policy.declared.some((entry) => sameProfile(entry, active));
      return issue(d.role, jobId, expected, !declared ? "offline-only" : !admRes.value ? "identify" : "admit");
    },
    enable(session: Session): Result<Session> {
      const state = requireSession(session);
      if (state.used) throw new TypeError("session was already used");
      if (session.scope === "offline-only") return refusal("PROFILE-CANDIDATE-NOT-ENABLED");
      if (session.scope === "identify") return admissionRefusal("ADMISSION-MISSING");
      if (session.scope === "finish-paid" || session.scope === "read-back") return refusal("PROFILE-NO-NEW-PURCHASE");
      state.used = true;
      return Object.freeze({ ok: true, value: session });
    },
    allow(session: Session, act: JobAct): Result<JobAct> {
      requireSession(session);
      const ok = typeof act === "string" && (
        (session.scope === "finish-paid" && (BOTH_ROLES.has(act) || (session.role === "seller" ? SELLER_PAID.has(act) || SELLER_BOTH.has(act) : BUYER_PAID.has(act)))) ||
        (session.scope === "read-back" && (BOTH_ROLES.has(act) || (session.role === "seller" && SELLER_BOTH.has(act))))
      );
      return ok ? Object.freeze({ ok: true, value: act }) : refusal("PROFILE-ACT-NOT-ALLOWED");
    },
  });
}

export const profileGate: ProfileGate = createProfileGate(PHASE1_POLICY);
