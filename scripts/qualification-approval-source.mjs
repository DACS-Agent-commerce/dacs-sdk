import { join } from "node:path";
import { createInterface } from "node:readline";

/** Maximum number of decisions logged in one run, including refusals. */
export const APPROVAL_DECISION_LIMIT = 24;
/** A fresh purchase and one restart may each ask for five signatures. */
export const APPROVAL_SIGN_LIMIT = 10;
const LINE_LIMIT = 128, DECISION_BYTES = 262_656;
const decimal = value => typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
const text = value => typeof value === "string" && value.length > 0;
async function requestKind(request) {
  const { exactKeys } = await import("../packages/dacs-client/src/dacs/agreement-context-consumer.mjs");
  if (!text(request?.address)) return null;
  const { method, content } = request;
  if (method === "sign" && exactKeys(request, ["address", "method", "message"]) && text(request.message)) return "sign";
  if (method !== "sendTransaction" || !exactKeys(request, ["address", "method", "content", "purpose"])) return null;
  if (content?.action === "native DEM transfer") return "payment";
  return content?.action === "immutable DACS storage anchor CREATE" && content.artifactKind === "Agreement" && text(content.jobId) ? "agreement-create" : null;
}
/** Reads one confirmation or returns null on EOF or cancellation. Input errors reject the read. */
export async function readOperatorLine({ signal }) {
  const reader = createInterface({ input: process.stdin, signal });
  try {
    const { value } = await reader[Symbol.asyncIterator]().next();
    return value?.length <= LINE_LIMIT ? value : null;
  } finally { reader.close(); }
}
/** Serializes and logs approval decisions until disposal. Throws TypeError for invalid settings. */
export function createRunApprovalSource({ mode, ceilingOs, publisher, evidenceDirectory, runId, canonicalize, sha256Hex, now, readOperatorLine, prompt }) {
  if (!["manual", "policy"].includes(mode) || !decimal(ceilingOs) || !text(evidenceDirectory) || !text(runId) || !/^[a-zA-Z0-9-]{1,64}$/.test(runId) ||
      [canonicalize, sha256Hex, now, readOperatorLine, prompt, publisher?.ensureDirectories, publisher?.ensureDirectory, publisher?.publishExclusive]
        .some(fn => typeof fn !== "function")) throw new TypeError("approval_source_invalid");
  const controller = new AbortController(), { signal } = controller, spent = new Set();
  const root = join(evidenceDirectory, "approvals"), directory = join(root, runId);
  let chain = Promise.resolve(), seq = 0, signs = 0, wallet, failed = false;
  async function decide(request) {
    if (failed || signal.aborted || ++seq > APPROVAL_DECISION_LIMIT) return false;
    const requestSha256 = sha256Hex(canonicalize(request)), kind = await requestKind(request);
    let reason = null;
    if (!kind) reason = "kind_not_allowed";
    else if (kind !== "sign" && (!decimal(request.content.feeCeilingOs) || BigInt(request.content.feeCeilingOs) > BigInt(ceilingOs))) reason = "over_ceiling";
    else if (spent.has(kind)) reason = "purchase_spent";
    else if (kind === "sign" && signs >= APPROVAL_SIGN_LIMIT) reason = "sign_limit_reached";
    else if (wallet && wallet !== request.address) reason = "wallet_differs";
    else if (mode === "manual" && !signal.aborted) {
      prompt(canonicalize({ event: "approval-request", seq, kind, requestSha256, request }));
      try { if ((await readOperatorLine({ signal }))?.trim() !== requestSha256) reason = "operator_declined"; }
      catch { reason = "operator_declined"; }
    }
    if (signal.aborted) reason = "source_disposed";
    if (seq === 1) await publisher.ensureDirectories(evidenceDirectory);
    if (seq === 1) for (const path of [root, directory]) await publisher.ensureDirectory(path);
    const decision = reason ? "refuse" : "accept";
    const bytes = Buffer.from(canonicalize({ seq, at: now(), mode, decision, reason, kind, requestSha256, request }), "utf8");
    if (bytes.length > DECISION_BYTES || (await publisher.publishExclusive(directory, "decision-" + seq + ".json", bytes)).outcome !== "created") failed = true;
    if (failed || reason || signal.aborted) return false;
    wallet = request.address;
    if (kind === "sign") signs++; else spent.add(kind);
    return true;
  }
  function answer(request) { return chain = chain.then(() => decide(request)).catch(() => { failed = true; return false; }); }
  return Object.freeze({ answer, async dispose() { controller.abort(); await chain; } });
}
