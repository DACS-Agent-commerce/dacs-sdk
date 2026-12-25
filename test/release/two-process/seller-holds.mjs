// The seller holds three writes of each job for its operator before the buyer pays: its own check record, the buyer's check record and
// its commitment. This is the fixture's operator. It says yes to exactly those, once each, and no to everything else.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { approvalIdOfName, approvalPaths, decisionRecord, parseAskSummary } from "../../../packages/dacs-seller/src/cli/approval-files.mjs";
import { SELLER_APPROVAL_LEDGER_FILE } from "../../../packages/dacs-seller/src/cli/config.mjs";
import { APPROVAL_SUMMARY_MAX_BYTES, REPORT_LEDGER_MAX_BYTES } from "../../../packages/dacs-seller/src/cli/report-limits.mjs";
import { publishFileExclusive } from "../../../packages/dacs-seller/src/devnet-demo/durable-file.mjs";

const POLL_MS = 100;
const HOLD_REASONS = Object.freeze({ CompositeVerificationRecord: "seller-record-missing", FinalityCommitmentRecord: "cancellation-unknown" });

/** Returns the seller's own decision ledger. A missing file is an empty ledger; an oversized or unreadable one throws. */
export function sellerLedger(dataDirectory) {
  const path = join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE);
  if (!existsSync(path)) return [];
  if (statSync(path).size > REPORT_LEDGER_MAX_BYTES) throw Error("seller_ledger_oversized");
  const text = readFileSync(path, "utf8");
  // The seller can be in the middle of appending its last line.
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map(line => JSON.parse(line));
}

/** Decides one ask. Yes needs a reported job, a hold reason for that kind of record, the held bytes and no earlier answer. */
export function decideHold(ask, { jobs, ledger, answered }) {
  const hold = ledger.find(row => row.decision === "rejected" && row.approvalMode === "policy" && row.attemptId === ask.attemptId);
  const known = jobs.has(ask.jobId) && hold !== undefined && !answered.has(ask.attemptId);
  return known && hold.policyReason === HOLD_REASONS[ask.artifactKind] && hold.approvalHash === ask.approvalHash ? "approve" : "decline";
}

/**
 * Answers the seller's asks until `close()`, which resolves when no answer is being written. An unreadable ask stays unanswered.
 * `decide` may return a promise; its answer is written once it settles, and the seller waits until then.
 */
export function answerSellerHolds({ dataDirectory, jobs, decide = decideHold }) {
  const { pending, decisions } = approvalPaths(dataDirectory), answered = new Set(), seen = new Set(), asked = [], errors = [];
  let open = true;
  async function answer(name) {
    const approvalId = approvalIdOfName(name), path = join(pending, name);
    if (!approvalId || seen.has(approvalId) || !existsSync(decisions) || statSync(path).size > APPROVAL_SUMMARY_MAX_BYTES) return;
    const ask = parseAskSummary(readFileSync(path));
    if (!ask || ask.approvalId !== approvalId) return;
    seen.add(approvalId);
    const ledger = sellerLedger(dataDirectory), { attemptId, approvalHash, jobId, artifactKind } = ask, decision = await decide(ask, { jobs, ledger, answered });
    const reason = ledger.find(row => row.attemptId === attemptId)?.policyReason ?? null;
    if (decision === "approve") answered.add(attemptId);
    await publishFileExclusive(join(decisions, name), JSON.stringify(decisionRecord({ approvalId, approvalHash, decision, decidedAt: Date.now() })) + "\n");
    asked.push(Object.freeze({ approvalId, attemptId, jobId, artifactKind, reason, approvalHash, decision }));
  }
  const running = (async () => {
    while (open) {
      for (const name of existsSync(pending) ? readdirSync(pending).sort() : []) {
        // The seller removes an ask that it closed. A file that is gone needs no answer.
        try { if (open) await answer(name); } catch (error) { if (error.code !== "ENOENT") errors.push(error); }
      }
      await sleep(POLL_MS);
    }
  })();
  return { asked: () => [...asked], errors, close: () => { open = false; return running; } };
}
