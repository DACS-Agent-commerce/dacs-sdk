import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function strippedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_PATH;
  delete env.NODE_OPTIONS;
  return env;
}

function runCmd(cmd: string, args: string[], cwd: string) {
  return spawnSync(cmd, args, {
    cwd,
    env: strippedEnv(),
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

describe("packed @kynesyslabs/dacs/substrate without optional demosdk", () => {
  it("imports, constructs DemosAdapter, and runs keyless reads without @kynesyslabs/demosdk", () => {
    const build = runCmd("npm", ["run", "build"], repoRoot);
    expect(build.status).toBe(0);
    expect(existsSync(join(repoRoot, "dist", "substrate", "DemosAdapter.js"))).toBe(true);

    const scratch = mkdtempSync(join(tmpdir(), "dacs-no-peer-"));
    roots.push(scratch);

    const pack = runCmd("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", scratch], repoRoot);
    expect(pack.status).toBe(0);
    const [packed] = JSON.parse(pack.stdout) as Array<{ filename: string }>;
    if (!packed) {
      throw new Error("npm pack returned no artifact entry");
    }
    const tarball = join(scratch, packed.filename);

    const consumer = join(scratch, "consumer");
    mkdirSync(consumer, { recursive: true });
    writeFileSync(
      join(consumer, "package.json"),
      JSON.stringify({ name: "no-peer-substrate-consumer", private: true, type: "module" }),
    );

    const install = runCmd(
      "npm",
      ["install", "--ignore-scripts", "--omit=optional", "--no-audit", "--no-fund", tarball],
      consumer,
    );
    expect(install.status).toBe(0);
    expect(existsSync(join(consumer, "node_modules", "@kynesyslabs", "demosdk"))).toBe(false);

    const probe = `
import assert from "node:assert/strict";
import http from "node:http";
import { inspect } from "node:util";
import { canonicalize, createAgent } from "@kynesyslabs/dacs";
import {
  DemosAdapter,
  DemosSdkUnavailableError,
  isMissingDemosdkError,
} from "@kynesyslabs/dacs/substrate";

let unhandled = 0;
process.on("unhandledRejection", () => { unhandled += 1; });

const OWNER = "0x" + "11".repeat(32);
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const parsed = JSON.parse(body || "{}");
    const msg = parsed?.params?.[0]?.message ?? parsed?.method;
    if (msg === "searchStoragePrograms") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        result: 200,
        response: [{ storageAddress: "stor-1", programName: "listing-prefix-1" }],
      }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      success: true,
      owner: OWNER,
      programName: "listing-prefix-1",
      data: { serviceId: "svc-1" },
    }));
  });
});

await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
try {
  const addr = server.address();
  const rpc = "http://127.0.0.1:" + addr.port;
  assert.equal(canonicalize({ b: 2, a: 1 }), '{"a":1,"b":2}');

  const adapter = new DemosAdapter({ rpc, secret: "sentinel-secret-1" });
  assert.throws(() => adapter.raw, /not initialized/);

  const scan = await adapter.scanOwnAnchorsByNamePrefix("listing-prefix-", {
    expectedOwner: OWNER,
    maxCandidates: 5,
  });
  assert.deepEqual(scan, {
    status: "ok",
    anchors: [{
      address: "stor-1",
      programName: "listing-prefix-1",
      value: { serviceId: "svc-1" },
    }],
  });

  const noSecretInChain = (err, secret) => {
    if (inspect(err, { depth: null }).includes(secret)) return false;
    const seen = new Set();
    let cur = err;
    while (cur !== undefined && cur !== null && !seen.has(cur)) {
      seen.add(cur);
      if (typeof cur === "object") {
        if (typeof cur.message === "string" && cur.message.includes(secret)) return false;
        if (typeof cur.stack === "string" && cur.stack.includes(secret)) return false;
        cur = cur.cause;
      } else {
        if (String(cur).includes(secret)) return false;
        break;
      }
    }
    return true;
  };

  await assert.rejects(
    adapter.initialize(),
    (err) => err instanceof DemosSdkUnavailableError
      && isMissingDemosdkError(err)
      && err.message.includes("@kynesyslabs/demosdk")
      && noSecretInChain(err, "sentinel-secret-1"),
  );
  await assert.rejects(adapter.connect(), /previously failed/);

  const second = new DemosAdapter({ rpc, secret: "sentinel-secret-2" });
  await assert.rejects(
    second.connect(),
    (err) => err instanceof DemosSdkUnavailableError
      && isMissingDemosdkError(err)
      && noSecretInChain(err, "sentinel-secret-2"),
  );

  await assert.rejects(
    createAgent({ demosRpc: rpc, wallet: "sentinel-secret-3" }),
    (err) => err instanceof Error
      && err.message.includes("optional peer @kynesyslabs/demosdk")
      && isMissingDemosdkError(err)
      && noSecretInChain(err, "sentinel-secret-3"),
  );
} finally {
  server.close();
}

await new Promise((r) => setTimeout(r, 20));
assert.equal(unhandled, 0);
console.log("NO_PEER_PACKED_OK");
`;

    const run = runCmd(process.execPath, ["--input-type=module", "-e", probe], consumer);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("NO_PEER_PACKED_OK");
  }, 120_000);
});
