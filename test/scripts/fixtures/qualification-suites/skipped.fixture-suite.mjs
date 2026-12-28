// The file's only test is skipped, so the runner exits 0 having run nothing.
import { test } from "node:test";

test("is skipped", { skip: true }, () => {});
