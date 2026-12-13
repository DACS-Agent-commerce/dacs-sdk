// Runs one dependency audit under an explicit budget for the audit tests, so a stalled admission or evidence read can be
// bounded without waiting for the mode's own budget. Prints the outcome, or the refusal's code, cause and message.
import { auditQualifiedGraphs } from "../../../scripts/release-dependency-audit.mjs";

const [mode, releaseSetDirectory, receiptsDirectory, budgetMs] = process.argv.slice(2);
try {
  const outcome = await auditQualifiedGraphs({ mode, releaseSetDirectory, receiptsDirectory, budgetMs: Number(budgetMs), env: process.env });
  process.stdout.write(`${JSON.stringify({ passed: outcome.passed })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ code: error.code, cause: error.cause?.code, message: error.message })}\n`);
  process.exitCode = 1;
}
