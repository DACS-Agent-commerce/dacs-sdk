import { expect, test } from "vitest";
import { sha256Hex } from "../../src/canonical/hash.js";
import { purchaseDeal } from "../../src/wire/index.js";
import { adopted, committed, fixture, jobId, roles, selectPair, sessionEnd } from "./purchaseDealFixture.js";

const purposes = ["adopt", "commit", "pay", "deliver"] as const;
const leftovers: Record<string, (reads: number) => unknown> = {
  "an unset choice": () => ({ revision: 1, choice: undefined }),
  "a foreign choice": () => ({ revision: 1, choice: { choiceId: sha256Hex("other") } }),
  "an ended talk": () => ({ revision: 1, choice: null, terminal: "stopped", stopped: true }),
  "a moving revision": reads => ({ revision: reads }),
  "unreadable text": () => "talk",
};

for (const role of roles) {
  test.each(Object.keys(leftovers))(`A fixed ${role} purchase gives the same result with %s`, async name => {
    for (const purpose of purposes) {
      const f = fixture(role);
      selectPair(f, "fixed-price", "fixed-price", "fixed-price");
      if (purpose === "pay" || purpose === "deliver") committed(f, "fixed-price");
      const clean = await f.run(purpose);
      expect(clean).toStrictEqual(role === "seller" && purpose === "pay"
        ? { ok: false, code: "denied" } : { ok: true, value: f.value });

      let reads = 0;
      f.host.read = () => {
        const job = structuredClone(f.job);
        reads++;
        Reflect.set(job, "talk", leftovers[name]!(reads));
        Reflect.set(job, "lifecycle", { revision: reads });
        return job;
      };
      expect(await f.run(purpose), purpose).toStrictEqual(clean);
      expect(f.counts.swaps).toBe(0);
    }
  });

  test(`A price range still checks the revisions of a ${role} talk`, async () => {
    const moving = fixture(role);
    moving.host.read = () => {
      moving.job.talk.revision++;
      return structuredClone(moving.job);
    };
    expect(await moving.run()).toStrictEqual({ ok: false, code: "changed" });
    expect(moving.counts.swaps).toBe(0);
  });

  test(`A committed ${role} repeats adopt with the first answer after the talk ends`, async () => {
    for (const reason of ["stopped", "late", "expired"] as const) {
      const f = fixture(role);
      const first = await f.run();
      expect(first).toStrictEqual({ ok: true, value: f.value });
      committed(f);
      f.job.talk.terminal = reason;
      f.job.talk.revision++;
      const saved = structuredClone(f.job);
      expect(await f.run()).toStrictEqual(first);
      expect(f.job).toStrictEqual(saved);
      expect(f.counts.swaps).toBe(1);
    }
  });

  test(`A committed ${role} refuses a different repeat of adopt after the talk ends`, async () => {
    const ended = () => {
      const f = fixture(role);
      committed(f);
      f.job.talk.terminal = "stopped";
      return f;
    };
    for (const field of ["operationId", "jobId", "agreementHash"] as const) {
      const f = ended();
      f.job.talk.purchase![field] = field === "agreementHash" ? sha256Hex("other") : "other";
      await f.refused("changed");
    }
    if (role === "buyer") {
      const f = ended();
      f.job.adopted!.amountOs = "2300000001";
      await f.refused("changed");
    }
    const hash = ended();
    const { resolve } = hash.host;
    const other = sha256Hex("other");
    hash.host.resolve = (id, operation) => resolve(id, operation, hash.value.agreementHash);
    expect(await purchaseDeal(hash.host, jobId, other, "adopt")).toStrictEqual({ ok: false, code: "agreement" });
    hash.job.commitment!.agreementHash = other;
    await hash.refused("commitment");

    const uncommitted = fixture(role);
    await adopted(uncommitted);
    uncommitted.job.talk.terminal = "stopped";
    await uncommitted.refused("stopped");
    const over = ended();
    over.clock.wall = sessionEnd;
    await over.refused("expired");
  });
}

test("Only the buyer derives a draft against its own acceptance clock", async () => {
  for (const role of roles) {
    const f = fixture(role);
    const later = f.agreement.generatedAt + 1;
    f.job.lifecycle.session.awaitingSince = later;
    f.value.rfqSession!.awaitingSince = later;
    if (role === "seller") await adopted(f);
    else await f.refused("agreement");
  }
});
