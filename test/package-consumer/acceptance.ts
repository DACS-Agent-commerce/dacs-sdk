import { admitRawJson, canonicalize, contentHash, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { createPayDemSellerObserver, type PayDemSellerObserver } from "@kynesyslabs/dacs/seller/pay-dem-observer";
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_SESSION_PATHS } from "@kynesyslabs/dacs/wire";
import { canonicalNodeEndpoint, TP1_APPROVED_CHAIN_IDENTITY } from "@kynesyslabs/dacs/wire/node-endpoint";

export interface InstalledObservedRun {
  readonly format: "dacs-acceptance-run/v1";
  readonly catalog: string;
  readonly case: string;
  readonly kind: "installed";
  readonly by: string;
  readonly on: {
    readonly build: string;
    readonly host: string;
    readonly packages: readonly { readonly name: string; readonly sha256: string }[];
    readonly standIns: readonly string[];
  };
  readonly watched: readonly { readonly event: string; readonly by: string; readonly how: "whole" | "in part" }[];
  readonly seen: readonly Record<string, unknown>[];
  readonly answers: readonly Record<string, unknown>[];
}

/** Verifies an installed-lane run record through public package exports only, with no judgment or signing authority. */
export function verifyInstalledRunBytes(bytes: Uint8Array, nodeEndpoint: string): { readonly digest: string; readonly endpoint: string } {
  const raw = admitRawJson(bytes) as Record<string, unknown>;
  if (raw.format !== "dacs-acceptance-run/v1") throw new Error("unexpected run format");
  if (raw.kind !== "installed") throw new Error("expected installed observation kind");
  if (Object.hasOwn(raw, "judged")) throw new Error("observer output must not carry judged");
  const on = raw.on as Record<string, unknown> | undefined;
  const pkgs = on?.packages;
  if (!Array.isArray(pkgs) || pkgs.length === 0) throw new Error("installed observation requires packages");
  const endpoint = canonicalNodeEndpoint(nodeEndpoint, { chainIdentity: TP1_APPROVED_CHAIN_IDENTITY });
  if (endpoint === null) throw new Error("observed node endpoint is not canonical");
  return { digest: sha256Hex(bytes), endpoint: endpoint as string };
}

const canonicalCheck: string = canonicalize({ b: 2, a: 1 });
const contentCheck: string = contentHash({ kind: "example", signature: "omitted" });
const discoveryPath: string = DACS_SELLER_DISCOVERY_PATH;
const sessionBeginPath: string = DACS_SELLER_SESSION_PATHS.begin;
const readOnlyObserver: typeof createPayDemSellerObserver = createPayDemSellerObserver;
export type SellerObserverCheck = PayDemSellerObserver;

void canonicalCheck;
void contentCheck;
void discoveryPath;
void sessionBeginPath;
void readOnlyObserver;
