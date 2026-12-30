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

  it("only the current profile revision is declared active", () => {
    expect(TP1_PROFILE_REVISIONS).toEqual([TESTNET_PROFILE_TP1.revision]);
    expect(register().revision).toBe(TESTNET_PROFILE_TP1.revision);
    expect(read(DECLARATION)).toContain("| Revision | `" + TESTNET_PROFILE_TP1.revision + "` (later revisions are new values");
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
