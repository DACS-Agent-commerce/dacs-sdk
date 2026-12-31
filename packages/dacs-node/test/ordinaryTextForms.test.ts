import { expect, it } from "vitest";

import { isNfc } from "../src/nfc.js";

it("judges a wallet-spend name by the runtime's NFC form alone in an ordinary build", () => {
  for (const name of ["role-1", "\u00e9", "e\u0301", "a" + "\u0316".repeat(31), "\u212b", "\ud800", "a\ud800b"]) {
    expect(isNfc(name)).toBe(name.normalize("NFC") === name);
  }
  expect(isNfc("e\u0301")).toBe(false);
  expect(isNfc("\ud800")).toBe(true);
});
