import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// The repository smoke scan reads this file. These samples are comments, strings,
// templates, and regexes, so none of them is a focused test.
// it.only( fit( fdescribe(
/* it.only( fit( fdescribe( */
const markerText = "it.only( fit( fdescribe(";
const markerTemplate = `it.only( fit( fdescribe(`;
const markerRegexes = [/.only()/, /fit()/, /fdescribe()/];
void markerText;
void markerTemplate;
void markerRegexes;

const SHA = "0123456789abcdef0123456789abcdef01234567";
const modulePath = "../../scripts/verify-offline-ci-health.mjs";
const scriptPath = fileURLToPath(new URL("../../scripts/verify-offline-ci-health.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

interface Finding {
  rule: string;
  path: string;
  line: number;
  column: number;
  message: string;
}
interface Checker {
  RULE_UNPINNED_USES: string;
  RULE_MISSING_JOB_TIMEOUT: string;
  RULE_NPM_WITHOUT_IGNORE_SCRIPTS: string;
  RULE_FOCUSED_TEST: string;
  checkUnpinnedUses: (source: string, filePath?: string) => Finding[];
  checkJobTimeouts: (source: string, filePath?: string) => Finding[];
  checkNpmIgnoreScripts: (source: string, filePath?: string) => Finding[];
  checkFocusedTests: (source: string, filePath?: string) => Finding[];
  checkWorkflow: (source: string, filePath?: string) => Finding[];
  formatReport: (findings: readonly Finding[], mode?: "text" | "json") => string;
  execute: (argv: readonly string[], cwd?: string) => { exitCode: number; stdout: string; stderr: string };
}
const checker = await import(modulePath) as Checker;
const {
  RULE_UNPINNED_USES,
  RULE_MISSING_JOB_TIMEOUT,
  RULE_NPM_WITHOUT_IGNORE_SCRIPTS,
  RULE_FOCUSED_TEST,
  checkUnpinnedUses,
  checkJobTimeouts,
  checkNpmIgnoreScripts,
  checkFocusedTests,
  checkWorkflow,
  formatReport,
  execute,
} = checker;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "dacs-offline-ci-"));
  roots.push(root);
  return root;
}

function locate(source: string, needle: string, occurrence = 1): { line: number; column: number } {
  const lines = source.split("\n");
  let seen = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const column = lines[index]?.indexOf(needle) ?? -1;
    if (column < 0) continue;
    seen += 1;
    if (seen === occurrence) return { line: index + 1, column: column + 1 };
  }
  throw new Error(`missing ${JSON.stringify(needle)} occurrence ${occurrence}`);
}

function expectAt(findings: Finding[], rule: string, source: string, needle: string, occurrence = 1): void {
  const at = locate(source, needle, occurrence);
  const match = findings.find((item) => item.rule === rule && item.line === at.line && item.column === at.column);
  expect(match, JSON.stringify(findings, null, 2)).toMatchObject({ rule, path: expect.any(String), line: at.line, column: at.column });
}

function runCli(args: string[], cwd: string) {
  return spawnSync(process.execPath, [scriptPath, ...args], { cwd, encoding: "utf8" });
}

describe("unpinned uses refs", () => {
  const pinned = [
    `actions/checkout@${SHA}`,
    `actions/checkout@${SHA.toUpperCase()}`,
    `owner/repo/path/to/action@${SHA}`,
    `owner/repo/.github/workflows/called.yml@${SHA}`,
    "./.github/workflows/child.yml",
    "./actions/setup",
    "./action@v1",
  ];

  it.each(pinned)("accepts %s", (ref) => {
    const source = ["jobs:", "  build:", "    timeout-minutes: 5", "    steps:", `      - uses: ${ref}`].join("\n");
    expect(checkUnpinnedUses(source, "clean.yml")).toEqual([]);
  });

  it("accepts a quoted local path and a single-quoted SHA", () => {
    const source = [
      "jobs:",
      "  build:",
      "    timeout-minutes: 5",
      "    steps:",
      "      - uses: \"./.github/workflows/child.yml\"",
      "      - uses: 'actions/checkout@" + SHA + "'",
    ].join("\n");
    expect(checkUnpinnedUses(source, "quoted.yml")).toEqual([]);
  });

  const unpinned = [
    "actions/checkout@v4",
    "actions/checkout@main",
    `actions/checkout@${SHA.slice(0, 7)}`,
    `actions/checkout@${SHA.slice(0, 39)}`,
    `actions/checkout@${SHA}a`,
    "actions/checkout",
    "../.github/workflows/child.yml",
    ".github/workflows/child.yml",
    "docker://alpine:3.20",
    `actions/checkout@${"g".repeat(40)}`,
    "${{ matrix.action }}",
    "",
  ];

  it.each(unpinned)("rejects %s", (ref) => {
    const source = ["jobs:", "  build:", "    timeout-minutes: 5", "    steps:", `      - uses: ${ref}`].join("\n");
    const findings = checkUnpinnedUses(source, "loose.yml");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ rule: RULE_UNPINNED_USES, path: "loose.yml" });
    expect(findings[0]?.message).toContain(`action ref "${ref.trim()}"`);
    if (ref.trim() !== "") expectAt(findings, RULE_UNPINNED_USES, source, ref.trim());
  });

  it("points a folded ref at the line that contains it and ignores a comment", () => {
    const source = [
      "jobs:",
      "  build:",
      "    timeout-minutes: 5",
      "    steps:",
      "      - uses: >-",
      "          actions/checkout@v4",
      "      - uses: actions/checkout@" + SHA + " # v4",
    ].join("\n");
    const findings = checkUnpinnedUses(source, "fold.yml");
    expect(findings).toHaveLength(1);
    expectAt(findings, RULE_UNPINNED_USES, source, "actions/checkout@v4");
  });

  it("does not read uses: text that only appears inside a run script", () => {
    const source = [
      "jobs:",
      "  build:",
      "    timeout-minutes: 5",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: echo \"uses: actions/checkout@v1\"",
      "      - run: |",
      "          echo \"uses: actions/checkout@v1\"",
      "          echo \"jobs:\"",
      "          echo \"  other:\"",
    ].join("\n");
    expect(checkWorkflow(source, "echo.yml")).toEqual([]);
  });
});

describe("job timeout-minutes", () => {
  it("requires a timeout on every job, including a reusable-workflow caller", () => {
    const source = [
      "jobs:",
      "  held:",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 15",
      "    steps:",
      "      - run: npm test",
      "  loose:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: inner",
      "        timeout-minutes: 5",
      "        run: npm test",
      "  caller:",
      "    uses: ./.github/workflows/child.yml",
    ].join("\n");
    const findings = checkJobTimeouts(source, "jobs.yml");
    expect(findings.map((item) => item.message)).toEqual([
      "job \"loose\" has no timeout-minutes",
      "job \"caller\" has no timeout-minutes",
    ]);
    expectAt(findings, RULE_MISSING_JOB_TIMEOUT, source, "loose");
    expectAt(findings, RULE_MISSING_JOB_TIMEOUT, source, "caller");
    expect(findings.every((item) => item.rule === RULE_MISSING_JOB_TIMEOUT && item.path === "jobs.yml")).toBe(true);
  });

  it("counts a direct timeout and ignores a comment, a nested key, and a step timeout", () => {
    const source = [
      "jobs:",
      "  build:",
      "    # timeout-minutes: 99",
      "    runs-on: ubuntu-latest",
      "    defaults:",
      "      timeout-minutes: 10",
      "    timeout-minutes: ${{ vars.JOB_TIMEOUT }}",
      "    steps:",
      "      - run: echo timeout-minutes: 1",
    ].join("\n");
    expect(checkJobTimeouts(source, "expression.yml")).toEqual([]);
  });

  it("accepts a caller that sets its own timeout and a local uses ref", () => {
    const source = [
      "jobs:",
      "  call:",
      "    timeout-minutes: 10",
      "    uses: ./.github/workflows/child.yml",
      "    with:",
      "      enforce: true",
    ].join("\n");
    expect(checkWorkflow(source, "caller.yml")).toEqual([]);
  });

  it("keeps a four-space job indent and a quoted job name", () => {
    const source = [
      "jobs:",
      "    \"my job\":",
      "        runs-on: ubuntu-latest",
      "        steps:",
      "          - run: npm test",
    ].join("\n");
    const findings = checkJobTimeouts(source, "wide.yml");
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toBe("job \"my job\" has no timeout-minutes");
  });
});

describe("npm ci and npm publish", () => {
  function wrap(script: string, style: "inline" | "block" | "fold" = "inline"): string {
    const header = ["jobs:", "  build:", "    timeout-minutes: 5", "    runs-on: ubuntu-latest", "    steps:", "      - name: Install"];
    if (style === "inline") return [...header, `        run: ${script}`].join("\n");
    const body = script.split("\n").map((line) => `          ${line}`);
    const marker = style === "fold" ? "        run: >-" : "        run: |";
    return [...header, marker, ...body].join("\n");
  }

  const clean = [
    "npm ci --ignore-scripts",
    "npm ci --ignore-scripts --no-audit --no-fund",
    "npm --ignore-scripts ci",
    "npm --prefix tools/lint ci --ignore-scripts",
    "npm ci --prefix tools/lint --ignore-scripts",
    "npm --workspace @scope/pkg ci --ignore-scripts",
    "npm publish --ignore-scripts --dry-run",
    "npm publish ./pkg.tgz --ignore-scripts",
    "npm --ignore-scripts=true ci",
    "npm ci --ignore-scripts=false --ignore-scripts",
    "FOO=bar npm ci --ignore-scripts",
    "npm \"ci\" --ignore-scripts",
    "npm ci --ignore-scripts | tee out.log",
    "npm install --ignore-scripts",
    "npm run ci",
    "npm test",
    "npx vitest run",
    "echo \"npm ci\"",
    "npm ci --ignore-scripts && npm test",
  ];

  it.each(clean)("accepts %s", (script) => {
    expect(checkNpmIgnoreScripts(wrap(script), "npm.yml"), script).toEqual([]);
  });

  const dirty = [
    ["npm ci", "ci"],
    ["npm ci --no-audit", "ci"],
    ["npm publish", "publish"],
    ["npm publish --tag next", "publish"],
    ["npm ci --ignore-scripts=false", "ci"],
    ["npm --ignore-scripts=false ci", "ci"],
    ["npm ci --ignore-scripts --ignore-scripts=false", "ci"],
    ["npm ci --no-ignore-scripts", "ci"],
    ["NPM_CONFIG_IGNORE_SCRIPTS=true npm ci", "ci"],
    ["run_bounded npm ci --no-audit", "ci"],
    ["npm --prefix tools/lint ci", "ci"],
    ["npm --workspace @scope/pkg publish", "publish"],
    ["npm  ci", "ci"],
  ] as const;

  it.each(dirty)("rejects %s", (script, command) => {
    const source = wrap(script);
    const findings = checkNpmIgnoreScripts(source, "npm.yml");
    expect(findings, script).toHaveLength(1);
    expect(findings[0]?.message).toBe(`npm ${command} runs without --ignore-scripts`);
    expectAt(findings, RULE_NPM_WITHOUT_IGNORE_SCRIPTS, source, "npm");
  });

  it("strips a trailing shell comment before deciding the flag is present", () => {
    const source = wrap("npm ci # --ignore-scripts");
    const findings = checkNpmIgnoreScripts(source, "npm.yml");
    expect(findings).toHaveLength(1);
    expectAt(findings, RULE_NPM_WITHOUT_IGNORE_SCRIPTS, source, "npm ci");
  });

  it("checks each command in a list and keeps a flagged publish", () => {
    const source = wrap("npm ci && npm publish --ignore-scripts");
    const findings = checkNpmIgnoreScripts(source, "npm.yml");
    expect(findings.map((item) => item.message)).toEqual(["npm ci runs without --ignore-scripts"]);
    expectAt(findings, RULE_NPM_WITHOUT_IGNORE_SCRIPTS, source, "npm ci");
  });

  it("flags a publish later on the same line", () => {
    const source = wrap("npm ci --ignore-scripts && npm publish");
    const findings = checkNpmIgnoreScripts(source, "npm.yml");
    expect(findings).toHaveLength(1);
    expectAt(findings, RULE_NPM_WITHOUT_IGNORE_SCRIPTS, source, "npm publish");
  });

  it("joins a continued flag and ignores shell comments inside a literal block", () => {
    const continued = ["npm ci \\", "  --ignore-scripts"].join("\n");
    expect(checkNpmIgnoreScripts(wrap(continued, "block"), "block.yml")).toEqual([]);
    const commented = ["# npm publish --tag next", "npm test", "echo \"npm ci\""].join("\n");
    expect(checkWorkflow(wrap(commented, "block"), "block.yml")).toEqual([]);
  });

  it("folds a multiline publish into one command", () => {
    const source = wrap(["npm", "publish --ignore-scripts"].join("\n"), "fold");
    expect(checkNpmIgnoreScripts(source, "fold.yml")).toEqual([]);
    const dirty = wrap(["npm", "publish"].join("\n"), "fold");
    const findings = checkNpmIgnoreScripts(dirty, "fold.yml");
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toBe("npm publish runs without --ignore-scripts");
  });

  it("does not treat a YAML comment or a quoted hash as a command", () => {
    const source = [
      "# run: npm ci",
      "# uses: actions/checkout@v4",
      "jobs:",
      "  build:",
      "    timeout-minutes: 1",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: echo \"hash # npm publish\"",
    ].join("\n");
    expect(checkWorkflow(source, "comments.yml")).toEqual([]);
  });
});

describe("focused tests", () => {
  it("flags the focused-test markers and not lookalikes", () => {
    const source = [
      "describe.only('suite', () => {",
      "  it.only('keeps this', () => {});",
      "  test.only ('also', () => {});",
      "  it.only.each([[1]])('row', () => {});",
      "  fit('jasmine', () => {});",
      "  fdescribe('block', () => {});",
      "});",
    ].join("\n");
    const findings = checkFocusedTests(source, "focused.test.ts");
    expect(findings.map((item) => item.message)).toEqual([
      "focused test marker \".only(\"",
      "focused test marker \".only(\"",
      "focused test marker \".only(\"",
      "focused test marker \".only.each(\"",
      "focused test marker \"fit(\"",
      "focused test marker \"fdescribe(\"",
    ]);
    expectAt(findings, RULE_FOCUSED_TEST, source, ".only(");
    expectAt(findings, RULE_FOCUSED_TEST, source, "fit(");
    expectAt(findings, RULE_FOCUSED_TEST, source, "fdescribe(");
    expect(findings.every((item) => item.path === "focused.test.ts" && item.rule === RULE_FOCUSED_TEST)).toBe(true);
  });

  it("ignores markers in comments, strings, templates, and regex literals", () => {
    const source = [
      "// it.only( fit( fdescribe(",
      "/*",
      "it.only(",
      "*/",
      "const text = \"it.only(\";",
      "const alt = 'fdescribe(';",
      "const sample = `fit(`;",
      "const pattern = /.only()/;",
      "const fits = /fit()/;",
      "const blocks = /fdescribe()/;",
      "describe('suite', () => { it('works', () => {}); });",
      "it.each([1])('row', () => {});",
      "outfit('no');",
      "benefit('no');",
      "only('no');",
      "a.fit('no');",
      "value.onlyish('no');",
    ].join("\n");
    expect(checkFocusedTests(source, "clean.test.ts")).toEqual([]);
  });

  it("flags a marker inside a template interpolation", () => {
    const source = "const run = `${it.only('x')}`;";
    const findings = checkFocusedTests(source, "interp.test.ts");
    expect(findings).toHaveLength(1);
    expectAt(findings, RULE_FOCUSED_TEST, source, ".only(");
  });

  it("flags two markers on one line and survives an unfinished string", () => {
    const source = "it.only(() => {}); fit(() => {});";
    const findings = checkFocusedTests(source, "line.test.ts");
    expect(findings).toHaveLength(2);
    expectAt(findings, RULE_FOCUSED_TEST, source, ".only(");
    expectAt(findings, RULE_FOCUSED_TEST, source, "fit(");
    expect(() => checkFocusedTests("\"unterminated it.only(", "open.test.ts")).not.toThrow();
    expect(checkFocusedTests("\"unterminated it.only(", "open.test.ts")).toEqual([]);
  });
});

describe("workflow report", () => {
  it("reports every rule from one workflow and stays quiet on a clean one", () => {
    const clean = [
      "name: lint",
      "on: pull_request",
      "jobs:",
      "  eslint:",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 20",
      "    steps:",
      `      - uses: actions/checkout@${SHA} # v4`,
      "      - name: Install",
      "        run: |",
      "          npm ci --ignore-scripts",
      "          npm ci --prefix tools/lint --ignore-scripts",
    ].join("\n");
    expect(checkWorkflow(clean, "lint.yml")).toEqual([]);

    const dirty = [
      "name: dirty",
      "on: push",
      "jobs:",
      "  loose:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "      - run: npm ci --no-audit",
      "      - run: npm publish --tag next",
    ].join("\n");
    const findings = checkWorkflow(dirty, "dirty.yml");
    expect(findings.map((item) => item.rule)).toEqual([
      RULE_MISSING_JOB_TIMEOUT,
      RULE_UNPINNED_USES,
      RULE_NPM_WITHOUT_IGNORE_SCRIPTS,
      RULE_NPM_WITHOUT_IGNORE_SCRIPTS,
    ]);
    expectAt(findings, RULE_MISSING_JOB_TIMEOUT, dirty, "loose");
    expectAt(findings, RULE_UNPINNED_USES, dirty, "actions/checkout@v4");
    expectAt(findings, RULE_NPM_WITHOUT_IGNORE_SCRIPTS, dirty, "npm ci");
    expectAt(findings, RULE_NPM_WITHOUT_IGNORE_SCRIPTS, dirty, "npm publish");
  });

  it("does not throw on garbage, a BOM, or CRLF", () => {
    expect(() => checkWorkflow("::::\nnot: [yaml\n\t- {{{", "garbage.yml")).not.toThrow();
    const bom = `\uFEFFjobs:\n  build:\n    steps:\n      - uses: actions/checkout@v4\n`;
    const bomFindings = checkUnpinnedUses(bom, "bom.yml");
    expect(bomFindings).toHaveLength(1);
    expect(bomFindings[0]?.line).toBe(4);
    const crlf = "jobs:\r\n  build:\r\n    steps:\r\n      - uses: actions/checkout@v4\r\n";
    expect(checkUnpinnedUses(crlf, "crlf.yml")[0]?.line).toBe(4);
  });

  it("formats a human summary and JSON without changing the caller's array", () => {
    const findings = [{ rule: RULE_UNPINNED_USES, path: "a.yml", line: 4, column: 15, message: "action ref \"actions/checkout@v4\" is not pinned to a 40-hex commit SHA or a local ./ path" }];
    const original = findings[0];
    expect(formatReport([], "text")).toBe("offline-ci-health: no findings\n");
    expect(formatReport(findings, "text")).toBe(
      "offline-ci-health: 1 finding\n" +
      "a.yml:4:15 [unpinned-uses] action ref \"actions/checkout@v4\" is not pinned to a 40-hex commit SHA or a local ./ path\n",
    );
    expect(formatReport([findings[0] as Finding, { ...findings[0] as Finding, line: 8 }], "text").startsWith("offline-ci-health: 2 findings\n")).toBe(true);
    expect(formatReport(findings, "json")).toBe(`${JSON.stringify({ ok: false, findings }, null, 2)}\n`);
    expect(formatReport([], "json")).toBe(`${JSON.stringify({ ok: true, findings: [] }, null, 2)}\n`);
    expect(findings[0]).toBe(original);
  });
});

describe("cli", () => {
  function writeTree(root: string): void {
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    mkdirSync(join(root, "test", "nested"), { recursive: true });
    mkdirSync(join(root, "test", "helpers"), { recursive: true });
    writeFileSync(join(root, ".github", "workflows", "clean.yml"), [
      "jobs:",
      "  build:",
      "    timeout-minutes: 5",
      "    runs-on: ubuntu-latest",
      "    steps:",
      `      - uses: actions/checkout@${SHA}`,
      "      - run: npm ci --ignore-scripts",
      "",
    ].join("\n"));
    writeFileSync(join(root, ".github", "workflows", "dirty.yaml"), [
      "jobs:",
      "  loose:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "      - run: npm publish",
      "",
    ].join("\n"));
    writeFileSync(join(root, ".github", "workflows", "notes.md"), "uses: actions/checkout@v4\nnpm ci\nit.only(\n");
    writeFileSync(join(root, "test", "ok.test.ts"), "describe('ok', () => { it('works', () => {}); });\nconst sample = \"it.only(\";\n");
    writeFileSync(join(root, "test", "bad.test.ts"), "it.only('focus', () => {});\n");
    writeFileSync(join(root, "test", "nested", "also.spec.mjs"), "fit('focus', () => {});\n");
    writeFileSync(join(root, "test", "extra.test.cjs"), "fdescribe('focus', () => {});\n");
    writeFileSync(join(root, "test", "helpers", "note.ts"), "it.only('not a test file', () => {});\n");
    writeFileSync(join(root, "test", "not-a-test.ts"), "fit('not a test file', () => {});\n");
  }

  it("scans only workflow and test files and exits 1 with both reports", () => {
    const root = tempRoot();
    writeTree(root);
    const result = runCli(["--workflows", ".github/workflows", "--tests", "test"], root);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toBe("");
    const lines = result.stdout.trim().split("\n").slice(1);
    expect(lines).toEqual([
      "test/bad.test.ts:1:3 [focused-test] focused test marker \".only(\"",
      "test/extra.test.cjs:1:1 [focused-test] focused test marker \"fdescribe(\"",
      "test/nested/also.spec.mjs:1:1 [focused-test] focused test marker \"fit(\"",
      ".github/workflows/dirty.yaml:2:3 [missing-job-timeout] job \"loose\" has no timeout-minutes",
      ".github/workflows/dirty.yaml:5:15 [unpinned-uses] action ref \"actions/checkout@v4\" is not pinned to a 40-hex commit SHA or a local ./ path",
      ".github/workflows/dirty.yaml:6:14 [npm-without-ignore-scripts] npm publish runs without --ignore-scripts",
    ].sort());
    expect(result.stdout.startsWith("offline-ci-health: 6 findings\n")).toBe(true);
  });

  it("prints JSON and does not scan workflows when only --tests is set", () => {
    const root = tempRoot();
    writeTree(root);
    const result = runCli(["--json", "--tests", "test"], root);
    expect(result.status, result.stderr).toBe(1);
    const report = JSON.parse(result.stdout) as { ok: boolean; findings: Finding[] };
    expect(report.ok).toBe(false);
    expect(report.findings.map((item) => item.rule)).toEqual([RULE_FOCUSED_TEST, RULE_FOCUSED_TEST, RULE_FOCUSED_TEST]);
    expect(report.findings.every((item) => item.path.startsWith("test/"))).toBe(true);
  });

  it("exits 0 with a human summary when the default trees are clean", () => {
    const root = tempRoot();
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    mkdirSync(join(root, "test"), { recursive: true });
    writeFileSync(join(root, ".github", "workflows", "clean.yml"), [
      "jobs:",
      "  build:",
      "    timeout-minutes: 5",
      "    steps:",
      `      - uses: actions/checkout@${SHA}`,
      "      - run: npm ci --ignore-scripts",
      "",
    ].join("\n"));
    writeFileSync(join(root, "test", "ok.test.ts"), "it('works', () => {});\n");
    const result = runCli([], root);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toBe("offline-ci-health: no findings\n");
    expect(result.stderr).toBe("");
  });

  it("fails closed on a missing path, an unknown flag, a missing option, and invalid UTF-8", () => {
    const root = tempRoot();
    const missing = runCli(["--workflows", "missing"], root);
    expect(missing.status).toBe(2);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("cannot read missing:");
    expect(missing.stderr).toContain("ENOENT");
    const unknown = runCli(["--yaml"], root);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain("unknown argument: --yaml");
    const bare = runCli(["--tests"], root);
    expect(bare.status).toBe(2);
    expect(bare.stderr).toContain("missing value for --tests");
    writeFileSync(join(root, "bad.yml"), Buffer.from([0xff, 0xfe, 0xfd]));
    const binary = runCli(["--workflows", "bad.yml"], root);
    expect(binary.status).toBe(2);
    expect(binary.stdout).toBe("");
    expect(binary.stderr).toContain("not valid UTF-8");
  });

  it("prints help and still enforces the check through a symlinked path", () => {
    const root = tempRoot();
    const help = runCli(["--help"], root);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("timeout-minutes");
    expect(help.stderr).toBe("");
    symlinkSync(scriptPath, join(root, "check.mjs"));
    mkdirSync(join(root, "wf"), { recursive: true });
    writeFileSync(join(root, "wf", "bad.yml"), "jobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n");
    const linked = spawnSync(process.execPath, [join(root, "check.mjs"), "--workflows", "wf"], { cwd: root, encoding: "utf8" });
    expect(linked.status, `${linked.stdout}\n${linked.stderr}`).toBe(1);
    expect(linked.stdout).toContain("missing-job-timeout");
  });

  it("returns the same exit code from the programmatic entrypoint", () => {
    const root = tempRoot();
    mkdirSync(join(root, "wf"), { recursive: true });
    writeFileSync(join(root, "wf", "bad.yml"), "jobs:\n  build:\n    steps:\n      - uses: actions/checkout@v4\n");
    const result = execute(["--workflows", "wf", "--json"], root);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    const report = JSON.parse(result.stdout) as { ok: boolean; findings: Finding[] };
    expect(report.ok).toBe(false);
    expect(report.findings.map((item) => item.rule).sort()).toEqual([RULE_MISSING_JOB_TIMEOUT, RULE_UNPINNED_USES].sort());
  });
});

describe("repository test tree", () => {
  it("imports only node built-ins", () => {
    const source = readFileSync(scriptPath, "utf8");
    const specifiers = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]).filter((item): item is string => typeof item === "string");
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.every((specifier) => specifier.startsWith("node:"))).toBe(true);
  });

  it("reads this repo's test directory and finds no focused-test marker", () => {
    const result = runCli(["--tests", "test", "--json"], repoRoot);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stderr).toBe("");
    const report = JSON.parse(result.stdout) as { ok: boolean; findings: Finding[] };
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
  }, 60_000);
});

describe("pin length", () => {
  it("uses a 40-hex fixture SHA", () => {
    expect(SHA).toMatch(/^[0-9a-f]{40}$/);
  });
});
