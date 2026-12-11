// Runs the release import check on whatever Node starts this script, so its children run on that Node too:
//   <node> test/scripts/helpers/import-check-driver.mjs <consumer> <artifacts JSON file>
// Prints one JSON line, { logged, error }: every line the check logged, and its thrown message or null.
import { readFileSync } from "node:fs";
import { consumeImports } from "../../../scripts/release-checks.mjs";

const [consumer, artifactsFile] = process.argv.slice(2);
const logged = [];
let error = null;
try { await consumeImports(consumer, JSON.parse(readFileSync(artifactsFile, "utf8")), line => logged.push(line)); }
catch (failure) { error = failure.message; }
process.stdout.write(`${JSON.stringify({ logged, error })}\n`);
