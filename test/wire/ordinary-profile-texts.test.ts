// The doctor and the TP-1 register describe the profile that ordinary messages carry.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { formatDoctorText, runDoctor } from "../../src/cli/doctor.js";
import { TP1_PROFILE_REVISION, TP1_WIRE_PROFILE_KEYS } from "../../src/wire/profile.js";

it("the SDK doctor names the revision of the running wire on a pass and on a refusal", async () => {
  for (const enable of [false, true]) {
    const report = await runDoctor({ offline: true, enable });
    expect(report.profile.state).toBe(enable ? "refused" : "candidate");
    expect(report.profile.revision).toBe(TP1_PROFILE_REVISION);
    expect(formatDoctorText(report)).toContain(`@${TP1_PROFILE_REVISION} state=`);
    expect(JSON.stringify(report)).not.toContain("PLACEHOLDER");
  }
});

it("the register's G4 row lists exactly the profile fields that signed messages carry", () => {
  const register = JSON.parse(readFileSync(new URL("../../conformance/tp1-register.json", import.meta.url), "utf8")) as { rows: { id: string; tp1: string }[] };
  const fields = /message carries \{([^}]+)\}/.exec(register.rows.find((row) => row.id === "G4")!.tp1)![1]!;
  expect(fields.split(", ").sort()).toEqual([...TP1_WIRE_PROFILE_KEYS].sort());
});
