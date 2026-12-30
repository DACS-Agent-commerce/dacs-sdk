import { admitRawJson } from "../canonical/rawJson.js";
import { isRecord } from "../internal/isRecord.js";
import { createDacsPublicHttpsFetchV1, type DacsPublicHttpsDependenciesV1 } from "../rails/x402Outbound.js";
import { isLeiClaim, isUsableLeiRecipe, leiCredential, leiFromPass, leiOf, type LeiCredential, type LeiRecipe } from "./lei.js";
import type { CredentialReadDeps, CredentialReadInput } from "./read.js";
import { usablePass } from "./saved.js";
import type { SavedPass } from "./types.js";

const METHOD = "consensus-backed-proxy";
const REGISTER = "https://api.gleif.org/api/v1/lei-records/";
const MAX_REGISTRATION_STATUS_LENGTH = 40;
const MAX_LEGAL_NAME_LENGTH = 512;
const MAX_JURISDICTION_LENGTH = 64;

/** Supplied only by a host that has authenticated the recipe and can prove
 * the exact network read. The public HTTPS transport alone proves neither. */
export interface LeiRegistry {
  readonly recipe: Readonly<LeiRecipe>;
  readonly transport?: Readonly<DacsPublicHttpsDependenciesV1>;
  readonly proveRead: (read: Readonly<{
    jobId: string;
    checkedBy: string;
    recipeVersion: number;
    evaluatedAt: number;
    url: string;
    method: "GET";
    status: number;
    body: string;
  }>) => boolean;
}

export function demandedLei(input: CredentialReadInput): string | null {
  if (!Object.hasOwn(input, "requiredLei")) return null;
  const member = input.requiredLei;
  if (!member || !Object.hasOwn(member, "scheme") || !Object.hasOwn(member, "verificationRequired") ||
      member.scheme !== "lei" || member.verificationRequired !== true) return null;
  const claim = leiOf(input.bundle);
  return isLeiClaim(claim) ? claim : null;
}

function optionalPlainText(
  value: unknown,
  maxLength: number,
): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string" || value.length > maxLength) return { ok: false };
  return { ok: true, value };
}

// DACS-2 §7.4.1. Reject a different or ambiguous resource even when ISSUED.
// Only the fields used for decisions and display are retained, bounded to plain text.
function registerData(bytes: Uint8Array, id: string): Record<string, string | null> | null {
  const body = admitRawJson(bytes);
  if (!isRecord(body) || Object.hasOwn(body, "errors")) return null;
  // A JSON:API answer about one record holds that record itself. The example of DACS-2 §7.4.1 shows a list of one.
  const record: unknown = Array.isArray(body.data) && body.data.length === 1 ? body.data[0] : body.data;
  if (!isRecord(record) || record.id !== id || !isRecord(record.attributes)) return null;
  const { lei, registration, entity } = record.attributes;
  if ((lei !== undefined && lei !== id) || !isRecord(registration)) return null;
  const status = registration.status;
  if (typeof status !== "string" || !status || status.length > MAX_REGISTRATION_STATUS_LENGTH ||
      status.trim() !== status) return null;
  if (entity !== undefined && entity !== null && !isRecord(entity)) return null;
  const company = entity ?? null;
  const legalNameField = company?.legalName;
  if (legalNameField !== undefined && legalNameField !== null && !isRecord(legalNameField)) return null;
  const legalName = optionalPlainText(legalNameField?.name, MAX_LEGAL_NAME_LENGTH);
  const jurisdiction = optionalPlainText(company?.jurisdiction, MAX_JURISDICTION_LENGTH);
  if (!legalName.ok || !jurisdiction.ok) return null;
  return {
    registrationStatus: status,
    legalName: legalName.value,
    jurisdiction: jurisdiction.value,
  };
}

export async function lookupLei(
  claim: string,
  input: CredentialReadInput,
  deps: CredentialReadDeps,
  keep: SavedPass[],
  reused: SavedPass[],
): Promise<LeiCredential> {
  const { jobId, checkedBy, evaluatedAt: at, requiredLei: member } = input;
  const registry = deps.leiRegistry;
  const recipe = registry?.recipe;
  const age = member?.maxAge === undefined ? input.limits.lei : member.maxAge;
  const limitSec = Number.isSafeInteger(age) && age > 0 ? Math.min(age, input.limits.lei) : input.limits.lei;
  const times = { readFor: jobId, verifiedAt: at, fetchedAt: at };
  const error = (reason: "recipe-not-usable" | "register-unavailable" | "answer-unreadable"): LeiCredential => ({
    ...times, standing: "checked", claim, controlled: false, decision: "error", reason,
    register: null, validUntil: null, limitSec, countsUntil: null,
  });
  if (!registry || !isUsableLeiRecipe(recipe) || !member || !Object.hasOwn(member, "recipeVersion") ||
      member.recipeVersion !== recipe.recipeVersion || !Number.isSafeInteger(age) || age <= 0 ||
      !isRecord(member.parameters) || !Object.hasOwn(member.parameters, "verificationMethod") ||
      member.parameters.verificationMethod !== METHOD || Object.keys(member.parameters).length !== 1) {
    return error("recipe-not-usable");
  }

  // An earlier screen answer has neither the signed reference nor the recipe
  // version. Only a qualified saved pass can stand in for a new read (VP-C1–3).
  const key = { checkedBy, claim, method: METHOD };
  const family = { ...key, recipeVersion: recipe.recipeVersion, recipeSource: "signed" as const, account: null };
  try {
    const saved = usablePass(deps.savedPass(key), { ...family, named: null, demanded: true, limitSec, at });
    if (saved && saved.data.registrationStatus === "ISSUED") {
      const credential = leiFromPass(saved, limitSec);
      reused.push(saved);
      return credential;
    }
  } catch {
    // An unreadable cached result cannot answer the demand.
  }

  if (typeof registry.proveRead !== "function") {
    return leiCredential(claim, {
      ...times, status: null, data: null, provable: false, decision: "indeterminate",
    }, recipe, limitSec);
  }

  const id = claim.slice("lei:".length);
  const url = REGISTER + id;
  let status: number;
  let bytes: Uint8Array;
  try {
    const get = createDacsPublicHttpsFetchV1({ dependencies: registry.transport });
    const response = await get(url);
    status = response.status;
    if (status !== 200 && status !== 404) return error("register-unavailable");
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    return error("register-unavailable");
  }

  let data: Record<string, unknown> | null = null;
  let body: string;
  try {
    body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (status === 200) {
      data = registerData(bytes, id);
      if (!data) return error("answer-unreadable");
    }
  } catch {
    return error("answer-unreadable");
  }

  let provable = false;
  try {
    provable = registry.proveRead(Object.freeze({
      jobId, checkedBy, recipeVersion: recipe.recipeVersion, evaluatedAt: at, url, method: "GET", status, body,
    })) === true;
  } catch {
    // Never promote a successful HTTPS response when the proof is unavailable.
  }
  const credential = leiCredential(claim, {
    ...times, status, data, provable, decision: data?.registrationStatus === "ISSUED" ? "pass" : "fail",
  }, recipe, limitSec);
  if (credential.decision === "pass" && credential.validUntil !== null && credential.register) {
    const savedData = {
      registrationStatus: credential.register.registrationStatus,
      legalName: credential.register.legalName,
      jurisdiction: credential.register.jurisdiction,
    };
    keep.push({ ...family, ...times, data: savedData, validUntil: credential.validUntil, result: null });
  }
  return credential;
}
