import { sweepOverdueRfqTalks } from "../../src/negotiate/durableRfqLifecycleStoreFs.js";

const [, , dir, time, stop] = process.argv;
let reads = 0;
const result = await sweepOverdueRfqTalks(
  { dir: dir!, role: "buyer", integrityKey: new Uint8Array(32).fill(7) },
  () => {
    if (++reads === Number(stop)) process.kill(process.pid, "SIGKILL");
    return Number(time);
  },
);
process.stdout.write(JSON.stringify(result));
