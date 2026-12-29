import { closeSync, readSync } from "node:fs";
import assert from "node:assert/strict";

const read = () => {
  const bytes = Buffer.alloc(1024);
  return bytes.subarray(0, readSync(3, bytes, 0, bytes.length, 0));
};
const first = read();
assert.ok(first.length && first.equals(read()));
closeSync(3);
console.log(first.length);
