// One process that takes copies of the other party's record into a SQLite file, started by
// test/agent/directedVet/recordCopies.test.ts. argv[2] is its work as JSON. Right after the commit that `killAfter`
// names it kills itself.
import { keepCopy, otherSide, type CopyQuestion, type FoundReceipt } from "../../src/agent/directedVet/recordCopies.js";
import { contentHash } from "../../src/canonical/index.js";
import { DEPS, openRows, type Copy } from "../agent/directedVet/recordCopiesWorld.js";

export interface CopiesWork {
  readonly file: string;
  readonly question: CopyQuestion;
  readonly arrived: readonly Copy[];
  /** What the chain answers, by the content hash of the record. */
  readonly receipts: Readonly<Record<string, FoundReceipt>>;
  /** The first commit is 1. Zero takes all copies concurrently. */
  readonly killAfter: number;
}

const { file, question, arrived, receipts, killAfter } = JSON.parse(process.argv[2] ?? "") as CopiesWork;
const rows = openRows(file, (count) => {
  if (count !== killAfter) return;
  process.kill(process.pid, "SIGKILL");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});
if (killAfter === 0) {
  let waiting = arrived.length;
  const start = new Promise<void>((resolve) => { process.once("message", () => resolve()); });
  const shared = {
    ...rows,
    async read<T>(key: string) {
      const row = rows.read<T>(key);
      if (--waiting === 0) process.send!("ready");
      await start;
      return row;
    },
  };
  await Promise.all(arrived.map((record) => keepCopy(shared, record, question, DEPS)));
  rows.close();
} else {
  await otherSide(rows, arrived.map((record) => ({ from: "evaluator", record })), question, DEPS,
    async (record) => receipts[contentHash({ ...record })] ?? null);
}
