// The release notes are a public claim about what the repository releases. These tests hold them to the release policy,
// the manifests, the workflows and the code they describe, and keep wording the notes must not use out of them. Each
// check is a function of the text, so a test can show that a changed copy fails it.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parse } from "yaml";
import { consumerPackages } from "../../scripts/release-consumer-commands.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const collapse = text => text.replace(/\s+/g, " ");
const notesSource = read("docs/releases/0.1.0-alpha.5.md");
const notes = collapse(notesSource);
const policy = JSON.parse(read("scripts/release-policy.json"));
const POLICY_NAMES = policy.packages.map(({ name }) => name);
const manifests = policy.packages.map(({ directory }) => JSON.parse(read(`${directory}/package.json`)));
const lock = JSON.parse(read("package-lock.json"));
const ARTIFACT_WORKFLOW = ".github/workflows/package-artifact.yml";
const GATED_WORKFLOW = ".github/workflows/publish-prerelease-gated.yml";
const GATED_JOBS = ["registry-container-acceptance", "publish-environment", "verify", "publish"];

const TAG_AND_EXCEPTION = "This version ships under the npm `next` tag as a testnet prerelease. This is a testnet exception, not a production release and not an exemption for production use.";
const HEADINGS = [`# ${policy.plannedVersion} (testnet prerelease)`, "## Packages", "## What this release contains", "## Payment changes",
  "## Payment recovery rules and known limits", "## How the release is prepared and gated", "## Where the evidence is"];
const RECOVERY_TERMS = ["restart", "resume", "held", "second debit", "replacement debit"];
const EARLY_CLAIM = /qualification (?:has )?passed|has been qualified|release is approved|approved for (?:release|production)|\bgreen\b|passed on Node/i;

// Reviewed code tokens of the notes that are not packages: jobs, the environment, dispatch inputs, consumer directories,
// the tag, the branch, a command, fields, outcome words, and the payment recovery section's options, client actions,
// statuses and setting values. Change them only with an editorial review of the notes.
const CODE_TOKENS = [...GATED_JOBS, "npm-prerelease-gated", "qualification_manifest", "qualification_manifest_sha256",
  "consumer-without-native", "consumer-with-native", "without-native", "with-native", "next", "main", "files", "indeterminate",
  "engines", "runtime_unsupported", "reconcile", "settle", "purchase-resume-target-missing", "cancel", "verify_deal", "release", "off",
  "account", "payment_uncertain", "payment_mismatch", "broadcast_reported", "invalid_observation",
  "paid-write-limit-unsupported"];
// Reviewed plain-prose words that hold a hyphen, dot, underscore or digit, or stand before a package word. Same review.
const PROSE_WORDS = ["a", "the", "core", "five", "installed", "internal", "native", "neither", "present", "registry", "resolved",
  "runtime", "separate", "transitive", "caller-supplied", "dry-run", "file-checked", "file-policy", "fixed-price",
  "generated-project", "in-memory", "internal-pin", "merge-queue", "native-driver", "release-set", "reproducible-package",
  "required-export", "self-hosted", "d402", "dual-signed", "handed-off", "pay-dem", "prepared-transfer", "ready-made", "self-transfer",
  "token-transfer", "x402"];
// Reviewed capitalized words of the notes and the three TP-1 texts, and the reviewed adjacent pairs of them. A name that
// is not here fails, so a person named in any of the four texts is seen by review. Same review as a text change.
const REVIEWED_WORDS = new Set(`About Admission Admit After Agent Agreement All An Any Approved At Base Before Beyond Blocked Blocks Both
  Browser Build Building Built Buyer Buying Caddy Call Callers Cancelling Capability ChatGPT Checks Claims Client Closed Closing
  Composition Consumer Core Current Custom Declaration Default Deliverable Delivered Delivery DeliveryEvidence Demos DemosAdapter
  Dependency Direct Discovery Do Each Either Every Exact Execution Existing Export External Fee Field Find Five For Four Gap Generated Half Hourly How
  Identifier Identity If In Inclusion Independent Inferred It Its Keep Known Label Later Listing Listings Live Look Manual Maximum Missing
  Network Never New No Node Not Nothing Numeric Observed On Once One Only Open Package Packages Packed Pay PayDemObservationClient
  Payment Planned Postgres Presenter Previous Profile Project Proposed Provenance Publication Publish Published Qualification Qualify
  Reader Reads Recovering Refunds Registry Rejecting Reported Reporting Request Revision Revisions Rows Rule Run Seed Seller Send Set
  SettlementEvidence SettlementIdempotencyStore SettlementLog Signed Signing Standard Status Strict Such Terminal Testnet That The Then
  These They This Those Three Timing To Two Unchanged Undetermined Unexpected Unicode Until Verifier Version Vet Vets Voluntary What When Where
  Whether While With Wire`.split(/\s+/));
const REVIEWED_PAIRS = new Set(["Approved Demos", "Client Node", "Delivery SettlementEvidence", "Seller Node", "The Agreement",
  "The ChatGPT", "The Node", "The Standard"]);

/** The text of level-two section `heading` up to the next level-two heading, or "" when the notes lack it. */
function section(source, heading) {
  const start = source.indexOf(`\n## ${heading}\n`);
  if (start === -1) return "";
  const end = source.indexOf("\n## ", start + 1);
  return source.slice(start, end === -1 ? undefined : end);
}
const withoutSentences = (source, pattern) => collapse(source).replace(new RegExp(`[^.]*${pattern.source}[^.]*\\.`, "gi"), "");
const insertAfterHeading = (source, heading, text) => source.replace(`\n## ${heading}\n`, `\n## ${heading}\n\n${text}\n`);
const emptySection = (source, heading) => source.replace(section(source, heading), `\n## ${heading}\n`);

/** The `## Packages` table as rows of cells without backticks, the header row first. */
function packageTable(source) {
  return section(source, "Packages").split("\n").filter(line => line.startsWith("|") && !/^\|[\s|:-]+\|$/.test(line))
    .map(line => line.slice(1, -1).split("|").map(cell => cell.trim().replaceAll("`", "")));
}

function tableFindings(source) {
  const [header, ...rows] = packageTable(source);
  const findings = [];
  if (header?.join(" | ") !== "Package | Version | What it is") findings.push(`table columns: ${header?.join(" | ")}`);
  if (rows.map(([name]) => name).join() !== POLICY_NAMES.join()) findings.push(`table packages: ${rows.map(([name]) => name).join()}`);
  for (const [name, version, what = ""] of rows) {
    if (version !== policy.plannedVersion) findings.push(`${name}: version ${version}`);
    if (/held|private|placeholder|not ready|unreleased|pending/i.test(what)) findings.push(`${name}: ${what}`);
  }
  return findings;
}

const NAME = "[a-z0-9][a-z0-9._-]*";
const VERSION = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]*[0-9A-Za-z])?`;
const isBareName = token => new RegExp(`^${NAME}$`).test(token);
const isVersion = token => new RegExp(`^(?:${VERSION}|\\d+(?:\\.\\d+)*)$`).test(token);
const workflowText = read(ARTIFACT_WORKFLOW);

/** Whether `name` (at `version`, when given) is one of the policy's five or has a lockfile entry or exact workflow pin. */
function pinned(name, version) {
  if (POLICY_NAMES.includes(name)) return version === undefined || version === policy.plannedVersion;
  const locked = Object.entries(lock.packages).filter(([path]) => path.endsWith(`node_modules/${name}`)).map(([, entry]) => entry.version);
  if (version === undefined ? locked.length > 0 : locked.includes(version)) return true;
  if (version === undefined) return false;
  const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9._/@-])${escape(name)}@${escape(version)}(?![A-Za-z0-9.-])`).test(workflowText);
}

/**
 * The package references of `source`, as `{ name, version }`, in five forms only: a `## Packages` table name; a scoped
 * name; a `name@version`; an operand of an inline `npm install`, `npm i` or `npm add`; and an inline-code name directly
 * before "package", "packages", "dependency" or "driver".
 */
function packageReferences(source) {
  const text = collapse(source);
  const references = packageTable(source).slice(1).map(([name]) => ({ name }));
  for (const m of text.matchAll(new RegExp(`(?<![A-Za-z0-9._/-])(@${NAME}/${NAME})(?:@(${VERSION}))?`, "g"))) references.push({ name: m[1], version: m[2] });
  for (const m of text.matchAll(new RegExp(`(?<![A-Za-z0-9._/@-])(${NAME})@(${VERSION})`, "g"))) references.push({ name: m[1], version: m[2] });
  for (const [, operands] of text.matchAll(/`npm (?:install|i|add) ([^`]*)`/g)) {
    for (const operand of operands.split(" ").filter(word => word && !word.startsWith("-"))) {
      const [, name, version] = /^(@?[^@]+)(?:@(.+))?$/.exec(operand);
      references.push({ name, version });
    }
  }
  for (const m of text.matchAll(new RegExp(`\`(${NAME})\` (?:package|packages|dependency|driver)\\b`, "g"))) references.push({ name: m[1] });
  return references;
}
const referenceFindings = source => packageReferences(source).filter(({ name, version }) => !pinned(name, version))
  .map(({ name, version }) => `unpinned package: ${name}${version === undefined ? "" : `@${version}`}`);

/**
 * Names written outside the five forms: an inline-code bare name must be pinned or a reviewed code token, and a plain-prose
 * word with a hyphen, dot, underscore or digit, or one directly before a package word, must be a reviewed prose word.
 */
function outsideGrammarFindings(source) {
  const text = collapse(source);
  const findings = [];
  for (const [, token] of text.matchAll(/`([^`]*)`/g)) {
    if (!isBareName(token) || isVersion(token) || /^[0-9a-f]{40}$/.test(token)) continue;
    if (!pinned(token) && !CODE_TOKENS.includes(token)) findings.push(`unreviewed code name: ${token}`);
  }
  const words = text.replace(/`[^`]*`/g, " CODE ").replace(/\]\([^)]*\)/g, "] ").split(" ")
    .map(word => word.replace(/^[("'*[]+/, "").replace(/[.,;:!?)"'*\]]+$/, "").replace(/'s$/, ""));
  words.forEach((word, index) => {
    if (word.includes("/") || !isBareName(word) || isVersion(word)) return;
    const shaped = /[-._]/.test(word.slice(1, -1)) || /\d/.test(word);
    const beforePackageWord = /^(?:package|packages|dependency|driver)$/.test(words[index + 1] ?? "");
    if ((shaped || beforePackageWord) && !PROSE_WORDS.includes(word)) findings.push(`unreviewed prose word: ${word}`);
  });
  return findings;
}

function paymentFindings(source) {
  const payment = collapse(section(source, "Payment changes"));
  const findings = [];
  if (/Pending payment change|payment placeholder|inclusion (?:alone|by itself) (?:settles|is enough|suffices)/i.test(collapse(source))) findings.push("pending or inclusion-settles wording");
  for (const term of RECOVERY_TERMS) if (new RegExp(`\\b${term}\\b`, "i").test(payment)) findings.push(`recovery wording under payment changes: ${term}`);
  for (const literal of ['execution: "executed"', "confirmed record", "`indeterminate`"]) if (!payment.includes(literal)) findings.push(`missing: ${literal}`);
  return findings;
}

function gateFindings(source) {
  const text = collapse(source);
  const findings = [];
  if (/linked from the published release|attached to the release|release page/i.test(text)) findings.push("a release page claim");
  if (/(?:preparation|dry[ -]run)[^.]*\bstrict (?:success|release gate)/i.test(text)) findings.push("preparation called strict");
  const required = ["`npm run release:check` remains the strict release gate", "`consumer-without-native`", "`consumer-with-native`",
    GATED_WORKFLOW, "docs/npm-prerelease-release.md", "`qualification_manifest`", "`qualification_manifest_sha256`",
    ...GATED_JOBS.map(job => `\`${job}\``), "final install"];
  for (const literal of required) if (!text.includes(literal)) findings.push(`missing: ${literal}`);
  return findings;
}
const jobFindings = workflow => GATED_JOBS.filter(job => !Object.hasOwn(parse(workflow).jobs ?? {}, job)).map(job => `missing job: ${job}`);

function evidenceFindings(source) {
  const evidence = collapse(section(source, "Where the evidence is"));
  const findings = [];
  if (/manifest (?:is|are) (?:packed|shipped)|ships the qualification manifest|qualification (?:has )?passed/i.test(collapse(source))) findings.push("packed or passed claim");
  for (const literal of ["`index/<sha256(id)>.json`", "not packed", "`docs/testnet-profile-tp1.md`", "`conformance/tp1-register.json`"]) {
    if (!evidence.includes(literal)) findings.push(`missing: ${literal}`);
  }
  return findings;
}

const stringValues = value => typeof value === "string" ? [value] : Array.isArray(value) ? value.flatMap(stringValues)
  : value !== null && typeof value === "object" ? Object.values(value).flatMap(stringValues) : [];
function personFindings(text) {
  const findings = [];
  for (const [word] of text.matchAll(/\b[A-Z][a-z][A-Za-z]*\b/g)) if (!REVIEWED_WORDS.has(word)) findings.push(`unreviewed name: ${word}`);
  for (const [, pair] of text.matchAll(/(?=\b([A-Z][a-z][A-Za-z]*[ \t]+[A-Z][a-z][A-Za-z]*)\b)/g)) {
    if (!REVIEWED_PAIRS.has(pair)) findings.push(`unreviewed pair: ${pair}`);
  }
  for (const [attribution] of text.matchAll(/\bby[ \t]+[A-Z][a-z][A-Za-z]*/g)) findings.push(`attribution: ${attribution}`);
  return findings;
}

test("release notes distinguish compilation from packing direct-source packages", () => {
  assert.match(notes, /Packages with build scripts are built; every present package is packed and file-checked/);
  assert.doesNotMatch(notes, /Every present manifest is still built/);
});

test("release notes name only the conformance material the core package ships", () => {
  assert.match(notes, /The TP-1 register, provenance ids, wire vectors and guides that the core package's `files` field already ships are allowed by exact name/);
  assert.doesNotMatch(notes, /conformance records and their manifests|node observation/i);
});

test("every npm command documented in the release notes exists", () => {
  const manifest = JSON.parse(read("package.json"));
  for (const [, command] of notes.matchAll(/npm run ([\w:-]+)/g)) assert.ok(manifest.scripts[command], `unknown documented command: ${command}`);
});

test("release notes state the next tag and the testnet exception, not a production exemption", () => {
  assert.ok(notes.includes(TAG_AND_EXCEPTION));
  assert.doesNotMatch(notes.replace(TAG_AND_EXCEPTION, ""), /exempt|production[- ]ready|ready for production|production use/i);
});

test("the external security review appears only as 'external security review: on hold', with nothing after it in the sentence", () => {
  const mentions = [...notes.matchAll(/security[\s-]review/gi)];
  assert.ok(mentions.length > 0);
  for (const { index } of mentions) assert.match(notes.slice(index - "external ".length), /^external security review: on hold\.(?: |$)/);
});

test("every npm command and every package the release notes name exists, and the package list equals the policy's five", () => {
  assert.deepEqual(tableFindings(notesSource), []);
  assert.deepEqual(referenceFindings(notesSource), []);
  assert.deepEqual(outsideGrammarFindings(notesSource), []);
  const named = new Set(packageReferences(notesSource).map(({ name }) => name));
  for (const name of [...POLICY_NAMES, "better-sqlite3", "npm"]) assert.ok(named.has(name), name);

  const oldTable = "| Package | Planned version | Source manifest |\n| --- | --- | --- |\n" +
    POLICY_NAMES.map(name => `| \`${name}\` | \`${policy.plannedVersion}\` | manifest |`).join("\n");
  assert.notDeepEqual(tableFindings(notesSource.replace(/\| Package \| Version[\s\S]*?\n\n/, `${oldTable}\n\n`)), []);
  const lastRow = `| \`${POLICY_NAMES.at(-1)}\` | \`${policy.plannedVersion}\``;
  assert.notDeepEqual(tableFindings(notesSource.replace(lastRow, `| \`${POLICY_NAMES.at(-1)}\` | \`0.1.0-alpha.0\``)), []);
});

test("a package name in any of the five reference forms must be pinned, and the form list stays closed", () => {
  const control = "\n\nThe `registry-container-acceptance`, `publish-environment`, `verify` and `publish` jobs, the `npm-prerelease-gated` " +
    "environment, the `qualification_manifest` and `qualification_manifest_sha256` inputs, the `consumer-without-native` and " +
    "`consumer-with-native` directories, the npm `next` tag and `npm run release:check`.\n";
  assert.deepEqual(packageReferences(control), []);
  assert.deepEqual([...referenceFindings(notesSource + control), ...outsideGrammarFindings(notesSource + control)], []);
  assert.equal(pinned("left-pad"), false);
  assert.deepEqual(referenceFindings(`${notesSource}\n\nIt uses the \`left-pad\` package.\n`), ["unpinned package: left-pad"]);
  const npmPin = `npm@${/(?<![A-Za-z0-9._/@-])npm@(\d+\.\d+\.\d+)/.exec(workflowText)?.[1]}`;
  assert.equal(pinned("npm", npmPin.slice(4)), true);
  for (const [name, version] of [["pm", npmPin.slice(4)], ["m", npmPin.slice(4)], ["npm", `${npmPin.slice(4)}0`]]) {
    assert.equal(pinned(name, version), false, `${name}@${version}`);
    assert.deepEqual(referenceFindings(`${notesSource}\n\nRun \`${name}@${version}\`.\n`), [`unpinned package: ${name}@${version}`]);
  }
  for (const written of ["with `left-pad` absent", "with left-pad absent", "the leftpad package"]) {
    assert.notDeepEqual(outsideGrammarFindings(`${notesSource}\n\nIt works ${written}.\n`), [], written);
  }
});

test("the version in the notes equals the policy's planned version and all five manifests", () => {
  for (const manifest of manifests) assert.equal(manifest.version, policy.plannedVersion, manifest.name);
  assert.equal(notesSource.split("\n")[0], `# ${policy.plannedVersion} (testnet prerelease)`);
  for (const [version] of notes.matchAll(/\b\d+\.\d+\.\d+-[0-9A-Za-z.]*[0-9A-Za-z]/g)) assert.equal(version, policy.plannedVersion);
});

test("the notes' package range equals the policy and all five manifests, and a separate sentence names the operation floor", () => {
  const range = policy.engines.node;
  for (const manifest of manifests) assert.equal(manifest.engines.node, range, manifest.name);
  assert.ok(notes.includes(`All five packages declare \`engines\` \`${range}\``));
  const floor = /purchases need Node (\S+ \|\| \S+);/.exec(read("packages/dacs-client/src/public-admission.mjs"))?.[1];
  assert.ok(notes.includes(`purchases, the seller key and the seller wallet need \`${floor}\``));
  assert.ok(notes.includes("the `dacs doctor` runtime check enforces the same range"));
  for (const template of ["packages/create-dacs-agent/src/templates.ts", "packages/create-dacs-agent/src/liveTemplates.ts"]) {
    const declared = /engines: \{ node: "([^"]+)" \}/.exec(read(template))?.[1];
    assert.ok(notes.includes(`Generated projects declare \`${declared}\``), template);
  }
  for (const [, named] of notes.matchAll(/`(\^[^`]*)`/g)) assert.ok([range, floor].includes(named), named);
});

test("the notes contain no draft or placeholder wording", () => {
  assert.doesNotMatch(notes, /\bDraft\b|Unreleased|Pending additions|replace these placeholders|No version changes are applied|PLACEHOLDER|\b0\.0\.0\b|0\.1\.0-alpha\.0\b|held private/);
});

test("the notes do not say qualification passed or the release is approved", () => {
  assert.doesNotMatch(notes, EARLY_CLAIM);
  assert.match(`${notes} Qualification passed on all three legs.`, EARLY_CLAIM);
});

test("the notes have the seven headings in order, and the recovery heading exists", () => {
  assert.deepEqual(notesSource.split("\n").filter(line => /^#{1,2} /.test(line)), HEADINGS);
});

test("payment changes state the merged rule and leave recovery wording to the recovery section", () => {
  assert.deepEqual(paymentFindings(notesSource), []);
  for (const term of RECOVERY_TERMS) {
    assert.deepEqual(paymentFindings(insertAfterHeading(notesSource, "Payment changes", `A payment may ${term} later.`)),
      [`recovery wording under payment changes: ${term}`]);
    assert.deepEqual(paymentFindings(insertAfterHeading(notesSource, "Payment recovery rules and known limits", `A payment may ${term} later.`)), []);
  }
  assert.notDeepEqual(paymentFindings(emptySection(notesSource, "Payment changes")), []);
  assert.notDeepEqual(paymentFindings(`${notesSource}\nInclusion alone settles a payment.\n`), []);
});

const SELLER_DATA_HEADING = "Seller data made by an earlier version";
const SELLER_DATA_NOTE = "The approval of a payment evidence no longer names a block height. After a seller of this release has written to its data " +
  "directory, there is no way back to an older seller version. The two versions do not accept the approval records of each other, and nothing here " +
  "converts them. Before you install this release, finish every open order and every open write with the version that made it. Do not switch while an " +
  "order is paid and not delivered. Keep the old data directory: it holds the seller key and the records of its orders, and a new directory gets a new " +
  "key. Then start with a new data directory.";
test("the notes say that there is no way back to an older seller version", () => {
  const sellerData = source => collapse(section(source, "Payment changes").split("\n### ").find(part => part.startsWith(`${SELLER_DATA_HEADING}\n`)) ?? "").trim();
  assert.equal(sellerData(notesSource), `${SELLER_DATA_HEADING} ${SELLER_DATA_NOTE}`);
  for (const sentence of [/no way\s+back/, /paid and\s+not\s+delivered/]) assert.notEqual(sellerData(notesSource.replace(new RegExp(`[^.]*${sentence.source}[^.]*\\.`), "")), `${SELLER_DATA_HEADING} ${SELLER_DATA_NOTE}`);
});

test("the gate section names the strict gate, both consumers and the gated publish workflow, and no release page link", () => {
  assert.deepEqual(gateFindings(notesSource), []);
  assert.deepEqual(gateFindings(`${notesSource}\nThe qualification manifest is linked from the published release.\n`), ["a release page claim"]);
  const publication = notesSource.split("\n\n").find(paragraph => paragraph.includes("`registry-container-acceptance`"));
  assert.ok(publication);
  assert.notDeepEqual(gateFindings(notesSource.replace(publication, "")), []);
  assert.deepEqual(gateFindings(withoutSentences(notesSource, /final install/)), ["missing: final install"]);
  const strictParagraph = notesSource.split("\n\n").find(paragraph => paragraph.includes("`consumer-without-native`"));
  assert.ok(strictParagraph);
  assert.notDeepEqual(gateFindings(notesSource.replace(strictParagraph, "")), []);
});

test("the gated publish workflow defines the four jobs the notes name", () => {
  const workflow = read(GATED_WORKFLOW);
  assert.deepEqual(jobFindings(workflow), []);
  for (const job of GATED_JOBS) {
    assert.deepEqual(jobFindings(workflow.replace(new RegExp(`^  ${job}:$`, "m"), `  ${job}-renamed:`)), [`missing job: ${job}`]);
  }
});

test("the notes name the release matrix, the manual strict gate and the two consumer package sets the code uses", () => {
  const workflow = parse(workflowText);
  const job = Object.values(workflow.jobs).find(candidate => candidate.strategy?.matrix?.["node-version"]);
  const sentence = /PR, main and merge-queue CI run .*?\.(?= |$)/.exec(notes)?.[0] ?? "";
  const versions = (sentence.match(/\b\d+\.\d+\.\d+\b/g) ?? []).filter(version => !sentence.includes(`npm@${version}`));
  assert.deepEqual(versions, job.strategy.matrix["node-version"]);
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  for (const trigger of ["pull_request", "merge_group", "workflow_dispatch"]) assert.ok(Object.hasOwn(workflow.on, trigger), trigger);
  const step = command => job.steps.find(candidate => candidate.run === `npm run ${command}`);
  assert.equal(step("release:check")?.if, "github.event_name == 'workflow_dispatch'");
  for (const command of ["release:test", "release:dry-run"]) {
    assert.ok(step(command), command);
    assert.doesNotMatch(step(command).if ?? "", /event_name/, command);
  }

  const artifacts = POLICY_NAMES.map(name => ({ manifest: { name } }));
  const installs = phase => consumerPackages(artifacts, phase).map(({ manifest }) => manifest.name);
  const without = /[^.]*`consumer-without-native`[^.]*\./.exec(notes)?.[0] ?? "";
  assert.deepEqual([...without.matchAll(/`(@[a-z0-9-]+\/[a-z0-9-]+)`/g)].map(([, name]) => name), installs("without-native"));
  assert.match(/[^.]*`consumer-with-native`[^.]*\./.exec(notes)?.[0] ?? "", /all five packages/);
  assert.deepEqual(installs("with-native"), POLICY_NAMES);
});

test("the evidence section keeps the qualification evidence outside the packages and claims no pass", () => {
  assert.deepEqual(evidenceFindings(notesSource), []);
  assert.notDeepEqual(evidenceFindings(emptySection(notesSource, "Where the evidence is")), []);
  assert.deepEqual(evidenceFindings(`${notesSource}\nThe qualification manifest is packed with the core.\n`), ["packed or passed claim"]);
});

test("the release notes and the three TP-1 texts name only reviewed names, and a planted person name fails", () => {
  const register = JSON.parse(read("conformance/tp1-register.json"));
  const texts = [["the release notes", notesSource], ...["docs/testnet-profile-tp1.md", "docs/about-the-testnet-release.md"].map(path => [path, read(path)])];
  for (const [what, text] of [...texts, ["the TP-1 register", stringValues(register).join("\n")]]) assert.deepEqual(personFindings(text), [], what);
  for (const planted of ["Alice", "Ada Lovelace", "by Ada Lovelace"]) {
    for (const [what, text] of texts) assert.notDeepEqual(personFindings(`${text}\n${planted}\n`), [], `${what}: ${planted}`);
    const mutated = structuredClone(register);
    mutated.rows[0].summary = `${mutated.rows[0].summary} ${planted}`;
    assert.notDeepEqual(personFindings(stringValues(mutated).join("\n")), [], `the TP-1 register: ${planted}`);
  }
  assert.deepEqual(personFindings("Listing Agent"), ["unreviewed pair: Listing Agent"]);
  assert.deepEqual(personFindings("by Listing"), ["attribution: by Listing"]);
});

// The payment recovery section. Each check below is a function of the notes' text, like the checks above.
const RECOVERY = "Payment recovery rules and known limits";
const NOTES_PATH = "docs/releases/0.1.0-alpha.5.md";
const GUIDE_LINK = "../pay-dem-execution.md#recovering-a-pay-dem-purchase-after-a-restart";
const replaceRecovery = (source, text) => source.replace(section(source, RECOVERY), `\n## ${RECOVERY}\n\n${text}\n`);
const addToRecovery = (source, line) => insertAfterHeading(source, RECOVERY, line);

/** The `###` subsections of the recovery section, in order, as `{ heading, body }` with the body's whitespace collapsed. */
function subsections(source) {
  return section(source, RECOVERY).split("\n### ").slice(1).map(part => {
    const [heading, ...body] = part.split("\n");
    return { heading, body: collapse(body.join("\n")).trim() };
  });
}

// The exported functions whose declared parameters or results carry each option or member the section names.
const DECLARED_MEMBERS = { allowUnjournaled: ["payDemSettle", "settleFromRail"], journalPreparedTransfer: ["createPayDemRail"],
  settle: ["createPayDemRail"], recoveryOnly: ["payDemSettle", "evmErc20Settle", "x402Settle", "payD402Settle"],
  reconcile: ["payDemSettle", "evmErc20Settle", "x402Settle"] };
const ROOT_FUNCTIONS = ["payDemSettle", "evmErc20Settle", "x402Settle", "payD402Settle", "createPayDemRail", "withRecoveredAttempts",
  "createFsDemosWriteJournal", "settleFromRail"];
const CLIENT_METHODS = { cancel: "cancel", verify_deal: "verifyDeal" };
const CLIENT_RESULTS = ["payment_uncertain", "payment_mismatch", "broadcast_reported", "invalid_observation", "slotTxHash", "release"];
const CLIENT_BEHAVIOUR_TESTS = ["test/client/nonce-slot-cancel.test.ts", "packages/dacs-client/test/purchase-executed-only.test.mjs",
  "packages/dacs-client/test/config-nonce-slot-proof.test.mjs"];

/** The property names reachable from `type` through its properties, call parameters and awaited call results, `depth` steps deep. */
function reachableMembers(checker, type, depth, names = new Set(), seen = new Set()) {
  if (depth < 0 || seen.has(type)) return names;
  seen.add(type);
  for (const part of type.isUnionOrIntersection() ? type.types : [type]) {
    for (const property of checker.getPropertiesOfType(part)) {
      names.add(property.name);
      reachableMembers(checker, checker.getNonNullableType(checker.getTypeOfSymbol(property)), depth - 1, names, seen);
    }
    for (const signature of part.getCallSignatures()) {
      for (const parameter of signature.getParameters()) {
        reachableMembers(checker, checker.getNonNullableType(checker.getTypeOfSymbol(parameter)), depth - 1, names, seen);
      }
      reachableMembers(checker, checker.getAwaitedType(signature.getReturnType()) ?? signature.getReturnType(), depth - 1, names, seen);
    }
  }
  return names;
}

/** Each root function's reachable members, read from the built declarations (`npm run build` first). */
function declaredMembers(functions) {
  const entry = join(ROOT, "dist/index.d.ts");
  const program = ts.createProgram([entry], { noEmit: true, skipLibCheck: true, module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext, target: ts.ScriptTarget.ES2022 });
  const checker = program.getTypeChecker();
  const exports = new Map(checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(entry))).map(s => [s.name, s]));
  return new Map(functions.map(name => {
    const symbol = exports.get(name);
    if (!symbol) return [name, new Set()];
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    return [name, reachableMembers(checker, checker.getTypeOfSymbol(target), 2)];
  }));
}

/** The property names of the one object literal `source` declares as `const <name>`, also of a property with a wrapped value. */
function objectKeys(source, name) {
  const found = [];
  const visit = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === name && node.initializer && ts.isObjectLiteralExpression(node.initializer)) found.push(node.initializer);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("source.mjs", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS));
  assert.equal(found.length, 1, `one object literal named ${name}`);
  return found[0].properties.map(property => property.name?.getText());
}

/** Every name the section may use, mapped to the check of its public contract; a check takes the value written after `=`. */
async function apiContracts() {
  const sdk = await import("../../dist/index.js");
  const members = declaredMembers(ROOT_FUNCTIONS);
  const client = read("packages/dacs-client/src/purchases.mjs");
  const service = objectKeys(client, "service");
  const exported = /export const createPurchaseService = admitPublicFactory\(createPublicPurchaseService\b/.test(read("packages/dacs-client/src/index.mjs"))
    && /export function createPublicPurchaseService\b.*\n\s*return createPurchaseService\(/.test(client)
    && read("packages/dacs-client/src/dacs/purchase-admission-state.mjs").includes("PURCHASE_ADMISSION = 'testnet-tp1'");
  const behaviour = CLIENT_BEHAVIOUR_TESTS.map(read).join("\n");
  const [, fallback, allowed = ""] = /env\.DACS_NONCE_SLOT_PROOF \|\| '(\w+)';\s*if \(!\[([^\]]*)\]\.includes/.exec(read("packages/dacs-client/src/config.mjs")) ?? [];
  const settingValues = [...allowed.matchAll(/'(\w+)'/g)].map(([, value]) => value);
  const contracts = new Map([
    ...ROOT_FUNCTIONS.map(name => [name, () => typeof sdk[name] === "function"]),
    ...Object.entries(DECLARED_MEMBERS).map(([name, owners]) => [name, () => owners.every(owner => members.get(owner)?.has(name))]),
    ["createPurchaseService", () => exported],
    ...Object.entries(CLIENT_METHODS).map(([name, method]) => [name, () => exported && service.includes(method)]),
    ...CLIENT_RESULTS.map(name => [name, () => (client.includes(`'${name}'`) || client.includes(`${name}: `)) && new RegExp(`\\b${name}\\b`).test(behaviour)]),
    ["DACS_NONCE_SLOT_PROOF", value => fallback === "off" && behaviour.includes("DACS_NONCE_SLOT_PROOF") && (value === undefined || settingValues.includes(value))],
    ...settingValues.map(value => [value, () => true]),
    ["purchase-resume-target-missing", () => read("packages/dacs-node/src/purchaseQueue.ts").includes('reasonCode: "purchase-resume-target-missing"')],
    ["./data/buyer", () => read("packages/create-dacs-agent/src/liveTemplates.ts").includes("DACS_BUYER_DATA_DIRECTORY=./data/buyer")],
  ]);
  return contracts;
}

/**
 * The API names of the recovery section: each inline-code span, each plain camelCase, snake_case or UPPER_SNAKE word,
 * and each name written plainly after `Call`, so an uncited method without backticks is found too.
 */
function apiNames(source) {
  const text = collapse(section(source, RECOVERY)).replace(/\]\([^)]*\)/g, "] ");
  const names = [...text.matchAll(/`([^`]+)`/g)].map(([, span]) => span);
  const plainText = text.replace(/`[^`]*`/g, " ");
  const words = plainText.matchAll(/\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b/g);
  const called = plainText.matchAll(/\bCall ([A-Za-z][A-Za-z0-9_.-]*)/g);
  return [...names, ...[...words].map(([word]) => word), ...[...called].map(([, name]) => name)];
}

function apiFindings(source, contracts) {
  return apiNames(source).flatMap(name => {
    const [, key, value] = /^([^=:\s]+)(?:=(\S+)|: true)?$/.exec(name) ?? [];
    const check = key === undefined ? undefined : contracts.get(key);
    if (!check) return [`no public contract: ${name}`];
    return check(value) ? [] : [`contract not met: ${name}`];
  });
}

const PLAN_VOCABULARY = [
  ["a card reference", /\bcard [A-Z]+\d/i],
  ["a plan id", /(?<![\w-])(?:[A-Z]\d+[a-z]?(?:\s*[–-]\s*[A-Z]\d+[a-z]?)?|R-own)(?![\w-])/],
  ["a round or row reference", /\b(?:round|row) \d+\b/i],
  ["a replay or attack reference", /\b(?:replay|attack)/i],
  ["a bracketed label", /\[[^\]]*\](?!\()/],
  ["a measured: label", /\bmeasured:/i],
];
const planFindings = source => PLAN_VOCABULARY.filter(([, pattern]) => pattern.test(section(source, RECOVERY))).map(([what]) => what);

/** GitHub's slug of every heading in `markdown`. */
const headingSlugs = markdown => [...markdown.matchAll(/^#+ (.+)$/gm)]
  .map(([, title]) => title.toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s/g, "-"));

function linkFindings(source) {
  const hrefs = [...section(source, RECOVERY).matchAll(/\]\(([^)\s]+)\)/g)].map(([, href]) => href);
  const findings = hrefs.includes(GUIDE_LINK) ? [] : ["missing link to the pay-dem recovery heading"];
  for (const href of hrefs.filter(candidate => !/^[a-z]+:/.test(candidate))) {
    const [file, anchor] = href.split("#");
    const target = relative(ROOT, resolve(dirname(join(ROOT, NOTES_PATH)), file));
    if (href === GUIDE_LINK && target !== "docs/pay-dem-execution.md") findings.push(`guide link resolves to ${target}`);
    if (!existsSync(join(ROOT, target))) findings.push(`missing file: ${href}`);
    else if (anchor && !headingSlugs(read(target)).includes(anchor)) findings.push(`missing heading: ${href}`);
  }
  return findings;
}

// Each subsection's required meanings: a label and a few independent terms (lowercase), all of which must appear in its body.
const RECOVERY_RULES = [
  ["Direct settlement calls need one shared durable log", {
    "one durable log shared by every worker": [/one durable settlement log/, /shared by all of them/],
    "no durable log ships": [/ships no durable settlement log; supply one/],
    "separate logs pay twice": [/separate log per worker/, /two workers on one job can pay twice/, /does not stop this/],
  }],
  ["Keep the job id; a restart never pays by itself", {
    "keep and reuse the job id": [/job id in your durable store before anything can fail/, /restart with the same id/, /`recoveryonly: true`/],
    "an unresolved intent is refused": [/finds an intent and no recorded outcome refuses instead of paying again/, /only on what its `reconcile`/],
    "no second purchase while unresolved": [/do not start a second purchase under a new job id/],
    "a plain retry can pay again": [/plain retry without `recoveryonly`/, /can pay again/],
  }],
  ["Recovering a pay-dem purchase", {
    "the journal is required": [/requires a prepared-transfer journal/, /`journalpreparedtransfer`/, /no ready-made hook/],
    "bridges refuse a rail without the hook": [/refuse a rail built without the hook unless/, /`allowunjournaled: true`/, /did not build/],
    "an empty hook passes": [/a hook that records nothing passes/],
    "three steps in order": [/1\. run `withrecoveredattempts`.* 2\. only when the rail.* 3\. a purchase with a prepared-transfer record is never abandoned/,
      /never abandoned because the reconciler finds nothing: the transfer may still be pending/],
    "a rebuilt rail proves nothing": [/rebuilt with the hook for the recovery proves nothing/],
    "wait for the nonce": [/confirmed nonce passes the record's nonce/, /another transaction used that nonce/],
    "a new job id is not stopped": [/the sdk does not stop a new job id while an unresolved prepared record exists/, /paid twice/],
    "pending lifetime unknown": [/never advances, the purchase stays unfinished/, /is not verified/],
  }],
  ["Pay-dem with no journal", {
    "no recipe and no proof": [/has no sdk recipe/, /"no record" proves nothing/],
    "the first attempt's rail decides": [/the rail that ran the first attempt/, /rebuilding the rail with the hook afterwards/],
    "check the chain before buying again": [/do not buy again under a new job id before checking the payer's chain history/, /provably absent/],
    "the observed outcomes": [/found the transfer/, /two transfers/],
  }],
  ["ERC-20 and x402 have no recovery recipe", {
    "history is not read": [/never read the earlier attempts/, /without a `reconcile` option/],
    "nothing completes it": [/nothing in the sdk completes such a purchase; it stays unfinished/],
    "manual chain checks": [/eip-3009 authorization/, /token-transfer history of the buyer address/, /provably absent/],
  }],
  ["Node buyer data directories", {
    "never run, copy or restore": [/never run, copy or restore a node buyer data directory that holds unfinished pay-dem purchases/],
    "postgres across hosts": [/across hosts, use the postgres wallet authority/],
    "default directory and refusal": [/`\.\/data\/buyer`/, /`purchase-resume-target-missing`/],
  }],
  ["The experimental d402 bridge", {
    "no recovery, unprotected": [/is experimental/, /it has no recovery, and direct use is unprotected/],
    "memory-only hold": [/in memory only/, /neither another bridge instance nor a restart/],
  }],
  ["Cancelling a payment handed to a wallet (client)", {
    "cancel is admitted": [/admits purchases on the dacs tp-1 testnet/, /`createpurchaseservice`/],
    "the purchase stays open with a release": [/stays open as `payment_uncertain`/, /blocks that wallet's next purchase/, /1 dem self-transfer/],
    "release steps in order": [/1\. call `cancel`.* 2\. send the release.* 3\. what ends the purchase depends on `dacs_nonce_slot_proof`/,
      /2\. send the release, wait until it has landed, and only then report its hash/],
    "an early hash": [/reported early/, /`broadcast_reported`/, /which `cancel` refuses/],
    "off by default keeps it blocked": [/`off` by default/, /a landed release leaves the purchase `payment_uncertain`/, /even after `verify_deal`/],
    "account frees the wallet": [/only with `dacs_nonce_slot_proof=account`/, /one account nonce for every signing key/, /`payment_mismatch`/, /frees the wallet/],
    "the slot hash route": [/no release can be sent/, /`slottxhash`/, /call `verify_deal` with that hash/, /does not free the wallet either/],
    "alternate and pqc keys": [/pqc keys included/, /no wallet step/, /pays a second time/, /is not covered/],
    "observed release cost": [/1 dem in total/, /quoted a higher fee/, /about 45 seconds/, /how long a release takes to land is not known/],
    "an unfunded wallet": [/cannot pay for the release has no way out/],
    "unreadable history": [/history cannot be read/, /look up a transaction by nonce/],
    "history order and lag": [/row the service cannot read/, /lags the wallet's nonce/, /not newest first/, /signed timestamp/],
    "the 100-row page": [/at most 100 rows, inbound rows included/, /find the wallet's own transaction at that number/],
    "no row at the number": [/no row at the number/],
    "failed or inconsistent slot transaction": [/failed, is still pending, or reads differently by hash/],
    "a failed payment": [/payment itself failed at that number/, /not measured/],
    "a skipped number": [/another client skipped/, /neither the release nor `verify_deal` can free/],
    "a non-native transaction": [/anything but a native transfer/, /blocked for good/, /`invalid_observation`/],
  }],
];

/** The labels of every recovery rule the notes miss, plus a finding for headings out of order or a placeholder body. */
function recoveryFindings(source) {
  const parts = subsections(source);
  const findings = [];
  if (parts.map(({ heading }) => heading).join("\n") !== RECOVERY_RULES.map(([heading]) => heading).join("\n")) findings.push("subsection headings");
  if (/the known limits, follow|placeholder/i.test(section(source, RECOVERY))) findings.push("placeholder");
  for (const [heading, rules] of RECOVERY_RULES) {
    const body = parts.find(part => part.heading === heading)?.body.toLowerCase() ?? "";
    for (const [label, terms] of Object.entries(rules)) if (!terms.every(term => term.test(body))) findings.push(label);
  }
  return findings;
}

test("every API name in the payment recovery section has a cited public contract", async () => {
  const contracts = await apiContracts();
  assert.ok(apiNames(notesSource).length > 0);
  assert.deepEqual(apiFindings(notesSource, contracts), []);
  assert.deepEqual(apiFindings(addToRecovery(notesSource, "Call verify_deal with the payment's hash."), contracts), []);
  for (const planted of ["Use `runSession` with a fresh id.", "The release costs `RELEASE_AMOUNT_OS`.", "Call nonexistentMethod first.",
    "Call nonexistentmethod first.", "Set DACS_NONEXISTENT_PROOF to account.", "Set `DACS_NONCE_SLOT_PROOF=always`."]) {
    assert.notDeepEqual(apiFindings(addToRecovery(notesSource, planted), contracts), [], planted);
  }
});

test("the payment recovery section carries no plan vocabulary", () => {
  assert.deepEqual(planFindings(notesSource), []);
  assert.deepEqual(planFindings(addToRecovery(notesSource, "Keep the job id, and restart with it after a crash.")), []);
  for (const planted of ["See card Q9.", "Fixed by D1.", "Covered by A1–A3.", "Covered by A1-A3.", "Needs S2.", "With C1a.", "The R-own rule.",
    "Seen in round 7.", "See row 3.", "The replay row says so.", "The attack order pays twice.", "It paid once [verified on a model].",
    "It cost 1 DEM (measured: one transfer)."]) {
    assert.notDeepEqual(planFindings(addToRecovery(notesSource, planted)), [], planted);
  }
});

test("the section contains a working link to the pay-dem guide's recovery heading", () => {
  assert.deepEqual(linkFindings(notesSource), []);
  assert.ok(section(notesSource, RECOVERY).includes(`](${GUIDE_LINK})`));
  assert.deepEqual(linkFindings(notesSource.replace(`](${GUIDE_LINK})`, "]")), ["missing link to the pay-dem recovery heading"]);
  assert.notDeepEqual(linkFindings(addToRecovery(notesSource, "[guide](../pay-dem.md#recovering)")), []);
  assert.notDeepEqual(linkFindings(addToRecovery(notesSource, "[guide](../pay-dem-execution.md#no-such-heading)")), []);
  assert.notDeepEqual(linkFindings(notesSource.replace(`](${GUIDE_LINK})`, "](pay-dem-execution.md#recovering-a-pay-dem-purchase-after-a-restart)")), []);
});

test("the recovery notes cover earlier delivery evidence and the limits of node status", () => {
  const text = collapse(section(notesSource, RECOVERY));
  assert.match(text, /delivery evidence from an earlier version stays held if it conflicts with the new read/);
  assert.match(text, /warning can disappear from the node status after a restart.*absence does not prove delivery/);
});

test("all eight recovery subsections retain their required meanings and limits", () => {
  assert.deepEqual(recoveryFindings(notesSource), []);
  assert.notDeepEqual(recoveryFindings(replaceRecovery(notesSource, "The rules for recovering a purchase after a restart, and the known limits, follow.")), []);
  const [first, second] = RECOVERY_RULES.map(([heading]) => `### ${heading}`);
  const recovery = section(notesSource, RECOVERY);
  const swapped = recovery.replace(first, "\u0000").replace(second, first).replace("\u0000", second);
  assert.ok(recoveryFindings(notesSource.replace(recovery, swapped)).includes("subsection headings"));
  // Removing the sentences that carry one term of a rule makes exactly that rule's check fail, with the API names and link kept.
  for (const [, rules] of RECOVERY_RULES) {
    for (const [label, [term]] of Object.entries(rules)) {
      const clause = term.source.split(".* ").at(-1).replaceAll(" ", "\\s+");
      const sentence = new RegExp(`(?:[^.\\n]|\\n(?!\\n))*${clause}(?:[^.\\n]|\\n(?!\\n))*\\.`, "gi");
      const without = notesSource.replace(recovery, recovery.replace(sentence, ""));
      assert.notEqual(without, notesSource, label);
      assert.ok(recoveryFindings(without).includes(label), label);
      assert.ok(subsections(without).length === RECOVERY_RULES.length && linkFindings(without).length === 0, label);
    }
  }
  for (const [from, to, label] of [["is `off` by", "is `account` by", "off by default keeps it blocked"],
    ["and only then report its hash", "and report its hash at once", "release steps in order"],
    ["is never abandoned because", "is abandoned because", "three steps in order"],
    ["does not stop a new job id", "stops a new job id", "a new job id is not stopped"],
    ["Never run, copy or restore", "You may run, copy or restore", "never run, copy or restore"],
    ["two workers on one job can pay twice", "two workers on one job pay once", "separate logs pay twice"],
    ["is blocked for good", "is freed", "a non-native transaction"]]) {
    assert.ok(notesSource.includes(from), from);
    assert.ok(recoveryFindings(notesSource.replace(from, to)).includes(label), from);
  }
});
