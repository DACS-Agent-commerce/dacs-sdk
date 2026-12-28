import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { expect, test } from "vitest";

const LINKS = [
  ["@kynesyslabs/dacs", ""],
  ["@kynesyslabs/dacs-client", "packages/dacs-client"],
  ["@kynesyslabs/dacs-node", "packages/dacs-node"],
  ["@kynesyslabs/dacs-seller", "packages/dacs-seller"],
  ["create-dacs-agent", "packages/create-dacs-agent"],
  ["dacs-dev-workspace-links", "packages/dev-workspace-links"],
] as const;

function installed(root: string): string[][] {
  const at = (name: string) => join(root, "node_modules", name);
  return readdirSync(at(""))
    .flatMap((name) => (name.startsWith("@") ? readdirSync(at(name)).map((child) => `${name}/${child}`) : [name]))
    .filter((name) => lstatSync(at(name)).isSymbolicLink())
    .sort()
    .map((name) => [name, relative(realpathSync(root), realpathSync(at(name)))]);
}

test("the install links the root and exactly the five workspaces", () => {
  expect(installed(process.cwd())).toEqual(LINKS);
});

test("a missing, copied, misdirected or extra workspace is refused", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-links-"));
  const at = (name: string) => join(root, "node_modules", name);
  const link = (name: string, target: string) => symlinkSync(relative(dirname(at(name)), join(root, target)), at(name));
  try {
    mkdirSync(at("@kynesyslabs"), { recursive: true });
    for (const [name, target] of LINKS) {
      mkdirSync(join(root, target), { recursive: true });
      link(name, target);
    }
    expect(installed(root)).toEqual(LINKS);
    unlinkSync(at("create-dacs-agent"));
    expect(installed(root)).not.toEqual(LINKS);
    cpSync(join(root, "packages/create-dacs-agent"), at("create-dacs-agent"), { recursive: true });
    expect(installed(root)).not.toEqual(LINKS);
    rmSync(at("create-dacs-agent"), { recursive: true });
    link("create-dacs-agent", "packages/dacs-node");
    expect(installed(root)).not.toEqual(LINKS);
    unlinkSync(at("create-dacs-agent"));
    link("create-dacs-agent", "packages/create-dacs-agent");
    link("extra", "packages/dacs-node");
    expect(installed(root)).not.toEqual(LINKS);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
