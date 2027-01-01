import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { runCli } from "../../../src/bin/dacs.js";
import { evaluateDoctorProfile, formatDoctorText, runDoctor } from "../../../src/cli/doctor.js";
import {
  PHASE1_MODULE_VERSIONS,
  PHASE1_PROFILE_ID,
  PHASE1_PROFILE_REVISION,
} from "../../../src/ingress/v1/profile/policy.js";
import { DACS_STANDARD_PIN } from "../../../src/version.js";
import {
  TESTNET_PROFILE_TP1,
  TP1_APPROVED_IDENTITY_RECORD,
  TP1_BASE_REVISION,
  TP1_PROFILE_REVISION,
  TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES,
} from "../../../src/wire/profile.js";
// @ts-expect-error plain ESM seller module without declaration file
import { SELLER_PROFILE } from "../../../packages/dacs-seller/src/dacs/session-admission.mjs";

// @ts-expect-error plain ESM test helper without declaration file
import * as rawStandIn from "../cases/v2/stand-in.mjs";

interface SharedExample {
  readonly id: string;
  readonly rule: string;
  readonly input: { readonly peer?: { readonly rawUtf8Text?: string } };
  readonly expected: "accepted" | "refused";
  readonly word: string | null;
  readonly cause?: string;
  readonly next?: string;
}

const standIn = rawStandIn as { examples(rule?: string): readonly SharedExample[] };
const DISPLAY_CONTROL_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const ENCODER = new TextEncoder();

describe("root CLI profile checks", () => {
  it("doctor prints the active candidate profile as not enabled in text and JSON", async () => {
    const report = await runDoctor({
      offline: true, profile: {},
      now: () => new Date("2026-07-16T00:00:00.000Z"),
    });
    const text = formatDoctorText(report);

    expect(report.exitCode).toBe(5);
    expect(report.checks[0]?.id).toBe("runtime.node");
    expect(report.checks[3]?.id).toBe("profile.active");
    expect(report.checks[3]?.status).toBe("warn");
    expect(report.profile).toEqual({
      id: PHASE1_PROFILE_ID,
      revision: TP1_PROFILE_REVISION,
      standardRevision: DACS_STANDARD_PIN,
      versions: PHASE1_MODULE_VERSIONS,
      state: "candidate",
      enabled: false,
    });
    const lines = text.trimEnd().split("\n");
    expect(lines[3]).toBe(
      `profile: ${PHASE1_PROFILE_ID}@${TP1_PROFILE_REVISION} state=candidate enabled=false standard=${DACS_STANDARD_PIN} versions=CORE:0.3,DACS-1:0.7,DACS-2:0.6,DACS-3:0.5,DACS-4:0.8,DACS-5:0.5`,
    );
    expect(text).toContain("profile.active: warn - Active profile is candidate (not enabled)");
    expect(text).not.toContain("|");
    expect(text.replace(/\n/g, "")).not.toMatch(DISPLAY_CONTROL_CHARS);
  });

  it("doctor shows a qualified testnet profile as enabled", () => {
    const result = evaluateDoctorProfile(
      { enable: true },
      { id: PHASE1_PROFILE_ID, revision: PHASE1_PROFILE_REVISION, enabled: true },
    );

    expect(result.passed).toBe(true);
    expect(result.summary.state).toBe("qualified-testnet");
    expect(result.summary.enabled).toBe(true);
    expect(result.check.status).toBe("pass");
    expect(result.check.summary).toBe("Active profile is qualified-testnet (enabled)");
  });

  it("doctor refuses live enable on a candidate profile with exit 1", async () => {
    const report = await runDoctor({ offline: true, enable: true });
    const text = formatDoctorText(report);

    expect(report.exitCode).toBe(1);
    expect(report.profile.state).toBe("refused");
    expect(report.profile.enabled).toBe(false);
    expect(report.profile.refusal).toEqual({
      code: "PROFILE-CANDIDATE-NOT-ENABLED",
      cause: "denied",
      effect: "none",
      next: "stop",
    });
    expect(report.checks[3]?.status).toBe("fail");
    expect(text).toContain("refusal: code=PROFILE-CANDIDATE-NOT-ENABLED cause=denied effect=none next=stop");
  });

  it("doctor refuses each mismatched local profile setting in fixed order even offline", async () => {
    const cases: readonly [string, Record<string, unknown>, string, string, string, string][] = [
      ["id", { id: "other-id" }, "profile_id_mismatch", "conflict", "stop", "profile.id"],
      ["revision", { revision: "other-rev" }, "profile_revision_mismatch", "conflict", "stop", "profile.revision"],
      ["standardRevision", { standardRevision: "0".repeat(40) }, "profile_standard_revision_mismatch", "conflict", "stop", "profile.standardRevision"],
      ["documentVersions", { documentVersions: { ...PHASE1_MODULE_VERSIONS, CORE: "0.9" } }, "profile_versions_mismatch", "conflict", "stop", "profile.documentVersions"],
      ["chainIdentity", { chainIdentity: "a".repeat(64) }, "profile_chain_mismatch", "conflict", "stop", "profile.chainIdentity"],
      ["fixture chainIdentity", { chainIdentity: TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES[0] }, "profile_chain_mismatch", "conflict", "stop", "profile.chainIdentity"],
      ["enabled", { enabled: true }, "PROFILE-CANDIDATE-NOT-ENABLED", "denied", "stop", "profile.enabled"],
    ];

    for (const [label, profile, code, cause, next, field] of cases) {
      const report = await runDoctor({ offline: true, profile });
      const text = formatDoctorText(report);
      expect(report.exitCode, label).toBe(1);
      expect(report.profile.state, label).toBe("refused");
      expect(report.profile.refusal, label).toEqual({ code, cause, effect: "none", next, field });
      expect(text, label).toContain(`refusal: code=${code} cause=${cause} effect=none next=${next} field=${field}`);
    }

    const policyMismatch = await runDoctor({
      offline: true,
      localPolicyDigests: ["1".repeat(64)],
      profile: { policyDigest: "2".repeat(64) },
    });
    expect(policyMismatch.exitCode).toBe(1);
    expect(policyMismatch.profile.refusal).toEqual({
      code: "profile_policy_mismatch",
      cause: "conflict",
      effect: "none",
      next: "operator",
      field: "profile.policyDigest",
    });

    // Order check: id mismatch is reported before revision mismatch.
    const both = await runDoctor({
      offline: true,
      profile: { id: "wrong-id", revision: "wrong-rev" },
    });
    expect(both.profile.refusal?.code).toBe("profile_id_mismatch");
  });

  it("doctor refuses malformed local profile shapes before comparing values", async () => {
    const cases: readonly [string, unknown, string][] = [
      ["null", null, "profile"],
      ["string", "bad", "profile"],
      ["array", [], "profile"],
      ["unknown key", { extra: "val" }, "profile"],
      ["bad standardRevision hex", { standardRevision: "ABCD" }, "profile.standardRevision"],
      ["incomplete documentVersions", { documentVersions: { CORE: "0.3" } }, "profile.documentVersions"],
      ["bad chainIdentity hex", { chainIdentity: "not-hex" }, "profile.chainIdentity"],
      ["bad policyDigest hex", { policyDigest: "1".repeat(63) }, "profile.policyDigest"],
      ["non-boolean enabled", { enabled: "true" }, "profile.enabled"],
    ];

    for (const [label, profile, field] of cases) {
      const report = await runDoctor({
        offline: true,
        profile: profile as Record<string, unknown>,
      });
      expect(report.exitCode, label).toBe(1);
      expect(report.profile.refusal, label).toEqual({
        code: "seller_config_invalid",
        cause: "invalid",
        effect: "none",
        next: "stop",
        field,
      });
    }
  });

  it("doctor refuses disagreeing local policy digests with operator next step", async () => {
    const report = await runDoctor({
      offline: true,
      localPolicyDigests: ["1".repeat(64), "2".repeat(64)],
    });

    expect(report.exitCode).toBe(1);
    expect(report.profile.refusal).toEqual({
      code: "profile_policy_mismatch",
      cause: "conflict",
      effect: "none",
      next: "operator",
    });

    const malformed = await runDoctor({
      offline: true,
      localPolicyDigests: ["not-a-digest"],
    });
    expect(malformed.exitCode).toBe(1);
    expect(malformed.profile.refusal).toEqual({
      code: "profile_policy_invalid",
      cause: "invalid",
      effect: "none",
      next: "operator",
    });
  });

  it("doctor reports an unread kind as unsupported rather than pass or fail", async () => {
    const report = await runDoctor({ offline: true, profileKind: "future-kind" });
    const text = formatDoctorText(report);

    expect(report.exitCode).toBe(1);
    expect(report.checks[3]?.status).toBe("unsupported");
    expect(report.profile.refusal).toEqual({
      code: "unsupported-kind",
      cause: "unsupported",
      effect: "none",
      next: "stop",
    });
    expect(text).toContain("profile.active: unsupported - Profile kind is unsupported in this release");
    expect(text).toContain("detail: code=unsupported-kind cause=unsupported effect=none next=stop");
  });

  it("doctor profile refusal blocks secret reads, adapter, wallet and network calls and exits 1", async () => {
    const trapRead = vi.fn(() => {
      throw new Error("should not read secret file");
    });
    const envName = "UNSET_RPC_F00DFEED";
    const previous = process.env[envName];
    delete process.env[envName];
    let cliOut = "";
    let cliErr = "";
    try {
      const code = await runCli(
        ["doctor", "--json", "--wallet-secret-file", "/trap/secret-f00dfeed", "--rpc-env", envName],
        {
          stdout: (chunk) => {
            cliOut += chunk;
          },
          stderr: (chunk) => {
            cliErr += chunk;
          },
        },
        { profile: { revision: "wrong" }, readFile: trapRead },
      );
      expect(code).toBe(1);
      expect(trapRead).toHaveBeenCalledTimes(0);
      expect(cliOut).not.toContain("f00dfeed");
      expect(cliErr).toBe("");
    } finally {
      if (previous !== undefined) process.env[envName] = previous;
    }

    const adapterFactory = vi.fn(() => {
      throw new Error("adapterFactory should not be called");
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error("fetchImpl should not be called");
    });
    const report = await runDoctor({
      rpc: "https://node.example.invalid",
      walletSecret: "made-up-secret-word",
      adapterFactory,
      fetchImpl,
      profile: { revision: "wrong" },
    });

    expect(report.exitCode).toBe(1);
    expect(adapterFactory).toHaveBeenCalledTimes(0);
    expect(fetchImpl).toHaveBeenCalledTimes(0);
    expect(report.checks.find((c) => c.id === "rpc.reachable")?.status).toBe("skip");
    expect(report.checks.find((c) => c.id === "wallet.identity")?.status).toBe("skip");
    expect(JSON.stringify(report)).not.toContain("made-up-secret-word");
  });

  it("ordinary doctor keeps TP-1 option, environment and file errors", async () => {
    const cases: [string[], string][] = [
      [["--bad-flag"], "unknown option: --bad-flag"],
      [["--rpc-env", "DACS_TEST_UNSET_RPC"], "DACS_TEST_UNSET_RPC is not set"],
      [["--wallet-secret-env", "DACS_TEST_UNSET_KEY"], "DACS_TEST_UNSET_KEY is not set"],
      [["--rpc-file", "test-input"], "read failed for test-input"],
      [["--wallet-secret-file", "test-input"], "read failed for test-input"],
      [["--rpc-file", "test-input", "--wallet-secret-env", "A", "--wallet-secret-file", "B"], "read failed for test-input"],
    ];
    for (const [args, expected] of cases) {
      let stderr = "";
      const code = await runCli(["doctor", "--offline", ...args], {
        stdout: () => {}, stderr: (chunk) => { stderr += chunk; },
      }, { readFile: () => { throw new Error("read failed for test-input"); } });
      expect(code).toBe(2);
      expect(stderr.split("\n")[0]).toBe(expected);
    }
  });

  it("profile checks never repeat refused inputs, unknown flags, env names, file paths, unknown rails, secrets, keys or session codes", async () => {
    const marker = "f00dfeed";
    const usageCases: readonly [string[], string][] = [
      [["doctor", `--bad-${marker}`], "unknown option"],
      [["doctor", "--offline", "--wallet-secret-env", `SECRET_VAR_${marker}`], "--wallet-secret-env variable is not set"],
      [["doctor", "--offline", "--rpc-env", `RPC_VAR_${marker}`], "--rpc-env variable is not set"],
      [["doctor", "--offline", "--wallet-secret-file", `/no/such/path-${marker}`], "--wallet-secret-file could not be read"],
      [["doctor", "--offline", "--rpc-file", `/no/such/rpc-${marker}`], "--rpc-file could not be read"],
    ];

    for (const [args, expected] of usageCases) {
      let stdout = "";
      let stderr = "";
      const code = await runCli(args, {
        stdout: (c) => {
          stdout += c;
        },
        stderr: (c) => {
          stderr += c;
        },
      }, { profile: {} });
      expect(code, args.join(" ")).toBe(2);
      expect(stderr, args.join(" ")).toContain(expected);
      expect(stdout + stderr, args.join(" ")).not.toContain(marker);
      expect(stdout + stderr, args.join(" ")).not.toContain("ENOENT");
    }

    const report = await runDoctor({
      offline: true,
      walletSecret: `made-up-key-${marker}`,
      rail: `secret-rail-${marker}`,
      profile: { [`extra_${marker}`]: `session-${marker}` } as Record<string, unknown>,
    });
    const text = formatDoctorText(report);
    const json = JSON.stringify(report);

    expect(report.exitCode).toBe(1);
    expect(report.checks.find((c) => c.id === "rail.availability")?.data).toEqual({
      code: "unknown_rail",
      field: "rail",
    });
    expect(text).not.toContain(marker);
    expect(json).not.toContain(marker);
    expect(text).not.toContain("made-up-key");
    expect(json).not.toContain("made-up-key");
  });

  it("no command-line flag or environment variable overrides a doctor refusal", async () => {
    for (const flag of ["--skip-profile", "--force", "--allow-candidate", "--profile-override"]) {
      let stderr = "";
      const code = await runCli(["doctor", flag], {
        stdout: () => {},
        stderr: (c) => {
          stderr += c;
        },
      }, { profile: {} });
      expect(code, flag).toBe(2);
      expect(stderr, flag).toContain("unknown option");
      expect(stderr, flag).not.toContain(flag);
    }

    const envKeys = ["DACS_SKIP_PROFILE", "DACS_ALLOW_CANDIDATE", "DACS_PROFILE_OVERRIDE"];
    const previous = envKeys.map((k) => [k, process.env[k]] as const);
    try {
      for (const k of envKeys) process.env[k] = "1";
      const report = await runDoctor({ offline: true, enable: true });
      expect(report.exitCode).toBe(1);
      expect(report.profile.refusal?.code).toBe("PROFILE-CANDIDATE-NOT-ENABLED");
    } finally {
      for (const [k, v] of previous) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("packaged seller PROFILE.json equals core SDK standard pin, wire tuple and seller session profile", () => {
    const profileJson = JSON.parse(
      readFileSync(new URL("../../../packages/dacs-seller/PROFILE.json", import.meta.url), "utf8"),
    ) as { standardRevision: string; documentVersions: Record<string, string> };

    expect(profileJson.standardRevision).toBe(DACS_STANDARD_PIN);
    expect(TP1_BASE_REVISION).toBe(DACS_STANDARD_PIN);
    expect(SELLER_PROFILE.standardRevision).toBe(DACS_STANDARD_PIN);
    expect(profileJson.documentVersions).toEqual(TESTNET_PROFILE_TP1.tuple);
    expect(profileJson.documentVersions).toEqual(PHASE1_MODULE_VERSIONS);
    expect(SELLER_PROFILE.documentVersions).toEqual(profileJson.documentVersions);
    expect(TP1_APPROVED_IDENTITY_RECORD.chainIdentity).toMatch(/^[0-9a-f]{64}$/);
  });

  it("shared profile examples match every recorded answer", () => {
    const peerExamples = standIn.examples("profile.peer");
    const answeredIds: string[] = [];
    // The recorded answers are those of a program on the Phase 1 profile. This build is on TP-1 while Phase 1 is off.
    const phaseOne = { id: PHASE1_PROFILE_ID, revision: PHASE1_PROFILE_REVISION, enabled: false };
    const accepted = peerExamples.find((ex) => ex.expected === "accepted");
    expect(evaluateDoctorProfile({ peerProfile: ENCODER.encode(accepted?.input.peer?.rawUtf8Text) }).summary)
      .toMatchObject({ revision: TP1_PROFILE_REVISION, state: "refused", refusal: { code: "PROFILE-PEER-NEWER" } });

    for (const ex of peerExamples) {
      const rawText = ex.input.peer?.rawUtf8Text;
      expect(typeof rawText, ex.id).toBe("string");
      const result = evaluateDoctorProfile({ peerProfile: ENCODER.encode(rawText) }, phaseOne);
      answeredIds.push(ex.id);
      if (ex.expected === "accepted") {
        expect(result.passed, ex.id).toBe(true);
        expect(result.summary.state, ex.id).toBe("candidate");
        expect(result.summary.enabled, ex.id).toBe(false);
        expect(result.check.status, ex.id).toBe("warn");
      } else {
        expect(result.passed, ex.id).toBe(false);
        expect(result.check.status, ex.id).toBe("fail");
        expect(result.summary.refusal, ex.id).toEqual({
          code: ex.word,
          cause: ex.cause,
          effect: "none",
          next: ex.next,
        });
      }
    }

    expect(answeredIds).toEqual(peerExamples.map((e) => e.id));
    expect(peerExamples.length).toBe(9);
  });
});
