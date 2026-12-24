import { describe, expect, it } from "vitest";
import { resolveOwnedStorageProgram } from "../../src/substrate/index.js";

const LOGICAL = "dacs3:agreement:01M5YKPJG0248H248H248H248H";
const NAME = "dacs3%3Aagreement%3A01M5YKPJG0248H248H248H248H";
const OWNER = `0x${"ab".repeat(32)}`;
const OTHER = `0x${"cd".repeat(32)}`;
const addr = (n: number): string => `stor-${n.toString(16).padStart(40, "0")}`;
const row = (storageAddress: string, programName = NAME) => ({
  storageAddress,
  programName,
  encoding: "json",
  sizeBytes: 128,
  storageLocation: "onchain",
  createdAt: "2026-10-27T07:22:35.373Z",
  updatedAt: "2026-10-27T07:22:35.373Z",
});
const ownProgram = (storageAddress: string, overrides: Record<string, unknown> = {}) => ({
  success: true,
  storageAddress,
  owner: OWNER,
  programName: NAME,
  data: { ok: true },
  metadata: { logicalAddress: LOGICAL },
  ...overrides,
});

describe("resolveOwnedStorageProgram", () => {
  it("reads known addresses before the list and keeps a known own record across list or foreign failures", async () => {
    const ownAddr = addr(1);
    const foreignAddr = addr(2);
    const order: string[] = [];

    const cases = [
      {
        label: "list throws",
        others: 0,
        readListPage: async () => {
          order.push("list");
          throw new Error("list unavailable");
        },
        readProgram: async (a: string) => {
          order.push(`program:${a}`);
          return ownProgram(ownAddr);
        },
      },
      {
        label: "page of 51 rows",
        others: 0,
        readListPage: async () => Array.from({ length: 51 }, (_, i) => row(addr(i + 10))),
        readProgram: async () => ownProgram(ownAddr),
      },
      {
        label: "malformed row",
        others: 0,
        readListPage: async () => [{ storageAddress: "not-a-stor", programName: 7 }],
        readProgram: async () => ownProgram(ownAddr),
      },
      {
        label: "unreadable foreign program",
        others: 1,
        readListPage: async (offset: number) => (offset === 0 ? [row(foreignAddr), row(ownAddr)] : []),
        readProgram: async (a: string) => {
          if (a === ownAddr) return ownProgram(ownAddr);
          throw new Error("500");
        },
      },
      {
        label: "400 foreign rows (8 full pages)",
        others: 400,
        readListPage: async (offset: number, limit: number) =>
          Array.from({ length: limit }, (_, i) => row(addr(offset + i + 100))),
        readProgram: async () => ownProgram(ownAddr),
      },
    ];

    for (const c of cases) {
      order.length = 0;
      const result = await resolveOwnedStorageProgram({
        logicalAddress: LOGICAL,
        programName: NAME,
        expectedOwner: OWNER,
        knownAddresses: [ownAddr],
        readListPage: c.readListPage,
        readProgram: c.readProgram,
      });
      expect(result, c.label).toEqual({ status: "present", program: ownProgram(ownAddr), source: "known", complete: false, others: c.others });
      if (c.label === "list throws") {
        expect(order).toEqual([`program:${ownAddr}`, "list"]);
      }
    }
  });

  it("checks exact owner before name, data, metadata and size, skipping foreign programs and proving absence", async () => {
    const sizeChecked: string[] = [];
    const foreigns: Array<[string, Record<string, unknown>]> = [
      ["missing data", { success: true, storageAddress: addr(1), owner: OTHER, programName: NAME, metadata: {} }],
      ["missing metadata", { success: true, storageAddress: addr(2), owner: OTHER, programName: NAME, data: {} }],
      ["wrong programName", { success: true, storageAddress: addr(3), owner: OTHER, programName: "other", data: {}, metadata: {} }],
      ["huge data", { success: true, storageAddress: addr(4), owner: OTHER, programName: NAME, data: { big: "x".repeat(200_000) }, metadata: {} }],
    ];
    const map = new Map(foreigns.map(([, p]) => [p.storageAddress as string, p]));
    const rows = [...map.keys()].map((a) => row(a));

    const result = await resolveOwnedStorageProgram({
      logicalAddress: LOGICAL,
      programName: NAME,
      expectedOwner: OWNER,
      readListPage: async (offset) => (offset === 0 ? rows : []),
      readProgram: async (a) => map.get(a),
      validateOwnProgram: (p) => {
        sizeChecked.push(p.storageAddress as string);
      },
    });
    expect(result).toEqual({ status: "absent", complete: true, others: 4 });
    expect(sizeChecked).toEqual([]);
  });

  it("treats non-canonical or missing owners as unreadable, never as foreign absence", async () => {
    const badOwners: unknown[] = [
      undefined,
      null,
      123,
      `0x${"AA".repeat(32)}`,
      "22".repeat(32),
      `0x${OWNER.slice(2).toUpperCase()}`,
      OWNER.slice(2),
      `0X${OWNER.slice(2)}`,
    ];
    for (const badOwner of badOwners) {
      const a = addr(9);
      const reply: Record<string, unknown> = {
        success: true,
        storageAddress: a,
        programName: NAME,
        data: {},
        metadata: { logicalAddress: LOGICAL },
      };
      if (badOwner !== undefined) reply.owner = badOwner;
      const result = await resolveOwnedStorageProgram({
        logicalAddress: LOGICAL,
        programName: NAME,
        expectedOwner: OWNER,
        readListPage: async (offset) => (offset === 0 ? [row(a)] : []),
        readProgram: async () => reply,
      });
      expect(result, String(badOwner)).toEqual({
        status: "indeterminate",
        reason: "program-unreadable",
        address: a,
      });
    }
  });

  it("finds an own record from the list even when other indexed rows are unreadable", async () => {
    const badAddr = addr(1);
    const ownAddr = addr(2);
    const result = await resolveOwnedStorageProgram({
      logicalAddress: LOGICAL,
      programName: NAME,
      expectedOwner: OWNER,
      readListPage: async (offset) => (offset === 0 ? [row(badAddr), row(ownAddr)] : []),
      readProgram: async (a) => {
        if (a === badAddr) throw new Error("over byte limit");
        return ownProgram(ownAddr);
      },
    });
    expect(result).toEqual({ status: "present", program: ownProgram(ownAddr), source: "index", complete: false, others: 1 });
  });

  it("is complete only when the list ended and every listed program was read, and counts the others apart from that", async () => {
    const ownAddr = addr(900);
    const others = (count: number) => Array.from({ length: count }, (_, i) => row(addr(i + 1)));
    const lookup = (rows: unknown[], options: { own?: boolean; known?: boolean; failing?: string } = {}) =>
      resolveOwnedStorageProgram({
        logicalAddress: LOGICAL,
        programName: NAME,
        expectedOwner: OWNER,
        knownAddresses: options.known ? [ownAddr] : [],
        readListPage: async (offset, limit) => rows.slice(offset, offset + limit),
        readProgram: async (a) => {
          if (a === options.failing) throw new Error("500");
          return ownProgram(a, a === ownAddr && options.own ? {} : { owner: OTHER });
        },
      });
    const present = (source: string, complete: boolean, count: number) => ({
      status: "present",
      program: ownProgram(ownAddr),
      source,
      complete,
      others: count,
    });

    for (const count of [32, 33, 399]) {
      expect(await lookup(others(count)), `${count} others`).toEqual({ status: "absent", complete: true, others: count });
    }
    expect(await lookup(others(400)), "400 others fill the last page").toEqual({ status: "indeterminate", reason: "list-pagination-limit" });
    expect(await lookup([...others(4), row(addr(5), "another-name")]), "a row with another name").toEqual({
      status: "absent",
      complete: false,
      others: 5,
    });
    expect(await lookup(others(5), { failing: addr(3) }), "one unread among 5").toMatchObject({ status: "indeterminate", address: addr(3) });
    expect(await lookup(others(33), { failing: addr(33) }), "one unread among 33").toMatchObject({ status: "indeterminate", address: addr(33) });

    expect(await lookup([...others(32), row(ownAddr)], { own: true }), "own and 32 others").toEqual(present("index", true, 32));
    expect(await lookup(others(32), { own: true, known: true }), "known own and 32 others").toEqual(present("known", true, 32));
    expect(await lookup(others(33), { own: true, known: true }), "known own and 33 others").toEqual(present("known", false, 33));
    expect(await lookup([row(addr(1), "another-name")], { own: true, known: true }), "known own and another name").toEqual(present("known", false, 1));
    expect(await lookup([row(ownAddr, "another-name")], { own: true, known: true }), "known own listed under another name").toEqual(present("known", true, 0));
  });

  it("refuses two owned programs with and without a known address, and never skips an invalid own program", async () => {
    const a1 = addr(1);
    const a2 = addr(2);
    for (const knownAddresses of [[a1], []]) {
      const res = await resolveOwnedStorageProgram({
        logicalAddress: LOGICAL,
        programName: NAME,
        expectedOwner: OWNER,
        knownAddresses,
        readListPage: async (offset) => (offset === 0 ? [row(a2), row(a1)] : []),
        readProgram: async (a) => ownProgram(a),
      });
      expect(res).toEqual({ status: "multiple-owned", addresses: knownAddresses.length ? [a1, a2] : [a2, a1] });
    }

    const wrongName = await resolveOwnedStorageProgram({
      logicalAddress: LOGICAL,
      programName: NAME,
      expectedOwner: OWNER,
      readListPage: async (offset) => (offset === 0 ? [row(a1)] : []),
      readProgram: async () => ownProgram(a1, { programName: "wrong" }),
    });
    expect(wrongName).toEqual({ status: "invalid", reason: "program-name-mismatch", address: a1 });

    const wrongLogical = await resolveOwnedStorageProgram({
      logicalAddress: LOGICAL,
      programName: NAME,
      expectedOwner: OWNER,
      readListPage: async (offset) => (offset === 0 ? [row(a1)] : []),
      readProgram: async () => ownProgram(a1, { metadata: { logicalAddress: "dacs3:other" } }),
    });
    expect(wrongLogical).toEqual({ status: "invalid", reason: "logical-address-mismatch", address: a1 });

    const brokenData = await resolveOwnedStorageProgram({
      logicalAddress: LOGICAL,
      programName: NAME,
      expectedOwner: OWNER,
      readListPage: async (offset) => (offset === 0 ? [row(a1)] : []),
      readProgram: async () => ownProgram(a1, { data: "not-object" }),
    });
    expect(brokenData).toEqual({ status: "invalid", reason: "program-payload-malformed", address: a1 });
  });

  it("answers a failed known read with that failure instead of an own program at another address, except a marked miss", async () => {
    const [knownAddr, ownAddr] = [addr(1), addr(2)];
    const lookup = (failure: () => unknown, own: Record<string, unknown> = {}, knownAddresses = [knownAddr]) =>
      resolveOwnedStorageProgram({
        logicalAddress: LOGICAL,
        programName: NAME,
        expectedOwner: OWNER,
        knownAddresses,
        readListPage: async () => [row(ownAddr)],
        readProgram: async (a) => (a === knownAddr ? failure() : ownProgram(ownAddr, own)),
        afterKnownFound: async () => {
          throw new Error("an own program at another address is not used");
        },
      });
    const failed = new Error("500");
    const fails = () => {
      throw failed;
    };
    const readFailed = { status: "indeterminate", reason: "program-read-failed", address: knownAddr, cause: failed };
    expect(await lookup(fails), "listed own program").toEqual(readFailed);
    expect(await lookup(fails, { programName: "wrong" }), "listed own program with a wrong name").toEqual(readFailed);
    expect(await lookup(fails, {}, [knownAddr, ownAddr]), "second known address").toEqual(readFailed);
    expect(await lookup(fails, { programName: "wrong" }, [knownAddr, ownAddr]), "second known address with a wrong name").toEqual(readFailed);
    expect(await lookup(() => ({ success: true })), "malformed reply").toEqual({
      status: "indeterminate",
      reason: "program-unreadable",
      address: knownAddr,
    });
    const miss = () => {
      throw Object.assign(new Error("404"), { observation: "native-address-miss" });
    };
    expect(await lookup(miss), "marked miss").toMatchObject({ status: "present", source: "index" });
  });

  it("reads at most 32 others beside an own program and keeps it when the deadline ends that search", async () => {
    const ownAddr = addr(900);
    const deadline = new Error("deadline");
    const lookup = async (options: { count: number; known?: boolean; second?: string; abortAt?: string; isDeadline?: boolean; ownFirst?: boolean }) => {
      const controller = new AbortController();
      const reads: string[] = [];
      const reach = (at: string) => {
        if (at !== options.abortAt) return;
        controller.abort(deadline);
        throw deadline;
      };
      const others = Array.from({ length: options.count }, (_, i) => row(addr(i + 1)));
      const own = options.known ? [] : [row(ownAddr)];
      const rows = options.ownFirst ? [...own, ...others] : [...others, ...own];
      const result = await resolveOwnedStorageProgram({
        logicalAddress: LOGICAL,
        programName: NAME,
        expectedOwner: OWNER,
        knownAddresses: options.known ? [ownAddr] : [],
        cancelSignal: controller.signal,
        isDeadlineReached: () => options.isDeadline !== false && controller.signal.aborted,
        readListPage: async (offset, limit) => {
          reach("list");
          return rows.slice(offset, offset + limit);
        },
        readProgram: async (a) => {
          reads.push(a);
          reach(a);
          return ownProgram(a, a === ownAddr || a === options.second ? {} : { owner: OTHER });
        },
      }).catch((error: unknown) => error);
      return { result, reads };
    };
    const present = (source: string, complete: boolean, others: number) => ({ status: "present", program: ownProgram(ownAddr), source, complete, others });

    const limited = await lookup({ count: 120, known: true });
    expect(limited.result).toEqual(present("known", false, 120));
    expect(limited.reads).toHaveLength(33);
    const found = await lookup({ count: 40 });
    expect(found.result, "the own program after 40 others").toEqual(present("index", true, 40));
    for (const between of [31, 32, 33, 120]) {
      const listed = [row(ownAddr), ...Array.from({ length: between }, (_, i) => row(addr(i + 1))), row(addr(901))];
      const two = await resolveOwnedStorageProgram({
        logicalAddress: LOGICAL,
        programName: NAME,
        expectedOwner: OWNER,
        readListPage: async (offset, limit) => listed.slice(offset, offset + limit),
        readProgram: async (a) => ownProgram(a, a === ownAddr || a === addr(901) ? {} : { owner: OTHER }),
      });
      expect(two, `two listed own programs with ${between} others between them`).toEqual({ status: "multiple-owned", addresses: [ownAddr, addr(901)] });
    }
    expect((await lookup({ count: 120, known: true, second: addr(32) })).result, "a second own program among the 32").toEqual({
      status: "multiple-owned",
      addresses: [ownAddr, addr(32)],
    });

    const ended = await lookup({ count: 5, known: true, abortAt: addr(2) });
    expect(ended.result, "deadline while others are read").toEqual(present("known", false, 5));
    expect(ended.reads).toEqual([ownAddr, addr(1), addr(2)]);
    expect((await lookup({ count: 5, known: true, abortAt: addr(2), isDeadline: false })).result, "cancelled by the caller").toBe(deadline);
    expect((await lookup({ count: 5, known: true, abortAt: "list" })).result, "deadline during the list").toBe(deadline);
    expect((await lookup({ count: 5, abortAt: addr(2) })).result, "deadline without an own program").toBe(deadline);
    expect((await lookup({ count: 5, abortAt: addr(2), ownFirst: true })).result, "deadline beside an own program only the list named").toBe(deadline);
  });

  it("reports a failed list first, then a failed known read, then a listed program's failure and a marked miss last", async () => {
    const [knownAddr, listedAddr] = [addr(1), addr(2)];
    const known = new Error("known 500");
    const listed = Object.assign(new Error("listed 404"), { observation: "native-address-miss" });
    const list = new Error("list 503");
    const miss = Object.assign(new Error("known 404"), { observation: "native-address-miss" });
    const lookup = (knownError: Error, listError?: Error) =>
      resolveOwnedStorageProgram({
        logicalAddress: LOGICAL,
        programName: NAME,
        expectedOwner: OWNER,
        knownAddresses: [knownAddr],
        readListPage: async () => {
          if (listError) throw listError;
          return [row(listedAddr)];
        },
        readProgram: async (a) => {
          throw a === knownAddr ? knownError : listed;
        },
      });
    const failed = (address: string, cause: Error) => ({ status: "indeterminate", reason: "program-read-failed", address, cause });
    expect(await lookup(known), "known and listed program fail").toEqual(failed(knownAddr, known));
    const listFailed = { status: "indeterminate", reason: "list-read-failed", cause: list };
    expect(await lookup(known, list), "known and list fail").toEqual(listFailed);
    expect(await lookup(miss), "marked miss and listed program fails").toEqual(failed(listedAddr, listed));
    expect(await lookup(miss, list), "marked miss and list fails").toEqual(listFailed);
  });

  it("enforces maxIndexedCandidates and propagates caller cancellation even after a known own record is found", async () => {
    const overBudget = await resolveOwnedStorageProgram({
      logicalAddress: LOGICAL,
      programName: NAME,
      expectedOwner: OWNER,
      maxIndexedCandidates: 32,
      readListPage: async () => Array.from({ length: 33 }, (_, i) => row(addr(i + 1))),
      readProgram: async () => {
        throw new Error("should not read candidates past budget");
      },
    });
    expect(overBudget).toEqual({ status: "indeterminate", reason: "list-candidate-limit" });

    const controller = new AbortController();
    const cancelReason = new Error("caller-cancelled");
    await expect(
      resolveOwnedStorageProgram({
        logicalAddress: LOGICAL,
        programName: NAME,
        expectedOwner: OWNER,
        knownAddresses: [addr(1)],
        cancelSignal: controller.signal,
        readListPage: async () => {
          controller.abort(cancelReason);
          throw cancelReason;
        },
        readProgram: async () => ownProgram(addr(1)),
      }),
    ).rejects.toBe(cancelReason);
  });
});
