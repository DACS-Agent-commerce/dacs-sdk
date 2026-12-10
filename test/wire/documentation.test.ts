import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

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
