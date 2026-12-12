// The release notes are a public claim about what the repository releases. These tests hold them to the release policy,
// the manifests, the workflows and the code they describe, and keep wording the notes must not use out of them. Each
// check is a function of the text, so a test can show that a changed copy fails it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { consumerPackages } from "../../scripts/release-consumer-commands.mjs";

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const collapse = text => text.replace(/\s+/g, " ");
const notesSource = read("docs/releases/0.1.0-alpha.1.md");
const notes = collapse(notesSource);
const policy = JSON.parse(read("scripts/release-policy.json"));
const POLICY_NAMES = policy.packages.map(({ name }) => name);
const manifests = policy.packages.map(({ directory }) => JSON.parse(read(`${directory}/package.json`)));
const lock = JSON.parse(read("package-lock.json"));
const ARTIFACT_WORKFLOW = ".github/workflows/package-artifact.yml";
const GATED_WORKFLOW = ".github/workflows/publish-prerelease-gated.yml";
const GATED_JOBS = ["registry-container-acceptance", "publish-environment", "verify", "publish"];

const TAG_AND_EXCEPTION = "Published under the npm `next` tag as a testnet prerelease. This is a testnet exception, not a production release and not an exemption for production use.";
const HEADINGS = [`# ${policy.plannedVersion} (testnet prerelease)`, "## Packages", "## What this release contains", "## Payment changes",
  "## Payment recovery rules and known limits", "## How the release is prepared and gated", "## Where the evidence is"];
const RECOVERY_TERMS = ["restart", "resume", "held", "second debit", "replacement debit"];
const EARLY_CLAIM = /qualification (?:has )?passed|has been qualified|release is approved|approved for (?:release|production)|\bgreen\b|passed on Node/i;

// Reviewed code tokens of the notes that are not packages: jobs, the environment, dispatch inputs, consumer directories,
// the tag, the branch, a command, fields and outcome words. Change them only with an editorial review of the notes.
const CODE_TOKENS = [...GATED_JOBS, "npm-prerelease-gated", "qualification_manifest", "qualification_manifest_sha256",
  "consumer-without-native", "consumer-with-native", "without-native", "with-native", "next", "main", "files", "indeterminate",
  "engines", "runtime_unsupported"];
// Reviewed plain-prose words that hold a hyphen, dot, underscore or digit, or stand before a package word. Same review.
const PROSE_WORDS = ["a", "the", "core", "five", "installed", "internal", "native", "neither", "present", "registry", "resolved",
  "runtime", "separate", "transitive", "caller-supplied", "dry-run", "file-checked", "file-policy", "fixed-price",
  "generated-project", "in-memory", "internal-pin", "merge-queue", "native-driver", "release-set", "reproducible-package",
  "required-export", "self-hosted"];
// Reviewed capitalized words of the notes and the three TP-1 texts, and the reviewed adjacent pairs of them. A name that
// is not here fails, so a person named in any of the four texts is seen by review. Same review as a text change.
const REVIEWED_WORDS = new Set(`About Admission Admit After Agent Agreement All An Any Approved Base Before Beyond Blocked Blocks Both
  Browser Build Building Buyer Caddy Capability ChatGPT Checks Claims Client Closed Closing Composition Consumer Core Current Custom
  Declaration Default Deliverable Delivered Delivery DeliveryEvidence Demos DemosAdapter Dependency Discovery Each Every Exact
  Execution Export External Fee Field Five For Four Gap Generated How Identifier Identity If In Inclusion Independent Inferred It Its
  Known Label Later Listing Listings Live Manual Missing Network No Node Not Nothing Numeric Observed On Only Open Package Packages
  Packed PayDemObservationClient Payment Planned Presenter Previous Profile Project Proposed Provenance Publication Publish Published
  Qualification Qualify Reader Reads Refunds Registry Rejecting Reported Reporting Request Revision Revisions Rows Rule Run Seed
  Seller SettlementEvidence SettlementIdempotencyStore SettlementLog Signing Standard Status Strict Such Terminal Testnet That The
  These They This Those Two Unchanged Undetermined Unexpected Unicode Until Verifier Version Vet Vets Voluntary What When Where
  Whether Wire`.split(/\s+/));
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
