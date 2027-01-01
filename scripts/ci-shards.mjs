// CI shards for the long build-test suites, so each runs as parallel jobs instead of one:
//   seller      packages/dacs-seller/test (scripts/run-seller-tests.mjs), both Node legs;
//   client      the client package's own suite (scripts/run-client-tests.mjs), node 22 only;
//   unit        the root Vitest suite that `npm test` runs (scripts/run-unit-tests.mjs), both Node legs;
//   kit-client  the kit-client contract harness (npm run kit-client:test), node 22 only.
//
//   node scripts/ci-shards.mjs plan --event <github.event_name>   matrix JSON for the build-test shard job
//   node scripts/ci-shards.mjs check                              every test file (and every test of a split file)
//                                                                 is in exactly one shard, every seller file has a
//                                                                 weight, and no shard is expected above the budget
//   node scripts/ci-shards.mjs verify --node <v> --event <e> --jobs <file>
//                                                                 the run's jobs for one Node leg all passed
//
// Files are assigned by weight (seconds per file from a recent CI run), heaviest first, each to the shard with the
// least weight so far; ties go to the lower shard, then to the earlier file name. A file with no recorded weight gets
// DEFAULT_WEIGHTS[suite] (DEFAULT_WEIGHT for a suite with none). Assignment includes every file.
// Validation rejects missing seller weights for whole files and any shard over budget.
// Stale times can make the split uneven.
//
// A file in SPLIT_FILES is not assigned whole: each of its top-level tests is assigned on its own, by the same rule,
// alongside the whole files. Its test names are listed by loading it without running any test
// (scripts/ci-test-names.mjs). A shard that holds some of its tests runs the file once with every other test skipped
// by exact name, and the suite's runner (run-client-tests.mjs, run-seller-tests.mjs) checks that the tests that ran
// are exactly the ones this shard was given, so a test the listing missed fails every shard instead of going unrun.
// Listing loads the file's imports, so a split seller file can only be listed after npm run build.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { listTests } from "./ci-test-names.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export const NODE_LEGS = ["22", "24"];
export const SHARDS = { seller: 16, client: 13, unit: 2, "kit-client": 8 };
export const DEFAULT_WEIGHT = 30;
// unit: most root Vitest files take well under a second, so a file with no weight counts as the mean of those that do.
export const DEFAULT_WEIGHTS = { unit: 0.2 };
export const DEFAULT_TEST_WEIGHT = 60;

// The longest a shard is expected to take on a normal hosted runner. A shard job is cancelled at 45 minutes
// (timeout-minutes in ci.yml). A slow runner takes about 1.8 times as long as a normal one (see SPLIT_FILES), and a
// node 22 seller shard that normally takes 23 minutes has been cancelled at 45, so 20 minutes on a normal runner leaves
// room for a slow one.
export const SHARD_BUDGET_MINUTES = 20;

// Suites in which every file has a recorded weight, because the default would stand in for a file that takes minutes.
const WEIGHTS_REQUIRED = ["seller"];

// Files whose tests are spread over the shards one by one.
// - seller: seller-host-native-delivery runs 236 tests (its own and the host-job capacity cases it imports) in about
//   19 minutes on a normal hosted runner and about 35 on a slow one, more than a whole shard should take.
//   seller-delivery-resume runs 15 tests in about 15 minutes on node 22; its longest test alone takes about 5.
export const SPLIT_FILES = { seller: ["seller-delivery-resume.test.mjs", "seller-host-native-delivery.test.mjs"], client: [], unit: [], "kit-client": [] };

// Seconds per file on a hosted runner with node 22. Both Node legs use the same split, and node 24 runs the seller
// suite faster, so the node 22 times are the ones that must fit. The same validation rules apply to both legs.
// - client: the time between consecutive "[client-tests] <file>" lines in a client shard job's log, mean of seven runs.
// - seller: from node 22 seller jobs of the two-shard layout. Files of the old shard 1: the sum of their tests'
//   duration_ms (mean of two jobs) plus half a second to start the file's process. Files of the old shard 2 (that log
//   has no per-file split): each file timed alone on a test machine, scaled so they add up to that shard's measured
//   test step (about 21.5 minutes). The other files (check refuses a seller file with no weight): each timed alone on
//   a test machine with two test processes running at a time, divided by 5.5. That is the ratio of the same timings of seven
//   weighted files (payment-recovery, commitment-recovery, route-recovery-table, wire-effect-restart,
//   wire-effect-routes, vet-orchestrator-consumers, seller-lifecycle-gates) to their weights above; with it, the file list
//   that was once seller-1 comes to 27 minutes, where a normal run took 28. seller-effect-paths (about 3 minutes)
//   and seller-commitment-resume (about 2) are the longest of them.
//   A new seller file has an estimate of two seconds plus half a second per test until it is timed.
//   Files whose recorded time was far off have the time measured in one node 22 run of all seller shards.
//   A split file has no whole-file weight; its tests are in TEST_WEIGHTS.
export const WEIGHTS = {
  seller: {
    "abandoned-purchase-two-sided.test.mjs": 1,
    "ingress-directory-hint.test.mjs": 2,
    "abandoned-purchase.test.mjs": 1,
    "admission-docs.test.mjs": 0.5,
    "agent-construction.test.mjs": 5.9,
    "approval-default.test.mjs": 1.1,
    "approval-hour-wallet.test.mjs": 4,
    "approval-hour.test.mjs": 6,
    "approval-ledger.test.mjs": 0.5,
    "approval-progress.test.mjs": 3.3,
    "approval-regressions.test.mjs": 1.7,
    "approval-retained.test.mjs": 2.6,
    "approval-stop.test.mjs": 0.9,
    "artifact-anchor-signature-domain.test.mjs": 3,
    "artifact-lane-recovery.test.mjs": 0.8,
    "artifact-observations.test.mjs": 0.9,
    "artifact-publication.test.mjs": 0.8,
    "artifact-sdk-admission.test.mjs": 1.7,
    "asked-line-proof.test.mjs": 0.7,
    "asked-line-purchase.test.mjs": 189,
    "asked-line-restart.test.mjs": 48,
    "bilateral-vet.test.mjs": 2.5,
    "bin-exit.test.mjs": 1,
    "bounded-reads.test.mjs": 0.9,
    "buyer-access.test.mjs": 0.5,
    "canonical-job-boundaries.test.mjs": 0.9,
    "capacity-reconciliation.test.mjs": 17.3,
    "challenge-ledger.test.mjs": 6.5,
    "challenge-route-wire.test.mjs": 14.7,
    "claim-reads.test.mjs": 0.7,
    "cli-approval-public.test.mjs": 82,
    "cli-approvals-command-host.test.mjs": 42,
    "cli-approvals-command.test.mjs": 0.7,
    "cli-approvals-host.test.mjs": 82,
    "cli-approvals.test.mjs": 31,
    "cli-backup-allowlist.test.mjs": 0.5,
    "cli-backup.test.mjs": 42,
    "cli-config-producers.test.mjs": 1.1,
    "cli-config.test.mjs": 1.2,
    "cli-directory-hint-publication.test.mjs": 31,
    "cli-directory-hint.test.mjs": 0.7,
    "cli-doctor-running.test.mjs": 1.1,
    "cli-doctor.test.mjs": 14,
    "cli-https-fixture-node.test.mjs": 105,
    "cli-init.test.mjs": 4.1,
    "cli-listing-adoption.test.mjs": 2,
    "cli-listing-publish-operator-stop.test.mjs": 79,
    "cli-listing-publish-stages.test.mjs": 171,
    "cli-listing-publish.test.mjs": 4.9,
    "cli-main.test.mjs": 1.6,
    "cli-seller-enrollment-source.test.mjs": 1.8,
    "cli-seller-purchase-source.test.mjs": 45,
    "cli-session-key.test.mjs": 2,
    "cli-start-admission.test.mjs": 36,
    "cli-start-capabilities.test.mjs": 1.9,
    "cli-start-delegated-sessions.test.mjs": 6,
    "cli-start-factory.test.mjs": 147,
    "cli-start-recovery.test.mjs": 19,
    "cli-start-report-size.test.mjs": 50,
    "cli-start.test.mjs": 263,
    "cli-status.test.mjs": 8,
    "cli-templates.test.mjs": 3.1,
    "cli-unit-restart.test.mjs": 86,
    "closed-job-capacity-rows.test.mjs": 2.9,
    "commit-after-deadline.test.mjs": 3.2,
    "commit-deliverable-check.test.mjs": 148,
    "commitment-answer-room.test.mjs": 4,
    "commitment-build.test.mjs": 1,
    "commitment-close-host.test.mjs": 72,
    "commitment-close-window.test.mjs": 4,
    "commitment-close.test.mjs": 11,
    "commitment-lock-restart.test.mjs": 3,
    "confirmation-clock-repair.test.mjs": 2.8,
    "confirmation-reservation.test.mjs": 1,
    "confirmation-wait.test.mjs": 1,
    "commitment-publication.test.mjs": 3,
    "create-end-progress.test.mjs": 3.4,
    "locked-window-progress.test.mjs": 13.2,
    "unsigned-commitment-end.test.mjs": 2,
    "commitment-receipt-budget.test.mjs": 3.8,
    "commitment-recovery.test.mjs": 50.7,
    "commitment-replacement-content.test.mjs": 6.5,
    "commitment-replacement-processes.test.mjs": 3,
    "commitment-sweep-delivery.test.mjs": 2.5,
    "commitment-sweep.test.mjs": 4,
    "commitment-through-seller-restart.test.mjs": 2,
    "commitment-window.test.mjs": 5,
    "compensation-proof.test.mjs": 2.8,
    "completed-at-capacity.test.mjs": 7.7,
    "confirmed-native-transfer-fixture.test.mjs": 0.5,
    "context-admission-transaction.test.mjs": 30.7,
    "context-budgets.test.mjs": 1.8,
    "context-cleanup-read.test.mjs": 24.7,
    "context-first-write.test.mjs": 27,
    "context-hold-startup.test.mjs": 1.5,
    "context-provider-checkpoints.test.mjs": 17.9,
    "context-records.test.mjs": 26,
    "context-recovery-wire.test.mjs": 28.9,
    "context-route-wire.test.mjs": 86,
    "context-start-limits-wire.test.mjs": 1.2,
    "context-vet-failed-start.test.mjs": 9.0,
    "context-wire-ports.test.mjs": 0.9,
    "context-work-registry.test.mjs": 0.9,
    "d5-admission.test.mjs": 1.4,
    "d5-challenge-retention.test.mjs": 2.3,
    "d5-limits-before-effects.test.mjs": 0.6,
    "d5-recovery.test.mjs": 0.6,
    "d5-vet-decisions.test.mjs": 0.9,
    "delegated-commands.test.mjs": 11.3,
    "delegated-key-lifecycle.test.mjs": 19.7,
    "delegated-session-routes.test.mjs": 32,
    "deliverable-restart-resend.test.mjs": 0.6,
    "deliverable-wallet-journal.test.mjs": 2,
    "delivery-block-order.test.mjs": 5,
    "delivery-capabilities.test.mjs": 1.4,
    "delivery-context-bounds.test.mjs": 1.1,
    "delivery-context-capabilities.test.mjs": 0.6,
    "delivery-context-deadline.test.mjs": 0.9,
    "delivery-context-reconstruction.test.mjs": 1.5,
    "delivery-reads-differ.test.mjs": 20,
    "demos-claims.test.mjs": 0.9,
    "demosdk-bare-hash-signature.test.mjs": 1,
    "denomination-signing.test.mjs": 1.4,
    "deployment-record-orders.test.mjs": 6,
    "deployment-record-verifier.test.mjs": 0.5,
    "devnet-delivery-wallet-refusal.test.mjs": 0.9,
    "devnet-storage-write-recovery.test.mjs": 1.1,
    "discovery-document.test.mjs": 13.9,
    "doctor-node.test.mjs": 0.6,
    "dropped-payment-record-host.test.mjs": 2.5,
    "durable-approval-ledger.test.mjs": 0.8,
    "durable-effects.test.mjs": 17.6,
    "durable-file.test.mjs": 0.9,
    "durable-initialization.test.mjs": 3,
    "durable-job-capacity.test.mjs": 0.9,
    "durable-sessions.test.mjs": 4.9,
    "early-commitment-public.test.mjs": 9.6,
    "effect-boundary-barriers.test.mjs": 1.2,
    "effect-boundary.test.mjs": 33,
    "effect-history.test.mjs": 2.4,
    "ended-order-place.test.mjs": 7,
    "enrollment-host.test.mjs": 30,
    "enrollment-proof.test.mjs": 0.5,
    "enrollment-reader.test.mjs": 0.5,
    "finalized-commitment-reader.test.mjs": 0.9,
    "fixture-commitment-margin.test.mjs": 2.5,
    "fixture-deployment-seam.test.mjs": 7,
    "fixture-settlement-malformed-claims.test.mjs": 5.9,
    "fsync-spy.test.mjs": 0.9,
    "hold-release-store.test.mjs": 3.1,
    "hold-release.test.mjs": 7.8,
    "host-context-routes.test.mjs": 18.7,
    "host-context-vet-evidence.test.mjs": 9.5,
    "host-early-commitment.test.mjs": 7.2,
    "host-lifecycle-ownership.test.mjs": 144,
    "host-lifecycle.test.mjs": 11.2,
    "host-order-limit.test.mjs": 3,
    "host-readiness.test.mjs": 18.2,
    "host-status-routes.test.mjs": 4.2,
    "host-wire-state.test.mjs": 25.5,
    "http-command-boundaries.test.mjs": 0.6,
    "installed-package-two-sided.test.mjs": 17,
    "installed-package.test.mjs": 66,
    "job-create-transport-end.test.mjs": 4,
    "journal-directory-state.test.mjs": 0.5,
    "journal-filing-readback.test.mjs": 6,
    "journal-filing-store.test.mjs": 6,
    "journal-filing.test.mjs": 6,
    "kill-switch.test.mjs": 0.5,
    "kit-operation-guard.test.mjs": 3.8,
    "kit-operation-switch.test.mjs": 159,
    "kit-store-format.test.mjs": 4.7,
    "late-operator-yes.test.mjs": 6,
    "late-payment-command.test.mjs": 0.5,
    "late-signatures-restart.test.mjs": 30,
    "late-vet-write-watch.test.mjs": 0.5,
    "listing-create-history.test.mjs": 0.5,
    "listing-create-pass-check.test.mjs": 0.5,
    "listing-deadline.test.mjs": 2.5,
    "listing-history-lanes.test.mjs": 2.5,
    "listing-history-shape-two-sided.test.mjs": 1,
    "listing-publication-agreement.test.mjs": 5.5,
    "listing-publish-session.test.mjs": 1.1,
    "listing-publish-stop.test.mjs": 3.2,
    "listing-stop-after-approval.test.mjs": 0.9,
    "listing-stop-in-recovery.test.mjs": 0.5,
    "listing-storage-limit.test.mjs": 11,
    "lost-write-release.test.mjs": 114,
    "lost-write-resend.test.mjs": 3.6,
    "mutant-helper-verdicts.test.mjs": 133,
    "native-delivery-read-bounds.test.mjs": 0.9,
    "native-payment-evidence-consumer.test.mjs": 1,
    "native-payment-stage.test.mjs": 137,
    "native-retry-seam.test.mjs": 0.9,
    "negotiate-phase-after-readback.test.mjs": 3.2,
    "negotiation-rules.test.mjs": 1.6,
    "never-signed-line.test.mjs": 0.5,
    "new-text.test.mjs": 5,
    "no-network-trap.test.mjs": 0.9,
    "node-authority-reader.test.mjs": 0.6,
    "node-chain-readers.test.mjs": 0.8,
    "node-identity.test.mjs": 1.9,
    "node-qualification-entry.test.mjs": 0.5,
    "node-qualification-observer.test.mjs": 0.5,
    "node-qualification-record.test.mjs": 0.5,
    "node-qualification-release.test.mjs": 0.5,
    "node-qualification.test.mjs": 4.1,
    "node-revocation-absence.test.mjs": 1.8,
    "node-wallet-approval.test.mjs": 3.3,
    "node-wallet-balance.test.mjs": 0.5,
    "node-wallet-composition.test.mjs": 3.2,
    "node-wallet-payment-evidence.test.mjs": 59,
    "node-wallet-signing-check.test.mjs": 2.4,
    "node-wallet-sr2-bounds.test.mjs": 0.8,
    "old-domain-removal.test.mjs": 2.3,
    "one-seller-nonce.test.mjs": 9,
    "open-sign-line-restart.test.mjs": 30,
    "operator-custody-directory-sync.test.mjs": 1.2,
    "operator-custody-durability.test.mjs": 2.6,
    "operator-custody-guarded-request.test.mjs": 0.9,
    "operator-custody-parent-durability.test.mjs": 1.9,
    "operator-custody-retained-sync.test.mjs": 107,
    "operator-inputs.test.mjs": 136,
    "own-list-store.test.mjs": 0.5,
    "own-record-replacement.test.mjs": 46,
    "paid-claim-after-stop.test.mjs": 161,
    "paid-claim-approval-wait.test.mjs": 235,
    "paid-delivery-access.test.mjs": 2.5,
    "paid-delivery-after-stop.test.mjs": 61,
    "paid-report.test.mjs": 0.5,
    "paid-resend-after-stop.test.mjs": 41,
    "paid-write-budget.test.mjs": 2.5,
    "party-vet-store.test.mjs": 1.3,
    "passive-listing-history.test.mjs": 0.8,
    "passive-listing-reader.test.mjs": 0.6,
    "payment-ask-turns.test.mjs": 1,
    "payment-create-final-check.test.mjs": 31,
    "payment-confirmation-approval.test.mjs": 4,
    "payment-evidence-claim-progress.test.mjs": 32,
    "payment-evidence-number.test.mjs": 1,
    "payment-evidence-pass.test.mjs": 0.5,
    "payment-evidence-pending-proof.test.mjs": 0.5,
    "payment-evidence-readback.test.mjs": 3,
    "payment-evidence-replacement.test.mjs": 58,
    "payment-evidence-retry.test.mjs": 3,
    "payment-evidence-saved-refusal.test.mjs": 3,
    "payment-evidence-wallet-journal.test.mjs": 9.3,
    "payment-record-never-executed.test.mjs": 445,
    "payment-recovery.test.mjs": 580,
    "payment-review-records.test.mjs": 4,
    "prepare-consumer.test.mjs": 5.8,
    "presentation-signing.test.mjs": 3.3,
    "prior-source-proofs.test.mjs": 1,
    "private-module.test.mjs": 0.5,
    "process-lease.test.mjs": 2.1,
    "proposal-admission.test.mjs": 2.8,
    "proposal-phase.test.mjs": 2.2,
    "public-listener-admission.test.mjs": 12.6,
    "public-listener-modes.test.mjs": 6.6,
    "publication-history-gaps.test.mjs": 7,
    "publication-request-history.test.mjs": 5.5,
    "purchase-capacity.test.mjs": 17.7,
    "purchase-protocol.test.mjs": 0.7,
    "rail-session-admission.test.mjs": 0.9,
    "readback-deadline.test.mjs": 12.1,
    "readiness.test.mjs": 0.5,
    "readme-contract.test.mjs": 0.5,
    "readme-imports.test.mjs": 0.9,
    "refused-create-retry.test.mjs": 1,
    "refused-deliverable-republish.test.mjs": 0.9,
    "refused-payment-reports.test.mjs": 0.6,
    "payment-attempt-recovery.test.mjs": 88,
    "request-chain-check.test.mjs": 13,
    "request-validation.test.mjs": 1.3,
    "reservation-accounting.test.mjs": 29.3,
    "resume-proof-ledger.test.mjs": 0.5,
    "retained-job-create.test.mjs": 43,
    "retained-resume.test.mjs": 0.5,
    "retained-vet-readers.test.mjs": 4.3,
    "revocation-absence-proof-early-years.test.mjs": 0.5,
    "revocation-absence-proof.test.mjs": 0.5,
    "revocation-proof-primitives.test.mjs": 0.5,
    "rig-seller-endpoints.test.mjs": 2,
    "rig-seller-profile-cli.test.mjs": 2,
    "rig-seller-records-and-readonly.test.mjs": 2,
    "rig-seller-signing-guards.test.mjs": 2,
    "rig-seller-unselected-bytes.test.mjs": 2,
    "rig-seller-wallet.test.mjs": 2,
    "route-recovery-table.test.mjs": 68,
    "saved-agreement-text.test.mjs": 16,
    "saved-listing-text.test.mjs": 5,
    "seller-delivery-line.test.mjs": 30,
    "seller-agent-contracts.test.mjs": 0.9,
    "seller-approval-before-pass.test.mjs": 5.7,
    "seller-approval-job-caller.test.mjs": 8.3,
    "seller-bootstrap-authority.test.mjs": 3.8,
    "seller-bundle-reask.test.mjs": 2,
    "seller-client-deadline.test.mjs": 0.5,
    "seller-commitment-pointer.test.mjs": 13.1,
    "seller-commitment-replay.test.mjs": 1,
    "seller-commitment-restart.test.mjs": 1,
    "seller-commitment-resume.test.mjs": 240,
    "seller-composition.test.mjs": 2.2,
    "seller-create-pass.test.mjs": 2.8,
    "seller-delegated-command.test.mjs": 26,
    "seller-delegated-context.test.mjs": 32,
    "seller-delegated-effects.test.mjs": 30,
    "seller-delegated-final-refusal.test.mjs": 50,
    "seller-delegated-keys.test.mjs": 1.9,
    "seller-delegated-paid-world.test.mjs": 22,
    "seller-delegated-paid.test.mjs": 31,
    "seller-delegated-payment-resume.test.mjs": 266,
    "seller-delegated-pointer.test.mjs": 14,
    "seller-delegated-signature-commitment.test.mjs": 13,
    "seller-delegated-replay.test.mjs": 20,
    "seller-deliverable-pointer.test.mjs": 44,
    "seller-delivery-evidence-retry.test.mjs": 53,
    "seller-delivery-filing.test.mjs": 2.5,
    "seller-durable-signatures.test.mjs": 2.5,
    "seller-effect-paths.test.mjs": 247,
    "seller-explicit-resume.test.mjs": 4.7,
    "seller-fee-defaults.test.mjs": 0.5,
    "seller-issuance.test.mjs": 1.1,
    "seller-key-delegated-refusal.test.mjs": 31,
    "seller-key-diagnostics.test.mjs": 1.6,
    "seller-key-revoked-binding.test.mjs": 81,
    "seller-key-roles.test.mjs": 0.6,
    "seller-key-session-answer.test.mjs": 0.5,
    "seller-key.test.mjs": 1.1,
    "seller-kill-boundaries.test.mjs": 52,
    "seller-lifecycle-gates.test.mjs": 44.3,
    "seller-listing-resume.test.mjs": 60,
    "seller-lost-writes.test.mjs": 116,
    "seller-name-reads.test.mjs": 8.5,
    "seller-paid-continuation.test.mjs": 168,
    "seller-paid-delivery-stop.test.mjs": 17,
    "seller-open-payments.test.mjs": 1026,
    "seller-payment-evidence-authority.test.mjs": 36.7,
    "seller-payment-evidence-final-checks.test.mjs": 101,
    "seller-payment-evidence-host.test.mjs": 52,
    "seller-payment-evidence-live-selection.test.mjs": 3.5,
    "seller-payment-dispatch.test.mjs": 0.5,
    "seller-payment-expiry.test.mjs": 293,
    "seller-payment-late-send.test.mjs": 10,
    "seller-payment-observation-callback.test.mjs": 13.1,
    "seller-payment-pending.test.mjs": 16,
    "seller-payment-resume.test.mjs": 4,
    "seller-payment-retry.test.mjs": 13.6,
    "seller-payments-to-check.test.mjs": 20,
    "seller-policy-delivery-evidence.test.mjs": 0.5,
    "seller-progress-resume.test.mjs": 30,
    "seller-publish-caller-checks.test.mjs": 100,
    "seller-publish-checks.test.mjs": 8.1,
    "seller-publish-crash.test.mjs": 5.2,
    "seller-publish-entry.test.mjs": 4.3,
    "seller-prepared-delivery.test.mjs": 32,
    "seller-publish-lanes.test.mjs": 120,
    "seller-publish-paths.test.mjs": 7.6,
    "seller-publish-trace.test.mjs": 0.8,
    "seller-raw-json.test.mjs": 35,
    "seller-readonly-answers.test.mjs": 3.4,
    "seller-request-places.test.mjs": 8,
    "seller-resume-hint.test.mjs": 4.1,
    "seller-resume-proof-durability.test.mjs": 44.2,
    "seller-resume-retry.test.mjs": 6.5,
    "seller-resume-rows.test.mjs": 4,
    "seller-session-host-ownership.test.mjs": 8.1,
    "seller-session-key-secrecy.test.mjs": 2.7,
    "seller-settlement-profile.test.mjs": 42.6,
    "seller-state-lock.test.mjs": 1,
    "seller-state-stale-locks.test.mjs": 3.6,
    "seller-stop-resume-payments.test.mjs": 41,
    "seller-substrate-profile.test.mjs": 0.6,
    "seller-suspension-recovery.test.mjs": 0.6,
    "seller-suspension-resume.test.mjs": 290,
    "seller-two-orders.test.mjs": 36.2, // 199.1 s locally, scaled by the seller timing ratio above.
    "seller-vet-resume.test.mjs": 104,
    "seller-vet-signatures.test.mjs": 1,
    "seller-wallet-session.test.mjs": 3.4,
    "seller-wire-client-auth.test.mjs": 3.8,
    "session-answer-completion.test.mjs": 23,
    "session-challenge-restore.test.mjs": 9.1,
    "settlement-collisions.test.mjs": 12.9,
    "signature-domain.test.mjs": 0.9,
    "seller-agent-signature-domain.test.mjs": 3,
    "signature-form.test.mjs": 7,
    "signed-judge.test.mjs": 5,
    "signed-listing.test.mjs": 0.6,
    "signing-gate-bind.test.mjs": 0.9,
    "slot-retirement.test.mjs": 1.8,
    "sr2-fixture-evidence-marking.test.mjs": 0.6,
    "sr2-foreign-readback-budget.test.mjs": 0.9,
    "sr2-owner-first-lookup.test.mjs": 0.9,
    "sr2-live-binding.test.mjs": 1,
    "sr2-live-identity.test.mjs": 0.9,
    "sr2-program-name-entrypoints.test.mjs": 0.5,
    "sr2-program-name.test.mjs": 0.5,
    "sr2-readback.test.mjs": 0.7,
    "sr2-receipt-verification.test.mjs": 1.1,
    "sweep-report-problem.test.mjs": 3,
    "terminal-approval.test.mjs": 22.4,
    "terminal-session-payment.test.mjs": 11.3,
    "testnet-admission-binder.test.mjs": 0.5,
    "tp1-authority.test.mjs": 0.8,
    "transaction-signature.test.mjs": 0.9,
    "transport-readback.test.mjs": 8.7,
    "transport-reconciliation.test.mjs": 19.9,
    "transport-session-restore.test.mjs": 1.5,
    "unpaid-assignment-records.test.mjs": 3,
    "unpaid-assignment.test.mjs": 166,
    "unpaid-commitment.test.mjs": 876,
    "unpaid-history.test.mjs": 6,
    "unpaid-line-retirement.test.mjs": 8,
    "unpaid-recovery-rows.test.mjs": 2.5,
    "verified-payment-review.test.mjs": 19.1,
    "unsigned-commitment-save.test.mjs": 3.5,
    "unsigned-vet.test.mjs": 0.5,
    "vet-anchor-retry.test.mjs": 2.3,
    "vet-challenge-retry.test.mjs": 11.3,
    "vet-checkpoints.test.mjs": 0.9,
    "vet-cleanup-read.test.mjs": 8.0,
    "vet-evidence-resolvers.test.mjs": 2.9,
    "vet-issuance-retry.test.mjs": 1.3,
    "vet-late-sign-recheck.test.mjs": 0.7,
    "vet-legacy-lifecycle.test.mjs": 1.2,
    "vet-lifecycle.test.mjs": 3.5,
    "vet-orchestrator-anchor.test.mjs": 2.4,
    "vet-orchestrator-consumers.test.mjs": 17,
    "vet-orchestrator-producer.test.mjs": 18,
    "vet-orchestrator-retained-mode.test.mjs": 6.5,
    "vet-orchestrator-route.test.mjs": 1.3,
    "vet-presence.test.mjs": 1.8,
    "vet-price-terms.test.mjs": 0.7,
    "vet-production.test.mjs": 4.1,
    "vet-refusal-restart.test.mjs": 15,
    "vet-resume.test.mjs": 0.7,
    "vet-run-recovery.test.mjs": 1.7,
    "vet-way-back.test.mjs": 1.3,
    "vet-write-inclusion-readback.test.mjs": 1.6,
    "vetted-proposal.test.mjs": 6.8,
    "wallet-journal-room-commands.test.mjs": 5.5,
    "wallet-journal-room-host.test.mjs": 52,
    "wallet-journal-room.test.mjs": 102,
    "wallet-lane-hold.test.mjs": 0.5,
    "wallet-recovery-docs.test.mjs": 0.9,
    "wire-commitment-recovery.test.mjs": 4.8,
    "wire-discovery-and-reads.test.mjs": 5.6,
    "wire-effect-crash-points.test.mjs": 7.8,
    "wire-effect-restart.test.mjs": 73.6,
    "wire-effect-routes.test.mjs": 61.5,
    "wire-first-proposal.test.mjs": 3,
    "wire-lapsed-attempts.test.mjs": 3.6,
    "wire-proposal-recovery.test.mjs": 2.9,
    "wire-proposal-session-fence.test.mjs": 8.4,
    "wire-request-refusals.test.mjs": 3.5,
    "wire-signed-routes.test.mjs": 32.4,
    "withheld-vet-ledger.test.mjs": 30,
    "withheld-vet.test.mjs": 6,
    "write-ceiling-agreement.test.mjs": 1.2,
    "write-exclusion-window.test.mjs": 2.1,
    "seller-share-inputs.test.mjs": 4,
    // Files both lines timed carry the larger of the two weights.
    "ordinary-seller-format.test.mjs": 2.5,
    // One local run, rounded up: one case asks a failing first question again until its real 240 seconds are over.
    // The first weight is one local run; the other two are estimates from ordinary-order-as-before.test.mjs.
    // One local run each.
  },
  // Node 22, slow hosted run. Match top-level TAP names to files in the glob's
  // order. Count from TAP start or the previous file's last "ok" to this file's last "ok", including startup.
  "kit-client": {
    "commitment-send.test.mjs": 4,
    "testnet-buy-context.test.mjs": 2,
    // Estimate: two of its five cases took 100 s when the timing stopped.
    "testnet-buy-paid-stop.test.mjs": 2,
    "testnet-buy-readiness.test.mjs": 2,
    "acceptance-observer.test.mjs": 2,
    "block-clock.test.mjs": 89,
    "buyer-begin-gates.test.mjs": 11,
    "buyer-peer-wait.test.mjs": 7,
    "buyer-record-create.test.mjs": 7,
    "buyer-saved-verdict.test.mjs": 42,
    "buyer-step-admission.test.mjs": 18,
    "buyer-step-binding.test.mjs": 7,
    "buyer-step-context.test.mjs": 11,
    "buyer-step-copies.test.mjs": 18,
    "buyer-step-evidence.test.mjs": 11,
    "buyer-step-gates.test.mjs": 18,
    "buyer-step-identity.test.mjs": 7,
    "buyer-step-local.test.mjs": 11,
    "buyer-step-payment.test.mjs": 4,
    "buyer-step-presentation-busy.test.mjs": 14,
    "buyer-step-presentation-skew.test.mjs": 21,
    "buyer-step-records.test.mjs": 11,
    "buyer-step-recovery.test.mjs": 39,
    "buyer-step-refresh.test.mjs": 7,
    "buyer-step-seller-presentation.test.mjs": 28,
    "buyer-step-service.test.mjs": 4,
    "buyer-step-signature.test.mjs": 11,
    "buyer-step-stop.test.mjs": 4,
    "buyer-wire.test.mjs": 14,
    "classification.test.mjs": 1,
    "completed-purchase-record.test.mjs": 70,
    "completed-purchase-recovery.test.mjs": 357,
    "delegated-seller-start.test.mjs": 7,
    "directed-vet-checks.test.mjs": 110,
    "directed-vet-course.test.mjs": 40,
    "directed-vet-evidence.test.mjs": 20,
    "directed-vet-recovery.test.mjs": 35,
    "directed-vet-root.test.mjs": 5,
    "directed-vet-write.test.mjs": 30,
    "display-start.test.mjs": 11,
    "disposition-ledger.test.mjs": 3,
    "disposition-progress.test.mjs": 3,
    "domains.test.mjs": 3,
    "index.test.mjs": 1,
    "installed-delegated-purchase.test.mjs": 71,
    "late-commitment-acceptance.test.mjs": 83,
    "late-signatures-restart.test.mjs": 90,
    "late-signatures.test.mjs": 150,
    "nonce.test.mjs": 2,
    "off-state-two-sided.test.mjs": 3,
    "off-state.test.mjs": 6,
    "paid-delivery-resend.test.mjs": 70,
    "payment-result-boundary.test.mjs": 5,
    "payment-signing-time.test.mjs": 349,
    "preagreement.test.mjs": 4,
    "prepayment-text.test.mjs": 10,
    "proven-chain.test.mjs": 54,
    "purchase-record.test.mjs": 4,
    "purchase-recovery.test.mjs": 19,
    "purchase-signature-domain.test.mjs": 119,
    "purchase-world.test.mjs": 92,
    "purchase.test.mjs": 155,
    "release-door.test.mjs": 45,
    "restart-approval-scope.test.mjs": 96,
    "restart-approved-values.test.mjs": 43,
    "restart-before-payment.test.mjs": 341,
    "restart-host-after-end.test.mjs": 70,
    "restart-host-after-payment.test.mjs": 44,
    "restart-host-before-payment.test.mjs": 52,
    "restart-released-purchase.test.mjs": 58,
    "retained-delivery-access.test.mjs": 70,
    "seller-bundle.test.mjs": 2,
    "seller-disposition.test.mjs": 192,
    "seller-lock-fence.test.mjs": 119,
    "seller-producers.test.mjs": 84,
    "stored-request.test.mjs": 1,
    "stored-result-retry.test.mjs": 5,
    "testnet-buy-buyer.test.mjs": 5,
    // Cancel, guard, orders, proof, recovery and transfer use estimates based on a later
    // complete hosted run and a local run. The guard weight includes extra time for CI.
    "testnet-buy-cancel.test.mjs": 10,
    "testnet-buy-cli.test.mjs": 2,
    "testnet-buy-command.test.mjs": 13,
    "testnet-buy-guard.test.mjs": 40,
    "testnet-buy-guards.test.mjs": 1,
    "testnet-buy-network-profile.test.mjs": 5,
    // The run was cancelled here. Estimates until a complete run is available: allow 22 s per
    // purchase (block-clock), 72 s for the installed seller (installed-delegated-purchase),
    // and the usual 30 s for other files.
    "testnet-buy-network-purchase.test.mjs": 286,
    "testnet-buy-orders.test.mjs": 30,
    "testnet-buy-paid-cli.test.mjs": 30,
    "testnet-buy-paid-run.test.mjs": 154,
    "testnet-buy-paid-wallet.test.mjs": 30,
    "testnet-buy-passive.test.mjs": 30,
    "testnet-buy-proof.test.mjs": 15,
    "testnet-buy-recovery.test.mjs": 10,
    "testnet-buy-resume.test.mjs": 1,
    // An estimate until a complete run is available: 18 s on our own server.
    "testnet-buy-rig-launcher.test.mjs": 20,
    "testnet-buy-run.test.mjs": 30,
    "testnet-buy-selection.test.mjs": 30,
    // Five purchase starts in four cases, estimated until a complete CI run.
    "testnet-buy-seller-orders.test.mjs": 350,
    "testnet-buy-seller-world.test.mjs": 44,
    "testnet-buy-seller.test.mjs": 72,
    "testnet-buy-transfer.test.mjs": 20,
    // An estimate until a complete run is available: 17 purchases, some of them started twice.
    "testnet-buy-world-resume.test.mjs": 120,
    // An estimate: 52 before, plus the two waits for an unanswered first question measured in one local run.
    "vet-rows-deadline.test.mjs": 7,
    "vet-rows-endings.test.mjs": 35,
    "vet-signer.test.mjs": 30,
    "buyer-step-job-deadline.test.mjs": 8,
    "directed-vet-closing.test.mjs": 15,
    "directed-vet-endings.test.mjs": 15,
    "mutual-approval-count.test.mjs": 8,
    "presentation-order-scope.test.mjs": 8,
    // Each file timed once on a shared server with node 22, two files at a time, rounded up to whole seconds.
  },
  client: {
    "test/agreement-create-withdrawn.test.mjs": 57,
    "test/agreement-host-hold.test.mjs": 4,
    "test/broadcast-answer-resend.test.mjs": 3,
    "test/buyer-funds-read.test.mjs": 1,
    "test/buyer-owner-plan.test.mjs": 4,
    "test/committed-inclusion-readback.test.mjs": 8,
    "test/delegated-command-reask.test.mjs": 1,
    "test/delegated-final-refusal.test.mjs": 75,
    "test/give-back-lease.test.mjs": 3,
    "test/held-paid-text.test.mjs": 46,
    "test/ingress-browser.test.mjs": 4,
    "test/ingress-directory.test.mjs": 3,
    "test/issuance-handoff.test.mjs": 40,
    "test/issued-payment-observation.test.mjs": 1,
    "test/join-holds-and-settlement.test.mjs": 9,
    "test/kept-payment-readback.test.mjs": 1,
    "test/late-and-failed-reads.test.mjs": 150,
    "test/late-payment-recovery.test.mjs": 53,
    "test/lease-waits.test.mjs": 1,
    "test/native-resend-spacing.test.mjs": 95,
    "test/node-wallet-network-profile.test.mjs": 4,
    "test/observed-create-reread.test.mjs": 3,
    "test/observed-native-closing.test.mjs": 1,
    "test/open-paid-orders.test.mjs": 71,
    "test/other-key-payments.test.mjs": 4,
    "test/paid-receipt-clock.test.mjs": 27,
    "test/passive-anchor-reader.test.mjs": 14,
    "test/proposal-wait.test.mjs": 14,
    "test/protocol-service-layer.test.mjs": 1,
    "test/purchase-admission-call.test.mjs": 2,
    "test/purchase-issuance.test.mjs": 17,
    "test/purchase-node-answers.test.mjs": 13,
    "test/purchase-nonce-race.test.mjs": 3,
    "test/purchase-rail.test.mjs": 2,
    "test/purchase-used-numbers.test.mjs": 10,
    "test/purchase-wallet-bridge-input.test.mjs": 1,
    "test/qualification-driver-approval.test.mjs": 2,
    "test/reference-block-readback.test.mjs": 11,
    "test/reference-block-window.test.mjs": 1,
    "test/retained-body.test.mjs": 2,
    "test/seller-answer-text.test.mjs": 2,
    "test/sqlite-statement-empty-text.test.mjs": 2,
    "test/taken-agreement-history.test.mjs": 2,
    "test/unconfirmed-payment.test.mjs": 4,
    "test/unknown-transaction-status.test.mjs": 2,
    "test/unreadable-transfer-amount.test.mjs": 2,
    "test/wallet-payment-readback.test.mjs": 3,
    "test/wallet-release-after-proof.test.mjs": 42,
    "test/accepted-payment-missing-answer.test.mjs": 9,
    "test/agreement-create-closed-unused.test.mjs": 35,
    "test/agreement-create-delivery-retry.test.mjs": 5,
    "test/agreement-create-late-receipt.test.mjs": 34,
    "test/late-payment-retry.test.mjs": 39,
    "test/late-payment-review.test.mjs": 36,
    "test/native-answer-row-pair.test.mjs": 2,
    "test/older-observed-create.test.mjs": 3,
    "test/paid-create-deadline.test.mjs": 70,
    "test/paid-effect-pass.test.mjs": 9,
    "test/paid-signing-reads.test.mjs": 6,
    "test/payment-pair-writes.test.mjs": 1,
    "test/accepted-broadcast-two-sided.test.mjs": 28,
    "test/age-setting-store.test.mjs": 4,
    "test/cancel-confirm-order.test.mjs": 32.2,
    "test/paid-create-retirement.test.mjs": 5.8,
    "test/agreement-create-delivery.test.mjs": 30,
    "test/agreement-create-failure.test.mjs": 30,
    "test/agreement-create-hook.test.mjs": 30,
    "test/agreement-create-prepared-retired.test.mjs": 30,
    "test/agreement-create-release.test.mjs": 30,
    "test/completed-public-purchase-replies.test.mjs": 30,
    "test/confirmed-own-create.test.mjs": 15,
    "test/failed-payment-number.test.mjs": 30,
    "test/overtaken-purchase.test.mjs": 30,
    "test/own-list-store.test.mjs": 3,
    "test/paid-create-nonce.test.mjs": 30,
    "test/confirmed-payment-recovery.test.mjs": 25.5,
    "test/payment-broadcast-window.test.mjs": 30,
    "test/row-16.test.mjs": 10,
    "test/payment-guard-proof.test.mjs": 30,
    "test/payment-key-session.test.mjs": 30,
    "test/payment-key.test.mjs": 30,
    "test/payment-other-transaction-at-number.test.mjs": 30,
    "test/purchase-store-failure.test.mjs": 30,
    "scripts/check-imports.test.mjs": 1,
    "scripts/test-layout.test.mjs": 1,
    "test/accepted-broadcast.test.mjs": 48,
    "test/agreement-context-readback.test.mjs": 1,
    "test/agreement-context-resolver.test.mjs": 1,
    "test/agreement-context-wired.test.mjs": 12,
    "test/agreement-profile-update.test.mjs": 140,
    "test/agreement-required.test.mjs": 2,
    "test/anchor-write.test.mjs": 3,
    "test/authority-reader-two-sided.test.mjs": 1,
    "test/authority-reader.test.mjs": 1,
    "test/bound-terms-mismatch.test.mjs": 1,
    "test/bounded-json-causes.test.mjs": 1,
    "test/bridge-os-denomination.test.mjs": 15,
    "test/buyer-chain-indeterminate.test.mjs": 1,
    "test/buyer-directed-vet.test.mjs": 75,
    "test/buyer-enrollment.test.mjs": 1,
    "test/buyer-host-approval.test.mjs": 13,
    "test/buyer-host-inputs.test.mjs": 1,
    "test/buyer-journal-tie.test.mjs": 1,
    "test/buyer-presentation-close.test.mjs": 5,
    "test/buyer-presentation.test.mjs": 42,
    "test/buyer-protocol-inputs.test.mjs": 3,
    "test/buyer-reply-restart.test.mjs": 9,
    "test/buyer-vet-composition.test.mjs": 1,
    "test/cancel-payment-snapshot.test.mjs": 1,
    "test/cancelled-payment-refused.test.mjs": 3.5,
    "test/chain-nonce-slot.test.mjs": 1,
    "test/checked-operation-history.test.mjs": 32,
    "test/commitment-anchor-reask-wire.test.mjs": 20,
    "test/commitment-anchor-reask.test.mjs": 40,
    "test/commitment-answer-reask-wire.test.mjs": 30,
    "test/commitment-answer-reask.test.mjs": 40,
    "test/commitment-contradiction-classifier.test.mjs": 1,
    "test/commitment-receipt-reader.test.mjs": 1,
    "test/committed-inclusion-readback-two-sided.test.mjs": 1,
    "test/completed-public-purchase-commitment.test.mjs": 89,
    "test/completed-public-purchase-guards.test.mjs": 265,
    "test/completed-public-purchase-sessions.test.mjs": 23,
    "test/completed-public-purchase.test.mjs": 378,
    "test/completed-purchase-node.test.mjs": 1,
    "test/completion-readiness-two-sided.test.mjs": 2,
    "test/completion-readiness.test.mjs": 4,
    "test/completion-receipt-profile.test.mjs": 1,
    "test/composed-purchase-recovery.test.mjs": 589,
    "test/composed-store-reopen-two-sided.test.mjs": 1,
    "test/composed-store-reopen.test.mjs": 1,
    "test/config-dem-amount-encoding.test.mjs": 1,
    "test/config-nonce-slot-proof.test.mjs": 1,
    "test/create-storage-reserve.test.mjs": 31,
    "test/d11-deadline-watch.test.mjs": 1,
    "test/d11-import-boundary-two-sided.test.mjs": 1,
    "test/d11-import-boundary.test.mjs": 1,
    "test/d11-purchase-actions.test.mjs": 1,
    "test/d11-seam-parameters.test.mjs": 1,
    "test/delegated-approval-guard.test.mjs": 21,
    "test/delegated-approval-reader.test.mjs": 4,
    "test/delivery-access-model.test.mjs": 1,
    "test/delivery-evidence-gate-two-sided.test.mjs": 4,
    "test/delivery-evidence-gate.test.mjs": 1,
    "test/dem-context-route-caller.test.mjs": 22,
    "test/diagnostic-bounds.test.mjs": 6,
    "test/diagnostic-projection.test.mjs": 2,
    "test/diagnostic-reader.test.mjs": 1,
    "test/diagnostic-store-regressions.test.mjs": 1,
    "test/directory-byte-budget.test.mjs": 1,
    "test/directory-contract.test.mjs": 1,
    "test/durable-journal-owned-append.test.mjs": 1,
    "test/durable-journal-recovery.test.mjs": 3,
    "test/durable-journal-rejections.test.mjs": 1,
    "test/durable-journal-usage.test.mjs": 1,
    "test/effect-boundary-barriers.test.mjs": 1,
    "test/effect-boundary-operation.test.mjs": 1,
    "test/effect-boundary-stages.test.mjs": 1,
    "test/effect-boundary.test.mjs": 1,
    "test/effect-history.test.mjs": 7,
    "test/embedded-wallet-kill-span.test.mjs": 1,
    "test/endpoint-proof.test.mjs": 3,
    "test/engine-floor-portability.test.mjs": 1,
    "test/failed-storage-write-readback.test.mjs": 1,
    "test/fee-ceiling.test.mjs": 22,
    "test/fetch-abort-settle.test.mjs": 1,
    "test/first-report-after-end.test.mjs": 60,
    "test/fixture-receipt-read-profile.test.mjs": 12,
    "test/host-adapters-composition.test.mjs": 1,
    "test/host-local-account.test.mjs": 1,
    "test/host-observations-two-sided.test.mjs": 6,
    "test/host-observations.test.mjs": 29,
    "test/host-purchase-challenges.test.mjs": 1,
    "test/host-purchase-ops.test.mjs": 1,
    "test/host-stop-wire.test.mjs": 7,
    "test/host-stop.test.mjs": 1,
    "test/immutable-readbacks.test.mjs": 1,
    "test/ingress-admission.test.mjs": 1,
    "test/installed-purchase-flow.test.mjs": 69,
    "test/intent-canonical-depth.test.mjs": 1,
    "test/job-id-uniqueness.test.mjs": 1,
    "test/joined-context-command.test.mjs": 2,
    "test/keyless-agreement-transport.test.mjs": 1,
    "test/keyless-effect-sources.test.mjs": 1,
    "test/keyless-evidence-source.test.mjs": 2,
    "test/keyless-purchase-source.test.mjs": 3,
    "test/keyless-signed-relay-two-sided.test.mjs": 1,
    "test/keyless-signed-relay.test.mjs": 3,
    "test/keystore-file-utf8.test.mjs": 1,
    "test/keystore-wallet-session.test.mjs": 4,
    "test/late-payment-answer.test.mjs": 78,
    "test/late-payment-report.test.mjs": 94,
    "test/listing-draft-shape.test.mjs": 1,
    "test/listing-eligibility-reader.test.mjs": 1,
    "test/listing-session-nonce.test.mjs": 1,
    "test/native-acknowledged-confirmation.test.mjs": 1,
    "test/native-adapter-auth.test.mjs": 1,
    "test/native-broadcast-answer-split-record-cuts.test.mjs": 1,
    "test/native-broadcast-once-two-sided.test.mjs": 1,
    "test/native-broadcast-once.test.mjs": 1,
    "test/native-broadcast-split-record-cuts.test.mjs": 1,
    "test/native-commitment-capability.test.mjs": 1,
    "test/native-confirmation-persistence-cuts.test.mjs": 1,
    "test/native-confirmed-before-broadcast-cut.test.mjs": 1,
    "test/native-confirmed-debit.test.mjs": 1,
    "test/native-create-reopen-window.test.mjs": 2,
    "test/native-create-timing.test.mjs": 1,
    "test/native-effect-paths.test.mjs": 12,
    "test/native-fee-ceiling-view.test.mjs": 1,
    "test/native-lock-order.test.mjs": 2,
    "test/native-node-fee-view.test.mjs": 1,
    "test/native-payment-evidence-shape.test.mjs": 1,
    "test/native-payment-lane-read.test.mjs": 3,
    "test/native-payment-pair-dispatch.test.mjs": 3,
    "test/native-recovery-fee-ceiling.test.mjs": 1,
    "test/native-recovery-reservation-crash-cuts.test.mjs": 1,
    "test/native-repeated-confirmation.test.mjs": 1,
    "test/native-send-row-pair.test.mjs": 2,
    "test/native-shared-connection.test.mjs": 8,
    "test/native-signature-domain-recheck.test.mjs": 1,
    "test/native-signature-domain.test.mjs": 1,
    "test/native-stage-help.test.mjs": 1,
    "test/native-supersession-unavailable.test.mjs": 1,
    "test/native-unsent-release.test.mjs": 2,
    "test/native-used-number-proof.test.mjs": 1,
    "test/native-used-number-signature.test.mjs": 5,
    "test/native-withheld-broadcast-retry.test.mjs": 1,
    "test/native-withheld-reopen.test.mjs": 4,
    "test/negotiate-phase-after-readback.test.mjs": 1,
    "test/negotiation-buyer-rules.test.mjs": 2.5,
    "test/network-binding.test.mjs": 1,
    "test/new-purchase-text.test.mjs": 3,
    "test/new-text.test.mjs": 5,
    "test/node-demos-loading.test.mjs": 8,
    "test/node-endpoint.test.mjs": 1,
    "test/node-payment-evidence-adapter.test.mjs": 17,
    "test/node-signer-reservation.test.mjs": 3,
    "test/node-signer-retirement.test.mjs": 1,
    "test/node-wallet-authority-token.test.mjs": 1,
    "test/node-wallet-demosdk.test.mjs": 1,
    "test/node-wallet-effect-gate.test.mjs": 7,
    "test/node-signing-inputs-signature-domain.test.mjs": 2,
    "test/node-wallet-final-content.test.mjs": 2,
    "test/node-wallet-fresh-child-two-sided.test.mjs": 2,
    "test/node-wallet-fresh-child.test.mjs": 2,
    "test/node-wallet-lanes-two-sided.test.mjs": 2,
    "test/node-wallet-lanes.test.mjs": 4,
    "test/node-wallet-observer.test.mjs": 1,
    "test/node-wallet-packed.test.mjs": 79,
    "test/node-wallet-paid-approval.test.mjs": 8,
    "test/node-wallet-pay-time.test.mjs": 3,
    "test/node-wallet-real-block-layout.test.mjs": 3,
    "test/node-wallet-rpc-bounds.test.mjs": 4,
    "test/node-wallet-rpc-clock.test.mjs": 1,
    "test/node-wallet-seller-parts.test.mjs": 2,
    "test/node-wallet-session.test.mjs": 2,
    "test/node-wallet-signing-checks.test.mjs": 10,
    "test/node-wallet-source-reads.test.mjs": 1,
    "test/old-domain-sources.test.mjs": 1,
    "test/operator-approval-request-bytes.test.mjs": 1,
    "test/ordinary-payment-lease.test.mjs": 1,
    "test/ordinary-signed-reopen.test.mjs": 3,
    "test/ordinary-wallet-create.test.mjs": 1,
    "test/ordinary-wallet-dispatch.test.mjs": 2,
    "test/ordinary-wallet-reopen.test.mjs": 1,
    "test/os-denomination-required.test.mjs": 35,
    "test/own-programs-read.test.mjs": 3,
    "test/paid-order-text.test.mjs": 317,
    "test/paid-profile-journal.test.mjs": 2,
    "test/paid-purchase-reask-answers.test.mjs": 262,
    "test/paid-purchase-reask.test.mjs": 144,
    "test/paid-receipt-real-blocks.test.mjs": 105,
    "test/paid-receipt-recovery.test.mjs": 300,
    "test/request-chain-check.test.mjs": 30,
    "test/own-record-never-run.test.mjs": 3,
    "test/own-side-readback.test.mjs": 4,
    "test/package-contents-two-sided.test.mjs": 15,
    "test/package-contents.test.mjs": 268,
    "test/packed-consumer.test.mjs": 230,
    "test/packed-imports.test.mjs": 6,
    "test/packed-private-imports.test.mjs": 3,
    "test/packed-sr2-receipts.test.mjs": 30,
    "test/paid-access.test.mjs": 213,
    "test/pass-context.test.mjs": 1,
    "test/passive-evidence-recorder.test.mjs": 2,
    "test/passive-observation.test.mjs": 1,
    "test/passive-stage-verifier.test.mjs": 30,
    "test/payment-evidence-approval-ahead.test.mjs": 3,
    "test/payment-evidence-never-executed.test.mjs": 5,
    "test/payment-readback-refusals.test.mjs": 13.6,
    "test/payment-report-revision.test.mjs": 2,
    "test/portal-capability-two-sided.test.mjs": 1,
    "test/portal-capability.test.mjs": 2,
    "test/price-bound.test.mjs": 1,
    "test/proposal-result-gate.test.mjs": 22,
    "test/public-admission.test.mjs": 1,
    "test/public-api-inventory.test.mjs": 31,
    "test/public-api.test.mjs": 73,
    "test/public-composition.test.mjs": 1,
    "test/public-demos-reader-construction.test.mjs": 1,
    "test/public-demos-reader-consumers.test.mjs": 1,
    "test/public-demos-reader-errors.test.mjs": 1,
    "test/public-demos-reader-first-read.test.mjs": 1,
    "test/public-demos-reader-purchase-observation.test.mjs": 1,
    "test/public-demos-reader-surface.test.mjs": 1,
    "test/public-guidance.test.mjs": 64,
    "test/public-identity-bundle.test.mjs": 34,
    "test/public-readback.test.mjs": 1,
    "test/purchase-admission-switch.test.mjs": 31,
    "test/purchase-checks-factory.test.mjs": 3,
    "test/purchase-checks-recovery.test.mjs": 1,
    "test/purchase-display-facts.test.mjs": 3,
    "test/purchase-display.test.mjs": 42,
    "test/purchase-executed-only.test.mjs": 2,
    "test/purchase-expiry-clocks.test.mjs": 1,
    "test/purchase-expiry-proof.test.mjs": 4,
    "test/purchase-integrity.composed-store.test.mjs": 1,
    "test/purchase-integrity.test.mjs": 1,
    "test/purchase-local-expiry.test.mjs": 4,
    "test/purchase-ops-session-end.test.mjs": 1,
    "test/purchase-review-races.composed-store.test.mjs": 1,
    "test/purchase-review-races.test.mjs": 1,
    "test/purchase-state-schema.test.mjs": 1,
    "test/purchase-terms-and-chain-binding.test.mjs": 9.4,
    "test/purchase-tx-admission.test.mjs": 3,
    "test/purchase-tx-boundary.test.mjs": 1,
    "test/purchase-tx-nesting.test.mjs": 1,
    "test/purchase-tx-result-options.test.mjs": 1,
    "test/purchase-tx-results.test.mjs": 1,
    "test/purchase-wallet-bridge.test.mjs": 329,
    "test/read-only-listing-graph.test.mjs": 60,
    "test/read-only-listing-packed.test.mjs": 32,
    "test/read-only-listing-pure.test.mjs": 1,
    "test/read-only-listing-verifier.test.mjs": 7,
    "test/read-only-verifier-rpc-url.test.mjs": 1,
    "test/readback-review-decisions.composed-store.test.mjs": 2,
    "test/readback-review-decisions.floor.test.mjs": 2,
    "test/readback-review-decisions.test.mjs": 2,
    "test/readme-contract.test.mjs": 3,
    "test/record-signing-bytes.test.mjs": 2,
    "test/reference-block-readback-two-sided.test.mjs": 1,
    "test/refused-claims.test.mjs": 1,
    "test/refused-lane-recheck.test.mjs": 3,
    "test/refused-lane.test.mjs": 5,
    "test/refused-local-source.test.mjs": 4,
    "test/refused-payment-proof.test.mjs": 1,
    "test/refused-unreadable.test.mjs": 5,
    "test/relay-authorization.test.mjs": 1,
    "test/reopen-confirmed-copy.test.mjs": 1,
    "test/reopen-grant.test.mjs": 1,
    "test/reopen-two-sided-artifacts.test.mjs": 3,
    "test/reopen-two-sided-collision.test.mjs": 3,
    "test/reopen-two-sided-eligibility.test.mjs": 4,
    "test/reopen-two-sided-fees.test.mjs": 3,
    "test/reopen-two-sided-grant.test.mjs": 3,
    "test/reopen-two-sided-lane.test.mjs": 3,
    "test/reopen-two-sided-observed.test.mjs": 4,
    "test/reopen-two-sided-owned.test.mjs": 1,
    "test/reopen-two-sided-pair.test.mjs": 3,
    "test/replayed-command-reask-limits.test.mjs": 94,
    "test/replayed-command-reask.test.mjs": 30,
    "test/retained-agreement-settle.test.mjs": 30,
    "test/rpc-byte-budget.test.mjs": 1,
    "test/rpc-endpoint.test.mjs": 1,
    "test/runtime-floor.test.mjs": 1,
    "test/saved-agreement-text.test.mjs": 8,
    "test/saved-seller-refusals.test.mjs": 12,
    "test/sdk-provider-helper-parity.test.mjs": 1,
    "test/seller-authority-timeout.test.mjs": 91,
    "test/seller-https-client.test.mjs": 4,
    "test/seller-https-connector-two-sided.test.mjs": 1,
    "test/seller-https-connector.test.mjs": 2,
    "test/seller-public-endpoint.test.mjs": 1,
    "test/seller-readback-gate.test.mjs": 41,
    "test/seller-receipt-native-host.test.mjs": 3,
    "test/seller-receipt-reservation.test.mjs": 10,
    "test/seller-replies.test.mjs": 4,
    "test/seller-response-classification.test.mjs": 5,
    "test/seller-retry-authentication.test.mjs": 1,
    "test/seller-retry-deadline.test.mjs": 1,
    "test/seller-session-command-handoff.test.mjs": 311,
    "test/seller-session-delegation-job-id.test.mjs": 1,
    "test/seller-session-exact-admission.test.mjs": 1,
    "test/seller-session-request-records.test.mjs": 57,
    "test/seller-session-restart.test.mjs": 3,
    "test/seller-session-resume.test.mjs": 570,
    "test/seller-signer-removal.test.mjs": 23,
    "test/seller-start-retry.test.mjs": 2,
    "test/seller-storage-boundaries.test.mjs": 6,
    "test/seller-stored-request.test.mjs": 34,
    "test/seller-suspension.test.mjs": 14,
    "test/seller-transport-key-validation.test.mjs": 1,
    "test/session-answer-proof.test.mjs": 1,
    "test/signature-effect-paths.test.mjs": 5,
    "test/client-seller-agent-signature-domain.test.mjs": 2,
    "test/create-dispatch-consistency.test.mjs": 1,
    "test/create-number-refusal.test.mjs": 1,
    "test/earlier-payment-create.test.mjs": 1,
    "test/interrupted-close-last-state.test.mjs": 5,
    "test/issuance-documentation.test.mjs": 1,
    "test/non-waiting-binding.test.mjs": 1,
    "test/payment-evidence-signature-domain.test.mjs": 4,
    "test/payment-replacement-checks.test.mjs": 1,
    "test/recheck-saved-outcome.test.mjs": 1,
    "test/retained-answer-signature-domain.test.mjs": 2,
    "test/retired-plan-take.test.mjs": 1,
    "test/signature-domain-agreement.test.mjs": 1,
    "test/signer-reservation-signature-domain.test.mjs": 1,
    "test/signature-form.test.mjs": 22,
    "test/signatures-claim-ref.test.mjs": 1,
    "test/signing-network-read.test.mjs": 1,
    "test/signing-status.test.mjs": 1,
    "test/signing-validity-guard.test.mjs": 1,
    "test/sole-signature-kind.test.mjs": 4,
    "test/source-read-leftover-lock.test.mjs": 3,
    "test/sqlite-floor-iterators.test.mjs": 1,
    "test/sqlite-iterator-own-methods.test.mjs": 1,
    "test/sqlite-iterator-own-next-refusal.test.mjs": 1,
    "test/sqlite-iterator-statement-lifetime.test.mjs": 1,
    "test/sqlite-lease-result-options.test.mjs": 1,
    "test/sqlite-purchase-journal.test.mjs": 1,
    "test/sqlite-purchase-result-options.test.mjs": 1,
    "test/sqlite-purchase-temp-admission.test.mjs": 1,
    "test/sqlite-statement-boundary-regressions.test.mjs": 1,
    "test/sqlite-statement-boundary.test.mjs": 1,
    "test/sqlite-statement-policy.test.mjs": 1,
    "test/sqlite-write-lease.test.mjs": 1,
    "test/sr2-adopt-signature-domain.test.mjs": 1,
    "test/sr2-owner-first-lookup.test.mjs": 5,
    "test/sr2-receipts.test.mjs": 1,
    "test/stabilised-genesis-binding.test.mjs": 1,
    "test/standalone-mismatch-keeps-hold.test.mjs": 2,
    "test/standalone-payment-end.test.mjs": 2,
    "test/started-payment-not-cancelled.test.mjs": 18.2,
    "test/stop-seam.test.mjs": 3,
    "test/storage-anchor-approved-debit.test.mjs": 1,
    "test/storage-read-nonobservation.test.mjs": 1,
    "test/storage-write-fate.test.mjs": 1,
    "test/storage-write-node-replies.test.mjs": 1,
    "test/storage-write-window.test.mjs": 1,
    "test/store-host-boundary.test.mjs": 1,
    "test/stored-listing-text.test.mjs": 3,
    "test/sweep-contracts.test.mjs": 1,
    "test/tp1-authority.test.mjs": 1,
    "test/tp1-node-recorded-reads.test.mjs": 2,
    "test/two-sided-composition.test.mjs": 60,
    "test/two-sided-expiry.test.mjs": 6,
    "test/undecided-answer-wait.test.mjs": 110,
    "test/unpaid-closing.test.mjs": 121,
    "test/unpaid-domains.test.mjs": 8,
    "test/unpaid-records.test.mjs": 12,
    "test/unreadable-payment-signature.test.mjs": 2,
    "test/unsent-write-number.test.mjs": 6,
    "test/used-number-proof-answers.test.mjs": 1,
    "test/used-transaction-number.test.mjs": 11.4,
    "test/validator-change-proof.test.mjs": 1,
    "test/verified-enrollment-reader-subpath.test.mjs": 1,
    "test/wallet-binding-payment-time.test.mjs": 1,
    "test/wallet-lane-view.test.mjs": 1,
    "test/wallet-nonce-lane.test.mjs": 7,
    "test/wallet-release-decision.test.mjs": 8,
    "test/wallet-release.test.mjs": 20,
    "test/wire-authentication.test.mjs": 1,
    "test/wire-bootstrap-context-time.test.mjs": 5,
    "test/wire-bootstrap-failure.test.mjs": 20,
    "test/wire-bootstrap.test.mjs": 10,
    "test/wire-continuation-evidence.test.mjs": 1,
    "test/wire-continuation.test.mjs": 28,
    "test/wire-delegation.test.mjs": 5,
    "test/wire-purchase-format.test.mjs": 1,
    "test/agreement-stored-walk.test.mjs": 1,
    "test/agreement-stored.test.mjs": 1,
    "test/buyer-presentation-close-cases.test.mjs": 5,
    "test/credential-list.test.mjs": 2,
    "test/pay-lease-order.test.mjs": 1,
    "test/purchase-card-facts.test.mjs": 2,
    "test/purchase-card-inputs.test.mjs": 2,
    "test/two-sided-bootstrap-time.test.mjs": 1,
    // Each file timed once on a shared server with node 22, two files at a time, rounded up to whole seconds.
    // Estimate: seven of its eight cases took 115 s when the timing stopped.
    // Estimate: 54 cases took 120 s when the timing stopped, and some were left.
    "test/row-145.test.mjs": 3,
    "test/seller-durable-state-errors.test.mjs": 1,
  },
  // Duration per file in the Vitest report of `npm test` in a node 22 build-test-main job (merge queue, 2026-12-02),
  // for files of at least one second; every other file gets DEFAULT_WEIGHTS.unit.
  unit: {
    "test/ingress/cross-consumer.test.ts": 25,
    "test/integration/purchase-acceptance.test.ts": 4.1,
    "test/agent/directedVet/recordCopies.test.ts": 32.2,
    "test/agent/directedVet/recordCopiesCourses.test.ts": 101.4,
    "test/agent/durableBuyerBundleFinalization.test.ts": 1.5,
    "test/agent/durableTerminalBundleFinalization.test.ts": 1.1,
    "test/agent/fencedSessionStoreFs.test.ts": 5.0,
    "test/agent/partyVet.test.ts": 2.6,
    "test/agent/runDurableFulfilment.test.ts": 14.7,
    "test/agent/runFulfilment.test.ts": 2.4,
    "test/agent/verifyBundle.test.ts": 3.9,
    "test/cli/doctor-bin.test.ts": 13.7,
    "test/client/nonce-slot-cancel.test.ts": 71.3,
    "test/e2e/normativePublicTwoAgent.e2e.test.ts": 25.8,
    "test/integration/funded-run-marker.test.ts": 1.0,
    "test/integration/node-evidence.test.ts": 35.4,
    "test/negotiate/durableFixedPriceExchange.test.ts": 1.7,
    "test/negotiate/durableRfqLifecycle.test.ts": 2.5,
    "test/negotiate/durableRfqLifecycleStoreFs.test.ts": 1.1,
    "test/negotiate/negotiationCounts.test.ts": 60.5,
    "test/rails/demos-rails-write-once.test.ts": 1.9,
    "test/rails/evmErc20.test.ts": 1.0,
    "test/rails/payDem-adapter.test.ts": 1.5,
    "test/rails/payDem-os-denomination.test.ts": 0.5,
    "test/rails/walletSpendAuthority.test.ts": 1.4,
    "test/rails/x402BuyerSettlement.test.ts": 4.6,
    "test/rootExports.test.ts": 5.4,
    "test/scripts/acceptance-admission-regressions.test.ts": 2.2,
    "test/scripts/acceptance-audit-evidence.test.ts": 3.8,
    "test/scripts/acceptance-bootstrap-regressions.test.ts": 2.5,
    "test/scripts/acceptance-io-regressions.test.ts": 1.2,
    "test/scripts/acceptance-seal.test.ts": 3.8,
    "test/scripts/bounded-npm-transport.test.ts": 13.2,
    "test/scripts/bounded-round3-regressions.test.ts": 1.9,
    "test/scripts/installation-closure.test.ts": 9.8,
    "test/scripts/policy-reference-cache.test.ts": 4.3,
    "test/scripts/publish-exact-local-registry.test.ts": 12.0,
    "test/scripts/publish-gated-workflow.test.ts": 735,
    "test/scripts/reference-installation-cache.test.ts": 21.9,
    "test/scripts/reference-installation-sources.test.ts": 15.3,
    "test/scripts/reference-installation.test.ts": 141.2,
    "test/scripts/registry-container-disposition.test.ts": 375.7,
    "test/scripts/registry-container-policy-scope.test.ts": 1.9,
    "test/scripts/registry-container-registry.test.ts": 4.7,
    "test/scripts/registry-container-shell-evidence.test.ts": 30.0,
    "test/scripts/transport-admission-cases.test.ts": 1.1,
    "test/scripts/transport-rebuild.test.ts": 4.4,
    "test/seller/agreementResponder.test.ts": 2.2,
    "test/seller/bundleFinalization.test.ts": 3.7,
    "test/seller/durableBundleFinalization.test.ts": 1.1,
    "test/seller/paymentIntake.test.ts": 1.0,
    "test/seller/receiptStoreFs.test.ts": 3.4,
    "test/seller/rfqIntake.test.ts": 8.7,
    "test/substrate/anchor-and-wait.test.ts": 2.3,
    "test/substrate/demos-adapter-os-denomination.test.ts": 0.5,
    "test/substrate/demos-adapter-write-once.test.ts": 7.7,
    "test/substrate/evidence-wide-pool.test.ts": 5.9,
    "test/wire/paymentAttemptLimit.test.ts": 0.2,
    "test/substrate/demos-confirmed-broadcast.test.ts": 0.6,
    "test/substrate/demos-failed-status-form.test.ts": 0.2,
    "test/substrate/demos-journal-publication.test.ts": 0.2,
    "test/substrate/demos-status-answers.test.ts": 0.2,
    "test/substrate/demos-write-journal-fs.test.ts": 4.8,
    "test/substrate/demos-write-outcome.test.ts": 9.1,
    "test/substrate/storage-write-fate.test.ts": 0.2,
    "test/substrate/storage-write-resume.test.ts": 0.2,
    "test/wire/admission.test.ts": 8.9,
    "test/wire/artifact-admission.test.ts": 2.2,
    "test/wire/authority.test.ts": 2.2,
    "test/wire/builtPackage.test.ts": 15.2,
    "test/wire/buyerRestart.test.ts": 2.2,
    "test/wire/clockSkew.test.ts": 3.6,
    "test/wire/continuation.test.ts": 35.2,
    "test/wire/continuationEvidence.test.ts": 2.0,
    "test/wire/deferredReservation.test.ts": 1.7,
    "test/wire/journalConformance.test.ts": 5.2,
    "test/wire/launchReview.test.ts": 10.8,
    "test/wire/networkIdentity.test.ts": 3.9,
    "test/wire/operationInspection.test.ts": 1.1,
    "test/wire/packageFiles.test.ts": 2.6,
    "test/wire/preAgreementAdmission.test.ts": 7.8,
    "test/wire/purchaseDeal.test.ts": 6.5,
    "test/wire/registerEvidence.test.ts": 1.8,
    "test/wire/requestJournal.test.ts": 21.4,
    "test/wire/retainedStageAdmission.test.ts": 3.1,
    "test/wire/talkRelay.test.ts": 1.2,
    "test/wire/tp1RoundTrip.test.ts": 1.8,
    "test/wire/vectors.test.ts": 3.4,
    "test/write-attempt-guard-package.test.ts": 4.8,
  },
};

// Seconds per test of each file in SPLIT_FILES, from the duration_ms per test in CI job logs. A test with no entry gets
// DEFAULT_TEST_WEIGHT.
export const TEST_WEIGHTS = {
  // Mean duration_ms of each test over nine green node 22 seller jobs, in registration order.
  "seller-delivery-resume.test.mjs": {
    "with delivery evidence enabled, a re-hold-withheld Deliverable and SettlementEvidence each reach their payments hook only through an authorized explicit recovery, broadcast the identical retained transaction once and return a present readback; ordinary recovery never registers a resume": 13.6,
    "with a withheld Deliverable, and separately with withheld delivery SettlementEvidence, an ordinary freshly authenticated payments request or recovery answers exactly HTTP 503 seller_stopped with cause explicit_resume_required, classed suspended, and leaves the payments attempt open; startup reconciliation and sweeps, signed state and discovery reads, another job's request and a request field naming the capability give their own answers and make zero registrations or transmissions; the request-field proof is ignored": 28,
    "for a withheld Deliverable and delivery SettlementEvidence, a lane-hook action minted by the real wire verifier with a signed agreementHash different from the retained delivery binding or verified session/evidence binding refuses explicit_resume_mismatch before registration, consumes the proof and sends nothing; a matching re-hold route recovery reaches the job-resume pass context and broadcasts the retained transaction once": 17.6,
    "a payments resume whose proof the buyer signed for another Agreement than the job's is refused over the real host, for a withheld Deliverable and for withheld delivery SettlementEvidence: explicit_resume_mismatch before the proof is used, nothing registered or sent; a proof for the job's own Agreement then broadcasts the retained transaction once": 17.9,
    "a payments resume of a withheld Deliverable or delivery SettlementEvidence is not reached when the job's stored work has changed since the CREATE was withheld (another recorded Agreement hash or an Agreement that no longer hashes to it): after restart the buyer's request and its proof answer without being used, nothing is registered, confirmed or broadcast, and the retained CREATE is unchanged": 31,
    "for a withheld Deliverable, keep the authenticated retained input and approved request unchanged but change the current work so nativeDeliveryBinding has a different payloadHash with the same agreementHash; the anchor compares the full bindings, refuses explicit_resume_mismatch before registration, consumes the proof and broadcasts nothing; an unchanged binding passes": 16,
    "an explicit resume of a withheld Deliverable is sent only by the delivery runner's fenced submission reconciliation: its read-only delivery reconciliation sends nothing, so the submission's durable outcome is recorded before any delivery reconciliation record, and the identical retained transaction is broadcast once": 10.7,
    "in manual approval mode, an explicit payments resume of a withheld Deliverable, and separately of withheld delivery SettlementEvidence, asks the operator to approve the retained bytes again: a declined approval answers 503 seller_stopped with cause approval_required and sends nothing, and an approved one sends the identical retained transaction once and records one new approved ledger line for those exact bytes": 29.2,
    "for a withheld Deliverable, alter the recorded approved request's CREATE fields or debit while keeping its ledger hash valid; step 5b refuses approval_bytes_mismatch before registration, consumes the proof and broadcasts nothing; the matching approval passes": 17.3,
    "for Deliverable and delivery SettlementEvidence, while the CREATE is withheld a new seller CREATE is refused indeterminate; after one authorized re-hold resume, a repeat, a fresh-proof retry after refusal and two concurrent explicit recoveries register and broadcast no second transaction and make no new signature": 36.1,
    "with delivery evidence enabled, withhold a real Deliverable and SettlementEvidence, contest the settlement in both orders before and after registration and after restart: settlement_collision on credit read, operation_uncertain to the buyer, zero broadcasts and no new evidence or delivery": 145.3,
    "another job's claim of the transfer of a job with a withheld Deliverable or SettlementEvidence is refused before and after a restart, keeps the withheld answer, and the resume delivers the first job": 90.9,
    "for Deliverable and SettlementEvidence, a stale or replaced fulfilment-fence owner or generation before the hook, an expired fence there, and an expiry at the final check refuse before registration or send nothing after it; an unchanged re-hold control broadcasts once": 309.2,
    "a delivery evidence whose payments request expires inside its explicit resume is still sent once, and a new request reads the stored result": 33,
    "a payments resume killed between the durable claim and the registration leaves the proof consumed: replay registers nothing; a new explicit invocation with a fresh proof resumes the still-eligible Deliverable": 42.4,
    "with default host settings, a payments request carrying a fresh proof for a job whose only unsent evidence CREATE is the payment-evidence leg registers nothing with the reopen, leaves the proof unconsumed and answers as the same request without the header": 33.5,
    "a first payments request carrying a proof for a job that holds no withheld CREATE delivers as the same request without the header, with the proof unused": 53.6,
  },
  // Mean duration_ms of each test over two node 22 seller jobs on normal runners, in registration order.
  "seller-host-native-delivery.test.mjs": {
    "a signed transfer with no edits leaves the claim open without evidence or delivery": 3,
    "a reply with no edits heals at the same hash (restart=false)": 4,
    "a reply with no edits heals at the same hash (restart=true)": 4,
    "a signed transfer with empty edits leaves the claim open without evidence or delivery": 3,
    "a reply with empty edits heals at the same hash (restart=false)": 4,
    "a reply with empty edits heals at the same hash (restart=true)": 4,
    "a signed transfer with another payee leaves the claim open without evidence or delivery": 3,
    "a reply with another payee heals at the same hash (restart=false)": 4,
    "a reply with another payee heals at the same hash (restart=true)": 4,
    "a signed transfer with another amount leaves the claim open without evidence or delivery": 3,
    "a reply with another amount heals at the same hash (restart=false)": 4,
    "a reply with another amount heals at the same hash (restart=true)": 4,
    "a signed transfer with no credit leaves the claim open without evidence or delivery": 3,
    "a reply with no credit heals at the same hash (restart=false)": 4,
    "a reply with no credit heals at the same hash (restart=true)": 4,
    "a signed transfer with no debit leaves the claim open without evidence or delivery": 3,
    "a reply with no debit heals at the same hash (restart=false)": 4,
    "a reply with no debit heals at the same hash (restart=true)": 4,
    "the shipped host admits a new job after paid work retires (restart=false)": 2.6,
    "the shipped host admits a new job after paid work retires (restart=true)": 2.2,
    "a job stays counted while its payment evidence is unsigned, and its retry finishes (finalised, restart=false)": 1.9,
    "a job stays counted while its payment evidence is unsigned, and its retry finishes (finalised, restart=true)": 2.1,
    "a job stays counted while its payment evidence is sent and unread, and its retry finishes (aborted-by-other, restart=false)": 2,
    "a job stays counted while its payment evidence is sent and unread, and its retry finishes (aborted-by-other, restart=true)": 2.1,
    "a job stays counted while its payment evidence is sent and unread, and its retry finishes (finalised, restart=false)": 2,
    "a job stays counted while its payment evidence is sent and unread, and its retry finishes (finalised, restart=true)": 2.1,
    "a job stays counted while its verified payment has no evidence yet, and its retry finishes (aborted-by-other, restart=true)": 2.2,
    "a job stays counted while its delivery evidence is unpublished, and its retry finishes (finalised, restart=false)": 2.1,
    "a job stays counted while its delivery is unsubmitted, and its retry finishes (finalised, restart=true)": 2.3,
    "a restart between the payment record and the completed outcome keeps the paid job open, and one retry finishes and delivers once (its payment evidence is unsigned)": 1.6,
    "a restart between the payment record and the completed outcome keeps the paid job open, and one retry finishes and delivers once (its payment evidence is sent and unread)": 1.7,
    "a restart between the payment record and the completed outcome keeps the paid job open, and one retry finishes and delivers once (its verified payment has no evidence yet)": 1.6,
    "a restart between the payment record and the completed outcome keeps the paid job open, and one retry finishes and delivers once (its delivery evidence is unpublished)": 1.8,
    "a restart between the payment record and the completed outcome keeps the paid job open, and one retry finishes and delivers once (its delivery is unsubmitted)": 1.9,
    "a job whose only claim found no payment frees its slot once its session ends (restart=false)": 1.1,
    "a job whose only claim found no payment frees its slot once its session ends (restart=true)": 1.2,
    "presence-only required purchase is refused before and after restart with evidence false": 0.7,
    "presence-only required purchase is refused before and after restart with evidence true": 0.6,
    "presence-only oneOf purchase is refused before and after restart with evidence false": 0.7,
    "presence-only oneOf purchase is refused before and after restart with evidence true": 0.7,
    "the host takes a native payment to anchored, read-back payment evidence and hands the order to delivery; the confirmed anchor is never sent again": 2,
    "a commitment CREATE through agent.commit passes the job pass's current-authorization check, which binds the Agreement hash": 2.7,
    "an anchor whose answer was lost after the write is read back, not sent again": 1.6,
    "an indeterminate readback sends nothing: the anchor is sent again only on a proven absence": 1.8,
    "a confirmed anchor is not sent again when the name index later reads it absent": 1.8,
    "an anchor the wallet sent is not sent again while the name index lags: one CREATE (DACS-4 PC-7(b) write-once)": 2.3,
    "an anchor whose answer was lost after the write is not sent again while the name index lags: one CREATE (DACS-4 PC-7(b) write-once)": 2.4,
    "the host does not start without the wallet's journal question: a paid order whose anchor outcome is unknown would have no way on": 0.1,
    "the host takes the evidence anchor and its reconciliation only from one wallet journal: a scripted 'refused' or 'unsigned' answer cannot authorize a second signature": 1.6,
    "a readback outage on the buyer's retry keeps the paid order a retry: once the node answers, the evidence is anchored once and the order is delivered, also across a restart": 4.2,
    "a payment claim a crash left reserved and unfinished is not stranded: the restarted host runs the retained work again, anchors once and delivers": 4.3,
    "a paid outside buyer recovers an uncertain payment after access closes and restart, with one signed evidence CREATE": 2.6,
    "closed-access recovery uses paid-job authority for reconcile and resume; unpaid outsiders only inspect issued unknown writes": 2.6,
    "a crash during the first payment claim, before any work is retained, does not strand the paid order: the restarted host runs the claim again, anchors once and delivers": 2.2,
    "the shipped wallet journal takes a paid order to delivery with one CREATE after a throw before signing, a dropped broadcast or a lost answer, across a restart of the host and the wallet": 6.2,
    "the shipped wallet journal signs anew, once, an evidence CREATE another write of the seller wallet overtook: one CREATE and delivery, also across a restart of the host and the wallet": 5.5,
    "a wallet that threw before signing is asked its journal: nothing signed, so the same evidence is sent once more and the order is delivered, also after a restart": 4.5,
    "a sent anchor the node dropped is broadcast again as the same signed transaction, never signed anew: one CREATE, then delivery": 2.4,
    "a journal that cannot read a kept CREATE's fate signs nothing anew: the claim stays held, and once the read answers the evidence is signed anew once and delivered": 3.4,
    "settlement credit lost while the wallet reads the account nonce signs no successor and keeps the claim held": 2.7,
    "a transfer that stops verifying while the wallet reads the account nonce sends no payment evidence": 1.4,
    "a transfer that stops verifying while the wallet signs the payment evidence sends nothing and keeps the claim held": 1.1,
    "settlement credit: a transfer another job also claims is anchored and delivered for the first job only": 2.6,
    "settlement credit: a contested transfer is neither read back nor anchored, and its job gets no answer": 2,
    "settlement credit is checked again right before the anchor is sent: a contest during the readback stops it": 2.2,
    "a readback that is not this payment's evidence is refused before delivery": 1.3,
    "a native payment is delivered: the Deliverable CREATE reads back bound to the Agreement and the settlement": 2.7,
    "a Deliverable the producer does not bind to this job, Agreement and settlement is not sent": 3.9,
    "a producer that answers differently on every call holds the paid order, and once corrected the bytes it prepared are delivered once, also after a restart": 10.2,
    "a capability refusal after the permit is spent is not final: the same candidate is delivered once on the next claim (restart=false)": 2.8,
    "a capability refusal after the permit is spent is not final: the same candidate is delivered once on the next claim (restart=true)": 3,
    "without a schema in the Listing, a native payment is delivered": 2.1,
    "settlement credit is checked again before the Deliverable is sent: a contest during the delivery stops it": 2.2,
    "settlement credit contested during native submission prevents a CREATE, including restart=false": 2.4,
    "settlement credit contested during native submission prevents a CREATE, including restart=true": 2.6,
    "settlement credit contested while the wallet waits for approval prevents a CREATE, including restart=false": 2.5,
    "settlement credit contested while the wallet waits for approval prevents a CREATE, including restart=true": 2.7,
    "a claim on another job made after the signing check is refused only once the submission has returned": 5.4,
    "a native capability without guarded submission is refused when the host starts, before any Agreement is signed": 0.1,
    "a refused unguarded start opens no seller state and releases the lock for a guarded start": 0.4,
    "a restart with an unguarded capability is refused while a paid order is undelivered, and a guarded restart delivers it once": 3,
    "a job fence lost during native submission prevents signing and recovers once after restart": 3.2,
    "a crash during a first claim that keeps nothing does not bind the job to it: the corrected claim after the restart is delivered": 5.6,
    "a consumer composed as the README shows, without a projection reader, takes a paid order to delivery: the agent reads the projection from the wallet journal": 2.8,
    "a landed Deliverable whose records were lost is not submitted again while its readback lags: one CREATE, then delivery": 4.1,
    "a Deliverable submission that fails before anything is signed does not strand the paid order: the next claim submits it once, with and without a restart": 6.4,
    "a proven absence with no reason or an empty reason does not strand the paid order: the next claim submits it once": 5.8,
    "a failed delivery does not skip the payment-evidence check: an unreadable payment holds it with no second submission": 3.3,
    "a Deliverable a capability without a wallet journal signed but lost is held, never submitted again, whatever the read says": 3,
    "a Deliverable CREATE signed and kept before a crash is sent again as the same bytes and delivered": 3.4,
    "a Deliverable CREATE signed and kept before a crash is sent again as the same bytes and delivered, across a restart of the host": 3.5,
    "a kept Deliverable CREATE is not sent again once the seller-state check, asked right before the resend, fails": 3.1,
    "a refused Deliverable CREATE whose nonce another write took is signed again once and delivered": 3.7,
    "a refused Deliverable CREATE whose nonce another write took is signed again once and delivered, across a restart of the host": 4,
    "a refused Deliverable CREATE is not signed again once the seller-state check, asked right before the new signature, fails": 3.6,
    "a refused Deliverable CREATE whose replacement was refused too is held: nothing is signed a third time": 3,
    "a Deliverable CREATE whose broadcast failed after signing is sent again as the same bytes and delivered, signed once": 3.4,
    "a Deliverable CREATE whose broadcast failed after signing is sent again as the same bytes and delivered, signed once, across a restart of the host and the wallet": 4.3,
    "a Deliverable CREATE whose broadcast the node dropped is sent again as the same bytes and delivered, signed once": 3.3,
    "a Deliverable CREATE whose broadcast the node dropped is sent again as the same bytes and delivered, signed once, across a restart of the host and the wallet": 3.4,
    "a kept Deliverable CREATE whose rebroadcast fails is held with the journal's cause, signed once": 3.5,
    "a Deliverable CREATE the node applied whose answer was lost is read back, not broadcast again": 3,
    "a Deliverable read that fails does not ask the wallet journal: nothing is sent while the readback is unknown": 2.2,
    "a Deliverable read that throws name-index-miss asks the journal: the kept bytes are sent again once, signed once": 3.3,
    "a Deliverable read that throws native-address-miss asks the journal: the kept bytes are sent again once, signed once": 3.8,
    "a Deliverable reconcile that throws name-index-miss asks the journal: the kept bytes are sent again once, signed once": 3.4,
    "a Deliverable reconcile that throws native-address-miss asks the journal: the kept bytes are sent again once, signed once": 3.5,
    "a Deliverable submission that failed before signing is signed once by the next claim on the journal's answer": 4.2,
    "a contest of the settlement while the Deliverable journal reads the nonce for a failed submission sends nothing more and delivers nothing": 3.9,
    "a lost job fence while the Deliverable journal reads the nonce for a failed submission sends nothing more and delivers nothing": 3.5,
    "a contest of the settlement while the Deliverable journal reads the nonce for an accepted submission the node dropped sends nothing more and delivers nothing": 3.5,
    "a lost job fence while the Deliverable journal reads the nonce for an accepted submission the node dropped sends nothing more and delivers nothing": 3.8,
    "a kept Deliverable CREATE another write of the wallet overtook is signed anew once, and the overtaken one never lands": 3.7,
    "an accepted Deliverable CREATE the node dropped and another write of the wallet overtook stays held: no second signature": 3.7,
    "a replaced Deliverable wallet journal is not asked: the order is held and signs nothing until the file is restored": 4.8,
    "a Deliverable submission recorded with no wallet journal is not asked of the configured one": 2.8,
    "an order recorded for the Deliverable journal is held, and no other capability signs it, when the host restarts without the journal": 6.2,
    "a Deliverable CREATE the journal kept is not signed again by a capability whose reader proves nothing was signed, once the host restarts without the journal": 4.9,
    "a fulfilment this seller never submitted is asked of the journal as unsigned when the journal is enabled after a failed submission by another capability": 4.3,
    "a Deliverable wallet journal that fails when asked keeps the order held with its cause, and the order is delivered once it answers": 4.1,
    "the host takes the Deliverable resume only from the journal whose guarded submit the capability is: a scripted answer, another journal, the evidence journal or an unguarded capability is refused": 0.5,
    "the host takes only the Listing seller bundle to delivery and refuses a session presentation, signed or forged": 3.7,
    "a seller signer failure while signing the payment evidence does not strand the paid order, also across a restart": 6.3,
    "a payment claim that stopped between the settlement bind and its checkpoint never reads as absent after a restart": 5.1,
    "the durable session view reports no bound settlement before any payment, without storing the flag": 1.8,
    "the durable session view sees a settlement bound by the running seller without a restart": 2,
    "an unreadable settlement table makes the view throw and the payment observer refuse": 1.6,
    "a payment claimed with a 0x-prefixed transaction hash is delivered, its evidence naming the plain hash": 3.3,
    "a gate that refuses a held paid claim for now keeps it bound to the job: another claim cannot take it, and the claim is delivered once the gate passes": 4.7,
    "a replaced wallet-journal file never signs a second evidence CREATE for an anchor the earlier one sent": 4,
    "read-only reconciliation of a held payment claim neither signs nor sends: it is not run again": 2,
    "a bare non-loopback node endpoint, an unregistered source and a non-TEST authority are refused": 0.1,
    "a paid native order with an additive signature field in its DeliverableSpec reaches delivery, including restart": 3.5,
    "a supersession decision lost before the agent checkpoint replays after restart and delivers once": 4.5,
    "a commitment readback outage holds the first payment claim before dispatch and recovers": 3.2,
    "a paid order resumes once after restart with a rotated steward and trusted historical key; new orders pin the new steward": 5.2,
    "complete payload digest includes a top-level signature and survives restart": 3.5,
    "a Promise producer gives a clear deterministic synchronous contract error": 1.8,
    "declared delivery schema is enforced before publication; conforming payload is delivered": 5.3,
    "foreign same-name binary programs do not obstruct authentic seller evidence or delivery": 3.2,
    "an unavailable schema verifier preserves the permit and recovers on retry, including after restart": 7.6,
    "a schema verifier that never-settles holds the paid order with its permit unspent, and the fixed verifier delivers it once": 4.2,
    "a schema verifier that late holds the paid order with its permit unspent, and the fixed verifier delivers it once": 4.9,
    "a schema verifier that throws holds the paid order with its permit unspent, and the fixed verifier delivers it once": 4,
    "a schema verifier that malformed holds the paid order with its permit unspent, and the fixed verifier delivers it once": 4.1,
    "a schema verifier that invalid holds the paid order with its permit unspent, and the fixed verifier delivers it once": 4.2,
    "an unspecified-size Listing with oversized actual output is refused before any Agreement": 0.6,
    "inline delivery refuses oversized Listings before signing and delivers the exact storage CREATE boundary": 3.8,
    "inline size admission accepts feasible minimal reports and refuses impossible declared sizes": 8.8,
    "producer size mismatches hold the paid permit and recover with corrected bytes, including restart": 18,
    "host maxJobs above the default transport cap admits job 10001 with the ordinary nonce budget": 5,
    "a delivery evidence publisher outage remains retryable through crash reconciliation until publication completes": 5.3,
    "ordinary commitments recover after Agreement-read and pre-publication failures, across restart, and never repeat a CREATE": 3.8,
    "a commitment CREATE is not requested when the seller loses the job during the wallet's approval wait": 1.6,
    "the native host delivers without the unused compatibility observer": 3.7,
    "an uncertain commitment CREATE only reads back after restart and is never published twice": 1.8,
    "a non-idempotent commitment publisher is called once despite a lagging index and restart": 2,
    "read-only commitment reconciliation cannot start provably unsent work": 2,
    "commitment transport reconciliation reads an uncertain retained commitment back without a resend": 1.6,
    "a pending commitment CREATE is sent again once, through the seller-state check asked right before the resend": 1.8,
    "a pending commitment CREATE is not sent again once the seller-state check, asked right before the resend, fails": 1.8,
    "the host has no operator issuance and accepts a buyer presentation of the challenge its wire issued": 1.3,
    "concurrent Agreement state reads cannot hide settlement collisions from cached delivery answers": 11.9,
    "a landed Deliverable with a lost adapter checkpoint recovers on immediately successful readback with one CREATE": 23.5,
    "native delivery recovery holds on an unauthenticated or mismatched recovery state": 30.1,
    "settlement disclosure checks durable payment identities even when this agent only cached the unpaid proposal": 6,
    "missing or malformed journal identity undefined cannot release another journal's pending CREATE": 3.3,
    "missing or malformed journal identity null cannot release another journal's pending CREATE": 3.6,
    "missing or malformed journal identity 0 cannot release another journal's pending CREATE": 3.6,
    "missing or malformed journal identity {} cannot release another journal's pending CREATE": 3.6,
    "authenticated checkpoint proof cannot return unauthenticated evidence or deliver again": 4.7,
    "authenticated checkpoint order cannot return unauthenticated evidence or deliver again": 5.1,
    "authenticated checkpoint deliveryReady cannot return unauthenticated evidence or deliver again": 4.9,
    "a retained delivery is rechecked by the agent while a repeated wire request is refused without work": 5.4,
    "a delivery is read back from the bytes that were sent, not from what the producer answers after a restart": 4.6,
    "a Deliverable that landed while the job's records were lost is recovered from the bytes that were sent, whatever the producer answers after the restart": 5.2,
    "without delivery evidence enabled a delivered order is delivery-ready and its evidence is left to the SDK finaliser": 4.2,
    "with delivery evidence enabled the SettlementEvidence is published once and read back: the answer is delivered, and repeats and a restart send nothing": 5.1,
    "a delivery evidence CREATE whose answer was lost is only read back: held while the readback is unknown, then delivered with one CREATE, across a restart": 5.5,
    "lost delivery evidence CREATE response uses fresh authenticated readback without resend": 4.7,
    "a seller cut after a valid delivery evidence readback and before its save answers one receipt after restart and sends no second CREATE": 6,
    "a delivery evidence publication that never reached the wallet is published again, once": 4.6,
    "a delivery evidence CREATE is not requested when the settlement is contested during the wallet's approval wait": 5.6,
    "a resent delivery evidence CREATE is not requested when the settlement is contested during the wallet's approval wait": 6.2,
    "resume with publication off reads back an evidence CREATE whose answer was lost: delivered, with one CREATE": 4.3,
    "resume with publication off answers a delivered order with its first evidence receipt": 4.7,
    "resume with publication off never publishes evidence that never reached the wallet; turning it on does, once": 4.9,
    "resume with publication off holds while the evidence readback is unknown, then delivers with one CREATE": 5,
    "a pending evidence CREATE is not broadcast again when the host restarts with publication off, and the claim stays held": 5.2,
    "a pending evidence CREATE is still read back with the one authorized resend while publication is on and the claim holds its lock": 6.2,
    "a pending evidence CREATE is not broadcast again once the seller-state check, asked right before the resend, fails": 7.6,
    "a refused evidence CREATE whose nonce another write took is published again once and delivered": 7.6,
    "a refused evidence CREATE whose nonce another write took is published again once and delivered, across a restart of the host": 8.1,
    "a refused evidence CREATE is not published again while delivery evidence is off, or once the seller-state check fails": 9.6,
    "a paid claim reads the commitment back passively: the readback-only commit never asks for a resend": 5.9,
    "resume with publication never on keeps a delivery-ready order retained and sends no evidence": 6.2,
    "an evidence readback that cannot prove nothing was signed (absent) is held, never published twice": 7.2,
    "an evidence readback that cannot prove nothing was signed (unbranded) is held, never published twice": 8,
    "enabling publication after a delivery-ready order changes nothing: a replay of the stored answer publishes no evidence": 7.1,
    "a delivery-ready session retained without its own evidence copy is replayed from its stored answer and publishes nothing": 7.9,
    "a delivery evidence verifier that throws leaves a held delivery-ready native refresh": 7.6,
    "an indeterminate delivery evidence verdict is reported as unavailable, not as differing evidence": 7.4,
    "retained delivery evidence that was changed, and a readback or receipt that differs, are each held with their own reason and send nothing": 12,
    "a delivery evidence capability that rejects without an Error leaves a held native refresh": 6.8,
    "a delivery evidence retained read that never answers is a held readback, and the next claim delivers": 7.5,
    "a delivery evidence receipt verification that never answers is a held readback, and the next claim delivers": 8.3,
    "a paid order is delivered with the candidate retained at permit consumption, whatever the producer answers after the restart (schema true)": 8.4,
    "a paid order is delivered with the candidate retained at permit consumption, whatever the producer answers after the restart (schema false)": 7.9,
    "a completed delivery whose delivery-ready checkpoint is gone is withheld, never rebuilt by a replay, and sends nothing again": 6.4,
    "deterministic fixture job IDs stay distinct across independent worlds": 4.4,
    "the fixture node signs storage CREATEs with the fee and execution edits the pinned SDK writes": 0.1,
    "deterministic fixture transfers advance the payer nonce": 0.1,
    "a rejected signing answer with no retained CREATE recovers from the owning journal after restart": 7,
    "an unreadable signing journal holds only until its original owner recovers": 6.4,
    "rejected signing and SQLITE_BUSY projection read recover through the same owner, consumer reader=false": 6.7,
    "rejected signing and SQLITE_IOERR projection read recover through the same owner, consumer reader=false": 7.2,
    "rejected signing and resolver-timeout projection read recover through the same owner, consumer reader=false": 7.9,
    "rejected signing and SQLITE_BUSY projection read recover through the same owner, consumer reader=true": 7.5,
    "rejected signing and SQLITE_IOERR projection read recover through the same owner, consumer reader=true": 7.2,
    "rejected signing and resolver-timeout projection read recover through the same owner, consumer reader=true": 6.8,
    "an unchanged owner recovers a retained unknown checkpoint without catch-time unsigned permission": 7.5,
    "a missing evidence artifact cannot sign while the original transfer is unverified": 7.5,
    "a missing evidence artifact cannot rebroadcast while the original transfer is unverified": 8.1,
    "a plain evidence signer failure preserves its bounded stage before any wallet effect": 3.1,
    "completed native delivery authenticates fresh artifact before answering a repeated claim": 9.1,
    "completed native delivery authenticates fresh missing-artifact before answering a repeated claim": 9.8,
    "completed native delivery authenticates fresh projection before answering a repeated claim": 9.2,
    "completed native delivery authenticates fresh receipt before answering a repeated claim": 9,
    "a 16385-byte Listing above the CREATE cap is refused before an Agreement or payment": 1.2,
    "a 131072-byte Listing above the CREATE cap is refused before an Agreement or payment": 1.2,
    "a corrected schema-invalid producer report keeps the same paid order retryable": 8,
    "a corrected schema-invalid producer report keeps the same paid order retryable after restart": 9.3,
    "native integration claims use the filesystem-flow deadline and preserve its classified timeout cause": 2.9,
    "a malformed schema answer leaves the paid report correctable": 7.4,
    "a malformed-valid schema answer leaves the paid report correctable": 7.7,
    "a throw schema answer leaves the paid report correctable": 7.9,
    "one exact prepared candidate uses one successful schema verdict within the delivery run": 6.8,
    "cached delivered claims reauthenticate unavailable delivery evidence across restart": 9.9,
    "cached delivered claims reauthenticate changed delivery evidence across restart": 10.1,
    "delivery evidence returns its first authenticated receipt across later observations and restart": 9.2,
    "disabling evidence publication preserves authenticated delivered facts with none readback after restart": 10,
    "disabling evidence publication preserves authenticated delivered facts with unavailable readback after restart": 10.5,
    "disabling evidence publication preserves authenticated delivered facts with changed readback after restart": 9.5,
    "disabling publication recovers an already landed evidence CREATE with a lost answer by readback": 7.2,
    "disabling publication holds absent prior work without a new CREATE and enabling resumes it once": 9.3,
    "a native delivery read whose signed projection conflicts with its receipt is held": 7.8,
    "a report nested past the storage CREATE depth is held before the permit is spent and recovers with corrected bytes": 8.5,
    "payment recovery held during agent entry sends nothing after its delegation expired and its lease ended": 8.9,
    "payment recovery held during agent entry finishes once after its request expired": 8.9,
    "payment recovery held during agent restore sends nothing after its delegation expired and its lease ended": 8.9,
    "payment recovery held during agent restore finishes once after its request expired": 8.8,
    "payment recovery held during agent publish sends nothing after its delegation expired and its lease ended": 8.8,
    "payment recovery held during agent publish finishes once after its request expired": 8.7,
    "payment recovery held during agent approval sends nothing after its delegation expired and its lease ended": 9.3,
    "payment recovery held during agent approval finishes once after its request expired": 9.2,
    "wire-payment-retained-work-before-finish": 26.3,
    "payment evidence signed before the fork activates and in no block is held, not rejected, while the wallet's reads prove it absent only through a block of the activation window": 5,
    "payment evidence signed before the fork activates and in no block is held, not rejected, while the wallet's reads name no block": 4.8,
    "a Deliverable submission whose operator ask ended unanswered is progress only when the reader proves that nothing was signed": 16.7,
    "a Deliverable receipt whose block is missing at its last check signs no delivery evidence, and the next claim finishes the order once": 5.9,
    "a Deliverable receipt whose block is not confirmed yet at its last check signs no delivery evidence, and the next claim finishes the order once": 6.1,
    "a Deliverable receipt whose block does not list the transaction yet at its last check signs no delivery evidence, and the next claim finishes the order once": 5.8,
    "a retained payment evidence receipt whose block is unread at its own check keeps the paid order held, and the next claim finishes it once": 6.8,
    "a permit row the seller's store does not have keeps the paid order held, and the order is finished once with the row back": 6,
    "a permit row the seller's store does not have keeps the paid order held, and the order is finished once with the row back, also across a restart": 7.6,
    "a permit that was read and carries another authorization stays refused": 4.6,
    "a retained signed projection that does not parse keeps the paid order held, and the order is finished once with the projection readable again": 6.9,
    "a retained signed projection that parses and differs from the one on chain stays refused": 5.7,
    "a settlement row that cannot be read after the payment verified leaves the claim open, and the buyer's next claim finishes the order once": 5.8,
    "a settlement row that cannot be read after the payment verified leaves the claim open, and the buyer's next claim finishes the order once, also across a restart": 6.8,
    "a transfer read answered with a later block than asked leaves the claim open, and the buyer's next claim finishes the order once": 5.6,
    "a transfer read answered with a later block than asked leaves the claim open, and the buyer's next claim finishes the order once, also across a restart": 6.1,
    "a transfer read answered with the record of another transaction leaves the claim open, and the buyer's next claim finishes the order once": 5.6,
    "a transfer read answered with the record of another transaction leaves the claim open, and the buyer's next claim finishes the order once, also across a restart": 7.8,
    "an observation the payment intake cannot classify leaves the claim open, and the buyer's next claim finishes the order once": 7.3,
    "a transfer that was read and does not pay the Agreement stays refused": 4.2,
    "a paid order whose reads come late, across restarts, is delivered exactly once and never asks the buyer to pay again": 11.9,
    "a held paid claim after a restart asks the schema verifier once: the payment's own commitment readback starts no other check": 5.7,
    "payment recovery held during agent entry finishes once after its short delegation expired": 8.7,
    "payment recovery held during agent restore finishes once after its short delegation expired": 9.4,
    "payment recovery held during agent publish finishes once after its short delegation expired": 9.7,
    "payment recovery held during agent approval finishes once after its short delegation expired": 10.8,
    "a default host frees the units of a purchase whose proposal the seller refused an hour after its admission, retaining no Agreement, and keeps them before": 1.4,
    "a default host frees the units of a purchase that stopped after its proposal once the Agreement deadline has passed": 3.1,
    "a default host keeps the units of a committed, unpaid purchase long past its Agreement deadline, and a payment made before the deadline is still accepted when claimed late": 8,
    "a default host keeps the units of a purchase whose payment claim was cut short, long after its Agreement deadline, and the buyer's retry is delivered": 8.9,
    "a default host gives back the units of a purchase whose commitment was refused with no effect once its Agreement deadline has passed, with no restart, and admits the next buyer": 5.3,
    "a commitment made after the Agreement deadline but within an hour of admission is refused with 409, leaves no pending attempt, and its units are given back after the hour": 5.3,
    "a commitment refused with no effect is made once the buyer anchors the Agreement, and its units stay long after the deadline": 3.1,
  },
};

// Which Node legs run each suite. client and kit-client: node 22 only. seller and unit: both legs on every event, pull
// requests included, so a node 24 failure shows before the merge.
export function suiteRuns(suite, node) {
  if (suite === "client" || suite === "kit-client") return node === "22";
  if (suite === "seller" || suite === "unit") return NODE_LEGS.includes(node);
  throw new Error(`unknown suite ${suite}`);
}

// The events ci.yml runs on. The plan is the same for each; an unknown event (a new trigger or a typo) is refused rather
// than silently planned.
export const EVENTS = ["pull_request", "push", "merge_group", "workflow_dispatch"];

/** The shard job's matrix entries for one event: one per (Node leg, suite, shard) that runs. */
export function plan(event) {
  if (!EVENTS.includes(event)) throw new Error(`unknown event ${event}: expected one of ${EVENTS.join(", ")}`);
  const include = [];
  for (const node of NODE_LEGS) {
    for (const [suite, count] of Object.entries(SHARDS)) {
      if (!suiteRuns(suite, node)) continue;
      for (let index = 1; index <= count; index += 1) {
        include.push({ "node-version": node, part: `${suite}-${index}`, suite, shard: `${index}/${count}` });
      }
    }
  }
  return include;
}

/** Test names of each split file of suite that is among files (paths relative to baseDir), listed by loading it. */
export function splitTests(suite, files, baseDir) {
  const out = {};
  for (const file of SPLIT_FILES[suite] ?? []) {
    if (!files.includes(file)) continue;
    const names = listTests(file, baseDir);
    if (names.length === 0) throw new Error(`${suite} ${file}: no top-level tests found to split`);
    const twice = names.filter((name, index) => names.indexOf(name) !== index);
    if (twice.length > 0) throw new Error(`${suite} ${file}: test names used twice: ${[...new Set(twice)].join(" | ")}`);
    out[file] = names;
  }
  return out;
}

const defaultWeight = (suite) => DEFAULT_WEIGHTS[suite] ?? DEFAULT_WEIGHT;

/**
 * Splits the suite's work into SHARDS[suite] shards. Each shard is a list (sorted by file name) of entries
 * { file, tests }: tests is null for a whole file, or the names (in source order) of the split file's tests it runs.
 * Every whole file and every test of a split file is in exactly one shard.
 */
export function assignUnits(suite, files, split = {}) {
  const count = SHARDS[suite];
  if (!count) throw new Error(`unknown suite ${suite}`);
  const weights = WEIGHTS[suite];
  const units = [];
  for (const file of new Set(files)) {
    if (Object.hasOwn(split, file)) {
      const tw = TEST_WEIGHTS[file] ?? {};
      for (const test of split[file]) units.push({ file, test, weight: Object.hasOwn(tw, test) ? tw[test] : DEFAULT_TEST_WEIGHT });
    } else {
      units.push({ file, test: null, weight: Object.hasOwn(weights, file) ? weights[file] : defaultWeight(suite) });
    }
  }
  const key = (unit) => `${unit.file}\u0000${unit.test ?? ""}`;
  units.sort((a, b) => b.weight - a.weight || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  const shards = Array.from({ length: count }, () => ({ units: [], weight: 0 }));
  for (const unit of units) {
    let target = shards[0];
    for (const shard of shards) if (shard.weight < target.weight) target = shard;
    target.units.push(unit);
    target.weight += unit.weight;
  }
  return shards.map((shard) => {
    const byFile = new Map();
    for (const unit of shard.units) {
      if (unit.test === null) byFile.set(unit.file, null);
      else byFile.set(unit.file, [...(byFile.get(unit.file) ?? []), unit.test]);
    }
    return [...byFile.keys()].sort().map((file) => {
      const tests = byFile.get(file);
      return { file, tests: tests === null ? null : split[file].filter((name) => tests.includes(name)) };
    });
  });
}

/** Splits files into SHARDS[suite] lists (each sorted by name); every file is in exactly one. No file is split. */
export function assign(suite, files) {
  return assignUnits(suite, files).map((shard) => shard.map((entry) => entry.file));
}

/** "K/N" for suite: K in 1..N and N equal to SHARDS[suite], so a stale count in a caller fails instead of skipping files. */
export function parseShard(text, suite) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(String(text ?? "").trim());
  const count = SHARDS[suite];
  if (!match || Number(match[2]) !== count || Number(match[1]) > count) {
    throw new Error(`shard "${text}" is not K/${count} for the ${suite} suite`);
  }
  return { index: Number(match[1]), count };
}

export const shardFiles = (suite, files, index) => assign(suite, files)[index - 1];
export const shardEntries = (suite, files, split, index) => assignUnits(suite, files, split)[index - 1];

export const shardJobName = (node, part) => `build-test shard (node ${node}, ${part})`;
export const mainJobName = (node) => `build-test main (node ${node})`;

/** Failures (empty when the leg passed): the main job and every planned shard of this leg must have succeeded. */
export function verify(node, event, jobs) {
  const expected = [mainJobName(node), ...plan(event).filter((entry) => entry["node-version"] === node)
    .map((entry) => shardJobName(node, entry.part))];
  const failures = [];
  for (const name of expected) {
    const found = jobs.filter((job) => job.name === name);
    if (found.length !== 1) failures.push(`${name}: ${found.length} jobs in this run, expected 1`);
    else if (found[0].conclusion !== "success") failures.push(`${name}: ${found[0].status}/${found[0].conclusion}`);
  }
  return { expected, failures };
}

export function sellerFiles() {
  const child = spawnSync(process.execPath, [join(repoRoot, "scripts/run-seller-tests.mjs"), "--list"], {
    encoding: "utf8", env: { ...process.env, DACS_SELLER_TEST_SHARD: "" },
  });
  if (child.status !== 0) throw new Error(`run-seller-tests.mjs --list failed: ${child.stderr}`);
  return JSON.parse(child.stdout);
}

export const sellerDir = join(repoRoot, "packages/dacs-seller/test");
export const clientDir = join(repoRoot, "packages/dacs-client");

export const unitDir = repoRoot;
export const kitClientDir = join(repoRoot, "test/kit-client");

/** The harness files on disk, independent of the glob passed to run-kit-client-tests.mjs. */
export function kitClientFiles() {
  const files = readdirSync(kitClientDir).filter((file) => file.endsWith(".test.mjs")).sort();
  if (files.length === 0) throw new Error("no kit-client test files found");
  return files;
}

/** The root Vitest suite's test files, relative to the repository, as Vitest itself finds them for `npm test`. */
export function unitFiles() {
  const child = spawnSync(process.execPath, [join(repoRoot, "node_modules/vitest/vitest.mjs"), "list", "--filesOnly", "--json"], {
    cwd: repoRoot, encoding: "utf8", maxBuffer: 16 << 20, env: { ...process.env, DACS_UNIT_TEST_SHARD: "" },
  });
  if (child.status !== 0) throw new Error(`vitest list --filesOnly failed: ${child.stderr}`);
  const files = JSON.parse(child.stdout).map((entry) => relative(repoRoot, entry.file).split(sep).join("/")).sort();
  if (files.length === 0 || new Set(files).size !== files.length) throw new Error(`vitest listed ${files.length} files, or a file twice`);
  return files;
}

export async function clientFiles() {
  const { discoverTests } = await import(pathToFileURL(join(repoRoot, "packages/dacs-client/scripts/test.mjs")).href);
  return discoverTests(join(repoRoot, "packages/dacs-client"));
}

/**
 * Failures (empty when complete): each file of each suite is selected by exactly one shard and nothing else is; for a
 * split file, each of its tests is instead, and the file is never also selected whole.
 */
export function checkPartition(suite, files, split = {}) {
  const shards = assignUnits(suite, files, split);
  const failures = [];
  const seen = new Map();
  const note = (unit, index) => seen.set(unit, [...(seen.get(unit) ?? []), index + 1]);
  shards.forEach((list, index) => list.forEach((entry) => {
    if (entry.tests === null) note(entry.file, index);
    else for (const test of entry.tests) note(`${entry.file} > ${test}`, index);
  }));
  const want = files.flatMap((file) => (Object.hasOwn(split, file) ? split[file].map((test) => `${file} > ${test}`) : [file]));
  for (const unit of want) {
    const at = seen.get(unit) ?? [];
    if (at.length !== 1) failures.push(`${suite} ${unit}: selected by ${at.length} shards`);
  }
  for (const unit of seen.keys()) if (!want.includes(unit)) failures.push(`${suite} ${unit}: not a test file or test`);
  const size = shards.reduce((sum, list) => sum + list.reduce((n, entry) => n + (entry.tests?.length ?? 1), 0), 0);
  if (size !== want.length) failures.push(`${suite}: shard sizes do not add up`);
  for (const file of SPLIT_FILES[suite] ?? []) if (!files.includes(file)) failures.push(`${suite} ${file}: listed in SPLIT_FILES but not a test file`);
  return { shards, failures };
}

/** Expected seconds of one shard: the weight of each of its whole files and of each of its tests of a split file. */
export function shardSeconds(suite, entries) {
  return entries.reduce((sum, entry) => sum + (entry.tests === null
    ? (WEIGHTS[suite][entry.file] ?? defaultWeight(suite))
    : entry.tests.reduce((n, test) => n + (TEST_WEIGHTS[entry.file]?.[test] ?? DEFAULT_TEST_WEIGHT), 0)), 0);
}

/**
 * Failures (empty when sound): a file of a suite in WEIGHTS_REQUIRED that has no recorded weight, and each shard
 * (entries as assignUnits returns them) expected to take longer than SHARD_BUDGET_MINUTES.
 */
export function checkWeights(suite, files, shards) {
  const failures = [];
  if (WEIGHTS_REQUIRED.includes(suite)) {
    const split = SPLIT_FILES[suite] ?? [];
    for (const file of files) {
      if (!Object.hasOwn(WEIGHTS[suite], file) && !split.includes(file)) failures.push(`${suite} ${file}: no recorded weight`);
    }
  }
  shards.forEach((entries, index) => {
    const seconds = Math.round(shardSeconds(suite, entries));
    if (seconds > SHARD_BUDGET_MINUTES * 60) {
      failures.push(`${suite} shard ${index + 1}/${shards.length}: expected ${seconds} s, above the ${SHARD_BUDGET_MINUTES} minute budget`);
    }
  });
  return failures;
}

/** Failures (empty when complete): wherever a suite runs, the plan has each of its shards exactly once. */
export function checkPlan() {
  const failures = [];
  for (const event of EVENTS) {
    const entries = plan(event);
    for (const node of NODE_LEGS) {
      for (const [suite, count] of Object.entries(SHARDS)) {
        const shards = entries.filter((entry) => entry["node-version"] === node && entry.suite === suite)
          .map((entry) => entry.shard).sort();
        const want = suiteRuns(suite, node) ? Array.from({ length: count }, (_, i) => `${i + 1}/${count}`).sort() : [];
        if (JSON.stringify(shards) !== JSON.stringify(want)) failures.push(`plan ${event} node ${node} ${suite}: ${shards.join(",") || "none"}, expected ${want.join(",") || "none"}`);
      }
    }
  }
  return failures;
}

const option = (args, name) => {
  const at = args.indexOf(name);
  if (at < 0 || at + 1 >= args.length) throw new Error(`missing ${name}`);
  return args[at + 1];
};

async function main(args) {
  const [command] = args;
  if (command === "plan") {
    process.stdout.write(`${JSON.stringify({ include: plan(option(args, "--event")) })}\n`);
    return 0;
  }
  if (command === "check") {
    const planFailures = checkPlan();
    for (const failure of planFailures) console.error(`[ci-shards] FAIL ${failure}`);
    let failed = planFailures.length > 0;
    for (const [suite, files, baseDir] of [
      ["seller", sellerFiles(), sellerDir],
      ["client", await clientFiles(), clientDir],
      ["unit", unitFiles(), unitDir],
      ["kit-client", kitClientFiles(), kitClientDir],
    ]) {
      let split;
      try {
        split = splitTests(suite, files, baseDir);
      } catch (error) {
        console.error(`[ci-shards] FAIL ${error.message}`);
        failed = true;
        continue;
      }
      const { shards, failures } = checkPartition(suite, files, split);
      failures.push(...checkWeights(suite, files, shards));
      const tests = Object.values(split).reduce((sum, names) => sum + names.length, 0);
      console.log(`[ci-shards] ${suite}: ${files.length} files${tests ? ` (${Object.keys(split).length} split into ${tests} tests)` : ""} in ${shards.length} shards: ${shards
        .map((list, index) => `${index + 1}/${shards.length} ${list.length} files ~${Math.round(shardSeconds(suite, list) / 60)} min`).join(", ")}`);
      for (const failure of failures) console.error(`[ci-shards] FAIL ${failure}`);
      failed ||= failures.length > 0;
    }
    return failed ? 1 : 0;
  }
  if (command === "verify") {
    const node = option(args, "--node");
    const event = option(args, "--event");
    const jobs = readFileSync(option(args, "--jobs"), "utf8").split("\n").filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line));
    const { expected, failures } = verify(node, event, jobs);
    for (const name of expected) if (!failures.some((failure) => failure.startsWith(`${name}:`))) console.log(`[ci-shards] ok ${name}`);
    for (const failure of failures) console.error(`[ci-shards] FAIL ${failure}`);
    return failures.length > 0 ? 1 : 0;
  }
  console.error("usage: ci-shards.mjs plan --event <e> | check | verify --node <v> --event <e> --jobs <file>");
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main(process.argv.slice(2));
