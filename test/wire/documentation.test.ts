import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TESTNET_PROFILE_TP1, TP1_PROFILE_REVISIONS } from "../../src/wire/index.js";
import { declares, declarationTitles, PROBES, probeProblem, runCheckedPathGate, type EvidenceRow, type Probe } from "./tp1-path-gate.js";
import * as wording from "./tp1-wording.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const docs = resolve(root, "docs");
const names = readdirSync(docs).filter(name => ["testnet-profile-tp1.md", "about-the-testnet-release.md", "dacs-seller-http-v1.md"].includes(name));
describe("TP-1 documentation available on this stack prefix", () => {
  it.each(names)("links only to available local evidence in %s", name => {
    const file = resolve(docs, name), text = readFileSync(file, "utf8");
    for (const [, href] of text.matchAll(/\]\(([^)]+)\)/g)) {
      if (!href || /^(?:https?:|#)/.test(href)) continue;
      const target = href.split("#")[0];
      if (target) expect(existsSync(resolve(dirname(file), target)), `${name}: ${href}`).toBe(true);
    }
  });
  it.each(names)("cites existing local source and tests in %s", name => {
    const text = readFileSync(resolve(docs, name), "utf8");
    for (const [, path] of text.matchAll(/`((?:src|test)\/[A-Za-z0-9_./-]+\.(?:ts|json|mjs))`/g)) {
      if (path) expect(existsSync(resolve(root, path)), `${name}: ${path}`).toBe(true);
    }
  });
  it("names the internal profile record until the wire package export exists", () => {
    const pkg: { exports: Record<string, unknown> } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
    if (!pkg.exports["./wire"]) {
      for (const name of names) expect(readFileSync(resolve(docs, name), "utf8")).not.toContain("`@kynesyslabs/dacs/wire`");
    }
  });
  it("promises user labels only for the gaps which have them", () => {
    expect(readFileSync(resolve(docs, "testnet-profile-tp1.md"), "utf8")).not.toContain("Every gap below carries a label wherever a user meets it");
  });
});

it("scopes the discovery and CA-7 contract to its actual keys and routes", () => {
  const text = readFileSync(resolve(docs, "dacs-seller-http-v1.md"), "utf8");
  expect(text).toContain("key of the seller claim named by `payload.seller`");
  expect(text).not.toMatch(/(?:on|On|every) every seller route|on\s+every seller route/);
  expect(text).toContain("before Agreement or commitment signature interpretation");
  expect(text).toContain("Read routes enforce retained request scope");
});

it("A25 documents the challenge route: 10-minute lifetime, context_challenge_expired, no readback, refused by checkWireRequest", () => {
  const text = readFileSync(resolve(docs, "dacs-seller-http-v1.md"), "utf8");
  expect(text).toContain("POST /dacs/v1/agreements/context/challenge");
  expect(text).toContain("600,000 ms");
  expect(text).toContain("`context_challenge_expired`");
  expect(text).toContain("never answered as readback");
  expect(text).toMatch(/`checkWireRequest` refuses[^.]*`wire_route_requires_preagreement`/);
  expect(text).toContain("| `wire_route_requires_preagreement` (500) |");
  expect(text).not.toMatch(/declared\s+read\s+routes/);
});

it("documents receipt reader and owned-input contracts accurately", () => {
  const text = readFileSync(resolve(docs, "dacs-seller-http-v1.md"), "utf8");
  expect(text).not.toContain("at every exported function");
  expect(text).toContain("`wireOperationId` requires a trusted request");
  expect(text).not.toContain("(a promise included)");
  expect(text).toContain("`commitment_reader_chain_mismatch`");
  expect(text).not.toContain("that only `profile.ts` imports the approval module");
});

it("documents pre-Agreement admission: both routes, live delegation, no readback, the host's retained.accepted duty", () => {
  const text = readFileSync(resolve(docs, "dacs-seller-http-v1.md"), "utf8").replace(/\s+/g, " ");
  for (const phrase of ["Pre-Agreement admission (challenge and context routes)", "Hosts admit challenge and context requests through `admitPreAgreementRequest`; `checkWireRequest` refuses both routes with `wire_route_requires_preagreement`","requireDelegation: true", "direct requests", "no readback", "retained.accepted", "inspectWireOperation", "no Agreement", "no deadline"]) expect(text).toContain(phrase);
  expect(text).not.toContain("No host can admit the route yet");
});

// The TP-1 declaration, register, static profile wording and plain page, and the Node-path wording selected from the recorded results.
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const DECLARATION = "docs/testnet-profile-tp1.md", PAGE = "docs/about-the-testnet-release.md", REGISTER = "conformance/tp1-register.json";
const RESULTS = "test/wire/tp1-gate-results.json";
const G3 = "The seller writes and signs both Vet records as orchestrator (known testnet gap G3); the buyer-written Vet arrives in N1.";
const APPROVED = "dacs-demos-testnet-identity/2026-10-21", EARLIER = "dacs-demos-testnet-identity/2026-10-15";
const DIGEST = "4118a9181f5d6e475c446d44eebeb9fde703eba3fe4fde37ddfee40369f48066";
const STALE_NODE_WORDING = ["do not yet install this authority", "still require integration", "still need to supply and qualify", "install the authenticated authority reader"];

interface Row { id: string; label: string; summary: string; tp1: string; closedBy: string; blocksPublication: boolean; status: string }
interface Register { status: string; revision: string; rows: Row[]; pluginBrowserChecks: unknown;
  network: { record: { recordId: string; provenance: { approvedAt: string } }; canonicalDigest: string; previousRecords: unknown[]; composition: Record<string, { state: string; checks?: string[] }> } }
interface TestnetRun { chainIdentity: string; nodeVersion: string; nodeCommit: string; reportSha256: string;
  sends: Array<{ path: string; transactionHash: string; controlTransmissions: number; lateChangeTransmissions: number }> }
interface Evidence { commit: string; rows: Array<EvidenceRow & { passed: boolean; sensitive: boolean }>; testnetRun?: TestnetRun }
interface Recorded { sellerNode: { evidence?: Evidence }; clientNode: { evidence?: Evidence } }

const register = (): Register => JSON.parse(read(REGISTER));
const row = (id: string): Row => {
  const found = register().rows.find(entry => entry.id === id);
  if (!found) throw new Error(`the register has no row ${id}`);
  return found;
};
const tableRow = (text: string, id: string) => text.split("\n").find(line => line.startsWith(`| ${id} |`)) ?? "";
const flat = (text: string) => text.replace(/\s+/g, " ");
const recorded = (): Recorded => JSON.parse(read(RESULTS));
const inputs = wording.readInputs();
const placeNames = (results: unknown, path: wording.NodePath) => wording.selectWording(results).filter(entry => entry.paths.includes(path)).map(entry => entry.name);
const selected = (results: unknown, name: string) => {
  const found = wording.selectWording(results).find(entry => entry.name === name);
  if (!found) throw new Error(`no place ${name}`);
  return found.text;
};
// A register member line such as `      "tp1": "…",` read back as its string value.
const memberValue = (line: string): unknown => Object.values(JSON.parse(`{${line.trim().replace(/,$/, "")}}`))[0];

function completeSellerEvidence(): Evidence {
  return {
    commit: "a".repeat(40),
    rows: wording.PATH_KEYS.sellerNode.flatMap(key => (inputs.map[key] ?? []).map(entry => ({ key, file: entry.file, title: entry.title, passed: true, sensitive: true }))),
    testnetRun: { chainIdentity: inputs.chainIdentity, nodeVersion: "TEST-node-version", nodeCommit: "b".repeat(40), reportSha256: "e".repeat(64),
      sends: [{ path: "listing-publication", transactionHash: "c".repeat(64), controlTransmissions: 1, lateChangeTransmissions: 0 },
        { path: "vet-create", transactionHash: "d".repeat(64), controlTransmissions: 1, lateChangeTransmissions: 0 }] },
  };
}
// The record with the seller path flipped: its evidence removed when recorded, complete evidence added when not.
const sellerFlipped = (results: Recorded): Recorded =>
  ({ ...results, sellerNode: results.sellerNode.evidence === undefined ? { evidence: completeSellerEvidence() } : {} });

const temporary: string[] = [];
afterEach(() => { for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function copyInto(destination: string, files: readonly string[]): void {
  for (const file of files) { mkdirSync(dirname(join(destination, file)), { recursive: true }); writeFileSync(join(destination, file), readFileSync(resolve(root, file))); }
}
// A temporary root holding byte copies of the four files that hold places.
function placeCopy(): string {
  const root = mkdtempSync(join(tmpdir(), "tp1-wording-"));
  temporary.push(root);
  copyInto(root, wording.PLACE_FILES);
  return root;
}
// A temporary repository for the command: the place files, the module and the map, and `results` as the record.
function commandRepo(results: unknown): string {
  const root = placeCopy();
  copyInto(root, ["test/wire/tp1-wording.mjs", "test/wire/tp1-path-checks.json"]);
  writeFileSync(join(root, RESULTS), `${JSON.stringify(results, null, 2)}\n`);
  expect(readFileSync(join(root, "test/wire/tp1-wording.mjs"), "utf8")).toBe(read("test/wire/tp1-wording.mjs"));
  return root;
}
const placeFiles = (root: string) => wording.PLACE_FILES.map(file => readFileSync(join(root, file), "utf8"));
const repoFiles = (root: string) => [...placeFiles(root), readFileSync(join(root, RESULTS), "utf8")];
const runCommand = (repo: string, ...args: string[]) =>
  spawnSync(process.execPath, ["test/wire/tp1-wording.mjs", ...args], { cwd: repo, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" });
const listed = (stdout: string) => stdout.split("\n").filter(line => line !== "");

describe("TP-1 declaration, register and plain page", () => {
  it("the register's G3 row, the declaration and the plain page carry the exact orchestrator Vet label, and the page names G2, G4, G6 and G12 as the unlabelled differences", () => {
    expect(row("G3").label).toBe(G3);
    expect(tableRow(read(DECLARATION), "G3")).toContain(`| "${G3}" |`);
    expect(tableRow(read(PAGE), "G3")).toContain(`| "${G3}" |`);
    const page = flat(read(PAGE));
    expect(page).toContain("Four more differences (G2, G4, G6 and G12)");
    expect(page).toContain("Only these four have no on-screen label");
    for (const id of ["G2", "G4", "G6", "G12"]) expect(tableRow(read(PAGE), id)).toBe("");
  });

  it("every open row L1–L4 and G1–G12 has a label or declaration only, G8 says not security-reviewed, and an independently written table fixes blocksPublication for all sixteen rows; flipping any flag, including L2 or G10 to false, fails", () => {
    const blocks: Record<string, boolean> = { L1: false, L2: true, L3: false, L4: false, G1: false, G2: false, G3: false, G4: false, G5: false, G6: false,
      G7: false, G8: false, G9: true, G10: true, G11: false, G12: false };
    const matches = (rows: Array<Pick<Row, "id" | "blocksPublication">>) =>
      rows.length === 16 && rows.every(entry => blocks[entry.id] === entry.blocksPublication);
    const rows = register().rows;
    for (const entry of rows) expect(entry.label.trim(), entry.id).not.toBe("");
    expect(row("G8").label).toContain("not security-reviewed");
    expect(matches(rows)).toBe(true);
    for (const id of Object.keys(blocks)) {
      expect(matches(rows.map(entry => (entry.id === id ? { ...entry, blocksPublication: !entry.blocksPublication } : entry))), id).toBe(false);
    }
  });

  it("the register records the ChatGPT browser checks as not met until N1, with the exact label", () => {
    expect(register().pluginBrowserChecks).toEqual({ check: "W-6 (ChatGPT browser checks)", status: "not met until N1",
      label: "ChatGPT's in-browser checks are the plugin's own copy, moved to the TP-1 wire bytes and the testnet lock; they move into the SDK's browser entry in N1." });
  });

  it("declaration, register and plain page name the approved identity record and mention the earlier record only as history", () => {
    const current = register();
    expect(current.network.record.recordId).toBe(APPROVED);
    expect(JSON.stringify({ ...current, network: { ...current.network, previousRecords: [] } })).not.toContain(EARLIER);
    expect(JSON.stringify(current.network.previousRecords)).toContain(EARLIER);
    for (const path of [DECLARATION, PAGE]) {
      const text = read(path);
      expect(text, path).toContain(APPROVED);
      for (const match of text.matchAll(new RegExp(EARLIER.replace(/[/.-]/g, "\\$&"), "g"))) {
        expect(flat(text.slice(Math.max(0, match.index - 160), match.index)), `${path} at ${match.index}`).toMatch(/previous record|earlier record/i);
      }
    }
  });

  it("declaration and register stay proposed, and no shipped text claims qualification passed", () => {
    expect(register().status).toBe("proposed; composition qualification pending");
    expect(read(DECLARATION)).toContain("**Status: proposed; composition qualification pending.**");
    for (const text of [read(DECLARATION), read(PAGE), read(REGISTER), TESTNET_PROFILE_TP1.network.composition]) {
      expect(text).not.toMatch(/qualification (?:has )?passed|composition (?:is )?qualified|qualified composition|qualification is complete/i);
    }
  });

  it("only revision TP-1 is declared active", () => {
    expect(TP1_PROFILE_REVISIONS).toEqual(["TP-1"]);
    expect(register().revision).toBe("TP-1");
    expect(read(DECLARATION)).toContain("| Revision | `TP-1` (later revisions are new values");
  });

  it("register rows G9–G12 are in the label review, and G9 closes only when delivery evidence is produced and verified", () => {
    for (const id of ["G9", "G10", "G11", "G12"]) expect(row(id).label.trim(), id).not.toBe("");
    expect(row("G9").label).toContain("until a composition review shows it is produced and verified");
    expect(row("G9").closedBy).toContain("enabled if produced and verified");
    expect(tableRow(read(DECLARATION), "G9")).toContain("enabled if produced and verified");
  });

  it("TP-1 public texts contain none of the stale pre-switch phrases", () => {
    for (const text of [read(DECLARATION), read(PAGE), read(REGISTER), TESTNET_PROFILE_TP1.network.composition]) {
      for (const phrase of ["do not yet consume the wire gate", "broadcast refusal is not checked", "fixture-only"]) expect(text).not.toContain(phrase);
    }
  });

  it("the declaration states the 18 DEM testnet ceiling for a whole purchase and each paid write and matches the client's exported value", () => {
    const exported = /export const PAID_WRITE_FEE_CEILING_OS = '(\d+)';/.exec(read("packages/dacs-client/src/index.mjs"))?.[1];
    expect(exported).toBe("18000000000");
    const dem = BigInt(exported ?? "0") / 1_000_000_000n;
    const declaration = read(DECLARATION);
    expect(declaration).toContain(`| Fee ceiling | ${dem} DEM for everything a buyer pays on top of the price in one purchase, and for any one paid write, on testnet (a cap, not a charge) |`);
    expect(declaration).toContain("The cap covers network, RPC and additional fees, the SDK's gas and the Agreement storage. The item price is not part of it.");
    expect(declaration).not.toMatch(/charged to every buyer|fee every buyer pays/i);
  });

  it("the identity record's approvedAt label and digest are unchanged, and the Network row keeps its pinned prefix and carries the new final clause", () => {
    expect(register().network.record.provenance.approvedAt).toBe("2026-10-20");
    expect(register().network.canonicalDigest).toBe(DIGEST);
    expect(read("src/wire/approval.ts")).toContain(DIGEST);
    expect(read(DECLARATION)).toContain(DIGEST);
    const prefix = "| Network | Demos testnet only. approved identity record `dacs-demos-testnet-identity/2026-10-21`, approved by the owner on 2026-10-20: chain identity `d59b54c2f70305e03d3a7e4d469f38295ffe4e4a62cb59b9f887057d0e5ca4bc`, pin version `dacs-demos-testnet-identity/2026-10-21`, source kind `confirmed-block-one-predecessor`. The wire refuses unapproved identities before signing, including the previous record `dacs-demos-testnet-identity/2026-10-15`; ";
    expect(tableRow(read(DECLARATION), "Network")).toBe(`${prefix}the four paths and their remaining checks are in "Blocked" below |`);
  });

  it("the plain release page names exactly the five gated next packages and keeps testnet-only, no-real-value scope", () => {
    const five = ["@kynesyslabs/dacs", "@kynesyslabs/dacs-node", "@kynesyslabs/dacs-client", "@kynesyslabs/dacs-seller", "create-dacs-agent"];
    const policy: { packages: Array<{ name: string }> } = JSON.parse(read("scripts/release-policy.json"));
    expect(policy.packages.map(entry => entry.name).sort()).toEqual([...five].sort());
    const banner = read(PAGE).split("\n").filter(line => line.startsWith(">")).map(line => line.replace(/^>\s?/, "")).join(" ");
    expect([...banner.matchAll(/`(@kynesyslabs\/[a-z-]+|create-dacs-agent)`/g)].map(match => match[1]).sort()).toEqual([...five].sort());
    expect(flat(banner)).toContain("ship under the npm `next` tag only after the release gate passes");
    expect(flat(banner)).toContain("The release is for the Demos testnet only and has no real value.");
  });

  it("the plain page locates the qualification manifest at the published release outside packages and says the ChatGPT browser checks wait until N1", () => {
    const page = flat(read(PAGE));
    expect(page).toContain("The qualification manifest is linked from the published release and is kept outside the packages.");
    expect(page).toContain("The ChatGPT browser checks (W-6) are not met until N1");
  });

  it("the declaration says external security review: on hold with no appended reason", () => {
    expect(tableRow(read(DECLARATION), "G8").split(" | ")[1]).toBe("external security review: on hold");
  });

  it("the client fee guard and its public-path tests keep the item price outside the ceiling", () => {
    const tests = "packages/dacs-client/test/fee-ceiling.test.mjs";
    expect(declares(root, tests, "the exported ceiling passes a network fee of exactly 18 DEM and refuses one OS more, whatever the price")).toBe(true);
    expect(declares(root, tests, "a payment handoff whose price is above the ceiling proceeds when the network fee is equal to the ceiling")).toBe(true);
    expect(read("packages/dacs-client/test/public-api.test.mjs")).toContain("assert.equal(PAID_WRITE_FEE_CEILING_OS, '18000000000');");
  });
});

describe("TP-1 Node-path wording selected from the recorded results", () => {
  it("each Node path's check IDs resolve to existing test declarations; a checked path runs every mapped declaration and guard-revert count probe at its recorded source commit, while a Blocked path carries no checked or passed claim", { timeout: 43_200_000 }, () => {
    const keys = Object.values(wording.PATH_KEYS).flat();
    expect(Object.keys(inputs.map).sort()).toEqual([...keys].sort());
    for (const key of keys) for (const { file, title } of inputs.map[key] ?? []) expect(declares(root, file, title), `${key}: ${file}: ${title}`).toBe(true);
    const composition = register().network.composition;
    for (const plugin of ["chatgptBrowser", "stdio"]) expect(composition[plugin]).toEqual({ state: wording.PLUGIN });
    expect(JSON.stringify(composition)).not.toMatch(/passed/i);
    const results = recorded(), states = wording.stateOf(results);
    const checkedWording = { sellerNode: wording.SELLER_CHECKED, clientNode: wording.CLIENT_CHECKED };
    for (const path of ["sellerNode", "clientNode"] as const) {
      const evidence = results[path].evidence;
      if (states[path] === "checked" && evidence !== undefined) {
        runCheckedPathGate({ root, commit: evidence.commit, rows: evidence.rows, probes: PROBES });
        continue;
      }
      expect(composition[path]?.state).toBe(wording.BLOCKED);
      expect(composition[path]?.checks).toEqual([...wording.PATH_KEYS[path]]);
      for (const file of wording.PLACE_FILES) expect(read(file), file).not.toContain(checkedWording[path]);
    }
  });

  it("the seller path reads blocked in every place while its testnet send run is unrecorded, reads checked in every place once the run's evidence is recorded in full, and refuses evidence that is incomplete", () => {
    const results = recorded(), seller = results.sellerNode.evidence;
    const sellerTexts = wording.selectWording(results).filter(entry => entry.paths.includes("sellerNode"));
    if (seller === undefined) {
      expect(wording.stateOf(results).sellerNode).toBe("blocked");
      for (const file of wording.PLACE_FILES) expect(read(file)).not.toContain(wording.SELLER_CHECKED);
      expect(read(DECLARATION)).toContain("this path stays Blocked until a testnet send run for them is recorded.");
    } else {
      expect(() => wording.validateEvidence("sellerNode", seller)).not.toThrow();
      for (const entry of sellerTexts) expect(entry.text, entry.name).toContain(wording.SELLER_CHECKED);
    }
    for (const entry of sellerTexts) expect(read(entry.file).split("\n"), entry.name).toContain(entry.text);
    expect(wording.stateOf({ ...results, sellerNode: { evidence: completeSellerEvidence() } }).sellerNode).toBe("checked");
    const run = completeSellerEvidence().testnetRun;
    const send = (index: number, change: object) => ({ ...run, sends: run?.sends.map((entry, at) => (at === index ? { ...entry, ...change } : entry)) });
    const incomplete: Array<[string, unknown]> = [
      ["no testnetRun", { ...completeSellerEvidence(), testnetRun: undefined }],
      ["a missing send", { ...completeSellerEvidence(), testnetRun: { ...run, sends: run?.sends.slice(0, 1) } }],
      ["a hash that is not 64 hex", { ...completeSellerEvidence(), testnetRun: send(0, { transactionHash: "f".repeat(63) }) }],
      ["two control transmissions", { ...completeSellerEvidence(), testnetRun: send(1, { controlTransmissions: 2 }) }],
      ["a late-change transmission", { ...completeSellerEvidence(), testnetRun: send(0, { lateChangeTransmissions: 1 }) }],
      ["another chain identity", { ...completeSellerEvidence(), testnetRun: { ...run, chainIdentity: "0".repeat(64) } }],
      ["no rows", { ...completeSellerEvidence(), rows: [] }],
      ["a row not sensitive", { ...completeSellerEvidence(), rows: completeSellerEvidence().rows.map((entry, at) => (at === 0 ? { ...entry, sensitive: false } : entry)) }],
    ];
    for (const [label, evidence] of incomplete) {
      expect(() => wording.stateOf({ ...results, sellerNode: { evidence: JSON.parse(JSON.stringify(evidence)) } }), label).toThrow(/invalid sellerNode evidence/);
    }
  });

  it("the declaration G4 row and register G4 tp1, closedBy and summary carry the Node wording the recorded results select, and no stale not-installed wording", () => {
    const results = recorded();
    expect(read(DECLARATION).split("\n")).toContain(selected(results, "declaration G4 row"));
    expect(row("G4").tp1).toBe(memberValue(selected(results, "register G4 tp1")));
    expect(row("G4").summary).toBe(memberValue(selected(results, "register G4 summary")));
    expect(row("G4").closedBy).toBe("qualify the composition; any path marked Blocked also needs the evidence its state names");
    for (const file of [...wording.PLACE_FILES, PAGE]) for (const phrase of STALE_NODE_WORDING) expect(read(file), `${file}: ${phrase}`).not.toContain(phrase);
  });

  it("every place that states a Node path carries the wording the recorded result selects for it: declaration Blocked section, register composition, static profile wording and plain page", () => {
    const results = recorded(), { seller, client } = wording.nodeWording(results);
    expect(wording.writeWording({ root, results, check: true })).toEqual([]);
    expect(register().network.composition).toEqual(wording.registerComposition(seller, client));
    expect(TESTNET_PROFILE_TP1.network.composition).toBe(wording.profileComposition(seller, client));
    const declaration = read(DECLARATION).split("\n");
    for (const name of ["declaration Blocked seller", "declaration Blocked client"]) expect(declaration).toContain(selected(results, name));
    for (const plugin of ["ChatGPT browser", "stdio"]) expect(declaration).toContain(`- **${plugin}.** ${wording.PLUGIN}.`);
    for (const name of ["page testnet scope seller", "page testnet scope client", "page closing seller", "page closing client"]) expect(read(PAGE).split("\n")).toContain(selected(results, name));
  });

  it("selecting wording from a copy of the results with one path flipped changes every place that states that path and no other", () => {
    const results = recorded(), before = wording.selectWording(results), after = wording.selectWording(sellerFlipped(results));
    const changed = before.filter((entry, index) => entry.text !== after[index]?.text).map(entry => entry.name);
    expect(changed).toEqual(placeNames(results, "sellerNode"));
    expect(changed.length).toBeGreaterThan(0);
    for (const name of placeNames(results, "clientNode").filter(entry => !placeNames(results, "sellerNode").includes(entry))) expect(changed).not.toContain(name);
  });

  it("writing the wording from a recorded seller run changes only the seller places in the declaration, register, profile string and page, and writing the earlier record restores them byte for byte", () => {
    const results = recorded(), flipped = sellerFlipped(results), root = placeCopy(), original = placeFiles(root);
    expect(wording.writeWording({ root, results: flipped, inputs })).toEqual(placeNames(results, "sellerNode"));
    const sellerTexts = wording.selectWording(flipped).filter(entry => entry.paths.includes("sellerNode"));
    placeFiles(root).forEach((text, index) => {
      const file = wording.PLACE_FILES[index] ?? "", lines = text.split("\n"), old = original[index]?.split("\n") ?? [];
      expect(lines.length, file).toBe(old.length);
      const differing = lines.filter((line, at) => line !== old[at]);
      expect(differing.sort(), file).toEqual(sellerTexts.filter(entry => entry.file === file).map(entry => entry.text).sort());
      expect(differing.length, file).toBeGreaterThan(0);
    });
    expect(wording.writeWording({ root, results: flipped, check: true, inputs })).toEqual([]);
    wording.writeWording({ root, results, inputs });
    expect(placeFiles(root)).toEqual(original);
  });

  it("the wording writer refuses a place it cannot find exactly once and leaves every file unchanged", () => {
    const results = recorded();
    const seller = selected(results, "declaration Blocked seller");
    for (const [replacement, count] of [["- **Seller Node.** TEST-unknown wording.", 0], [`${seller}\n${seller}`, 2]] as const) {
      const root = placeCopy(), file = join(root, DECLARATION);
      writeFileSync(file, readFileSync(file, "utf8").replace(seller, () => replacement));
      const before = placeFiles(root);
      expect(() => wording.writeWording({ root, results: sellerFlipped(results), inputs })).toThrow(`declaration Blocked seller: found ${count} times`);
      expect(placeFiles(root)).toEqual(before);
    }
  });

  it("the wording command, run in a temporary repository holding a recorded seller run, rewrites the seller places in all four files, exits 0, and a second run changes nothing", () => {
    const results = recorded(), flipped = sellerFlipped(results), repo = commandRepo(flipped), original = placeFiles(repo);
    const oracle = placeCopy();
    wording.writeWording({ root: oracle, results: flipped, inputs });
    const first = runCommand(repo);
    expect([first.status, first.stderr]).toEqual([0, ""]);
    expect(listed(first.stdout).sort()).toEqual(placeNames(results, "sellerNode").sort());
    placeFiles(repo).forEach((text, index) => { expect(text).not.toBe(original[index]); expect(text).toBe(placeFiles(oracle)[index]); });
    const written = placeFiles(repo), second = runCommand(repo);
    expect([second.status, second.stdout, second.stderr]).toEqual([0, "no place changed\n", ""]);
    expect(placeFiles(repo)).toEqual(written);
    writeFileSync(join(repo, RESULTS), read(RESULTS));
    expect(runCommand(repo).status).toBe(0);
    expect(placeFiles(repo)).toEqual(original);
  });

  it("the wording command with --check lists the places that differ from the record and exits 1 without writing, and exits 0 with no output when every place matches", () => {
    const results = recorded(), repo = commandRepo(sellerFlipped(results)), before = placeFiles(repo);
    const drift = runCommand(repo, "--check");
    expect([drift.status, drift.stderr]).toEqual([1, ""]);
    expect(listed(drift.stdout).sort()).toEqual(placeNames(results, "sellerNode").sort());
    expect(placeFiles(repo)).toEqual(before);
    expect(runCommand(repo).status).toBe(0);
    const matching = runCommand(repo, "--check");
    expect([matching.status, matching.stdout]).toEqual([0, ""]);
    writeFileSync(join(repo, REGISTER), read(REGISTER));
    const written = placeFiles(repo), registerDrift = runCommand(repo, "--check");
    expect(registerDrift.status).toBe(1);
    expect(listed(registerDrift.stdout).sort()).toEqual(wording.selectWording(results).filter(entry => entry.file === REGISTER && entry.paths.includes("sellerNode")).map(entry => entry.name).sort());
    expect(placeFiles(repo)).toEqual(written);
  });

  it("the wording command refuses an unknown argument, an unmatched place and invalid evidence without writing, and importing the module runs no command", () => {
    const results = recorded(), repo = commandRepo(sellerFlipped(results)), before = repoFiles(repo);
    for (const args of [["--bogus"], ["--check", "--check"], ["docs"]]) {
      const refused = runCommand(repo, ...args);
      expect([refused.status, refused.stdout], args.join(" ")).toEqual([2, ""]);
      expect(refused.stderr).toMatch(/^usage: node test\/wire\/tp1-wording\.mjs \[--check\]\n$/);
      expect(repoFiles(repo)).toEqual(before);
    }
    const duplicated = commandRepo(sellerFlipped(results)), client = selected(results, "declaration Blocked client");
    writeFileSync(join(duplicated, DECLARATION), read(DECLARATION).replace(client, () => `${client}\n${client}`));
    const invalid = commandRepo({ ...results, sellerNode: { evidence: { ...completeSellerEvidence(), testnetRun: undefined } } });
    for (const [target, cause] of [[duplicated, "declaration Blocked client: found 2 times"], [invalid, "invalid sellerNode evidence"]] as const) {
      const unchanged = repoFiles(target);
      for (const args of [[], ["--check"]]) {
        const refused = runCommand(target, ...args);
        expect([refused.status, refused.stdout], `${cause} ${args.join(" ")}`).toEqual([1, ""]);
        expect(refused.stderr).toContain(cause);
        expect(repoFiles(target)).toEqual(unchanged);
      }
    }
    const imported = spawnSync(process.execPath, ["--input-type=module", "-e", "await import('./test/wire/tp1-wording.mjs')"], { cwd: repo, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" });
    expect([imported.status, imported.stdout, imported.stderr]).toEqual([0, "", ""]);
    expect(repoFiles(repo)).toEqual(before);
  });
});

// Every case below runs the gate in a disposable checkout and spawns git and node child processes (the test file runs up to three
// times per probe), so each test gets a limit that a loaded host does not cross; the two fixture repositories are built once.
describe("the checked-path gate", { timeout: 60_000 }, () => {
  const GUARD = "  if (connection.changed) throw new Error('TEST-changed');\n";
  const AUDIT = "  if (connection.changed) throw new Error('TEST-audit');\n";
  const TITLE = "a changed connection transmits nothing";
  const OUTCOME_TITLE = "a changed connection is refused";
  const ASSERTION = "assert.equal(sent, 0, 'transmissions after the change');";
  const OUTCOME_ASSERTION = "assert.equal(result, 'refused', 'the change is refused');";
  const COUNTS_TITLE = "a changed connection leaves every count alone";
  const COUNTS_ASSERTION = "assert.deepEqual({ confirms: 1, sent, resent }, { confirms: 1, sent: 0, resent: 0 }, 'counts after the change');";
  // A one-package repository whose tests count transmissions past two connection guards, one in each of two source files, and
  // name the outcome of a changed connection. A seller layout adds the kit guard fixture a seller test file needs preloaded.
  const fixtureRoots: string[] = [];
  function fixtureRepository(base = "packages/demo"): { root: string; commit: string } {
    const root = mkdtempSync(join(tmpdir(), "tp1-path-gate-fixture-"));
    fixtureRoots.push(root);
    const seller = base === "packages/dacs-seller";
    const files: Record<string, string> = {
      "package.json": '{ "name": "fixture", "private": true, "type": "module" }\n',
      [`${base}/package.json`]: '{ "name": "demo", "private": true, "type": "module" }\n',
      [`${base}/src/audit.mjs`]: `export function audit(connection) {\n${AUDIT}}\n`,
      [`${base}/src/send.mjs`]: `import { audit } from './audit.mjs';\n\nexport function send(connection, transmit) {\n${GUARD}  audit(connection);\n  transmit();\n}\n`,
      [`${base}/test/send.test.mjs`]: [
        "import assert from 'node:assert/strict';", "import { existsSync } from 'node:fs';", "import { basename } from 'node:path';", "import { test } from 'node:test';", "import { send } from '../src/send.mjs';", "",
        ...(seller ? ["test('the seller runner is used', () => {", "  assert.equal(globalThis.KIT_GUARD_PRELOADED, true, 'the fixture is preloaded');",
          "  assert.equal(basename(process.cwd()), 'checkout', 'the run starts at the repository root');", "  assert.ok(process.execArgv.includes('--experimental-vm-modules'));",
          "  assert.ok(existsSync('packages/dacs-seller/node_modules/marker/package.json'), 'the package\\'s own installed packages are linked');", "});", ""] : []),
        `test('${TITLE}', () => {`, "  let sent = 0;", "  try { send({ changed: true }, () => { sent++; }); } catch { /* refused */ }", `  ${ASSERTION}`, "});", "",
        `test('${OUTCOME_TITLE}', () => {`, "  let result = 'refused';", "  try { send({ changed: true }, () => {}); result = 'sent'; } catch { /* refused */ }", `  ${OUTCOME_ASSERTION}`, "});", "",
        `test('${COUNTS_TITLE}', () => {`, "  let sent = 0, resent = 0;", "  try { send({ changed: true }, () => { resent++; }); } catch { /* refused */ }", `  ${COUNTS_ASSERTION}`, "});", "",
      ].join("\n"),
      ...(seller ? { [`${base}/test/helpers/kit-guard-fixture.mjs`]: "globalThis.KIT_GUARD_PRELOADED = true;\n", ".gitignore": "node_modules\n", [`${base}/node_modules/marker/package.json`]: "{}\n" } : {}),
    };
    for (const [file, text] of Object.entries(files)) { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text); }
    const git = (...args: string[]) => spawnSync("git", ["-C", root, "-c", "user.name=TEST", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
    git("init", "-q"); git("add", "."); git("commit", "-q", "-m", "fixture");
    return { root, commit: git("rev-parse", "HEAD").stdout.trim() };
  }
  const demo = (base: string) => {
    const file = `${base}/test/send.test.mjs`, source = `${base}/src/send.mjs`, auditSource = `${base}/src/audit.mjs`;
    const row = { key: "demo:send-refusal", file, title: TITLE }, outcomeRow = { key: "demo:send-refusal", file, title: OUTCOME_TITLE };
    const edit = { source, before: GUARD, after: "" }, auditEdit = { source: auditSource, before: AUDIT, after: "" };
    const probe = { ...row, edits: [edit, auditEdit], assertion: ASSERTION };
    const outcomeProbe = { ...outcomeRow, edits: [edit, auditEdit], assertion: OUTCOME_ASSERTION };
    const gate = (root: string, commit: string, probes: readonly Probe[] = [probe], rows: readonly EvidenceRow[] = [row]) =>
      runCheckedPathGate({ root, commit, rows, probes, watched: [base], wordingOnly: [], timeoutMs: 60_000 });
    return { file, source, row, outcomeRow, edit, auditEdit, probe, outcomeProbe, gate };
  };
  const { file: TEST_FILE, source: SOURCE, row, outcomeRow, edit, auditEdit, probe, outcomeProbe, gate } = demo("packages/demo");

  // The repositories are built once and only read by the gate (it works in a checkout of the commit); a case that edits one restores it.
  let plain = { root: "", commit: "" }, sellerFixture = { root: "", commit: "" };
  beforeAll(() => { plain = fixtureRepository(); sellerFixture = fixtureRepository("packages/dacs-seller"); });
  afterAll(() => { for (const directory of fixtureRoots.splice(0)) rmSync(directory, { recursive: true, force: true }); });
  afterEach(() => {
    for (const { root } of [plain, sellerFixture]) expect(spawnSync("git", ["-C", root, "worktree", "list"], { encoding: "utf8" }).stdout.trim().split("\n")).toHaveLength(1);
  });

  it("passes a declaration whose guard revert fails it at its counter", () => {
    const { root, commit } = plain;
    expect(declarationTitles(readFileSync(join(root, TEST_FILE), "utf8"))).toEqual([TITLE, OUTCOME_TITLE, COUNTS_TITLE]);
    expect(() => gate(root, commit)).not.toThrow();
  });

  it("refuses an insensitive probe", () => {
    expect(() => gate(plain.root, plain.commit, [{ ...probe, edits: [{ source: SOURCE, before: "  transmit();\n", after: "  transmit();\n  void 0;\n" }] }])).toThrow(/does not fail/);
  });

  it("refuses a missing probe and an unknown commit", () => {
    expect(() => gate(plain.root, plain.commit, [])).toThrow(/no probe for demo:send-refusal/);
    expect(() => gate(plain.root, "f".repeat(40))).toThrow(/does not exist/);
  });

  it("refuses a changed source", () => {
    const { root, commit } = plain, file = join(root, SOURCE), original = readFileSync(file, "utf8");
    writeFileSync(file, original.replace(GUARD, ""));
    try {
      expect(() => gate(root, commit)).toThrow(/the source changed since/);
    } finally {
      writeFileSync(file, original);
    }
  });

  it("reverting only the first of a probe's two guards fails nothing", () => {
    expect(() => gate(plain.root, plain.commit, [{ ...probe, edits: [edit] }])).toThrow(/does not fail/);
  });

  it("reverting only the second of a probe's two guards fails nothing", () => {
    expect(() => gate(plain.root, plain.commit, [{ ...probe, edits: [auditEdit] }])).toThrow(/does not fail/);
  });

  it("applies every edit of a probe together: reverting both guards fails the declaration at its counter", () => {
    expect(() => gate(plain.root, plain.commit, [probe])).not.toThrow();
  });

  it("refuses a probe whose edit does not stand exactly once, and a probe that edits nothing", () => {
    expect(() => gate(plain.root, plain.commit, [{ ...probe, edits: [edit, { ...auditEdit, source: "packages/demo/src/missing.mjs" }] }])).toThrow(/does not stand exactly once/);
    expect(() => gate(plain.root, plain.commit, [{ ...probe, edits: [] }])).toThrow(/edits nothing/);
  });

  it("refuses a failure at a result instead of a count from a probe not marked as an outcome", () => {
    expect(() => gate(plain.root, plain.commit, [probe, outcomeProbe], [row, outcomeRow])).toThrow(/does not fail .* at its counter/);
  });

  it("accepts a failure at a result from a probe marked as an outcome", () => {
    expect(() => gate(plain.root, plain.commit, [probe, { ...outcomeProbe, outcome: true }], [row, outcomeRow])).not.toThrow();
  });

  it("accepts a failure at a result only in the probed declaration", () => {
    // The first declaration fails at its own counter, never at the other declaration's assertion.
    expect(() => gate(plain.root, plain.commit, [{ ...probe, assertion: OUTCOME_ASSERTION, outcome: true }], [row])).toThrow(/does not fail/);
  });

  describe("the probe's own counter must be nonzero in the failure, not another number beside it", () => {
    const countsRow = { ...row, title: COUNTS_TITLE }, countsProbe = { ...countsRow, edits: [edit, auditEdit], assertion: COUNTS_ASSERTION };
    const run = (extra: Partial<Probe>) => gate(plain.root, plain.commit, [{ ...countsProbe, ...extra }], [countsRow]);
    // The revert makes `resent` nonzero and leaves `sent` at zero, while `confirms` is nonzero throughout.
    it("passes at the counter that the revert makes nonzero", () => { expect(() => run({ counter: "resent" })).not.toThrow(); });
    it("refuses a counter the revert leaves at zero", () => { expect(() => run({ counter: "sent" })).toThrow(/does not fail .* at its counter/); });
    it("refuses a probe that names no counter", () => { expect(() => run({})).toThrow(/does not fail .* at its counter/); });
    it("refuses a counter the failure does not hold", () => { expect(() => run({ counter: "missing" })).toThrow(/does not fail .* at its counter/); });
    it("passes an outcome probe at the counter too", () => { expect(() => run({ counter: "resent", outcome: true })).not.toThrow(); });
  });

  it("requires the probes of a path's keys to name exactly its recorded rows", () => {
    const { root, commit } = plain;
    expect(() => gate(root, commit, [probe, outcomeProbe])).toThrow(/a probe for demo:send-refusal .* has no recorded row/);
    expect(() => gate(root, commit, [probe], [row, outcomeRow])).toThrow(/no probe for demo:send-refusal .*refused/);
    expect(() => gate(root, commit, [probe, { ...outcomeProbe, key: "demo:other" }])).not.toThrow();
  });

  it("runs a seller test file from the repository root with the kit guard fixture preloaded", () => {
    const seller = demo("packages/dacs-seller"), { root, commit } = sellerFixture;
    const control = { key: "demo:seller-runner", file: seller.file, title: "the seller runner is used" };
    const guard = { source: "packages/dacs-seller/test/helpers/kit-guard-fixture.mjs", before: "globalThis.KIT_GUARD_PRELOADED = true;", after: "" };
    const rows = [seller.row, control];
    expect(() => seller.gate(root, commit, [seller.probe, { ...control, edits: [guard], assertion: "assert.equal(globalThis.KIT_GUARD_PRELOADED, true, 'the fixture is preloaded');", outcome: true }], rows)).not.toThrow();
  });

  it("names only mapped declarations in its probes, each standing in the current source, and marks only a route-reachability probe as an outcome", () => {
    const rowsOf = Object.entries(inputs.map).flatMap(([key, entries]) => entries.map(({ file, title }) => ({ key, file, title })));
    const same = (a: EvidenceRow, b: EvidenceRow) => a.key === b.key && a.file === b.file && a.title === b.title;
    for (const probe of PROBES) {
      expect(rowsOf.some(entry => same(entry, probe)), `${probe.key}: ${probe.title}`).toBe(true);
      expect(probeProblem(root, probe), `${probe.key}: ${probe.title}`).toBeNull();
    }
    const outcomes = PROBES.filter(probe => probe.outcome === true);
    expect(outcomes.map(probe => probe.assertion)).toEqual(["assert.equal(sent.error, undefined, 'the unchanged control is sent');"]);
  });

  it("has no probe for a seller declaration that asserts a status before its signature count", () => {
    expect(PROBES.map(probe => `${probe.key} ${probe.file.split("/").pop()}`)).toEqual([
      "client-node:signature-refusal native-effect-paths.test.mjs",
      "client-node:broadcast-refusal native-effect-paths.test.mjs",
      "client-node:broadcast-refusal native-effect-paths.test.mjs",
      "client-node:broadcast-refusal native-effect-paths.test.mjs",
      "seller-node:signature-refusal seller-effect-paths.test.mjs",
      "seller-node:broadcast-refusal seller-payment-evidence-authority.test.mjs",
    ]);
    expect(PROBES.some(probe => probe.file.endsWith("seller-payment-evidence-host.test.mjs"))).toBe(false);
  });
});
