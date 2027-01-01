import { nodeTests } from "./node-tests.mjs";
import { consumerFile } from "./results.mjs";

export function directoryTests(producer, run, rows) {
  return nodeTests(() => consumerFile(producer, run, rows()));
}
