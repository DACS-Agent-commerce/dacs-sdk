import { expect, it } from "vitest";
import { authenticateInCodeRecipeSnapshot, isInCodeRecipeSnapshot } from "../../src/registry/inCodeRecipe.js";
import {
  authenticateRecipeRegistrySnapshot,
  isAuthenticatedRecipeRegistrySnapshot,
  selectLatestRecipeAtSessionStart,
  type AuthenticatedRecipeRegistrySnapshot,
} from "../../src/registry/recipeSelection.js";
import { listSigner } from "./inCodeList.js";

const authority = listSigner();
const first = await authority.recipe();
const second = await authority.recipe("in-code", "email");
const input = () => authority.signedList(structuredClone(first), structuredClone(second));

it("captures a signed list before verification and keeps it separate from chain evidence", async () => {
  const source = input();
  const original = structuredClone(source.list);
  const pending = authenticateInCodeRecipeSnapshot(source);
  source.list.entries.pop();
  const snapshot = await pending;
  expect(snapshot).toEqual({ kind: "in-code", list: original });
  expect(Object.isFrozen(snapshot.list.entries[0]!.governance)).toBe(true);
  expect(isInCodeRecipeSnapshot(snapshot)).toBe(true);
  expect(isInCodeRecipeSnapshot({ ...snapshot })).toBe(false);
  expect(isAuthenticatedRecipeRegistrySnapshot(snapshot)).toBe(false);
  expect(() => selectLatestRecipeAtSessionStart(snapshot as unknown as AuthenticatedRecipeRegistrySnapshot,
    { scheme: "did", method: "self-signed", required: true })).toThrow();
  await expect(authenticateRecipeRegistrySnapshot(snapshot as never)).rejects.toThrow();
});

it("checks the list signature against the supplied key and exact order", async () => {
  const source = input();
  const other = listSigner().signedList(first);
  await expect(authenticateInCodeRecipeSnapshot({
    ...source, signerKey: { signer: source.signerKey.signer, publicKey: other.signerKey.publicKey },
  })).rejects.toThrow(/list signature/);
  const damaged = input();
  firstByte(damaged.list.signature);
  await expect(authenticateInCodeRecipeSnapshot(damaged)).rejects.toThrow(/list signature/);
  source.list.entries.reverse();
  await expect(authenticateInCodeRecipeSnapshot(source)).rejects.toThrow(/list signature/);
  source.list.entries.pop();
  await expect(authenticateInCodeRecipeSnapshot(source)).rejects.toThrow(/list signature/);
});

function firstByte(signature: { value: string }): void {
  const bytes = Buffer.from(signature.value, "base64url");
  bytes[0] = bytes[0]! ^ 1;
  signature.value = bytes.toString("base64url");
}

it("requires the signer, key and a definite verification answer", async () => {
  const source = input();
  for (const field of ["signerKey", "list", "verify"] as const) {
    const copy = { ...source };
    Reflect.deleteProperty(copy, field);
    await expect(authenticateInCodeRecipeSnapshot(copy)).rejects.toThrow(/requires/);
  }
  for (const signerKey of [{ signer: "" }, { publicKey: new Uint8Array(0) }]) {
    await expect(authenticateInCodeRecipeSnapshot({
      ...source, signerKey: { ...source.signerKey, ...signerKey },
    })).rejects.toThrow(/authority/);
  }
  for (const verify of [
    (bytes: Uint8Array) => Buffer.from(bytes).toString().startsWith("dacs-x-") ? "unknown" as never : true,
    () => { throw new Error("unavailable"); },
  ]) {
    await expect(authenticateInCodeRecipeSnapshot({ ...source, verify })).rejects.toThrow();
  }
});

it("checks every recipe signature even when the list is signed", async () => {
  const changed = structuredClone(second);
  changed.defaultMaxAgeSec++;
  await expect(authenticateInCodeRecipeSnapshot(authority.signedList(first, changed))).rejects.toThrow(/recipe signature/);
  await expect(authenticateInCodeRecipeSnapshot(authority.signedList(await listSigner().recipe()))).rejects.toThrow();
});

it("requires in-code governance for every signed entry", async () => {
  for (const phase of ["single-signer", "multisig"] as const) {
    const entry = await authority.recipe(phase, "email");
    await expect(authenticateInCodeRecipeSnapshot(authority.signedList(first, entry))).rejects.toThrow(/phase/);
  }
});

it("admits only a closed list and unambiguous recipe families", async () => {
  const extra = { ...first, extra: true };
  await expect(authenticateInCodeRecipeSnapshot(authority.signedList(extra))).rejects.toThrow(/invalid entry/);
  await expect(authenticateInCodeRecipeSnapshot(authority.signedList(first, first))).rejects.toThrow(/repeats/);
  await expect(authenticateInCodeRecipeSnapshot(authority.signedList())).rejects.toThrow();
  const source = input();
  await expect(authenticateInCodeRecipeSnapshot({
    ...source, list: Object.assign(source.list, { receipt: {} }),
  })).rejects.toThrow(/closed/);
  let reads = 0;
  Object.defineProperty(source.list, "entries", { get() { reads++; return [first]; } });
  await expect(authenticateInCodeRecipeSnapshot(source)).rejects.toThrow();
  expect(reads).toBe(0);
});

it("rejects 2,000 damaged signed lists", async () => {
  const source = input();
  for (let i = 1; i <= 2_000; ++i) {
    const list = structuredClone(source.list);
    const entry = list.entries[i % 2]!;
    if (i % 3 === 0) entry.defaultMaxAgeSec += i;
    else if (i % 3 === 1) entry.governance.acceptedAt += i;
    else entry.scheme = `scheme-${i}`;
    await expect(authenticateInCodeRecipeSnapshot({ ...source, list })).rejects.toThrow(/list signature/);
  }
});
