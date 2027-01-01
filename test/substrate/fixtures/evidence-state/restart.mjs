import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { catchUp, startFor } from "../../../../src/substrate/evidence/start.ts";

const { initial, blocks, validatorLists, refreshBlocks, path, killAt } = JSON.parse(readFileSync(0, "utf8"));
const start = existsSync(path)
  ? startFor(initial.chain, initial.signing, JSON.parse(readFileSync(path, "utf8")))
  : initial;
writeFileSync(path + ".loaded", JSON.stringify(start));
let saves = 0;
const result = await catchUp({
  start,
  read: async (from) => ({
    blocks: blocks.slice(from - blocks[0].number, from - blocks[0].number + 3),
    validatorLists,
    refreshBlocks,
    reachedTip: from + 2 >= blocks.at(-1).number,
  }),
  save: async (value) => {
    writeFileSync(path + ".new", JSON.stringify(value), { flush: true });
    renameSync(path + ".new", path);
    saves += 1;
    if (saves === killAt) process.kill(process.pid, "SIGKILL");
  },
});
if (!result.reachedTip) throw new Error(JSON.stringify(result));
