import { describe, expect, test } from "vitest";

import {
  DEFAULT_AGES,
  ageLimits,
  ageWords,
  readAgeSetting,
} from "../../src/credentials/ages.js";
import {
  CREDENTIAL_AGE_DAYS,
  DAY_SEC,
  DEFAULT_CREDENTIAL_AGE_DAYS,
} from "../../src/ingress/v1/contract/compatibility.js";

describe("DEFAULT_AGES and ageLimits", () => {
  test("default is 90 days for all and null for domain and lei", () => {
    expect(DEFAULT_AGES).toEqual({
      all: DEFAULT_CREDENTIAL_AGE_DAYS,
      domain: null,
      lei: null,
    });
    expect(DEFAULT_AGES.all).toBe(90);
    expect(Object.isFrozen(DEFAULT_AGES)).toBe(true);
    expect(ageLimits(DEFAULT_AGES)).toEqual({
      domain: 7_776_000,
      lei: 7_776_000,
    });
    expect(Object.isFrozen(ageLimits(DEFAULT_AGES))).toBe(true);
  });

  test("converts all and per-kind overrides to seconds", () => {
    expect(ageLimits({ all: 7, domain: null, lei: null })).toEqual({
      domain: 604_800,
      lei: 604_800,
    });
    expect(ageLimits({ all: 180, domain: null, lei: null })).toEqual({
      domain: 15_552_000,
      lei: 15_552_000,
    });
    expect(ageLimits({ all: 90, domain: 30, lei: 365 })).toEqual({
      domain: 2_592_000,
      lei: 31_536_000,
    });
    for (const days of CREDENTIAL_AGE_DAYS) {
      expect(ageLimits({ all: days, domain: null, lei: null })).toEqual({
        domain: days * DAY_SEC,
        lei: days * DAY_SEC,
      });
    }
  });
});

describe("readAgeSetting", () => {
  test("a purchase keeps its age settings when the next purchase takes a new choice", () => {
    const setting = { all: 90, domain: null, lei: null };
    const first = readAgeSetting(setting);
    expect(first).toEqual(readAgeSetting(undefined));
    if (!first.ok) throw new Error("expected the default setting");

    const choices = [1, 7, 30, 90, 180, 365];
    for (let days = 1; days <= 365; days++) {
      setting.all = days;
      const next = readAgeSetting(setting);
      expect(next.ok, String(days)).toBe(choices.includes(days));
      if (next.ok) {
        expect(ageLimits(next.value)).toEqual({ domain: days * 86_400, lei: days * 86_400 });
      }
    }
    expect(ageLimits(first.value)).toEqual({ domain: 7_776_000, lei: 7_776_000 });
  });

  test("returns frozen DEFAULT_AGES when nobody chose", () => {
    for (const input of [undefined, {}]) {
      const result = readAgeSetting(input);
      expect(result).toEqual({ ok: true, value: DEFAULT_AGES });
      if (result.ok) {
        expect(Object.isFrozen(result)).toBe(true);
        expect(Object.isFrozen(result.value)).toBe(true);
      }
    }
  });

  test("accepts null-prototype objects and fills missing all/domain/lei", () => {
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.domain = 30;
    const result = readAgeSetting(nullProto);
    expect(result).toEqual({
      ok: true,
      value: { all: 90, domain: 30, lei: null },
    });

    expect(readAgeSetting({ all: 7 })).toEqual({
      ok: true,
      value: { all: 7, domain: null, lei: null },
    });
    expect(readAgeSetting({ all: 90, domain: null, lei: 365 })).toEqual({
      ok: true,
      value: { all: 90, domain: null, lei: 365 },
    });
  });

  test("refuses disallowed ages with exact reasons and never repeats out-of-range values", () => {
    const two = readAgeSetting({ all: 2 });
    expect(two).toEqual({
      ok: false,
      error: {
        code: "REQUIREMENT-AGE-NOT-OFFERED",
        cause: "invalid",
        effect: "none",
        next: "stop",
        reason: "2 days can't be chosen. Choose 1, 7, 30, 90, 180 or 365 days.",
      },
    });

    const over = readAgeSetting({ all: 366 });
    expect(over).toEqual({
      ok: false,
      error: {
        code: "REQUIREMENT-AGE-NOT-OFFERED",
        cause: "invalid",
        effect: "none",
        next: "stop",
        reason: "366 days can't be chosen. The longest is 365 days.",
      },
    });

    const zero = readAgeSetting({ all: 0 });
    expect(zero).toMatchObject({
      ok: false,
      error: {
        code: "REQUIREMENT-AGE-NOT-OFFERED",
        reason: "0 days can't be chosen. Choose 1, 7, 30, 90, 180 or 365 days.",
      },
    });

    const nonWholeOrOther: unknown[] = [
      -1,
      -0,
      90.5,
      "90",
      "90d",
      "evil-value",
      null,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      100_000,
      undefined,
      true,
    ];
    for (const bad of nonWholeOrOther) {
      const result = readAgeSetting({ all: bad });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("REQUIREMENT-AGE-NOT-OFFERED");
        expect(result.error.reason).toBe(
          "This age can't be chosen. Choose 1, 7, 30, 90, 180 or 365 days.",
        );
      }
    }

    for (const bad of [2, 366, "30", 31]) {
      expect(readAgeSetting({ domain: bad }).ok).toBe(false);
      expect(readAgeSetting({ lei: bad }).ok).toBe(false);
    }
    expect(readAgeSetting({ domain: undefined }).ok).toBe(false);
    expect(readAgeSetting({ lei: undefined }).ok).toBe(false);
  });

  test("refuses non-plain objects, unknown members, __proto__, getters and proxies without running getters", () => {
    let getterCalled = 0;
    const withGetter = {};
    Object.defineProperty(withGetter, "all", {
      enumerable: true,
      get() {
        getterCalled += 1;
        return 90;
      },
    });
    const protoProp = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(protoProp, "__proto__", {
      value: 90,
      enumerable: true,
    });
    const hiddenProp = { all: 90 };
    Object.defineProperty(hiddenProp, "extra", {
      value: 1,
      enumerable: false,
    });
    const symbolProp = { [Symbol("extra")]: 1 };
    class CustomSetting {
      all = 90;
    }

    const badInputs: unknown[] = [
      null,
      "{\"all\":90}",
      "{\"all\":",
      90,
      [],
      [90],
      new Date(),
      new CustomSetting(),
      new Proxy({ all: 90 }, {}),
      { all: 90, social: 30 },
      { all: 90, domain: 30, lei: 180, extra: 7 },
      withGetter,
      protoProp,
      hiddenProp,
      symbolProp,
    ];

    for (const bad of badInputs) {
      const result = readAgeSetting(bad);
      expect(result).toEqual({
        ok: false,
        error: {
          code: "REQUIREMENT-AGE-NOT-OFFERED",
          cause: "invalid",
          effect: "none",
          next: "stop",
          reason: "This age setting has a part that this program doesn't know.",
        },
      });
    }
    expect(getterCalled).toBe(0);
  });

  test("does not throw on objects with many own keys", () => {
    const huge: Record<string, unknown> = {};
    for (let index = 0; index < 10_000; index += 1) {
      huge[`k${index}`] = index;
    }
    const result = readAgeSetting(huge);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("REQUIREMENT-AGE-NOT-OFFERED");
    }
  });
});

describe("ageWords", () => {
  test("produces exact sentences for all six values, both demandable states, and singular day", () => {
    for (const days of CREDENTIAL_AGE_DAYS) {
      const unit = days === 1 ? "1 day" : `${days} days`;
      const setting = { all: days, domain: null, lei: null };

      expect(ageWords(setting, false)).toEqual([
        `Accept credential checks up to ${unit} old. Shorter is safer; longer means fewer checks.`,
        "A credential that was withdrawn or sold within this time can still show as proven.",
        "For now this only changes what you see. It can't stop a purchase yet.",
        "A change counts for new purchases only.",
      ]);

      expect(ageWords(setting, true)).toEqual([
        `Accept credential checks up to ${unit} old. Shorter is safer; longer means fewer checks.`,
        "A credential that was withdrawn or sold within this time can still show as proven.",
        "A change counts for new purchases only.",
      ]);
    }
  });

  test("includes per-kind lines only when set apart, with LEI note when not demandable", () => {
    const split = { all: 90 as const, domain: 30 as const, lei: 180 as const };
    expect(ageWords(split, false)).toEqual([
      "Accept credential checks up to 90 days old. Shorter is safer; longer means fewer checks.",
      "Web domain: up to 30 days.",
      "Company number (LEI): up to 180 days. It isn't looked up yet.",
      "A credential that was withdrawn or sold within this time can still show as proven.",
      "For now this only changes what you see. It can't stop a purchase yet.",
      "A change counts for new purchases only.",
    ]);
    expect(ageWords(split, true)).toEqual([
      "Accept credential checks up to 90 days old. Shorter is safer; longer means fewer checks.",
      "Web domain: up to 30 days.",
      "Company number (LEI): up to 180 days.",
      "A credential that was withdrawn or sold within this time can still show as proven.",
      "A change counts for new purchases only.",
    ]);
    expect(ageWords({ all: 90, domain: 1, lei: 1 }, false)).toContain("Web domain: up to 1 day.");
    expect(ageWords({ all: 90, domain: 1, lei: 1 }, false)).toContain(
      "Company number (LEI): up to 1 day. It isn't looked up yet.",
    );
  });
});
