import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { binding, canonical, fixture, ids, parse, verifyInventory, type Inventory } from "./reference.js";

const read = (path: string) => readFileSync(new URL("../cases/v1/" + path, import.meta.url));
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const inventory = (edit = {}): Inventory => JSON.parse(JSON.stringify({ ...JSON.parse(read("inventory.json").toString()), ...edit }));
const blocked = { outcome: "blocked", permittedCalls: ["none"] };
const stopped = { outcome: "unresolved", permittedCalls: ["none"] };
const readable = { outcome: "unresolved", permittedCalls: ["readOperation", "readSourceEvent", "readJournal"] };
const answers = { "no-send": blocked, refusal: blocked, "lost-reply": readable, "saved-pointer-without-source-event": stopped,
  "issued-match": readable, mismatch: stopped, "rejected-hash": stopped, "paid-delivery-missing-countersignature": stopped };

it("every signed case rebuilds its frozen binding and whole pinned export", () => {
  const value = parse(read("inventory.json"), "inventory");
  verifyInventory(value, answers);
  expect(value.cases.map(({ id, expected }) => [id, expected])).toStrictEqual(Object.entries(answers));
  for (const [index, { id, export: path, sha256, binding: pinned }] of value.cases.entries()) {
    const request = { listingId: "0" + (index + 1), protocol: "dacs-sr2-wallet-agreement", seller: "bb", version: 1, wallet: "aa" };
    const subject = { ...pinned.subject, profileId: "dacs-chatgpt-plugin/sr2-wallet-agreement/v1" };
    expect(binding(id)).toStrictEqual({ ...pinned, subject, requestDigest: sha(JSON.stringify(request)) });
    expect(Object.isFrozen(pinned) && Object.isFrozen(pinned.subject)).toBe(true);
    expect(sha(read(path))).toBe(sha256);
    expect(canonical(fixture(id))).toStrictEqual(canonical(JSON.parse(read(path).toString())));
  }
});
it.each(['{"a":"\xff"}', '{"a":', '{"a":1,"a":2}', '\xef\xbb\xbf{"a":1}'])("parsing refuses %j under the caller's label", text => {
  for (const label of ["inventory", "export"]) expect(() => parse(Buffer.from(text, "latin1"), label)).toThrow(label + " parse");
});
it("each inventory check refuses its own change", () => {
  const lostReply = (edit: object) => ({ cases: inventory().cases.map(row => row.id === "lost-reply" ? { ...row, ...edit } : row) });
  const refuse = (reason: string, edit: object) => expect(() => verifyInventory(inventory(edit), answers)).toThrow(reason);
  for (const field of ["pins", "cases"]) refuse("inventory shape", { [field]: undefined });
  refuse("SDK pin", { pins: { ...inventory().pins, sdk: "1".repeat(40) } });
  refuse("profile pin", { pins: { ...inventory().pins, profile: "other/profile" } });
  refuse("case membership", lostReply({ ...inventory().cases[0] }));
  for (const edit of [{ version: 2 }, { coverage: { authentic: [], missing: [...ids].reverse() } }]) refuse("inventory shape", edit);
  refuse("export path", lostReply({ export: "redacted/no-send.json" }));
  for (const field of ["title", "sourceNote"]) refuse("inventory shape", lostReply({ [field]: "" }));
  refuse("export digest", lostReply({ sha256: "A".repeat(64) }));
  refuse("request binding", lostReply({ binding: { ...binding("lost-reply"), requestDigest: "0".repeat(64) } }));
  refuse("inventory shape", lostReply({ expected: { ...readable, permittedCalls: [...readable.permittedCalls].reverse() } }));
  expect(() => verifyInventory(inventory(), { ...answers, "lost-reply": stopped })).toThrow("inventory shape");
});
