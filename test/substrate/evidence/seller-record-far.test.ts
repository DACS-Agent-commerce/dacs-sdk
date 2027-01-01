import { afterEach, expect, it, vi } from "vitest";
import type { KnownBlock } from "../../../src/substrate/evidence/index.js";
import { FIRST, PASS, recordChain } from "../fixtures/seller-record-chain.js";

// Only this test process has a release block. As in a release, a saved block counts once it is above that one.
const at = vi.hoisted(() => ({ release: null as unknown as KnownBlock }));
vi.mock("@kynesyslabs/dacs/evidence", async importOriginal => {
  const sdk = await importOriginal<typeof import("../../../src/substrate/evidence/index.js")>();
  return { ...sdk, startFor: (...[chain, signing, own]: Parameters<typeof sdk.startFor>) =>
    sdk.startFor(chain, signing, own && own.height > at.release.height ? own : at.release) };
});

const far = FIRST + 50_000;
const { scenario, point, cleanup } = recordChain([far], 50_100);
at.release = point(FIRST);
afterEach(cleanup);
vi.setConfig({ testTimeout: 400_000 });

it("proves a record 50,000 blocks after the release, each pass from where the last one stopped, also across restarts", async () => {
  const s = scenario(far + 5);
  let from = FIRST;
  for (let pass = 1; pass <= 4; pass += 1) {
    const w = s.open();
    expect(await s.passes(w, far, 1)).toEqual([{ from, saved: from + PASS, proven: false }]);
    from += PASS;
    await w.close();
  }
  expect((await s.passes(s.open(), far, 1))[0]).toMatchObject({ from, proven: true });
});

it("proves the same record when each segment is cut in half", async () => {
  const s = scenario(far + 60), w = s.open();
  s.node.most = 150;
  const seen = await s.passes(w, far);
  expect(seen.length).toBeGreaterThan(5);
  expect(seen.at(-1)!.proven).toBe(true);
  for (const [i, pass] of seen.entries()) if (i) expect(pass.from).toBe(seen[i - 1]!.saved);
});
