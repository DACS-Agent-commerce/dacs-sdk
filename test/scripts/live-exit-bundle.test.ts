import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BASE_REQUIREMENT, requirementHash } from "../../src/credentials/requirement.js";
import type { CheckedCredential, ClaimedCredential } from "../../src/credentials/types.js";
import { credentialWords, NOT_GIVEN } from "../../src/credentials/words.js";
import { PHASE1_PROFILE_REVISION } from "../../src/ingress/v1/profile/policy.js";
import { TP1_APPROVED_CHAIN_IDENTITY as chain } from "../../src/wire/node-endpoint.js";

// Supply the reviewed builds and settings only to this reader of synthetic observations.
vi.mock("../../dist/ingress/v1/contract/compatibility.js", async original => ({
  ...await original<object>(), APPROVED_POLICY_DIGESTS: ["f".repeat(64)],
}));
vi.mock("../../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs", async original => {
  const { TP1_APPROVED_CHAIN_IDENTITY } = await import("../../src/wire/node-endpoint.js");
  return {
    ...await original<object>(),
    QUALIFIED_NODE_BUILDS: ["1.0.0-rc.5", "1.0.0-rc.9", "1.0.0-rc.10", "1.0.0-rc.11", "1.0.0", "1.1.0"].map(version => ({
      chainIdentity: TP1_APPROVED_CHAIN_IDENTITY, commit: "a".repeat(40), artifactSha256: "b".repeat(64),
      reportedVersion: version, dirty: version === "1.1.0", qualifiedOperations: ["fee", "nonce", "broadcast", "confirmation"],
    })),
  };
});

const modulePath = "../../scripts/check-live-exit-bundle.mjs";
const { checkLiveExitBundle } = await import(modulePath);
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const now = Date.UTC(2026, 3, 5);
const iso = (offset: number) => new Date(now + offset).toISOString();
const one = "https://one.example/", two = "https://two.example/";
const commit = "d".repeat(40);
const purchaseA = "pur_" + "A".repeat(16), purchaseB = "pur_" + "B".repeat(16);
const runId = "run-one";
const purchaseIds = {
  "purchase-a": purchaseA, "purchase-b": purchaseB,
  "buyer-not-listed": "pur_" + "D".repeat(16), "stopped-check": "pur_" + "S".repeat(16),
};
const action = (runId: string, nodeOrigin: string) => ({ runId, nodeOrigin, maxTotalDebitOs: "25000" });
const actions = {
  purchaseA: action("first", one), purchaseB: action("second", two),
  afterRemoval: action("off", two), controls: action("controls", one),
};
const authorization = {
  approvedBy: "owner", approvedAt: iso(-5000), candidateCommit: commit, dirtyNodeWaived: false,
  policyDigest: "f".repeat(64), authorizations: actions,
};
function node(origin: string, version = "1.0.0-rc.10") {
  return {
    origin, dirty: false, activeForks: { finalityProofs: true },
    record: {
      schema: "dacs-node-qualification-record/v1", version, chainIdentity: chain, reviewedRebuildSha256: "b".repeat(64),
      liveProof: {
        kind: "live-node-qualification-observation/v1", authorityClass: "live", commit: "a".repeat(40),
        evidenceDigest: "c".repeat(64), evidenceObservedAt: now - 4000, observedAt: now - 2000,
        qualifiedOperations: ["fee", "nonce", "broadcast", "confirmation"],
      },
    },
  };
}

const blocks = { startHeight: 10, height: 900, reachedTip: true, startedAt: now - 1000, endedAt: now };
const payment = { read: "verify-deal", result: "verified", code: "payment_only" };
const stop = { reason: "none" };
function artifact(purchaseId: string, passive: boolean, start: number) {
  return {
    exitCode: passive ? 1 : 0, walletRequests: passive ? 0 : 3, credentialReads: passive ? 0 : 1,
    result: {
      format: "dacs-testnet-buy-result/v1", startedAt: iso(start), endedAt: iso(start + 1000), purchaseId, stop,
      steps: passive ? [{ step: "readback", outcome: "incomplete", code: "payment_only" }]
        : [{ step: "verify-deal-poll", outcome: "ok", code: "authenticated_deliverable" }, { step: "readback", outcome: "ok" }],
      transactions: passive ? [] : [{ step: "payment-report", hash: sha(purchaseId) }],
      readback: [payment, { read: "status", result: "unknown", code: "stored_status_only" }],
      seller: { exitCode: passive ? null : 0 },
    },
  };
}
const bought = artifact(purchaseA, false, 0), read = artifact(purchaseA, true, 2000);
const off = {
  exitCode: 1, walletRequests: 0, credentialReads: 0,
  result: { ...artifact(purchaseB, true, 850000).result, purchaseId: null, steps: [], readback: [],
    stop: { reason: "refused", code: "ADMISSION-NOT-LISTED" } },
};
const delivery = {
  schema: "dacs-delivery-look/v1", operationId: purchaseB, accountId: "buyer-b", status: "settled_verified",
  stage: "delivered", paid: true,
  delivery: { present: true, status: "ready", fulfilmentId: "item", deliverableRef: "report", evidenceVerified: true, holdStatus: null },
};

const link = now - 86_400_000, until = link + 7_776_000_000;
function domain(host: string, decision: CheckedCredential["decision"], reason: CheckedCredential["reason"]) {
  const pass = decision === "pass", judgedAt = pass ? now : now + 5000;
  const saved: CheckedCredential = {
    standing: "checked", claim: "domain:" + host, decision, reason, controlled: pass, verifiedAt: pass ? link : null,
    validUntil: pass ? until : null, limitSec: 7_776_000, countsUntil: pass ? until : null, fetchedAt: judgedAt,
    readFor: pass ? "job-a" : "job-b", rules: { source: "in-code", version: 1, signedBy: null },
  };
  return { kind: "domain", standing: "checked", result: decision, reason, saved, ...credentialWords(saved, "seller", judgedAt) };
}
const proven = domain("alpha.example", "pass", "authenticated");
const different = domain("beta.example", "fail", "record-differs");
const absent = domain("gamma.example", "indeterminate", "no-longer-recorded");
const social: ClaimedCredential = { standing: "claimed", claim: "cci-web2:twitter:example", note: "listed" };
const claimed = { kind: "social", standing: "claimed", saved: social, result: null, reason: null, ...credentialWords(social, "seller", now) };
const missing = { kind: "lei", standing: "not given", saved: null, result: null, reason: null, words: NOT_GIVEN.lei, detail: null };
function checks(purchaseId: string, node: string, credentials: unknown[], judgedAt: number) {
  return {
    purchaseId, node, versionMatch: { revision: PHASE1_PROFILE_REVISION, admittedAt: judgedAt }, credentialRows: 1,
    credentials, judgedAt, requirementHash: requirementHash(BASE_REQUIREMENT),
    vetRecords: { buyer: { result: "pass", txRef: sha(node + "buyer") }, seller: { result: "pass", txRef: sha(node + "seller") } },
  };
}
const a = checks(purchaseA, one, [proven, claimed, missing], now);
const b = checks(purchaseB, two, [different, absent], now + 5000);
const seller = {
  control: "seller-not-listed", refusalCode: "ADMISSION-NOT-LISTED", purchaseId: null, walletRequests: 0, transactions: 0,
};
const buyer = {
  control: "buyer-not-listed", refusalCode: "buyer_access_closed", purchaseId: purchaseIds["buyer-not-listed"],
  signatureRequests: 1, paymentRequests: 0, transactions: 0,
};
const stopped = {
  control: "stopped-check", refusalCode: "expired", purchaseId: purchaseIds["stopped-check"], walletRequests: 0, transactions: 0,
  sameVetBytes: true, readsAfterRestart: 0, payment: { open: "none", signed: "none", claimed: "none" },
};
const gate = {
  control: "policy-gate", refusalCode: "PROFILE-LOCAL-CONTRADICTORY", purchaseId: null,
  walletRequests: 0, transactions: 0, nullPolicyRefused: "POLICY-NOT-APPROVED",
};
const complete = {
  authorization, "node-1-record": node(one), "node-2-record": node(two), "blocks-read": blocks,
  "purchase-a-result": bought, "purchase-a-readback": read, "purchase-a-checks": a,
  "purchase-b-result": artifact(purchaseB, false, 5000), "purchase-b-readback": artifact(purchaseB, true, 8000), "purchase-b-checks": b,
  "purchase-b-after-removal-readback": artifact(purchaseB, true, 11000), "purchase-b-after-removal-delivery-look": delivery,
  "off-list-buy-result": off, "control-seller-not-listed": seller, "control-buyer-not-listed": buyer,
  "control-stopped-check": stopped, "control-policy-gate": gate,
};
let dir: string;
const path = (key: string) => join(dir, key + ".json");
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "evidence-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Changes = Partial<Record<keyof typeof complete, object>>;
function bundle(changes: Changes = {}, fields: Record<string, unknown> = {}) {
  const contents = new Map<string, string>();
  const files = Object.entries({ ...complete, ...changes }).map(([key, data]) => {
    const bytes = JSON.stringify({ runId, ...data }) + "\n";
    contents.set(key, bytes);
    return { file: key + ".json", bytes: Buffer.byteLength(bytes), sha256: sha(bytes) };
  });
  const manifest = { schemaVersion: "1", runId, purchaseIds, hostId: "local", executorId: "operator", candidateCommit: commit,
    chainIdentity: chain, testKeysOnly: true, files, ...fields };
  contents.set("manifest", JSON.stringify(manifest) + "\n");
  return { files, contents };
}
function seal(changes: Changes = {}, fields: Record<string, unknown> = {}, previous?: Map<string, string>) {
  const { files, contents } = bundle(changes, fields);
  for (const [key, bytes] of contents) {
    if (previous?.get(key) === bytes) continue;
    writeFileSync(path(key), bytes, { mode: 0o600 });
    previous?.set(key, bytes);
  }
  return files;
}
function accepts() {
  expect(checkLiveExitBundle(dir)).toEqual({ ok: true, value: { manifestSha256: sha(readFileSync(path("manifest"))), hostId: "local" } });
}
function refuses(code: string) {
  const answer = checkLiveExitBundle(dir);
  expect(answer).toEqual({ ok: false, error: { code, message: expect.any(String) } });
  return answer.error.message;
}
function cases(code: string, rows: Changes[]) {
  const previous = new Map<string, string>();
  for (const changes of rows) {
    seal(changes, {}, previous);
    refuses(code);
  }
}

it("accepts a complete private bundle and leaves its bytes alone", () => {
  expect(seal()).toHaveLength(17);
  const snapshot = () => readdirSync(dir).map(name => sha(readFileSync(join(dir, name))));
  const before = snapshot();
  accepts();
  accepts();
  expect(snapshot()).toEqual(before);
});

it("refuses unreadable files, invalid JSON, oversized input and unsafe names first", () => {
  const invalid = () => refuses("bundle-unreadable");
  invalid();
  const previous = new Map<string, string>();
  seal({}, { testKeysOnly: false }, previous);
  for (const bad of ["{", '{"a":1,"a":2}', "\uFEFF{}", Buffer.from([0xff]), " ".repeat(1_048_575) + "{}"]) {
    writeFileSync(path("authorization"), bad);
    invalid();
  }
  writeFileSync(path("manifest"), "{");
  invalid();
  previous.delete("authorization");
  seal({}, { schemaVersion: "2" }, previous);
  invalid();
  for (const file of ["../other.json", "/other.json", "other/size.json"]) {
    seal({}, { files: [{ file }] }, previous);
    invalid();
  }
  seal({}, {}, previous);
  unlinkSync(path("authorization"));
  symlinkSync(path("blocks-read"), path("authorization"));
  invalid();
});

it("refuses secret markers before digest mismatches with one fixed message", () => {
  seal({}, { testKeysOnly: false });
  const message = refuses("secret-material-present");
  seal();
  for (const marker of ["mnemonic", "private_key", "privateKey", "seed", "passphrase", "handoff_secret", "handoffSecret",
    "handoff-secret", "-----BEGIN PRIVATE KEY-----", "Authorization: Bearer", "authorization: basic", "mne\\u006donic"]) {
    writeFileSync(path("authorization"), '{"field":"' + marker + '"}');
    expect(refuses("secret-material-present")).toBe(message);
    expect(message).not.toContain(marker);
  }
});

it("requires every named file exactly once at its indexed length and digest", () => {
  const previous = new Map<string, string>();
  const files = seal({}, {}, previous);
  const invalid = () => refuses("bundle-incomplete");
  for (const row of files) {
    const file = join(dir, row.file), bytes = readFileSync(file);
    unlinkSync(file);
    invalid();
    writeFileSync(file, bytes);
  }
  writeFileSync(path("blocks-read"), readFileSync(path("blocks-read"), "utf8").replace("900", "901"));
  invalid();
  previous.delete("blocks-read");
  seal({}, { files: files.slice(1) }, previous);
  invalid();
  seal({}, { files: [...files.slice(1), files[1]] }, previous);
  invalid();
  seal({}, { files: files.map(f => ({ ...f, bytes: f.bytes + 1 })) }, previous);
  invalid();
  seal({}, {}, previous);
  writeFileSync(path("extra"), "{}");
  invalid();
});

const fileNames = [...Object.keys(complete), "manifest"];
const forRun = (id: unknown) => Object.fromEntries(Object.entries(complete).map(([name, data]) => [name, { ...data, runId: id }]));

it.each([runId, "run-two"].flatMap(id => fileNames.map(name => ({ id, name }))))(
  "requires the run ID of $id on $name", ({ id, name }) => {
    const files = forRun(id);
    const previous = new Map<string, string>();
    for (const bad of [undefined, id === runId ? "run-two" : runId]) {
      if (name === "manifest") seal(files, { runId: bad }, previous);
      else seal({ ...files, [name]: { ...files[name], runId: bad } }, { runId: id }, previous);
      refuses("bundle-incomplete");
    }
  },
);

it("accepts a second complete run with its own ID", () => {
  seal(forRun("run-two"), { runId: "run-two" });
  accepts();
});

it.each([undefined, "", " ", " padded ", 1])("requires a valid run ID when every file has %j", bad => {
  seal(forRun(bad), { runId: bad });
  refuses("bundle-incomplete");
});

it.each(["purchase-a", "purchase-b"] as const)("matches each saved operation ID for %s", name => {
  const other = name === "purchase-a" ? purchaseB : purchaseA;
  const previous = new Map<string, string>();
  for (const purchaseId of [undefined, other]) {
    const checks = complete[`${name}-checks`];
    seal({ [name + "-checks"]: { ...checks, purchaseId } }, {}, previous);
    refuses("purchase-not-verified");
    seal({}, { purchaseIds: { ...purchaseIds, [name]: purchaseId } }, previous);
    refuses("purchase-not-verified");
    for (const key of [`${name}-result`, `${name}-readback`] as const) {
      const file = complete[key];
      seal({ [key]: { ...file, result: { ...file.result, purchaseId } } }, {}, previous);
      refuses("purchase-not-verified");
    }
  }
});

it("ties both observations after removal to the paid operation", () => {
  const after = complete["purchase-b-after-removal-readback"];
  for (const purchaseId of [undefined, purchaseA]) {
    cases("removal-not-proven", [
      { "purchase-b-after-removal-readback": { ...after, result: { ...after.result, purchaseId } } },
      { "purchase-b-after-removal-delivery-look": { ...delivery, operationId: purchaseId } },
    ]);
  }
});

it.each(["buyer-not-listed", "stopped-check"] as const)("requires a separate saved operation for %s", name => {
  const previous = new Map<string, string>();
  const key = `control-${name}` as const;
  const other = purchaseIds[name === "buyer-not-listed" ? "stopped-check" : "buyer-not-listed"];
  for (const purchaseId of [undefined, other]) {
    seal({ [key]: { ...complete[key], purchaseId } }, {}, previous);
    refuses("control-failed");
    seal({}, { purchaseIds: { ...purchaseIds, [name]: purchaseId } }, previous);
    refuses("control-failed");
  }
  for (const purchaseId of ["invalid", purchaseA, other]) {
    seal({ [key]: { ...complete[key], purchaseId } }, { purchaseIds: { ...purchaseIds, [name]: purchaseId } }, previous);
    refuses("control-failed");
  }
});

it("requires no purchase for refusals before creation", () => {
  cases("control-failed", [
    { "control-seller-not-listed": { ...seller, purchaseId: purchaseA } },
    { "control-policy-gate": { ...gate, purchaseId: undefined } },
  ]);
  cases("removal-not-proven", [undefined, purchaseB].map(purchaseId => ({
    "off-list-buy-result": { ...off, result: { ...off.result, purchaseId } },
  })));
});

it("requires four separate dated authorizations with positive bounded decimal ceilings", () => {
  const { purchaseA, purchaseB, controls } = actions;
  const change = (patch: object) => ({ authorization: { ...authorization, ...patch } });
  cases("authorization-invalid", [
    change({ authorizations: { purchaseA, purchaseB, controls } }),
    change({ authorizations: { ...actions, purchaseB: purchaseA } }),
    ...["0", "-1", "3e2", "18000000001", 100].map(maxTotalDebitOs =>
      change({ authorizations: { ...actions, purchaseA: { ...purchaseA, maxTotalDebitOs } } })),
    change({ approvedBy: "" }), change({ approvedAt: "2026-02-31T12:00:00Z" }), change({ approvedAt: iso(1000) }),
    change({ candidateCommit: "1".repeat(40) }), change({ policyDigest: "0".repeat(64) }),
  ]);
});

it("requires separate reviewed testnet nodes at the numeric release floor with finality active", () => {
  const n = node(one), previous = new Map<string, string>();
  const code = "network-or-node-invalid";
  seal({}, { chainIdentity: "foreign" }, previous);
  refuses(code);
  for (const version of ["1.0.0-rc.10", "1.0.0-rc.11", "1.0.0"]) {
    seal({ "node-1-record": node(one, version) }, {}, previous);
    accepts();
  }
  const dirty = { ...node(one, "1.1.0"), dirty: true };
  seal({ "node-1-record": dirty, authorization: { ...authorization, dirtyNodeWaived: true } }, {}, previous);
  accepts();
  cases(code, [
    ...["0.9.9 RC", "1.0.0-rc.5", "1.0.0-rc.9", "1.0.0-rc.010", "1.2.0"].map(version => ({ "node-1-record": node(one, version) })),
    { "node-1-record": { ...n, record: { ...n.record, chainIdentity: "0".repeat(64) } } },
    { "node-1-record": dirty }, { "node-1-record": { ...n, activeForks: {} } },
    { "node-1-record": { ...n, activeForks: { finalityProofs: false } } },
    { "node-1-record": { ...n, record: { ...n.record, liveProof: {} } } },
    ...[one, "https://one.example:8443/", "https://two.example/x"].map(origin => ({
      "node-2-record": node(origin), authorization: { ...authorization, authorizations: {
        ...actions, purchaseB: action("second", origin), afterRemoval: action("off", origin),
      } },
    })),
  ]);
});

it.each(["node-1-record", "node-2-record"] as const)("bounds %s by approval and block reading", key => {
  const { record } = complete[key];
  const previous = new Map<string, string>();
  const observe = (observedAt: number) => seal({
    [key]: { ...complete[key], record: { ...record, liveProof: { ...record.liveProof, observedAt } } },
  }, {}, previous);
  for (const at of [Date.parse(authorization.approvedAt), blocks.startedAt]) {
    observe(at);
    accepts();
  }
  for (const at of [Date.parse(authorization.approvedAt) - 1, blocks.startedAt + 1]) {
    observe(at);
    refuses("network-or-node-invalid");
  }
});

it.each(["purchase-a", "purchase-b"] as const)("orders admission and judgement within %s", name => {
  const key = `${name}-checks` as const;
  const checks = complete[key], start = checks.judgedAt, end = start + 1000;
  const at = (admittedAt: unknown, judgedAt: unknown) =>
    ({ [key]: { ...checks, versionMatch: { ...checks.versionMatch, admittedAt }, judgedAt } });
  const previous = new Map<string, string>();
  for (const good of [at(start, start), at(start, end), at(end, end)]) {
    seal(good, {}, previous);
    accepts();
  }
  cases("purchase-not-verified", [
    at(start - 1, start), at(start + 1, start), at(end, end + 1), at(undefined, start), at(start, String(end)),
  ]);
});

it("keeps every unknown run or payment observation open before judging purchase results", () => {
  const unknown = { result: { stop: { reason: "unknown-outcome" } } };
  cases("unresolved-unknown-outcome", [
    { "purchase-a-result": unknown }, { "purchase-a-readback": unknown }, { "purchase-b-result": unknown },
    { "purchase-b-readback": unknown }, { "purchase-b-after-removal-readback": unknown }, { "off-list-buy-result": unknown },
  ]);
});

it("requires verified purchases, passive payment observations and the matching saved checks", () => {
  cases("purchase-not-verified", [
    { "purchase-a-result": { ...bought, exitCode: 1 } },
    { "purchase-a-result": { ...bought, result: { ...bought.result, steps: [] } } },
    { "purchase-a-readback": { ...read, result: { ...read.result, readback: [] } } },
    { "purchase-a-readback": { ...read, result: { ...read.result, purchaseId: purchaseB } } },
    { "purchase-a-readback": { ...read, credentialReads: 1 } }, { "purchase-a-readback": { ...read, walletRequests: 1 } },
    { "purchase-a-checks": { ...a, credentialRows: 2 } }, { "purchase-b-checks": { ...b, node: one } },
    { "purchase-a-checks": { ...a, vetRecords: { buyer: a.vetRecords.buyer } } },
    { "purchase-b-checks": { ...b, versionMatch: { ...b.versionMatch, revision: "other" } } },
    { "blocks-read": { ...blocks, reachedTip: false } },
  ]);
});

it("recreates each credential label, link date and lifetime from the saved answer", () => {
  const first = (row: unknown) => ({ "purchase-a-checks": { ...a, credentials: [row, claimed, missing] } });
  cases("credentials-not-shown", [
    { "purchase-b-checks": { ...b, credentials: [{ ...different, words: absent.words }, absent] } },
    { "purchase-b-checks": { ...b, credentials: [different, { ...absent, words: different.words }] } },
    { "purchase-a-checks": { ...a, credentials: [proven, { ...claimed, words: proven.words }, missing] } },
    { "purchase-a-checks": { ...a, credentials: [proven, claimed] } },
    first({ ...proven, words: credentialWords({ ...proven.saved, verifiedAt: now }, "seller", now).words }),
    first({ ...proven, detail: null }), first({ ...proven, saved: { ...proven.saved, verifiedAt: null } }),
    first({ ...proven, saved: { ...proven.saved, countsUntil: until - 1 } }),
    first({ ...proven, words: "verified" }), first({ ...proven, result: "fail" }),
    { "purchase-b-checks": { ...b, requirementHash: sha("extra") } },
    { "purchase-b-checks": { ...b, credentials: [different, { ...absent, reason: "other-account" }] } },
  ]);
});

it("requires the paid delivery and a refused unpaid attempt after removal, including at the window boundary", () => {
  const expired = { purchaseId: purchaseB, notRun: "token-window-over", preparedAt: now + 5000, checkedAt: now + 845_000 };
  seal({ "purchase-b-after-removal-readback": expired });
  accepts();
  cases("removal-not-proven", [
    { "purchase-b-after-removal-delivery-look": { ...delivery, delivery: { ...delivery.delivery, evidenceVerified: false } } },
    { "purchase-b-after-removal-delivery-look": { ...delivery, operationId: purchaseA } },
    { "purchase-b-after-removal-readback": { ...expired, checkedAt: expired.checkedAt - 1 } },
    { "purchase-b-after-removal-readback": { ...expired, purchaseId: purchaseA } },
    { "purchase-b-after-removal-readback": { ...expired, purchaseId: undefined } },
    { "purchase-b-after-removal-readback": { ...expired, extra: true } },
    { "purchase-b-after-removal-readback": { ...expired, preparedAt: "0" } },
    { "purchase-b-after-removal-readback": { ...expired, checkedAt: -1 } },
    { "purchase-b-after-removal-readback": { ...read, credentialReads: 1 } },
    { "off-list-buy-result": { ...off, result: { ...off.result, stop: { reason: "refused", code: "other" } } } },
    { "off-list-buy-result": { ...off, result: { ...off.result, transactions: bought.result.transactions } } },
    { "off-list-buy-result": { ...off, walletRequests: 1 } },
  ]);
});

it("requires the exact admission refusal before purchase creation", () => {
  const step = { step: "prepare", outcome: "refused", code: off.result.stop.code };
  const change = (patch: object) => ({ "off-list-buy-result": { ...off, result: { ...off.result, ...patch } } });
  seal(change({ steps: [{ step: "seller-ready", outcome: "ok" }, step] }));
  accepts();
  cases("removal-not-proven", [
    change({ stop: { reason: "refused", code: "unknown_error" } }),
    change({ steps: [{ ...step, code: "unknown_error" }] }),
    change({ steps: [{ ...step, step: "payment-handoff" }] }),
    change({ steps: [{ ...step, outcome: "ok" }] }),
    change({ readback: [payment] }),
    change({ steps: [step, { step: "seller-stop", outcome: "unknown" }] }),
    ...["agreement-begin-request", "agreement-begin-accept", "agreement-identity", "agreement-delegation",
      "agreement-identity-accept", "agreement-context-accept", "agreement-plan", "agreement-submit", "readback",
      "payment-approval", "payment-handoff", "payment-report", "verify-deal-poll"].map(name =>
      change({ steps: [step, { step: name, outcome: "ok" }] })),
  ]);
  cases("control-failed", [{ "control-seller-not-listed": { ...seller, refusalCode: "unknown_error" } }]);
});

it.each(["purchase-a", "purchase-b"] as const)("keeps %s Vet references separate from both payments", name => {
  const key = `${name}-checks` as const;
  const checks = complete[key];
  for (const txRef of [sha(purchaseA), sha(purchaseB)]) {
    const vetRecords = { ...checks.vetRecords, buyer: { result: "pass", txRef } };
    seal({ [key]: { ...checks, vetRecords } });
    refuses("purchase-not-verified");
  }
});

it("keeps agreement references separate from evaluation and payment references across purchases", () => {
  const change = (hash: string) => changeBuy({
    transactions: [{ step: "agreement-submit", hash }, ...bought.result.transactions],
  });
  seal(change(sha("agreement")));
  accepts();
  cases(purchaseError, [a.vetRecords.buyer.txRef, b.vetRecords.seller.txRef, sha(purchaseA), sha(purchaseB)].map(change));
  const boughtB = complete["purchase-b-result"];
  const sameAgreement = sha("agreement");
  seal({
    ...change(sameAgreement),
    "purchase-b-result": { ...boughtB, result: { ...boughtB.result,
      transactions: [{ step: "agreement-submit", hash: sameAgreement }, ...boughtB.result.transactions] } },
  });
  refuses(purchaseError);
});

it("allows only the request signature and no payment when buyer access is closed", () => {
  seal({ "control-buyer-not-listed": { ...buyer, signatureRequests: 0 } });
  accepts();
  const change = (patch: object) => ({ "control-buyer-not-listed": { ...buyer, ...patch } });
  cases("control-failed", [
    ...[undefined, -1, 0.5, 2, "1"].map(signatureRequests => change({ signatureRequests })),
    ...[undefined, 1, "0"].map(paymentRequests => change({ paymentRequests })),
    change({ transactions: 1 }), change({ walletRequests: 2 }),
  ]);
});

it("requires expiry before approval with no open, signed or claimed payment", () => {
  const change = (patch: object) => ({ "control-stopped-check": { ...stopped, ...patch } });
  cases("control-failed", [
    ...["cancelled", "pay_time_over", "unknown_error", undefined].map(refusalCode => change({ refusalCode })),
    change({ walletRequests: 1 }), change({ payment: undefined }),
    ...["open", "signed", "claimed"].flatMap(key =>
      [undefined, "unknown", "present"].map(value => change({ payment: { ...stopped.payment, [key]: value } }))),
  ]);
});

it("requires four unpaid controls with no repeated reads and the same Vet bytes", () => {
  seal({ "control-policy-gate": { ...gate, refusalCode: "PROFILE-CHAIN-MISMATCH" } });
  accepts();
  cases("control-failed", [
    { "control-seller-not-listed": { ...seller, control: buyer.control } },
    { "control-seller-not-listed": { ...seller, walletRequests: 1 } },
    { "control-buyer-not-listed": { ...buyer, refusalCode: "other" } },
    { "control-stopped-check": { ...stopped, readsAfterRestart: 1 } },
    { "control-stopped-check": { ...stopped, sameVetBytes: false } },
    { "control-stopped-check": { ...stopped, refusalCode: "unknown" } },
    { "control-policy-gate": { ...gate, nullPolicyRefused: null } },
    { "control-policy-gate": { ...gate, transactions: 1 } },
  ]);
});

const changeBuy = (fields: object) => ({ "purchase-a-result": { ...bought, result: { ...bought.result, ...fields } } });
const changeLook = (fields: object) => ({ "purchase-b-after-removal-delivery-look": { ...delivery, ...fields } });
const changeBuyerVet = (fields: object) => ({
  "purchase-a-checks": { ...a, vetRecords: { ...a.vetRecords, buyer: { ...a.vetRecords.buyer, ...fields } } },
});
const asFirst = (run: typeof bought) => ({ ...run, result: { ...run.result, purchaseId: purchaseA } });
const short = { ...proven.saved, countsUntil: until - 1 };
const shortened = { ...proven, saved: short, ...credentialWords(short, "seller", now) };
const firstNode = complete["node-1-record"];
const early = { ...firstNode.record.liveProof, observedAt: Date.parse(authorization.approvedAt) - 1 };
const purchaseError = "purchase-not-verified", removalError = "removal-not-proven", networkError = "network-or-node-invalid";
const rules: [string, string, Changes, Record<string, unknown>?][] = [
  ["a verified payment row", purchaseError, changeBuy({ readback: [{ ...payment, result: "unknown" }, bought.result.readback[1]] })],
  ["an authenticated deliverable", purchaseError, changeBuy({ steps: [{ ...bought.result.steps[0], code: "payment_only" }] })],
  ["no stop during purchase", purchaseError, changeBuy({ stop: { reason: "deadline" } })],
  ["success for every step", purchaseError, changeBuy({ steps: [bought.result.steps[0], { step: "readback", outcome: "incomplete" }] })],
  ["payment evidence during purchase", purchaseError, changeBuy({ readback: [] })],
  ["a passive read without transactions", purchaseError, {
    "purchase-a-readback": { ...read, result: { ...read.result, transactions: bought.result.transactions } },
  }],
  ["a passing Vet result", purchaseError, changeBuyerVet({ result: "fail" })],
  ["two distinct purchases", purchaseError, {
    "purchase-b-result": asFirst(complete["purchase-b-result"]), "purchase-b-readback": asFirst(complete["purchase-b-readback"]),
    "purchase-b-checks": { ...b, purchaseId: purchaseA },
    "purchase-b-after-removal-readback": asFirst(complete["purchase-b-after-removal-readback"]),
    ...changeLook({ operationId: purchaseA }),
  }, { purchaseIds: { ...purchaseIds, "purchase-b": purchaseA } }],
  ["four distinct Vet references", purchaseError, changeBuyerVet({ txRef: b.vetRecords.seller.txRef })],
  ["two distinct payments", purchaseError, changeBuy({ transactions: complete["purchase-b-result"].result.transactions })],
  ["the full credential lifetime", "credentials-not-shown", {
    "purchase-a-checks": { ...a, credentials: [shortened, claimed, missing] },
  }],
  ["a paid delivery", removalError, changeLook({ paid: false })],
  ["a delivery without a hold", removalError, changeLook({ delivery: { ...delivery.delivery, holdStatus: "held" } })],
  ["the authorized node", networkError, {
    authorization: { ...authorization, authorizations: { ...actions, purchaseA: action("first", two) } },
  }],
  ["node observation after approval", networkError, {
    "node-1-record": { ...firstNode, record: { ...firstNode.record, liveProof: early } },
  }],
  ["the second purchase after the first read", purchaseError, {
    "purchase-a-readback": { ...read, result: { ...read.result, endedAt: iso(5001) } },
  }],
];
it.each(rules)("requires %s", (_rule, code, changes, fields) => {
  seal(changes, fields);
  refuses(code);
});

it.each(fileNames)("restarts the writer after saving %s without repeating a write", key => {
  const { contents } = bundle();
  for (const [name, bytes] of contents) {
    if (name === key) break;
    writeFileSync(path(name), bytes, { mode: 0o600 });
  }
  const bytes = contents.get(key)!;
  const writer = `
    const fs = require("node:fs");
    const file = process.argv[1];
    if (fs.existsSync(file)) process.stdout.write(fs.readFileSync(file));
    else {
      fs.writeFileSync(file, fs.readFileSync(0), { mode: 0o600, flag: "wx", flush: true });
      process.kill(process.pid, "SIGKILL");
    }
  `;
  const run = (input: string) => spawnSync(process.execPath, ["-e", writer, path(key)], { input, encoding: "utf8" });
  expect(run(bytes).signal).toBe("SIGKILL");
  const answer = checkLiveExitBundle(dir);
  const restarted = run("second write");
  expect(restarted.status).toBe(0);
  expect(restarted.stdout).toBe(bytes);
  expect(checkLiveExitBundle(dir)).toEqual(answer);
  if (key === "manifest") accepts();
  else refuses("bundle-unreadable");
}, 60_000);
