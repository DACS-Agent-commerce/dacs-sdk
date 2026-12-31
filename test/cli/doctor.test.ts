import { describe, expect, it } from "vitest";

import { formatDoctorText, redactRpcUrl, runDoctor } from "../../src/cli/index.js";

// Keeps the node build read off the network in tests that pass an RPC URL.
const unreachableFetch: typeof fetch = async () => {
  throw new TypeError("fetch failed");
};

describe("dacs doctor", () => {
  it("runs offline without touching the network", async () => {
    const report = await runDoctor({
      offline: true,
      now: () => new Date("2026-07-16T00:00:00.000Z"),
      adapterFactory: () => {
        throw new Error("network should not be touched");
      },
    });

    expect(report.mode).toBe("offline");
    expect(report).not.toHaveProperty("profile");
    expect(report.checks.some((c) => c.id === "profile.active")).toBe(false);
    expect(formatDoctorText(report)).not.toContain("profile:");
    expect(report.exitCode).toBe(5);
    expect(report.checks.find((c) => c.id === "runtime.node")?.status).toBe("pass");
    expect(report.checks.find((c) => c.id === "rpc.reachable")?.status).toBe("skip");
    expect(report.checks.find((c) => c.id === "storage.binding-resolution")?.status).toBe("blocked");
  });

  it("fails unsupported Node versions", async () => {
    const report = await runDoctor({ offline: true, nodeVersion: "v20.10.0" });

    expect(report.exitCode).toBe(1);
    const runtime = report.checks.find((c) => c.id === "runtime.node");
    expect(runtime?.status).toBe("fail");
    expect(runtime?.data?.required).toBe("^22.22.2 || ^24.15.0");
    expect(runtime?.remediation).toBe("Use Node ^22.22.2 || ^24.15.0.");
  });

  it("accepts the exact supported Node runtime ranges", async () => {
    expect((await runDoctor({ offline: true, nodeVersion: "v22.22.2" })).checks[0]?.status).toBe(
      "pass",
    );
    expect((await runDoctor({ offline: true, nodeVersion: "v24.15.0" })).checks[0]?.status).toBe(
      "pass",
    );
  });

  it.each(["v20.19.0", "v22.12.0", "v22.22.1", "v23.4.0", "v24.14.0", "v25.0.0", "v26.0.0"])(
    "fails %s, outside the supported Node runtime ranges",
    async (nodeVersion) => {
      expect((await runDoctor({ offline: true, nodeVersion })).checks[0]?.status).toBe("fail");
    },
  );

  it("redacts wallet secrets in report JSON", async () => {
    const secret = "abcd-secret-material-1234";
    const report = await runDoctor({ offline: true, walletSecret: secret });
    const serialized = JSON.stringify(report);

    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("abcd");
    expect(serialized).not.toContain("1234");
    expect(serialized).toContain("[redacted]");
  });

  it("redacts RPC credentials and query tokens in report data", async () => {
    const rpc = "https://user:pass@node.example/rpc?token=secret#frag";
    const report = await runDoctor({
      rpc,
      fetchImpl: unreachableFetch,
      adapterFactory: () => ({
        connect: async () => {},
        getAddress: () => "unused",
      }),
    });

    const rpcCheck = report.checks.find((c) => c.id === "rpc.reachable");
    expect(rpcCheck?.data?.rpc).toBe("https://node.example/[redacted]?[redacted]#[redacted]");
    expect(JSON.stringify(report)).not.toContain("user:pass");
    expect(JSON.stringify(report)).not.toContain("token=secret");
  });

  it("maps requested RPC failure to exit code 3 without leaking secrets", async () => {
    const secret = "secret-value";
    const rpcUrl = "https://user:pass@node.example/v2/path-secret?token=query-secret#frag-secret";
    const report = await runDoctor({
      rpc: rpcUrl,
      walletSecret: secret,
      fetchImpl: unreachableFetch,
      adapterFactory: () => ({
        connect: async () => {
          throw new Error(`failed with ${secret} user pass path-secret query-secret frag-secret`);
        },
        getAddress: () => {
          throw new Error("getAddress should not be called after connect failure");
        },
      }),
    });

    expect(report.exitCode).toBe(3);
    const rpc = report.checks.find((c) => c.id === "rpc.reachable");
    expect(rpc?.status).toBe("fail");
    expect(rpc?.detail).toContain("[redacted]");
    expect(rpc?.detail).not.toContain(secret);
    expect(rpc?.detail).not.toContain("path-secret");
    expect(rpc?.detail).not.toContain("query-secret");
    expect(rpc?.detail).not.toContain("frag-secret");
  });

  it("lets non-RPC failures take precedence over RPC failures", async () => {
    const report = await runDoctor({
      nodeVersion: "v20.10.0",
      rpc: "https://example.invalid",
      fetchImpl: unreachableFetch,
      adapterFactory: () => ({
        connect: async () => {
          throw new Error("network down");
        },
        getAddress: () => "unused",
      }),
    });

    expect(report.exitCode).toBe(1);
    expect(report.checks.find((c) => c.id === "runtime.node")?.status).toBe("fail");
    expect(report.checks.find((c) => c.id === "rpc.reachable")?.status).toBe("fail");
  });

  it("separates adapter load failures from RPC reachability failures", async () => {
    const report = await runDoctor({
      rpc: "https://node.example",
      walletSecret: "secret-value",
      fetchImpl: unreachableFetch,
      adapterFactory: () => {
        throw new Error("adapter import failed with secret-value");
      },
    });

    expect(report.exitCode).toBe(1);
    const adapterLoad = report.checks.find((c) => c.id === "substrate.adapter-load");
    expect(adapterLoad?.status).toBe("fail");
    expect(adapterLoad?.detail).toContain("[redacted]");
    expect(adapterLoad?.detail).not.toContain("secret-value");
    expect(report.checks.some((c) => c.id === "rpc.reachable" && c.status === "fail")).toBe(false);
  });

  it("derives wallet identity only after RPC connection succeeds", async () => {
    const report = await runDoctor({
      rpc: "https://node.example",
      walletSecret: "secret-value",
      fetchImpl: unreachableFetch,
      adapterFactory: () => ({
        connect: async () => {},
        getAddress: () => "demos-address",
      }),
    });

    expect(report.exitCode).toBe(5);
    expect(report.checks.find((c) => c.id === "wallet.identity")?.status).toBe("pass");
    expect(report.checks.find((c) => c.id === "wallet.identity")?.data?.address).toBe(
      "demos-address",
    );
  });

  it("fails unknown rails", async () => {
    const report = await runDoctor({ offline: true, rail: "mystery" });

    expect(report.exitCode).toBe(1);
    expect(report.checks.find((c) => c.id === "rail.availability")).toMatchObject({
      status: "fail", data: { rail: "mystery" },
    });
    const explicit = await runDoctor({ offline: true, rail: "mystery", enable: false });
    expect(explicit.profile.state).toBe("candidate");
    expect(explicit.checks.find((c) => c.id === "rail.availability")?.data)
      .toEqual({ code: "unknown_rail", field: "rail" });
  });

  it("reports pay-d402 as operator_gated (§9.4.4 vocabulary)", async () => {
    const report = await runDoctor({ offline: true, rail: "pay-d402" });

    const rail = report.checks.find((c) => c.id === "rail.availability");
    expect(rail?.status).toBe("warn");
    expect(rail?.data?.availability).toBe("operator_gated");
  });

  it("formats compact human output without tables", async () => {
    const report = await runDoctor({ offline: true });
    const text = formatDoctorText(report);

    expect(text).toContain("dacs doctor\n");
    expect(text).toContain("mode: offline\n");
    expect(text).toContain("storage.binding-resolution: blocked");
    expect(text).toContain("remediation: Not checked here; resolve artifacts through a published binding index");
    expect(text).not.toContain("|");
  });

  it("redacts standalone RPC URLs", () => {
    expect(redactRpcUrl("https://user:pass@example.com/a?token=1#secret")).toBe(
      "https://example.com/[redacted]?[redacted]#[redacted]",
    );
    expect(redactRpcUrl("https://eth-mainnet.g.alchemy.com/v2/API_KEY")).toBe(
      "https://eth-mainnet.g.alchemy.com/[redacted]",
    );
    expect(redactRpcUrl("not a url secret")).toBe("[redacted-invalid-rpc-url]");
  });
});
