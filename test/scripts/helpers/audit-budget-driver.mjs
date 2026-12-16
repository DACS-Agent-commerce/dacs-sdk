// Shortens timers in this test process so a stalled admission can exercise the fixed mode deadline without waiting for it.
// Prints the outcome, or the refusal's code, cause and message.

const [mode, releaseSetDirectory, receiptsDirectory, timerMs] = process.argv.slice(2);
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, delay, ...args) => realSetTimeout(callback, Math.min(delay, Number(timerMs)), ...args);
const { auditQualifiedGraphs } = await import("../../../scripts/release-dependency-audit.mjs");
try {
  const outcome = await auditQualifiedGraphs({ mode, releaseSetDirectory, receiptsDirectory, env: process.env });
  process.stdout.write(`${JSON.stringify({ passed: outcome.passed })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ code: error.code, cause: error.cause?.code, message: error.message })}\n`);
  process.exitCode = 1;
}
